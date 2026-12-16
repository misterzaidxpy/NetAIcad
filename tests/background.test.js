const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function loadBackgroundContext({ fetchImpl, storageSyncData = {} } = {}) {
  const listeners = [];
  const createdListeners = [];
  const removedTabs = [];
  const sharedCode = fs.readFileSync(path.join(__dirname, '..', 'shared.js'), 'utf8');
  const bgCode = fs.readFileSync(path.join(__dirname, '..', 'background.js'), 'utf8');

  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    setTimeout,
    clearTimeout,
    AbortController,
    URL,
    btoa: (str) => Buffer.from(str, 'binary').toString('base64'),
    fetch: fetchImpl || (async () => { throw new Error('Unexpected fetch call'); }),
    chrome: {
      runtime: {
        onMessage: {
          addListener(fn) {
            listeners.push(fn);
          },
        },
      },
      storage: {
        sync: {
          async get() {
            return { ...storageSyncData };
          },
        },
      },
      tabs: {
        async query() { return []; },
        async create() { return { id: 1 }; },
        async get(id) { return { id, status: 'complete' }; },
        async update() {},
        onUpdated: { addListener() {}, removeListener() {} },
        onCreated: { addListener(fn) { createdListeners.push(fn); } },
        async remove(id) { removedTabs.push(id); },
      },
      scripting: {
        async executeScript() { return [{ result: { success: true, text: 'A' } }]; },
      },
      debugger: {
        async attach() {},
        async detach() {},
        async sendCommand() {},
      },
    },
  };
  sandbox.self = sandbox;
  sandbox.importScripts = () => {
    vm.runInContext(sharedCode, sandbox);
  };

  vm.createContext(sandbox);
  vm.runInContext(bgCode, sandbox);
  return { sandbox, listeners, createdListeners, removedTabs };
}

test('callGeminiApi falls back on 404 from gemini-3.5-flash-lite to gemini-2.5-flash', async () => {
  const calledModels = [];
  const { sandbox } = loadBackgroundContext({
    fetchImpl: async (url) => {
      const match = url.match(/models\/([^:]+):generateContent/);
      const model = match ? decodeURIComponent(match[1]) : 'unknown';
      calledModels.push(model);

      if (model === 'gemini-2.5-flash') {
        return {
          ok: true,
          status: 200,
          headers: new Map(),
          async json() {
            return { candidates: [{ content: { parts: [{ text: 'B' }] }, finishReason: 'STOP' }] };
          },
        };
      }

      return {
        ok: false,
        status: 404,
        statusText: 'Not Found',
        headers: new Map(),
        async json() {
          return { error: { message: `models/${model} is not found` } };
        },
      };
    },
  });

  const answer = await sandbox.callGeminiApi('Question?', 'System', 'test-key', 'gemini-3.5-flash-lite');
  assert.equal(answer, 'B');
  assert.deepEqual(calledModels, ['gemini-3.5-flash-lite', 'gemini-3.8-flash', 'gemini-2.5-flash']);
});

test('onMessage listener returns false for unhandled messages and true only for handled actions', () => {
  const { listeners } = loadBackgroundContext();
  assert.equal(listeners.length, 1);
  const listener = listeners[0];

  assert.equal(listener(null, {}, () => {}), false);
  assert.equal(listener({}, {}, () => {}), false);
  assert.equal(listener({ action: 'somethingElse' }, {}, () => {}), false);

  assert.equal(listener({ action: 'refocusOriginTab' }, { tab: { id: 1 } }, () => {}), true);
  assert.equal(listener({ action: 'robustClickCdp', x: 10, y: 20 }, { tab: { id: 1 } }, () => {}), true);
  assert.equal(
    listener({ action: 'getAnswer', question: 'Q', options: ['A', 'B'], modelType: 'gemini' }, { tab: { id: 1, windowId: 1 } }, () => {}),
    true
  );
});

// Minimal stand-in for the current chatgpt.com page. Reply turns carry only
// data-content-search-unit-key (no data-message-author-role), start with a
// hidden "ChatGPT said:" label, and the Stop button is aria-label="Stop".
function fakeChatGptPage({ oldReplyText = 'A', newReplyText = 'B', streamingPolls = 2, neverFinishes = false, markup = 'searchKey', virtualized = false } = {}) {
  // virtualized: like chatgpt.com in a long chat that isn't scrolled to the
  // bottom (seen live 2026-12-16): the newest turns are only put in the page
  // once the "Scroll to bottom" button is pressed.
  let atBottom = !virtualized;
  const scrollButton = { click() { atBottom = true; } };
  // markup 'searchKey': reply turns keyed "...:assistant" (seen 2026-12-07).
  // markup 'current': chatgpt.com as seen live on 2026-12-16: reply turns carry
  // data-chatgpt-assistant-response and a key ending ":1:assistant", the input is a
  // ProseMirror box with no #prompt-textarea id.
  const replyKey = (n) => (markup === 'current' ? `conv${n}:1:assistant` : `conv:${n}:assistant`);
  let clock = 0;
  let sent = false;
  let pollsSinceSend = 0;

  function makeTurn(key, text) {
    return {
      key,
      parts: [{ srOnly: true, text: 'ChatGPT said:' }, { srOnly: false, text }],
      getAttribute(attr) { return attr === 'data-content-search-unit-key' ? this.key : null; },
      get textContent() { return this.parts.map((p) => p.text).join(''); },
      cloneNode() {
        const clone = makeTurn(this.key, '');
        clone.parts = this.parts.map((p) => ({ ...p }));
        return clone;
      },
      querySelectorAll(selector) {
        if (selector !== '.sr-only, button, time') return [];
        return this.parts.filter((p) => p.srOnly).map((p) => ({ remove: () => { this.parts = this.parts.filter((q) => q !== p); } }));
      },
    };
  }

  const turns = [makeTurn(replyKey(1), oldReplyText)];
  const input = { textContent: '', focus() {}, dispatchEvent() {} };
  const sendButton = { click() { sent = true; } };
  const stopButton = {};

  const streaming = () => sent && (neverFinishes || pollsSinceSend <= streamingPolls);

  const document = {
    querySelector(selector) {
      if (selector === '#prompt-textarea') return markup === 'current' ? null : input;
      if (selector === '.ProseMirror[contenteditable="true"]' && markup === 'current') return input;
      if (selector === '[data-testid="send-button"]') return sendButton;
      if (selector === 'button[aria-label="Stop"]') return streaming() ? stopButton : null;
      if (selector === 'button[aria-label="Scroll to bottom"]') return atBottom ? null : scrollButton;
      return null;
    },
    querySelectorAll(selector) {
      const shown = atBottom ? turns : turns.slice(0, 1);
      if (markup === 'current' && selector === '[data-chatgpt-assistant-response]') return shown;
      if (markup !== 'current' && selector === '[data-content-search-unit-key$=":assistant"]') return shown;
      return [];
    },
    execCommand(command, _ui, value) {
      if (command === 'delete') input.textContent = '';
      if (command === 'insertText') input.textContent = value;
    },
  };

  function fakeSetTimeout(fn, ms) {
    clock += ms;
    if (sent) {
      pollsSinceSend++;
      if (pollsSinceSend === 1) turns.push(makeTurn(replyKey(2), ''));
      const newTurn = turns[1];
      if (newTurn) newTurn.parts[1].text = streaming() ? newReplyText.slice(0, 1) + '...' : newReplyText;
    }
    Promise.resolve().then(fn);
    return 0;
  }

  return { document, setTimeout: fakeSetTimeout, Date: { now: () => clock }, KeyboardEvent: class {} };
}

function runChatGptInPage(page) {
  const { sandbox } = loadBackgroundContext();
  Object.assign(sandbox, page);
  return sandbox.chatgptWebAutomationInPage('Q: test\nA. one\nB. two', 90000);
}

test('chatgptWebAutomationInPage reads the new reply on the current ChatGPT page', async () => {
  const result = await runChatGptInPage(fakeChatGptPage({ oldReplyText: 'A', newReplyText: 'B' }));
  assert.deepEqual({ ...result }, { success: true, text: 'B' });
});

test('chatgptWebAutomationInPage does not return the previous reply when the new one matches it', async () => {
  const result = await runChatGptInPage(fakeChatGptPage({ oldReplyText: 'B', newReplyText: 'B', streamingPolls: 3 }));
  assert.deepEqual({ ...result }, { success: true, text: 'B' });
});

test('chatgptWebAutomationInPage reports still-replying when ChatGPT never finishes in 90s', async () => {
  const result = await runChatGptInPage(fakeChatGptPage({ neverFinishes: true }));
  assert.deepEqual({ ...result }, { success: false, error: 'timeout-still-replying' });
});

test('during a module walk, tabs opened by the course tab are closed; other tabs are left alone', async () => {
  const { listeners, createdListeners, removedTabs } = loadBackgroundContext();
  const onMessage = listeners[0];
  const send = (msg, tabId) => new Promise((resolve) => onMessage(msg, { tab: { id: tabId } }, resolve));

  await send({ action: 'walkGuard', on: true }, 7);
  assert.equal(createdListeners.length, 1);
  await createdListeners[0]({ id: 9, openerTabId: 7 });
  await createdListeners[0]({ id: 10, openerTabId: 3 });
  await createdListeners[0]({ id: 11 }); // e.g. the ChatGPT Web tab the extension itself opens
  assert.deepEqual(removedTabs, [9]);

  await send({ action: 'walkGuard', on: false }, 7);
  await createdListeners[0]({ id: 12, openerTabId: 7 });
  assert.deepEqual(removedTabs, [9]);
});

test('during a module walk, link tabs opened without an opener in the same window are closed too', async () => {
  const { listeners, createdListeners, removedTabs } = loadBackgroundContext();
  const send = (msg, tab) => new Promise((resolve) => listeners[0](msg, { tab }, resolve));

  await send({ action: 'walkGuard', on: true }, { id: 7, windowId: 1 });
  await createdListeners[0]({ id: 20, windowId: 1, pendingUrl: 'https://nmap.org/book/man-host-discovery.html' });
  await createdListeners[0]({ id: 21, windowId: 1, pendingUrl: 'chrome://newtab/' });
  await createdListeners[0]({ id: 22, windowId: 1, pendingUrl: 'https://chatgpt.com/' });
  await createdListeners[0]({ id: 23, windowId: 2, pendingUrl: 'https://github.com/' });
  await createdListeners[0]({ id: 24, windowId: 1, pendingUrl: 'https://www.netacad.com/dashboard' });
  assert.deepEqual(removedTabs, [20]);
});

test('chatgptWebAutomationInPage reads replies on the current chatgpt.com markup (assistant-response marker, ProseMirror input)', async () => {
  const result = await runChatGptInPage(fakeChatGptPage({ oldReplyText: 'A', newReplyText: 'A,C', markup: 'current' }));
  assert.deepEqual({ ...result }, { success: true, text: 'A,C' });
});

test('ensureWebAiTab uses a ChatGPT tab in the course window, not one in another (possibly minimised) window', async () => {
  const { sandbox } = loadBackgroundContext();
  const created = [];
  sandbox.chrome.tabs.query = async () => [
    { id: 50, windowId: 9, url: 'https://chatgpt.com/c/old' },
    { id: 51, windowId: 1, url: 'https://chatgpt.com/' },
  ];
  sandbox.chrome.tabs.create = async (opts) => { created.push(opts); return { id: 60 }; };
  assert.equal(await sandbox.ensureWebAiTab('chatgpt-web', 1), 51);
  assert.equal(created.length, 0);

  sandbox.chrome.tabs.query = async () => [{ id: 50, windowId: 9, url: 'https://chatgpt.com/c/old' }];
  assert.equal(await sandbox.ensureWebAiTab('chatgpt-web', 1), 60);
  assert.equal(created[0].windowId, 1);
});

test('chatgptWebAutomationInPage scrolls a long chat to the bottom so the newest reply is in the page', async () => {
  const result = await runChatGptInPage(fakeChatGptPage({ oldReplyText: 'D', newReplyText: 'C', markup: 'current', virtualized: true }));
  assert.deepEqual({ ...result }, { success: true, text: 'C' });
});

test('chatgptWebAutomationInPage picks up a quick reply within 3 seconds', async () => {
  const page = fakeChatGptPage({ oldReplyText: 'A', newReplyText: 'C', markup: 'current', streamingPolls: 1 });
  const result = await runChatGptInPage(page);
  assert.deepEqual({ ...result }, { success: true, text: 'C' });
  // The fake clock advances by every pause the routine takes (typing check,
  // send, polls): it used to take 1.5s before the first check and 1s per poll.
  assert.ok(page.Date.now() < 3000, `took ${page.Date.now()}ms of waiting`);
});
