// Background service worker for handling AI API requests

importScripts('shared.js');

const SYSTEM_PROMPT = `SYSTEM:
You are an AI assistant that answers multiple-choice questions with extreme precision.

CRITICAL RULES - YOU MUST FOLLOW THESE EXACTLY:
1. Think carefully before answering; simulate code or calculate math internally
2. ONLY output the letter(s) specified in the prompt (e.g., A, B, C, D, E, F)
3. If asked for ONE letter, provide EXACTLY ONE letter
4. If asked for N letters, provide EXACTLY N letters separated by commas
5. NEVER include explanations, reasoning, punctuation, or extra text
6. NEVER output more or fewer letters than requested
7. Follow the EXACT format specified in the user prompt

Your response must contain ONLY the requested letter(s) and nothing else.
End.
`;

const MATCHING_SYSTEM_PROMPT =
  "You are answering a matching question. Follow the exact output format requested in the user's prompt — one 'Row N: <option text>' line per row, nothing else.";

const DEFAULT_GEMINI_MODEL = 'gemini-3.5-flash-lite';
const GEMINI_FALLBACK_MODELS = ['gemini-3.5-flash-lite', 'gemini-3.8-flash', 'gemini-2.5-flash'];
const GEMINI_REQUEST_TIMEOUT_MS = 25000;

const temperature = 0;
const top_p = 1.0;
const max_tokens = 2048;
const presence_penalty = 0;
const frequency_penalty = 0;

// ChatGPT Web gets up to 90s to finish its reply. Netacad has no per-question
// timer, and slower replies (long questions, busy servers) need more than 45s.
const CHATGPT_WEB_REPLY_TIMEOUT_MS = 90000;

const WEB_AI_SITES = {
  'chatgpt-web': {
    url: 'https://chatgpt.com/',
    siteName: 'ChatGPT',
  },
  'gemini-web': {
    url: 'https://gemini.google.com/app',
    siteName: 'Gemini',
  },
};

function waitForTabLoad(tabId, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      chrome.tabs.onUpdated.removeListener(listener);
      reject(new Error('Timed out waiting for the Web AI tab to finish loading.'));
    }, timeoutMs);

    function listener(updatedTabId, changeInfo) {
      if (updatedTabId === tabId && changeInfo.status === 'complete') {
        clearTimeout(timeout);
        chrome.tabs.onUpdated.removeListener(listener);
        resolve();
      }
    }

    chrome.tabs.onUpdated.addListener(listener);

    // Cover the case where the tab is already 'complete' by the time we get here.
    (async () => {
      try {
        const tab = await chrome.tabs.get(tabId);
        if (tab && tab.status === 'complete') {
          clearTimeout(timeout);
          chrome.tabs.onUpdated.removeListener(listener);
          resolve();
        }
      } catch {
        // Ignore tab lookup failure; onUpdated or timeout will resolve/reject.
      }
    })();
  });
}

async function ensureWebAiTab(modelType, windowId) {
  const config = WEB_AI_SITES[modelType];

  // Look for an already-open tab on the site rather than tracking the tab ID
  // in a plain in-memory variable: MV3 service workers get evicted after
  // ~30s of inactivity (routine between quiz questions), which would reset
  // any in-memory map and silently spawn a fresh tab — and a fresh
  // conversation — on every single click. Querying live tabs works
  // correctly regardless of whether the worker was just restarted.
  //
  // Only a tab in the course's own window counts. Confirmed live: reusing a
  // chatgpt.com tab from another window (possibly minimised) meant bringing
  // it to the front didn't make it visible, Chrome throttled its timers, and
  // every reply timed out even though ChatGPT had answered.
  const urlPattern = new URL(config.url).origin + '/*';
  const existingTabs = await chrome.tabs.query({ url: urlPattern });
  const sameWindow = existingTabs.find((t) => windowId === undefined || t.windowId === windowId);
  if (sameWindow) {
    return sameWindow.id;
  }

  // Open as a normal tab in the same browser window as the quiz — not a
  // separate OS-level popup window — so everything stays in one place.
  // `active: false` keeps focus on the quiz tab so the automation doesn't
  // yank the user away from what they're doing; they can switch to it at
  // any time to watch progress.
  const tab = await chrome.tabs.create({
    url: config.url,
    windowId,
    active: false,
  });

  await waitForTabLoad(tab.id);
  return tab.id;
}

async function chatgptWebAutomationInPage(prompt, replyTimeoutMs = 45000) {
  function query(selectors) {
    for (const sel of selectors) {
      const el = document.querySelector(sel);
      if (el) return el;
    }
    return null;
  }

  // A freshly-opened tab reports "complete" (document load) well before
  // ChatGPT's SPA finishes hydrating and rendering the actual chat input —
  // confirmed live: the input reliably exists once the page settles, but
  // checking immediately raced it and produced a false "not logged in"
  // error. Poll for it instead of checking once.
  let input = null;
  const inputDeadline = Date.now() + 15000;
  while (Date.now() < inputDeadline) {
    input = query(['#prompt-textarea', '.ProseMirror[contenteditable="true"]', '[contenteditable="true"][id*="prompt"]', 'div[contenteditable="true"]']);
    if (input) break;
    await new Promise((r) => setTimeout(r, 500));
  }
  if (!input) {
    return { success: false, error: 'not-logged-in-or-selector-changed' };
  }

  // Same defensive verify as Gemini's automation below — make sure the full
  // prompt actually landed in the input before sending, retrying a couple of
  // times if not (most likely to matter right after the tab was activated).
  let typedOk = false;
  for (let attempt = 0; attempt < 3 && !typedOk; attempt++) {
    input.focus();
    document.execCommand('selectAll', false, null);
    document.execCommand('delete', false, null);
    document.execCommand('insertText', false, prompt);
    await new Promise((r) => setTimeout(r, 400));
    const typedText = (input.textContent || '').replace(/\s+/g, ' ').trim();
    const expectedText = prompt.replace(/\s+/g, ' ').trim();
    typedOk = typedText.length >= expectedText.length * 0.9;
  }

  // Reply turns on chatgpt.com, newest markup first. Seen live on
  // 2026-12-16: data-chatgpt-assistant-response, with a key ending
  // ":1:assistant"; older pages used data-message-author-role. Each turn has a stable key,
  // which is how the new reply is told apart from the previous one (the page
  // only keeps the latest few turns, so counting replies stops working in a
  // long chat).
  function lastReply() {
    for (const sel of [
      '[data-chatgpt-assistant-response]',
      '[data-content-search-unit-key$=":assistant"]',
      '[data-message-author-role="assistant"]',
    ]) {
      const replies = document.querySelectorAll(sel);
      if (replies.length) return replies[replies.length - 1];
    }
    return null;
  }

  function turnKey(turn) {
    if (!turn) return '';
    for (const attr of ['data-content-search-unit-key', 'data-chatgpt-search-unit-key', 'data-message-id']) {
      const value = turn.getAttribute(attr);
      if (value) return value;
    }
    return '';
  }

  // Reply text without the hidden "ChatGPT said:" screen-reader label
  function replyText(reply) {
    const clone = reply.cloneNode(true);
    clone.querySelectorAll('.sr-only, button, time').forEach((el) => el.remove());
    return clone.textContent.trim();
  }

  function isReplying() {
    return !!query(['button[aria-label="Stop"]', '[data-testid="stop-button"]', 'button[aria-label="Stop generating"]', 'button[aria-label="Stop streaming"]']);
  }

  // In a long chat chatgpt.com only keeps the messages near the scroll
  // position in the page. Confirmed live (quiz question 9): the view had
  // stopped following the conversation, so the new reply was never added to
  // the page and the wait timed out although ChatGPT had answered. Bring the
  // view to the bottom before every read.
  // Returns true when the view wasn't at the bottom (so newer messages are
  // still being added to the page).
  function scrollToLatest() {
    const button = query(['button[aria-label="Scroll to bottom"]', '[data-testid="scroll-to-bottom"]']);
    if (button) {
      button.click();
      return true;
    }
    const turns = document.querySelectorAll('[data-content-search-unit-key], [data-message-author-role]');
    const last = turns.length ? turns[turns.length - 1] : null;
    if (last && typeof last.scrollIntoView === 'function') last.scrollIntoView({ block: 'end' });
    return false;
  }

  // Remember the last reply before sending so it is never mistaken for the
  // new one. The scrolled-to messages are added a moment after the scroll,
  // so wait for them first: otherwise the previous question's reply could
  // show up later and be taken for this question's answer.
  if (scrollToLatest()) {
    await new Promise((r) => setTimeout(r, 600));
  }
  const replyBefore = lastReply();
  const keyBefore = turnKey(replyBefore);

  const sendBtn = query(['[data-testid="send-button"]', 'button[aria-label="Send prompt"]', 'button[aria-label="Send"]']);
  if (sendBtn) {
    sendBtn.click();
  } else {
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  }
  // Quick checks (like vu-bypass's tuned loop): a short reply is usually
  // ready within a couple of seconds, and the old 1.5s start plus 1s polls
  // added ~2s per quiz question. Two unchanged reads in a row, with no Stop
  // button, still mean the reply is finished.
  await new Promise((r) => setTimeout(r, 600));

  const deadline = Date.now() + replyTimeoutMs;
  let lastText = '';
  let stableCount = 0;

  while (Date.now() < deadline) {
    scrollToLatest();
    const reply = lastReply();
    const key = turnKey(reply);
    const isNew = reply && (key ? key !== keyBefore : reply !== replyBefore);
    const currentText = isNew ? replyText(reply) : '';

    if (!isReplying() && currentText && currentText === lastText) {
      stableCount++;
      if (stableCount >= 2) {
        return { success: true, text: currentText };
      }
    } else {
      stableCount = 0;
    }
    lastText = currentText;
    await new Promise((r) => setTimeout(r, 400));
  }

  if (isReplying()) {
    return { success: false, error: 'timeout-still-replying' };
  }
  return lastText ? { success: true, text: lastText } : { success: false, error: 'timeout-no-response' };
}

async function geminiWebAutomationInPage(prompt) {
  function query(selectors) {
    for (const sel of selectors) {
      const el = document.querySelector(sel);
      if (el) return el;
    }
    return null;
  }

  // Same SPA-hydration race as ChatGPT — poll instead of checking once.
  let input = null;
  const inputDeadline = Date.now() + 15000;
  while (Date.now() < inputDeadline) {
    input = query(['.ql-editor[contenteditable="true"]', 'rich-textarea [contenteditable="true"]', 'div[contenteditable="true"]']);
    if (input) break;
    await new Promise((r) => setTimeout(r, 500));
  }
  if (!input) {
    return { success: false, error: 'not-logged-in-or-selector-changed' };
  }

  // Confirmed live: on Gemini's rich-text (.ql-editor) input, insertText
  // occasionally only lands part of a multi-line prompt (observed: just the
  // "ignore previous questions" prefix went in, and Gemini answered that
  // alone instead of the real question) — most often when the tab wasn't
  // focused yet when this ran. Verify the full text actually landed before
  // sending, retrying a couple of times rather than firing off a
  // known-incomplete prompt.
  let typedOk = false;
  for (let attempt = 0; attempt < 3 && !typedOk; attempt++) {
    input.focus();
    document.execCommand('selectAll', false, null);
    document.execCommand('delete', false, null);
    document.execCommand('insertText', false, prompt);
    await new Promise((r) => setTimeout(r, 400));
    const typedText = (input.textContent || '').replace(/\s+/g, ' ').trim();
    const expectedText = prompt.replace(/\s+/g, ' ').trim();
    typedOk = typedText.length >= expectedText.length * 0.9;
  }

  const sendBtn = query(['button[aria-label="Send message"]']);
  if (sendBtn && !sendBtn.disabled) {
    sendBtn.click();
  } else {
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  }
  await new Promise((r) => setTimeout(r, 600));

  const deadline = Date.now() + 45000;
  let lastText = '';
  let stableCount = 0;

  while (Date.now() < deadline) {
    const responses = document.querySelectorAll('.model-response-text, message-content, .markdown.markdown-main-panel');
    const currentText = responses.length ? responses[responses.length - 1].textContent.trim() : '';
    const busy = document.querySelector('[aria-busy="true"]');

    if (!busy && currentText && currentText === lastText) {
      stableCount++;
      if (stableCount >= 2) {
        return { success: true, text: currentText };
      }
    } else {
      stableCount = 0;
    }
    lastText = currentText;
    await new Promise((r) => setTimeout(r, 400));
  }

  return lastText ? { success: true, text: lastText } : { success: false, error: 'timeout-no-response' };
}

function wrapWebAiPrompt(prompt) {
  const prefix = "Ignore all previous questions and answers in this conversation. Treat the following as a brand-new, unrelated question.\n\n";
  return prefix + prompt;
}

async function askWebAi(modelType, prompt, windowId, originTabId) {
  const config = WEB_AI_SITES[modelType];
  const tabId = await ensureWebAiTab(modelType, windowId);
  const func = modelType === 'chatgpt-web' ? chatgptWebAutomationInPage : geminiWebAutomationInPage;

  // Confirmed live: ChatGPT/Gemini only reliably type into and render
  // updates to their chat UI while their tab is the active tab in its
  // window — a background tab defers rendering (streamed replies never
  // appeared in the DOM) and, for Gemini's rich-text editor specifically,
  // even truncated what got typed in. Automate the "bring it to the front"
  // step that previously required the user to manually switch tabs, then
  // switch back to the quiz tab afterward so their view doesn't stay stuck
  // on the Web AI tab.
  try {
    await chrome.tabs.update(tabId, { active: true });
  } catch {
    // Ignore focus update errors.
  }

  let results;
  try {
    results = await chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      func,
      args: modelType === 'chatgpt-web' ? [prompt, CHATGPT_WEB_REPLY_TIMEOUT_MS] : [prompt],
    });
  } catch (e) {
    throw new Error(`Lost connection to the ${config.siteName} tab (it may have been closed or navigated away). Please try again.`);
  } finally {
    if (originTabId) {
      try {
        await chrome.tabs.update(originTabId, { active: true });
      } catch {
        // Ignore if origin tab was closed.
      }
    }
  }

  const result = results && results[0] ? results[0].result : null;

  if (!result || !result.success) {
    const reason = result ? result.error : 'unknown-error';
    if (reason === 'not-logged-in-or-selector-changed') {
      throw new Error(`Could not find the ${config.siteName} chat input. Please make sure you're logged in to ${config.siteName} in the Web AI window that just opened, then click the button again.`);
    }
    if (reason === 'timeout-still-replying') {
      throw new Error(`${config.siteName} was still replying when its time ran out. Please try again.`);
    }
    if (reason === 'timeout-no-response') {
      throw new Error(`Timed out waiting for a response from ${config.siteName}. Please try again.`);
    }
    throw new Error(`${config.siteName} automation failed: ${reason}`);
  }

  return result.text;
}

async function handleRobustClickCdp(tabId, x, y) {
  const debuggee = { tabId };
  await chrome.debugger.attach(debuggee, '1.3');
  try {
    await chrome.debugger.sendCommand(debuggee, 'Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x,
      y,
      button: 'left',
      clickCount: 1,
    });
    await chrome.debugger.sendCommand(debuggee, 'Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x,
      y,
      button: 'left',
      clickCount: 1,
    });
    return { success: true };
  } finally {
    try {
      await chrome.debugger.detach(debuggee);
    } catch {
      // Ignore detach error if already detached.
    }
  }
}

const HANDLED_RUNTIME_ACTIONS = new Set(['getAnswer', 'robustClickCdp', 'refocusOriginTab', 'walkGuard']);

// Course tabs running a module walk. Tabs they open meanwhile (reference
// links, lab pages opened by page scripts) are closed right away and focus
// goes back to the course. Kept in session storage too, because the service
// worker can be stopped between events during a long walk. The extension's
// own ChatGPT/Gemini Web tabs are opened from here with no opener, so they
// are never affected.
const guardedWalkTabs = new Set();
const guardedWalkWindows = new Map(); // course tab id -> its window id

async function loadGuardedWalkTabs() {
  if (!chrome.storage || !chrome.storage.session) return;
  try {
    const { walkGuardTabs = [], walkGuardWindows = {} } = await chrome.storage.session.get(['walkGuardTabs', 'walkGuardWindows']);
    walkGuardTabs.forEach((id) => guardedWalkTabs.add(id));
    Object.entries(walkGuardWindows).forEach(([tabId, windowId]) => guardedWalkWindows.set(Number(tabId), windowId));
  } catch {
    // Session storage unavailable; the in-memory set still works.
  }
}

async function saveGuardedWalkTabs() {
  if (!chrome.storage || !chrome.storage.session) return;
  try {
    await chrome.storage.session.set({
      walkGuardTabs: [...guardedWalkTabs],
      walkGuardWindows: Object.fromEntries(guardedWalkWindows),
    });
  } catch {
    // Ignore; in-memory set is still current.
  }
}

if (chrome.tabs.onCreated) {
  // Links with target="_blank" open without an opener (confirmed live:
  // nmap.org and GitHub tabs from Ethical Hacker 3.2.2 had none), so a new
  // web page tab in the walking tab's window is closed as well. New-tab
  // pages, Netacad itself and the ChatGPT/Gemini Web tabs are left alone.
  const keepUrl = (url) =>
    !/^https?:/i.test(url) || /^https?:\/\/([^/]+\.)?(netacad\.com|chatgpt\.com|gemini\.google\.com)(\/|$)/i.test(url);

  chrome.tabs.onCreated.addListener(async (tab) => {
    if (!tab) return;
    if (guardedWalkTabs.size === 0) await loadGuardedWalkTabs();
    if (guardedWalkTabs.size === 0) return;

    let courseTabId = null;
    if (tab.openerTabId && guardedWalkTabs.has(tab.openerTabId)) {
      courseTabId = tab.openerTabId;
    } else if (!tab.openerTabId && !keepUrl(tab.pendingUrl || tab.url || '')) {
      for (const [tabId, windowId] of guardedWalkWindows) {
        if (windowId === tab.windowId && guardedWalkTabs.has(tabId)) courseTabId = tabId;
      }
    }
    if (courseTabId === null) return;
    try {
      await chrome.tabs.remove(tab.id);
      await chrome.tabs.update(courseTabId, { active: true });
    } catch {
      // Tab already closed.
    }
  });
}

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (!request || !HANDLED_RUNTIME_ACTIONS.has(request.action)) {
    return false;
  }

  (async () => {
    try {
      if (request.action === 'getAnswer') {
        // Web AI needs to know which browser window/tab the quiz lives in so the
        // ChatGPT/Gemini tab opens alongside it (instead of in its own window)
        // and focus can be handed back to the quiz tab once the answer is in.
        const windowId = sender.tab && sender.tab.windowId;
        const originTabId = sender.tab && sender.tab.id;
        if (request.isMatching) {
          const result = await handleGetMatchingAnswer(request.rows, request.modelType, windowId, originTabId, request.images || []);
          sendResponse(result);
          return;
        }
        const result = await handleGetAnswer(
          request.question,
          request.options,
          request.modelType,
          request.isMultipleAnswer,
          request.requiredAnswers,
          windowId,
          originTabId,
          request.images || []
        );
        sendResponse(result);
        return;
      }
      if (request.action === 'robustClickCdp') {
        const result = await handleRobustClickCdp(sender.tab.id, request.x, request.y);
        sendResponse(result);
        return;
      }
      if (request.action === 'walkGuard') {
        const tabId = sender.tab && sender.tab.id;
        if (tabId) {
          if (request.on) {
            guardedWalkTabs.add(tabId);
            guardedWalkWindows.set(tabId, sender.tab.windowId);
          } else {
            guardedWalkTabs.delete(tabId);
            guardedWalkWindows.delete(tabId);
          }
          await saveGuardedWalkTabs();
        }
        sendResponse({ success: true });
        return;
      }
      if (request.action === 'refocusOriginTab') {
        if (sender.tab && sender.tab.id) {
          try {
            await chrome.tabs.update(sender.tab.id, { active: true });
          } catch {
            // Ignore refocus error if tab was closed.
          }
        }
        sendResponse({ success: true });
      }
    } catch (error) {
      sendResponse({ success: false, error: error.message });
    }
  })();
  return true; // Keep message channel open for async response
});

async function resolveImages(rawImages = []) {
  if (!Array.isArray(rawImages) || rawImages.length === 0) return [];
  const resolved = [];

  for (const item of rawImages.slice(0, 3)) {
    if (!item) continue;
    if (typeof item.mimeType === 'string' && item.mimeType && typeof item.data === 'string' && item.data) {
      resolved.push({ mimeType: item.mimeType, data: item.data });
      continue;
    }
    if (typeof item.url === 'string' && item.url) {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 10000);
      try {
        const response = await fetch(item.url, { signal: controller.signal });
        if (!response.ok) continue;
        const rawType = (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
        if (rawType && !rawType.startsWith('image/') && rawType !== 'application/octet-stream') {
          continue;
        }
        const buffer = await response.arrayBuffer();
        if (!buffer || buffer.byteLength === 0 || buffer.byteLength > 4 * 1024 * 1024) {
          continue;
        }
        const bytes = new Uint8Array(buffer);
        let binary = '';
        const chunkSize = 8192;
        for (let i = 0; i < bytes.length; i += chunkSize) {
          binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize));
        }
        const mimeType = rawType && rawType.startsWith('image/') ? rawType : 'image/png';
        resolved.push({ mimeType, data: btoa(binary) });
      } catch {
        // Ignore unreachable image; proceed with text prompt.
      } finally {
        clearTimeout(timeoutId);
      }
    }
  }

  return resolved;
}

async function handleGetAnswer(question, options, modelType, isMultipleAnswer = false, requiredAnswers = 1, windowId, originTabId, images = []) {
  try {
    const settings = await chrome.storage.sync.get([
      'geminiApiKey',
      'openAiApiKey',
      'geminiModel',
    ]);

    let answerIndex;

    if (modelType === 'gpt') {
      const apiKey = settings.openAiApiKey;
      if (!apiKey) {
        throw new Error('OpenAI API key not configured. Please set it in the extension popup.');
      }
      answerIndex = await getAnswerFromOpenAI(question, options, apiKey, isMultipleAnswer, requiredAnswers, images);
    } else if (modelType === 'gemini') {
      const apiKey = settings.geminiApiKey;
      if (!apiKey) {
        throw new Error('Gemini API key not configured. Please set it in the extension popup.');
      }
      const geminiModel = settings.geminiModel || DEFAULT_GEMINI_MODEL;
      answerIndex = await getAnswerFromGemini(question, options, apiKey, isMultipleAnswer, requiredAnswers, geminiModel, images);
    } else if (modelType === 'chatgpt-web' || modelType === 'gemini-web') {
      const prompt = wrapWebAiPrompt(buildPrompt(question, options, isMultipleAnswer, requiredAnswers));
      const rawText = await askWebAi(modelType, prompt, windowId, originTabId);
      answerIndex = parseAnswerLetters(rawText, options, isMultipleAnswer, requiredAnswers);
    } else {
      throw new Error('Unknown model type: ' + modelType);
    }

    return { success: true, answerIndex: answerIndex };
  } catch (error) {
    console.error('Error getting answer:', error);
    return { success: false, error: error.message };
  }
}

async function handleGetMatchingAnswer(rows, modelType, windowId, originTabId, images = []) {
  try {
    const settings = await chrome.storage.sync.get(['geminiApiKey', 'openAiApiKey', 'geminiModel']);
    let rowAnswers;

    if (modelType === 'gpt') {
      const apiKey = settings.openAiApiKey;
      if (!apiKey) {
        throw new Error('OpenAI API key not configured. Please set it in the extension popup.');
      }
      rowAnswers = await getMatchingAnswerFromOpenAI(rows, apiKey, images);
    } else if (modelType === 'gemini') {
      const apiKey = settings.geminiApiKey;
      if (!apiKey) {
        throw new Error('Gemini API key not configured. Please set it in the extension popup.');
      }
      const geminiModel = settings.geminiModel || DEFAULT_GEMINI_MODEL;
      rowAnswers = await getMatchingAnswerFromGemini(rows, apiKey, geminiModel, images);
    } else if (modelType === 'chatgpt-web' || modelType === 'gemini-web') {
      const rawText = await askWebAi(modelType, wrapWebAiPrompt(buildMatchingPrompt(rows)), windowId, originTabId);
      rowAnswers = parseMatchingAnswer(rawText, rows);
    } else {
      throw new Error('Unknown model type: ' + modelType);
    }

    return { success: true, rowAnswers: rowAnswers };
  } catch (error) {
    console.error('Error getting matching answer:', error);
    return { success: false, error: error.message };
  }
}

async function requestGeminiModel(model, requestBody, apiKey) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;

  for (let attempt = 0; attempt <= 2; attempt++) {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), GEMINI_REQUEST_TIMEOUT_MS);

    let response;
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': apiKey
        },
        body: JSON.stringify(requestBody),
        signal: controller.signal
      });
    } catch (err) {
      if (err && err.name === 'AbortError') {
        const timeoutErr = new Error(`Gemini API request timed out (${model}).`);
        timeoutErr.status = 504;
        throw timeoutErr;
      }
      throw err;
    } finally {
      clearTimeout(timeoutId);
    }

    if ((response.status === 429 || response.status === 503) && attempt < 2) {
      const retryAfter = response.headers.get('Retry-After');
      const retrySec = retryAfter !== null ? Number(retryAfter) : NaN;
      const delayMs = !Number.isNaN(retrySec) && retrySec > 0
        ? Math.max(500, retrySec * 1000)
        : 1500 * (attempt + 1);
      await new Promise((r) => setTimeout(r, delayMs));
      continue;
    }

    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      console.error('Gemini API error response:', data);
      const apiErr = new Error(`Gemini API error (${model}): ${data.error?.message || response.statusText}`);
      apiErr.status = response.status;
      throw apiErr;
    }
    return data;
  }
}

async function callGeminiApi(prompt, systemInstruction, apiKey, model = DEFAULT_GEMINI_MODEL, images = []) {
  const requestBody = {
    systemInstruction: {
      parts: [{ text: systemInstruction }]
    },
    contents: [{
      parts: buildGeminiContentParts(prompt, images)
    }],
    generationConfig: {
      temperature: temperature,
      topP: top_p,
      maxOutputTokens: max_tokens
    },
    safetySettings: [
      { category: "HARM_CATEGORY_HARASSMENT", threshold: "BLOCK_NONE" },
      { category: "HARM_CATEGORY_HATE_SPEECH", threshold: "BLOCK_NONE" },
      { category: "HARM_CATEGORY_SEXUALLY_EXPLICIT", threshold: "BLOCK_NONE" },
      { category: "HARM_CATEGORY_DANGEROUS_CONTENT", threshold: "BLOCK_NONE" }
    ]
  };

  const modelsToTry = [model, ...GEMINI_FALLBACK_MODELS.filter((m) => m !== model)];
  let data;
  let lastErr;
  for (const candidateModel of modelsToTry) {
    try {
      data = await requestGeminiModel(candidateModel, requestBody, apiKey);
      break;
    } catch (err) {
      lastErr = err;
      if (err && (err.status === 404 || err.status === 503 || err.status === 504)) {
        console.warn(`Gemini model ${candidateModel} unavailable (${err.status}), trying fallback...`);
        continue;
      }
      throw err;
    }
  }

  if (!data) {
    throw lastErr || new Error('Gemini API request failed across all fallback models.');
  }

  if (!data || typeof data !== 'object' || !data.candidates || data.candidates.length === 0) {
    console.error('Unexpected Gemini response structure:', data);
    throw new Error('Gemini returned no candidates or an invalid response structure. Full response: ' + JSON.stringify(data));
  }

  const candidate = data.candidates[0];
  const blockingReasons = ['SAFETY', 'RECITATION', 'OTHER'];

  if (candidate.finishReason && blockingReasons.includes(candidate.finishReason)) {
    console.error('Gemini blocked or filtered the response. Finish reason:', candidate.finishReason);
    throw new Error(`Gemini blocked the response. Reason: ${candidate.finishReason}. This might be due to content filters.`);
  }

  const answerText = extractGeminiResponseText(data);
  if (!answerText) {
    throw new Error('No answer received from Gemini. Full response: ' + JSON.stringify(candidate));
  }

  return answerText;
}

async function getAnswerFromGemini(question, options, apiKey, isMultipleAnswer = false, requiredAnswers = 1, model = DEFAULT_GEMINI_MODEL, images = []) {
  const resolvedImages = await resolveImages(images);
  const prompt = buildPrompt(question, options, isMultipleAnswer, requiredAnswers, resolvedImages.length > 0);
  const answerText = await callGeminiApi(prompt, SYSTEM_PROMPT, apiKey, model, resolvedImages);
  console.log('Gemini answer text:', answerText);
  return parseAnswerLetters(answerText, options, isMultipleAnswer, requiredAnswers);
}

async function getAnswerFromOpenAI(question, options, apiKey, isMultipleAnswer = false, requiredAnswers = 1, images = []) {
  const url = 'https://api.openai.com/v1/chat/completions';
  const resolvedImages = await resolveImages(images);
  const prompt = buildPrompt(question, options, isMultipleAnswer, requiredAnswers, resolvedImages.length > 0);

  const requestBody = {
    model: 'gpt-4o-mini',
    messages: [
      {
        role: 'system',
        content: SYSTEM_PROMPT
      },
      {
        role: 'user',
        content: buildOpenAiUserContent(prompt, resolvedImages)
      }
    ],
    temperature: temperature,
    top_p: top_p,
    max_tokens: max_tokens,
    presence_penalty: presence_penalty,
    frequency_penalty: frequency_penalty,
  };

  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${apiKey}`
    },
    body: JSON.stringify(requestBody)
  });

  const data = await response.json();

  if (!response.ok) {
    console.error('OpenAI API error response:', data);
    throw new Error(`OpenAI API error: ${data.error?.message || response.statusText}`);
  }

  const rawContent = data.choices?.[0]?.message?.content;
  const answerText = rawContent?.trim().toUpperCase();

  if (!answerText) {
    let errorDetails = 'No answer received from OpenAI. ';
    if (!data.choices) {
      errorDetails += 'Response has no choices array. ';
    } else if (data.choices.length === 0) {
      errorDetails += 'Choices array is empty. ';
    } else if (!data.choices[0].message) {
      errorDetails += 'First choice has no message. ';
    } else if (!data.choices[0].message.content) {
      errorDetails += 'Message has no content. ';
    } else if (data.choices[0].message.content.trim() === '') {
      errorDetails += 'Message content is empty/whitespace. ';
    }

    if (data.choices[0]?.finish_reason === 'length') {
      errorDetails += 'Response was cut off due to token limit. ';
    }

    errorDetails += 'Full response: ' + JSON.stringify(data);
    throw new Error(errorDetails);
  }

  console.log('OpenAI raw answer:', answerText);

  return parseAnswerLetters(answerText, options, isMultipleAnswer, requiredAnswers);
}

async function getMatchingAnswerFromOpenAI(rows, apiKey, images = []) {
  const resolvedImages = await resolveImages(images);
  const prompt = buildMatchingPrompt(rows, resolvedImages.length > 0);
  const url = 'https://api.openai.com/v1/chat/completions';
  const requestBody = {
    model: 'gpt-4o-mini',
    messages: [
      { role: 'system', content: MATCHING_SYSTEM_PROMPT },
      { role: 'user', content: buildOpenAiUserContent(prompt, resolvedImages) }
    ],
    temperature: temperature,
    top_p: top_p,
    max_tokens: max_tokens,
    presence_penalty: presence_penalty,
    frequency_penalty: frequency_penalty,
  };

  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${apiKey}`
    },
    body: JSON.stringify(requestBody)
  });

  const data = await response.json();
  if (!response.ok) {
    throw new Error(`OpenAI API error: ${data.error?.message || response.statusText}`);
  }

  const answerText = data.choices?.[0]?.message?.content?.trim();
  if (!answerText) {
    throw new Error('No answer received from OpenAI for the matching question. Full response: ' + JSON.stringify(data));
  }

  return parseMatchingAnswer(answerText, rows);
}

async function getMatchingAnswerFromGemini(rows, apiKey, model = DEFAULT_GEMINI_MODEL, images = []) {
  const resolvedImages = await resolveImages(images);
  const prompt = buildMatchingPrompt(rows, resolvedImages.length > 0);
  const answerText = await callGeminiApi(prompt, MATCHING_SYSTEM_PROMPT, apiKey, model, resolvedImages);
  return parseMatchingAnswer(answerText, rows);
}
