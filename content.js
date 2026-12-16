// Content script for Netacad Quiz Helper
console.log('Netacad Quiz Helper: Content script loaded in quiz iframe');
console.log('Current URL:', window.location.href);

// Function to search for elements in Shadow DOM
function findInShadowDOM(selector, root = document) {
  // Include root itself if it matches (needed when root is a custom element
  // whose entire content lives in its own shadow root, e.g. a
  // matching-dropdown-view row passed in directly by the module walker).
  let elements = [];
  if (root.matches && root.matches(selector)) elements.push(root);

  // Then find in the regular DOM under root
  elements = elements.concat(Array.from(root.querySelectorAll(selector)));

  // If root itself has a shadow root, search inside it too
  if (root.shadowRoot) elements = elements.concat(findInShadowDOM(selector, root.shadowRoot));

  // Then search in all shadow roots of root's descendants
  const allElements = root.querySelectorAll('*');
  allElements.forEach(el => {
    if (el.shadowRoot) {
      elements = elements.concat(findInShadowDOM(selector, el.shadowRoot));
    }
  });

  return elements;
}

// Function to get text content from Shadow DOM element
function getTextFromShadowElement(element) {
  if (!element) return '';

  // Try regular textContent first
  if (element.textContent && element.textContent.trim()) {
    return element.textContent.trim();
  }

  // If element has shadow root, search inside it
  if (element.shadowRoot) {
    return element.shadowRoot.textContent?.trim() || '';
  }

  return '';
}

// Helper function to wait for an element to appear in shadow DOM
async function waitForElement(parentElement, selector, maxAttempts = 20) {
  for (let i = 0; i < maxAttempts; i++) {
    const element = parentElement.querySelector(selector);
    if (element) {
      return element;
    }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  return null;
}

// Helper function to wait for shadow root content to load
async function waitForShadowContent(element, maxAttempts = 20) {
  if (!element || !element.shadowRoot) return null;

  for (let i = 0; i < maxAttempts; i++) {
    if (element.shadowRoot.children.length > 0) {
      return element.shadowRoot;
    }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  return element.shadowRoot;
}

// Recursive function to find an element in shadow DOM tree
function findElementInShadowDOM(root, selector) {
  // Try to find in current level
  let element = root.querySelector(selector);
  if (element) return element;

  // Search in all shadow roots
  const allElements = root.querySelectorAll('*');
  for (let el of allElements) {
    if (el.shadowRoot) {
      element = findElementInShadowDOM(el.shadowRoot, selector);
      if (element) return element;
    }
  }

  return null;
}

// Returns the element's center point in top-page viewport coordinates.
// Assumes at most one level of iframe nesting (confirmed on the live course:
// the course-content iframe is not itself further nested).
//
// Derives the frame from the ELEMENT's own document/window rather than the
// calling script's `window`, since `window.frameElement` only reflects the
// frame of the currently-executing script instance. The module walker's top-
// frame script instance reaches into the content iframe's document directly
// (see checkForCourseContent), so `window.frameElement` there is always null
// even when `element` lives inside that iframe.
function getAbsolutePageRect(element) {
  const rect = element.getBoundingClientRect();
  const elementWindow = element.ownerDocument && element.ownerDocument.defaultView;
  const frame = elementWindow ? elementWindow.frameElement : null; // null if element's own document is the top document
  const frameRect = frame ? frame.getBoundingClientRect() : { left: 0, top: 0 };
  return {
    x: frameRect.left + rect.left + rect.width / 2,
    y: frameRect.top + rect.top + rect.height / 2,
  };
}

// Polls `predicate` every `intervalMs` until it returns truthy or `timeoutMs`
// elapses. Returns true if the predicate became truthy, false on timeout.
// This is the ONE shared polling helper — used wherever a fixed timeout was
// previously load-bearing (SPA navigation settling, async completion-status
// tracking, iframe/heading readiness).
//
// Stop is instant: every wait goes through delay(), which resolves the
// moment Stop is pressed, and waitFor gives up (returns false) as soon as a
// stop is requested, so no caller sits out a timer after the user clicked
// Stop. Callers already treat false as "didn't happen" and then hit their
// own stop check.
async function waitFor(predicate, timeoutMs, intervalMs = 200) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (isStopRequested()) return false;
    if (predicate()) return true;
    await delay(intervalMs);
  }
  return !isStopRequested() && predicate();
}

// True while the user has asked the module walker or the quiz auto-solver to
// stop and that run is still unwinding. Each run clears its own flag when it
// finishes, so a later run starts clean.
function isStopRequested() {
  return moduleWalkState.stopRequested || quizAutoSolveState.stopRequested;
}

const stopWaiters = new Set();

// Wakes every pending delay() at once when Stop is pressed.
function notifyStop() {
  const waiters = [...stopWaiters];
  stopWaiters.clear();
  waiters.forEach((wake) => wake());
}

// setTimeout-based pause that ends early when Stop is pressed.
function delay(ms) {
  return new Promise((resolve) => {
    if (isStopRequested()) {
      resolve();
      return;
    }
    let timer = null;
    const wake = () => {
      clearTimeout(timer);
      stopWaiters.delete(wake);
      resolve();
    };
    timer = setTimeout(wake, ms);
    stopWaiters.add(wake);
  });
}

// Awaits `promise` unless Stop is pressed first; then resolves to
// { stopped: true } right away and the late result is ignored (an AI request
// already sent can't be called back, but its answer is never applied).
function untilStopped(promise) {
  if (isStopRequested()) return Promise.resolve({ stopped: true });
  let wake = null;
  const stopped = new Promise((resolve) => {
    wake = () => resolve({ stopped: true });
    stopWaiters.add(wake);
  });
  return Promise.race([promise, stopped]).finally(() => stopWaiters.delete(wake));
}

// Clicks `element`. Netacad's Angular-based custom widgets (confirmed on the
// quiz's radio buttons) ignore synthetic JS `.click()` events, so if `verify`
// doesn't report success after a plain click, this falls back to a
// chrome.debugger-dispatched trusted click via the background script.
// With { trustedFirst: true } (quiz options), the trusted click goes first:
// a plain click never registers there, and trying it first cost a 0.5s wait
// on every option. A plain click is still tried if the trusted one fails.
async function robustClick(element, verify, { trustedFirst = false } = {}) {
  if (!element || isStopRequested()) return false;

  if (element.scrollIntoView) {
    element.scrollIntoView({ block: 'center' });
    // scrollIntoView here is instant (no `behavior`, and the target is
    // usually already on/near screen), so it only needs a single paint to
    // settle before clicking — not a fixed guess.
    await new Promise((r) => requestAnimationFrame(r));
  }

  if (trustedFirst && verify) {
    try {
      const { x, y } = getAbsolutePageRect(element);
      const cdpResult = await chrome.runtime.sendMessage({ action: 'robustClickCdp', x, y });
      if (cdpResult && cdpResult.success && (await waitFor(verify, 500, 30))) return true;
    } catch (error) {
      console.error('❌ robustClickCdp message failed:', error);
    }
    if (isStopRequested()) return false;
    element.click();
    return waitFor(verify, 500, 30);
  }

  element.click();

  // Give Angular's own event handling a moment to react, but don't wait
  // longer than necessary — poll `verify` instead of sleeping the full
  // budget every time, so a click that registers immediately (the common
  // case) doesn't sit idle.
  if (!verify || (await waitFor(verify, 500, 30))) {
    return true;
  }

  if (isStopRequested()) return false;
  console.log('⚠️ Plain click did not register, retrying via chrome.debugger:', element);
  const { x, y } = getAbsolutePageRect(element);
  let cdpResult;
  try {
    cdpResult = await chrome.runtime.sendMessage({ action: 'robustClickCdp', x, y });
  } catch (error) {
    console.error('❌ robustClickCdp message failed:', error);
    return false;
  }

  if (!cdpResult || !cdpResult.success) {
    console.error('❌ chrome.debugger click fallback failed:', cdpResult && cdpResult.error);
    return false;
  }

  return !verify || (await waitFor(verify, 500, 30));
}

function isElementVisible(el, doc = document) {
  if (!el) return false;
  const view = (doc && doc.defaultView) || (typeof window !== 'undefined' ? window : null);
  if (!view || typeof view.getComputedStyle !== 'function') return true;
  const style = view.getComputedStyle(el);
  return !style || (style.display !== 'none' && style.visibility !== 'hidden' && style.opacity !== '0');
}

// True when `el` overlaps the visible part of its document's window. Netacad
// quizzes are a sideways carousel that keeps every screen mounted and
// "visible" by CSS: confirmed live (Ethical Hacker 3.5.3), the final submit
// screen sits ~28000px off to the right while question 1 is shown. Without
// a window, assume visible (CSS visibility is still checked separately).
function isWithinViewport(el, doc) {
  const view = doc && doc.defaultView;
  if (!view || !view.innerWidth || typeof el.getBoundingClientRect !== 'function') return true;
  const r = el.getBoundingClientRect();
  const right = r.right !== undefined ? r.right : r.left + r.width;
  const bottom = r.bottom !== undefined ? r.bottom : r.top + r.height;
  return r.width > 0 && r.height > 0 && right > 0 && r.left < view.innerWidth && bottom > 0 && r.top < (view.innerHeight || Infinity);
}

function isOnQuizSubmissionScreen(targetDoc = document) {
  if (!targetDoc || !targetDoc.body) return false;
  const shown = (el) => isElementVisible(el, targetDoc) && isWithinViewport(el, targetDoc);

  // A visible "N of M Questions" counter means a question is on screen, so
  // this is not the submit screen, whatever else is mounted off-screen.
  const counters = findInShadowDOM('.question-label', targetDoc);
  if (counters.some((el) => shown(el) && /\d/.test(el.textContent || ''))) {
    return false;
  }

  const submitContainers = findInShadowDOM(
    'finalscreen-view, .assessment-submit, assessment-submit-view, .submit-page, [class*="submit-page"]',
    targetDoc
  );
  if (submitContainers.some(shown)) {
    return true;
  }

  const textCandidates = findInShadowDOM('h1, h2, h3, h4, p, label, span, div, button', targetDoc);
  for (const el of textCandidates) {
    if (el.children && el.children.length > 3) continue;
    const text = (el.textContent || '').trim();
    if (!text || text.length > 250) continue;
    if (isQuizSubmissionScreenText(text) && shown(el)) {
      return true;
    }
  }

  const strips = findInShadowDOM('assessment-block-strip-view', targetDoc);
  for (const strip of strips) {
    const activeSubmitStripBtn = findInShadowDOM('button', strip).find((b) => {
      const text = (b.textContent || '').trim();
      const isSubmitPageBtn = /enviar\s+p[áa]gina|submit\s+page/i.test(text);
      const isActive =
        b.classList.contains('is-active') ||
        b.classList.contains('is-selected') ||
        b.classList.contains('active');
      return isSubmitPageBtn && isActive;
    });
    if (activeSubmitStripBtn && isQuizSubmissionScreenText(shadowAwareText(targetDoc.body))) {
      return true;
    }
  }

  return false;
}

function findQuestionImageScope(questionElement) {
  if (!questionElement || !questionElement.closest) return questionElement || document;
  return questionElement.closest('.abs__slide, .block__container, .block, block-view') || questionElement;
}

async function captureImageElement(img) {
  const rawSrc = (img.currentSrc || img.src || (img.getAttribute && img.getAttribute('src')) || '').trim();
  if (!rawSrc) return null;

  if (rawSrc.startsWith('data:image/')) {
    const match = rawSrc.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/i);
    if (match) {
      return { mimeType: match[1], data: match[2] };
    }
  }

  try {
    if (img.naturalWidth > 0 && img.naturalHeight > 0 && typeof document !== 'undefined' && document.createElement) {
      const canvas = document.createElement('canvas');
      if (canvas && typeof canvas.getContext === 'function') {
        const scale = Math.min(1, 1280 / Math.max(img.naturalWidth, img.naturalHeight));
        canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
        canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
        const ctx = canvas.getContext('2d');
        if (ctx) {
          ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
          const dataUrl = canvas.toDataURL('image/jpeg', 0.85);
          const commaIdx = dataUrl.indexOf(',');
          if (commaIdx !== -1) {
            return { mimeType: 'image/jpeg', data: dataUrl.slice(commaIdx + 1) };
          }
        }
      }
    }
  } catch {
    // Canvas tainted or unavailable — fall back to URL fetch in background.js.
  }

  try {
    const baseHref = (typeof window !== 'undefined' && window.location && window.location.href) || 'https://www.netacad.com/';
    const resolvedUrl = new URL(rawSrc, baseHref).href;
    return { url: resolvedUrl };
  } catch {
    return null;
  }
}

async function extractImagesFromContainer(scopeElement) {
  if (!scopeElement) return [];
  const imgs = findInShadowDOM('img', scopeElement);
  const seenSrcs = new Set();
  const captured = [];
  const doc = scopeElement.ownerDocument || document;

  for (const img of imgs) {
    if (captured.length >= 3) break;
    const rawSrc = (img.currentSrc || img.src || (img.getAttribute && img.getAttribute('src')) || '').trim();
    if (!rawSrc) continue;
    if (/\/sfa-assets\/images\/svg\/|icon|logo|avatar/i.test(rawSrc)) continue;
    if (img.getAttribute && img.getAttribute('aria-hidden') === 'true') continue;
    if (!isElementVisible(img, doc)) continue;

    const rect = typeof img.getBoundingClientRect === 'function' ? img.getBoundingClientRect() : { width: 0, height: 0 };
    if (
      (img.naturalWidth > 0 && img.naturalWidth < 60 && img.naturalHeight > 0 && img.naturalHeight < 60) ||
      (rect.width > 0 && rect.width < 60 && rect.height > 0 && rect.height < 60)
    ) {
      continue;
    }

    if (seenSrcs.has(rawSrc)) continue;
    seenSrcs.add(rawSrc);

    const item = await captureImageElement(img);
    if (item) captured.push(item);
  }

  return captured;
}

// Function to extract question and options (based on iframe.js)
function extractMcqQuestionData() {
  console.log('=== Starting Question Extraction ===');

  try {
    if (isOnQuizSubmissionScreen(document)) {
      console.log('ℹ️ Assessment submission screen detected; skipping MCQ extraction.');
      return null;
    }

    // Find ALL mcq-view elements and pick the visible/active one
    console.log('🔍 Searching for active mcq-view...');

    // Get all mcq-view elements recursively
    let allMcqViews = [];
    function findAllMcqViews(root) {
      const mcqViews = root.querySelectorAll('mcq-view');
      allMcqViews.push(...mcqViews);

      const allElements = root.querySelectorAll('*');
      for (let el of allElements) {
        if (el.shadowRoot) {
          findAllMcqViews(el.shadowRoot);
        }
      }
    }

    findAllMcqViews(document);
    console.log(`Found ${allMcqViews.length} total mcq-view elements`);

    if (allMcqViews.length === 0) {
      console.log('❌ No mcq-view found in entire shadow DOM tree');
      return null;
    }

    // Find the visible/active mcq-view
    // The current question is typically the LAST visible one
    let mcqViewElement = null;
    let visibleMcqViews = [];

    // Strategy 1: Find all visible mcq-views
    for (let mcq of allMcqViews) {
      const parent = mcq.closest('.block__container, [class*="block"]') || mcq;
      if (parent) {
        const style = window.getComputedStyle(parent);
        const isVisible = style.display !== 'none' &&
          style.visibility !== 'hidden' &&
          style.opacity !== '0';

        // Also check if parent has 'animate' or 'active' class
        const hasActiveClass = parent.classList.contains('animate') ||
          parent.classList.contains('active') ||
          parent.classList.contains('is-active');

        console.log(`mcq-view check: visible=${isVisible}, hasActiveClass=${hasActiveClass}, classes=${parent.className}`);

        if (isVisible) {
          visibleMcqViews.push(mcq);
          console.log(`Added to visible list (${visibleMcqViews.length} total visible)`);
        }
      }
    }

    // Graded quizzes are a sideways carousel that keeps every question
    // mounted and "visible" by CSS. Confirmed live (Ethical Hacker 5.3.3):
    // with question 2 (object matching) on screen, the previous question's
    // mcq-view, ~28000px off to the side, was read and answered again.
    // Prefer mcq-views actually on screen; if none is but another question
    // type is, this is not an mcq question.
    const onScreenMcq = visibleMcqViews.filter((m) => isHorizontallyOnScreen(m, document));
    if (onScreenMcq.length > 0) {
      visibleMcqViews = onScreenMcq;
    } else if (
      findInShadowDOM('object-matching-view, .matching__widget', document).some((el) => isHorizontallyOnScreen(el, document))
    ) {
      console.log('ℹ️ Another question type is on screen; not an mcq question.');
      return null;
    }

    // Strategy 2: Pick the LAST visible mcq-view (the current question)
    if (visibleMcqViews.length > 0) {
      mcqViewElement = visibleMcqViews[visibleMcqViews.length - 1];
      console.log(`✅ Found active mcq-view (last visible, ${visibleMcqViews.length} visible total)`);
    }

    // Strategy 3: If no visible ones found, take the last one overall
    if (!mcqViewElement && allMcqViews.length > 0) {
      mcqViewElement = allMcqViews[allMcqViews.length - 1];
      console.log('✅ Using last mcq-view element (fallback)');
    }

    if (!mcqViewElement) {
      console.log('❌ Could not determine active mcq-view');
      return null;
    }

    console.log('✅ Selected mcq-view element');

    const mcqRoot = mcqViewElement.shadowRoot || mcqViewElement;
    let mcqView = mcqRoot.querySelector('.mcq__inner, .component__inner') || mcqRoot.querySelector('div');
    if (!mcqView) {
      console.log('❌ No container div in mcq-view');
      return null;
    }

    console.log('✅ Found mcq-view container');

    // Now extract question and options (steps 16-17 from iframe.js)
    // 16. Get question text
    // Supports both Shadow DOM and Light DOM Adapt components
    let headerContainer = mcqView.querySelector('.component__header-container');
    if (!headerContainer) {
      console.log('❌ No component__header-container found');
      return null;
    }

    let baseView = headerContainer.querySelector('base-view');
    const baseRoot = (baseView && baseView.shadowRoot) || baseView || headerContainer;

    let bodyInner =
      baseRoot.querySelector('.mcq__body-inner, .component__body-inner') ||
      baseRoot.querySelector("div[class='component__body-inner mcq__body-inner']");
    if (!bodyInner) {
      console.log('❌ No component__body-inner found');
      return null;
    }

    let questionText = bodyInner.textContent.trim();
    console.log('📝 Extracted question:', questionText.substring(0, 150));

    // Check if there's a code-with-mcq element (contains code snippet)
    let codeText = '';
    const codeWithMcq = mcqView.querySelector('code-with-mcq');
    if (codeWithMcq) {
      const codeWithMcqRoot = codeWithMcq.shadowRoot || codeWithMcq;
      const codeComponent = codeWithMcqRoot.querySelector('.component');
      if (codeComponent) {
        codeText = codeComponent.textContent.trim();
        console.log('📝 Found code snippet:', codeText.substring(0, 150));
        // Append code to question text
        questionText = questionText + '\n\nCode:\n' + codeText;
      }
    } else {
      const codeComponent = mcqView.querySelector('sgpluse-codewindowwithmcq-view');
      if (codeComponent) {
        const codeRoot = codeComponent.shadowRoot || codeComponent;
        const codePre = codeRoot.querySelector('pre');
        const codeCode = codePre ? codePre.querySelector('code') : null;
        if (codeCode) {
          const codeWebComponent = codeCode.querySelector('code-window-webcomponent-mcq');
          const codeContainer = codeWebComponent
            ? (codeWebComponent.shadowRoot || codeWebComponent).querySelector('.code-container')
            : codeCode;
          if (codeContainer) {
            codeText = codeContainer.textContent.trim();
            if (codeText) {
              questionText = questionText + '\n\nCode:\n' + codeText;
            }
          }
        }
      }
    }

    // 17. Get options
    let optionNodes = mcqView.querySelectorAll('.mcq__item-text-inner');
    if (optionNodes.length === 0) {
      console.log('❌ No option nodes found');
      return null;
    }

    console.log(`✅ Found ${optionNodes.length} options`);

    let options = Array.from(optionNodes).map((node, index) => {
      const text = node.textContent.trim();
      console.log(`Option ${index}: ${text.substring(0, 50)}`);
      return {
        index: index,
        text: text,
        element: node.closest('.mcq__item')
      };
    });

    // Check for checkbox input type
    // Detect if this is a multiple-answer question (checkbox)
    const firstOption = mcqView.querySelector('.mcq__item');
    let isMultipleAnswer = false;
    let requiredAnswers = 1;

    if (firstOption) {
      // Look for input type (checkbox vs radio)
      const inputElement = firstOption.querySelector('input[type="checkbox"]');
      if (inputElement) {
        isMultipleAnswer = true;
        console.log('✅ Detected CHECKBOX question (multiple answers possible)');
      } else {
        console.log('✅ Detected RADIO question (single answer)');
      }
    }

    // Try to detect number of required answers from question text
    if (isMultipleAnswer) {
      // Match patterns like "choose two", "select three", "choose 2", etc. (EN/PT/ES)
      // If still couldn't detect, default to 2 for checkbox questions
      requiredAnswers = detectRequiredAnswers(questionText);
      console.log(`✅ Detected ${requiredAnswers} required answers for checkbox question`);
    }

    console.log('=== Extraction Complete ===\n');

    return {
      question: questionText,
      options: options,
      isMultipleAnswer: isMultipleAnswer,
      requiredAnswers: requiredAnswers,
      containerElement: mcqViewElement
    };

  } catch (error) {
    console.error('❌ Error during extraction:', error);
    return null;
  }
}

function extractMatchingQuestionData() {
  console.log('=== Starting Matching Question Extraction ===');
  try {
    const widgets = findInShadowDOM('.matching__widget', document);
    const visibleWidgets = widgets.filter((w) => {
      const style = window.getComputedStyle(w);
      return style.display !== 'none' && style.visibility !== 'hidden' && style.opacity !== '0';
    });
    const widget = visibleWidgets[visibleWidgets.length - 1] || widgets[widgets.length - 1];
    if (!widget) {
      console.log('❌ No matching widget found');
      return null;
    }

    const rows = findInShadowDOM('matching-dropdown-view', widget);
    if (rows.length === 0) {
      console.log('❌ Matching widget has no rows');
      return null;
    }

    const rowsWithOptions = [];
    for (let index = 0; index < rows.length; index++) {
      const row = rows[index];
      const promptEl = findInShadowDOM('.matching__item-title_inner', row)[0];
      const prompt = promptEl ? promptEl.textContent.trim() : `Row ${index + 1}`;

      const dropdownBtn = findInShadowDOM('.dropdown__btn.js-dropdown-btn', row)[0];
      if (!dropdownBtn) {
        console.log(`❌ Matching row ${index + 1} has no dropdown button`);
        return null;
      }

      // Read-only: open the popup to read its option list, then close it
      // again without selecting anything — extraction must not change state.
      dropdownBtn.click();
      let options;
      try {
        options = findInShadowDOM('.dropdown__item.js-dropdown-list-item', row.ownerDocument)
          .filter((opt) => opt.offsetParent !== null)
          .map((opt) => (opt.textContent || '').replace(/\s+/g, ' ').replace(/,\s*\d+\s*(?:of|de|do)\s*\d+.*$/i, '').trim());
      } finally {
        dropdownBtn.click();
      }

      if (options.length === 0) {
        console.log(`❌ Matching row ${index + 1} has no readable options`);
        return null;
      }

      rowsWithOptions.push({ index, prompt, options });
    }

    if (rowsWithOptions.length === 0) {
      console.log('❌ Could not read any matching row options');
      return null;
    }

    console.log(`✅ Extracted ${rowsWithOptions.length} matching rows`);
    console.log('=== Matching Extraction Complete ===\n');
    return { isMatching: true, rows: rowsWithOptions, containerElement: widget };
  } catch (error) {
    console.error('❌ Error during matching extraction:', error);
    return null;
  }
}

// Both extractors are actually synchronous internally — kept as a plain
// function (not async) so it can be called from inside a waitFor()
// predicate, which checks its return value without awaiting it.
// True when at least 60% of `el`'s width is inside its window. Graded
// quizzes are a sideways carousel: other questions sit far off to the side,
// and right after Submit the previous question is still sliding out
// (confirmed live, Ethical Hacker 5.3.3: read 0.15s after Submit, question 6
// was still mostly on screen and got read again instead of question 7).
// Without layout information, assume on screen.
function isHorizontallyOnScreen(el, doc) {
  const view = doc && doc.defaultView;
  if (!view || !view.innerWidth || typeof el.getBoundingClientRect !== 'function') return true;
  const r = el.getBoundingClientRect();
  if (!r.width && !r.height) return true;
  const right = r.right !== undefined ? r.right : r.left + r.width;
  const shown = Math.min(right, view.innerWidth) - Math.max(r.left, 0);
  return shown > 0 && shown >= Math.min(r.width, view.innerWidth) * 0.6;
}

// Object matching in a graded quiz (confirmed live, Ethical Hacker 5.3.3:
// "Match the port type and number with the respective NetBIOS protocol
// service", categories A-E on the left, options on the right). Each option
// is a row whose choices are the category texts; the AI request is the same
// matching request the dropdown questions use.
function extractObjectMatchingQuestionData() {
  const view = findInShadowDOM('object-matching-view', document).find(
    (v) => isElementVisible(v, document) && isHorizontallyOnScreen(v, document)
  );
  if (!view) return null;
  const textOf = (b) => ((findInShadowDOM('.category-item-text', b)[0] || {}).textContent || '').replace(/\s+/g, ' ').trim();
  const cats = findInShadowDOM('button.objectMatching-category-item', view);
  const opts = findInShadowDOM('button.objectMatching-option-item', view);
  if (cats.length < 2 || opts.length < 2) return null;
  const catTexts = cats.map(textOf);
  const question = findInShadowDOM('.component__body-inner, .component__instruction-inner', view)
    .map((el) => (el.textContent || '').replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join('\n');
  const rows = opts.map((o, index) => ({
    index,
    prompt: index === 0 && question ? `${question}\n\nMatch: ${textOf(o)}` : `Match: ${textOf(o)}`,
    options: catTexts,
  }));
  return { isMatching: true, isObjectMatching: true, rows, categories: cats, optionButtons: opts, containerElement: view };
}

// Clicks each AI-chosen category, then its option, then submits.
async function selectAndSubmitObjectMatchingAnswer(questionData, rowAnswers) {
  const textOf = (b) => ((findInShadowDOM('.category-item-text', b)[0] || {}).textContent || '').replace(/\s+/g, ' ').trim();
  for (const answer of rowAnswers) {
    if (isStopRequested()) return false;
    const option = questionData.optionButtons[answer.index];
    const category = questionData.categories.find((c) => textOf(c) === String(answer.option || '').trim());
    if (!option || !category) continue;
    category.click();
    await delay(150);
    option.click();
    await delay(150);
  }
  return clickSubmitIfEnabled();
}

function extractQuestionDataSync() {
  const mcqData = extractMcqQuestionData();
  if (mcqData) return mcqData;
  const objectMatching = extractObjectMatchingQuestionData();
  if (objectMatching) return objectMatching;
  return extractMatchingQuestionData();
}

async function extractQuestionData() {
  return extractQuestionDataSync();
}

// Function to highlight the correct answer(s)
// correctOptionIndices can be a single index or an array of indices
function highlightCorrectAnswer(correctOptionIndices) {
  console.log('=== Starting Highlight ===');

  // Normalize to array
  const indices = Array.isArray(correctOptionIndices) ? correctOptionIndices : [correctOptionIndices];
  console.log('Highlighting option indices:', indices);

  try {
    // Find ALL mcq-view elements and pick the visible/active one (same as extraction)
    let allMcqViews = [];
    function findAllMcqViews(root) {
      const mcqViews = root.querySelectorAll('mcq-view');
      allMcqViews.push(...mcqViews);

      const allElements = root.querySelectorAll('*');
      for (let el of allElements) {
        if (el.shadowRoot) {
          findAllMcqViews(el.shadowRoot);
        }
      }
    }

    findAllMcqViews(document);
    console.log(`Found ${allMcqViews.length} total mcq-view elements for highlighting`);

    if (allMcqViews.length === 0) {
      console.log('❌ No mcq-view found for highlighting');
      return;
    }

    // Find the visible/active mcq-view (same logic as extraction)
    let mcqViewElement = null;
    let visibleMcqViews = [];

    for (let mcq of allMcqViews) {
      const parent = mcq.closest('.block__container, [class*="block"]') || mcq;
      if (parent) {
        const style = window.getComputedStyle(parent);
        const isVisible = style.display !== 'none' &&
          style.visibility !== 'hidden' &&
          style.opacity !== '0';

        if (isVisible) {
          visibleMcqViews.push(mcq);
        }
      }
    }

    // Pick the LAST visible mcq-view (the current question)
    if (visibleMcqViews.length > 0) {
      mcqViewElement = visibleMcqViews[visibleMcqViews.length - 1];
      console.log(`✅ Found active mcq-view for highlighting (last visible, ${visibleMcqViews.length} visible total)`);
    }

    // Fallback: use the last one overall
    if (!mcqViewElement && allMcqViews.length > 0) {
      mcqViewElement = allMcqViews[allMcqViews.length - 1];
      console.log('✅ Using last mcq-view for highlighting (fallback)');
    }

    if (!mcqViewElement) {
      console.log('❌ Could not determine active mcq-view for highlighting');
      return;
    }

    console.log('✅ Selected mcq-view for highlighting');

    const mcqRoot = mcqViewElement.shadowRoot || mcqViewElement;
    let mcqView = mcqRoot.querySelector('.mcq__inner, .component__inner') || mcqRoot.querySelector('div');
    if (!mcqView) {
      console.log('❌ No container div in mcq-view');
      return;
    }

    // Get all option elements
    const optionElements = mcqView.querySelectorAll('.mcq__item');
    console.log(`Found ${optionElements.length} option elements for highlighting`);

    // Remove any existing highlights
    optionElements.forEach(element => {
      element.classList.remove('ai-correct-answer');
      element.style.removeProperty('background-color');
      element.style.removeProperty('border');
      element.style.removeProperty('box-shadow');
      element.style.removeProperty('color');

      // Reset text color for all text elements inside
      const textElements = element.querySelectorAll('*');
      textElements.forEach(el => {
        el.style.removeProperty('color');
      });
    });

    // Highlight all correct answers
    indices.forEach((correctOptionIndex) => {
      if (correctOptionIndex >= 0 && correctOptionIndex < optionElements.length) {
        const correctElement = optionElements[correctOptionIndex];
        correctElement.classList.add('ai-correct-answer');

        // Apply inline styles - green background with white text
        correctElement.style.backgroundColor = '#22c55e';
        correctElement.style.border = '3px solid #16a34a';
        correctElement.style.borderRadius = '8px';
        correctElement.style.boxShadow = '0 0 0 4px rgba(34, 197, 94, 0.2)';
        correctElement.style.color = 'white';

        // Make sure all text inside is white
        const textElements = correctElement.querySelectorAll('*');
        textElements.forEach(el => {
          el.style.color = 'white';
        });

        console.log(`✅ Highlighted option ${correctOptionIndex} as correct`);
      } else {
        console.log(`❌ Invalid option index: ${correctOptionIndex} (total options: ${optionElements.length})`);
      }
    });

    console.log('=== Highlight Complete ===\n');

  } catch (error) {
    console.error('❌ Error during highlighting:', error);
  }
}

function highlightMatchingAnswer(rowAnswers) {
  console.log('=== Highlighting Matching Answers ===', rowAnswers);
  try {
    const widgets = findInShadowDOM('.matching__widget', document);
    const visibleWidgets = widgets.filter((w) => {
      const style = window.getComputedStyle(w);
      return style.display !== 'none' && style.visibility !== 'hidden' && style.opacity !== '0';
    });
    const widget = visibleWidgets[visibleWidgets.length - 1] || widgets[widgets.length - 1];
    if (!widget) {
      console.log('❌ Could not determine active matching widget for highlighting');
      return;
    }

    const rows = findInShadowDOM('matching-dropdown-view', widget);
    rows.forEach((row, index) => {
      row.style.outline = '';
      row.title = '';
      const answer = rowAnswers.find((a) => a.index === index);
      if (!answer) return;
      row.style.outline = '3px solid #22c55e';
      row.style.borderRadius = '8px';
      row.title = `✓ AI suggests: ${answer.option}`;
      console.log(`✅ Highlighted row ${index} suggestion: ${answer.option}`);
    });

    console.log('=== Matching Highlight Complete ===\n');
  } catch (error) {
    console.error('❌ Error during matching highlight:', error);
  }
}

// The graded quiz's "Submit" button lives in <assessment-toolbar-view>, a
// page-level toolbar that's a sibling of (not nested inside) the mcq/matching
// widget's own subtree — confirmed live, so it can't be scoped to the
// question widget the way the self-check-section Submit search is. Search
// the whole document instead, matching the exact button text so "Skip",
// "Skip All", and "Skip navigation" are never mistaken for it.
function findQuizSubmitButton() {
  const toolbars = findInShadowDOM('assessment-toolbar-view', document);
  for (const toolbar of toolbars) {
    const toolbarBtn = findInShadowDOM('button', toolbar).find(
      (b) =>
        b.classList.contains('submit-button') ||
        b.classList.contains('btn__action') ||
        /^submit$/i.test((b.getAttribute('aria-label') || '').trim()) ||
        isSubmitButtonText((b.textContent || '').trim())
    );
    if (toolbarBtn) return toolbarBtn;
  }

  return findInShadowDOM('button', document).find(
    (b) =>
      b.classList.contains('submit-button') ||
      /^submit$/i.test((b.getAttribute('aria-label') || '').trim()) ||
      isSubmitButtonText((b.textContent || '').trim())
  );
}

// Clicks the Submit button once it's enabled (Netacad only enables it once
// the required number of options are genuinely selected). If it never
// enables — e.g. the AI returned fewer answers than requiredAnswers, or the
// option clicks above didn't register — this deliberately does nothing,
// leaving the AI's highlighted suggestion for manual review/submission
// instead of forcing a submit that wouldn't have worked anyway.
async function clickSubmitIfEnabled() {
  const submitBtn = findQuizSubmitButton();
  if (!submitBtn) return false;
  const enabled = await waitFor(() => !submitBtn.disabled, 3000);
  if (!enabled) return false;
  return robustClick(submitBtn, () => submitBtn.disabled || !submitBtn.isConnected);
}

// Actually selects the AI-chosen option(s) with real, Angular-recognized
// clicks (not just visual highlighting) using the same .element references
// captured during extraction, then submits. Skips options that are already
// selected — clicking an already-checked checkbox would toggle it back off.
async function selectAndSubmitMcqAnswer(questionData, indices) {
  for (const idx of indices) {
    const option = questionData.options[idx];
    if (!option || !option.element) continue;
    const input = option.element.querySelector('input');
    if (input && input.checked) continue;
    await robustClick(option.element, () => !input || input.checked, { trustedFirst: true });
  }
  return clickSubmitIfEnabled();
}

// Same idea for matching questions: reopens each row's dropdown and clicks
// the AI-suggested option text for real, then submits.
async function selectAndSubmitMatchingAnswer(rowAnswers) {
  const widgets = findInShadowDOM('.matching__widget', document);
  const visibleWidgets = widgets.filter((w) => {
    const style = window.getComputedStyle(w);
    return style.display !== 'none' && style.visibility !== 'hidden' && style.opacity !== '0';
  });
  const widget = visibleWidgets[visibleWidgets.length - 1] || widgets[widgets.length - 1];
  if (!widget) return false;

  const rows = findInShadowDOM('matching-dropdown-view', widget);
  for (const answer of rowAnswers) {
    const row = rows[answer.index];
    if (!row) continue;
    const dropdownBtn = findInShadowDOM('.dropdown__btn.js-dropdown-btn', row)[0];
    if (!dropdownBtn) continue;

    await robustClick(dropdownBtn, () => dropdownBtn.getAttribute('aria-expanded') === 'true');

    // Same as the module walker's matching handler: aria-expanded flips
    // before the option list actually renders, so wait for it dynamically.
    let options = [];
    await waitFor(() => {
      options = findInShadowDOM('.dropdown__item.js-dropdown-list-item', row.ownerDocument).filter(
        (opt) => opt.offsetParent !== null
      );
      return options.length > 0;
    }, 1000, 30);
    const target = options.find(
      (opt) => (opt.textContent || '').replace(/\s+/g, ' ').replace(/,\s*\d+\s*(?:of|de|do)\s*\d+.*$/i, '').trim() === answer.option
    );
    if (!target) continue;

    const beforeText = (dropdownBtn.textContent || '').trim();
    await robustClick(target, () => {
      const afterText = (dropdownBtn.textContent || '').trim();
      return !isNotSelectedDropdownText(afterText) && (afterText !== beforeText || afterText.includes(answer.option));
    });
  }
  return clickSubmitIfEnabled();
}

// Function to create the helper buttons (GPT and Gemini)
// Compact SVG icons for the floating buttons — evoke each brand/purpose
// without relying on external logo assets (which would need Content
// Security Policy / web-accessible-resource wiring for a Manifest V3
// extension). Kept tiny and self-contained so they inline cleanly.
const ICON_GPT =
  '<svg viewBox="0 0 24 24" width="20" height="20" fill="white"><g>' +
  '<ellipse cx="12" cy="6.2" rx="2.4" ry="4.6"/>' +
  '<ellipse cx="12" cy="6.2" rx="2.4" ry="4.6" transform="rotate(60 12 12)"/>' +
  '<ellipse cx="12" cy="6.2" rx="2.4" ry="4.6" transform="rotate(120 12 12)"/>' +
  '<ellipse cx="12" cy="6.2" rx="2.4" ry="4.6" transform="rotate(180 12 12)"/>' +
  '<ellipse cx="12" cy="6.2" rx="2.4" ry="4.6" transform="rotate(240 12 12)"/>' +
  '<ellipse cx="12" cy="6.2" rx="2.4" ry="4.6" transform="rotate(300 12 12)"/>' +
  '</g></svg>';
const ICON_GEMINI =
  '<svg viewBox="0 0 24 24" width="20" height="20" fill="white">' +
  '<path d="M12 2 L14.6 9.4 L22 12 L14.6 14.6 L12 22 L9.4 14.6 L2 12 L9.4 9.4 Z"/>' +
  '</svg>';
const ICON_WEBAI =
  '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="white" stroke-width="1.6">' +
  '<circle cx="12" cy="12" r="9"/><ellipse cx="12" cy="12" rx="4" ry="9"/><line x1="3" y1="12" x2="21" y2="12"/>' +
  '</svg>';
const ICON_WALKER =
  '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="white" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">' +
  '<path d="M12 6.5 C10 5 6.5 4.5 3 5 V18 C6.5 17.5 10 18 12 19.5 C14 18 17.5 17.5 21 18 V5 C17.5 4.5 14 5 12 6.5 Z"/>' +
  '<line x1="12" y1="6.5" x2="12" y2="19.5"/>' +
  '</svg>';
const ICON_STOP =
  '<svg viewBox="0 0 24 24" width="18" height="18" fill="white"><rect x="6" y="6" width="12" height="12" rx="2"/></svg>';
const ICON_LOADING = '⏳';
const ICON_SUCCESS = '✅';

function createHelperButton(targetDocument = document) {
  // Check if buttons already exist
  if (document.getElementById('netacad-ai-helper-btn-gpt')) {
    console.log('Buttons already exist in main document');
    return;
  }

  if (targetDocument !== document && targetDocument.getElementById('netacad-ai-helper-btn-gpt')) {
    console.log('Buttons already exist in iframe');
    return;
  }

  // Create GPT Button (Blue) — compact icon button, tooltip carries the label
  const gptButton = targetDocument.createElement('button');
  gptButton.id = 'netacad-ai-helper-btn-gpt';
  gptButton.innerHTML = ICON_GPT;
  gptButton.title = 'Get Answer from GPT';
  gptButton.className = 'ai-helper-button ai-helper-button-gpt';

  // Create Gemini Button (Purple)
  const geminiButton = targetDocument.createElement('button');
  geminiButton.id = 'netacad-ai-helper-btn-gemini';
  geminiButton.innerHTML = ICON_GEMINI;
  geminiButton.title = 'Get Answer from Gemini';
  geminiButton.className = 'ai-helper-button ai-helper-button-gemini';

  // GPT button click handler
  gptButton.addEventListener('click', async () => {
    if (quizAutoSolveState.running) {
      stopQuizAutoSolve();
      return;
    }
    const { autoSolveApi = false } = await chrome.storage.sync.get({ autoSolveApi: false });
    if (autoSolveApi) {
      await autoSolveQuiz(gptButton, 'gpt', ICON_GPT);
    } else {
      await handleButtonClick(gptButton, 'gpt', ICON_GPT);
    }
  });

  // Gemini button click handler
  geminiButton.addEventListener('click', async () => {
    if (quizAutoSolveState.running) {
      stopQuizAutoSolve();
      return;
    }
    const { autoSolveApi = false } = await chrome.storage.sync.get({ autoSolveApi: false });
    if (autoSolveApi) {
      await autoSolveQuiz(geminiButton, 'gemini', ICON_GEMINI);
    } else {
      await handleButtonClick(geminiButton, 'gemini', ICON_GEMINI);
    }
  });

  // Create Web AI Button (Green) — ChatGPT only. Gemini's web UI proved
  // unreliable for this automation (its rich-text input kept losing part of
  // the typed prompt even after the tab-focus fix), so there's no provider
  // picker anymore: this always drives chatgpt.com.
  const webAiButton = targetDocument.createElement('button');
  webAiButton.id = 'netacad-ai-helper-btn-webai';
  webAiButton.innerHTML = ICON_WEBAI;
  webAiButton.title = 'Solve via Web AI — ChatGPT (no API key)';
  webAiButton.className = 'ai-helper-button ai-helper-button-webai';

  // Web AI solves the whole quiz in one click: extracts, answers, selects,
  // and submits every remaining question in a loop (see
  // autoSolveQuiz) instead of requiring a click per question.
  // Clicking again while it's running stops it, mirroring the module
  // walker's start/stop toggle.
  webAiButton.addEventListener('click', async () => {
    if (quizAutoSolveState.running) {
      stopQuizAutoSolve();
      return;
    }
    await autoSolveQuiz(webAiButton, 'chatgpt-web', ICON_WEBAI);
  });

  // Add buttons to the target document body
  targetDocument.body.appendChild(gptButton);
  targetDocument.body.appendChild(geminiButton);
  targetDocument.body.appendChild(webAiButton);
  console.log('AI helper buttons added to', targetDocument === document ? 'main page' : 'iframe');
}

// Detects a Netacad course-content page (as opposed to a quiz page) and
// injects the Auto-Complete Module button. Only runs in the top frame: its
// orchestration (startModuleWalk et al.) needs both the outline sidebar
// (top document) and the content iframe at once, so control stays here
// rather than in its own content-script instance inside that iframe.
//
// The button itself, however, is appended into the *iframe's* document, not
// the top document — confirmed live: the GPT/Gemini/Web AI quiz buttons are
// necessarily created from inside the iframe's own content-script instance
// (see checkForQuiz), so they live in a different `position: fixed`
// coordinate space (the iframe's viewport) than anything attached to the
// top document. The iframe's on-page offset from the browser viewport isn't
// 0, so two buttons with the same CSS `top` value in different coordinate
// spaces land at different screen positions and can visually collide.
// Attaching this button to the iframe's document instead puts all four
// buttons in one coordinate space, so their fixed `top` offsets are
// directly comparable again.
function checkForCourseContent() {
  if (window.top !== window.self) {
    return;
  }

  const iframe = getContentIframe();
  const iframeDoc = getAccessibleIframeDoc(iframe);
  if (!iframeDoc || !iframeDoc.body) {
    return;
  }

  // Netacad keeps every topic's DOM mounted (just toggling visibility), so
  // .js-heading elements from other, currently-hidden topics are still
  // findable even while a graded quiz is on screen. The "N of M Questions"
  // / question-progress badge only renders during actual quiz-taking, so use it to suppress the
  // walker button then — and remove it if a quiz starts after the walker
  // button was already added.
  const existingWalkerBtn = iframeDoc.getElementById('netacad-ai-walker-btn');
  if (getQuizProgress()) {
    if (existingWalkerBtn) existingWalkerBtn.remove();
    return;
  }
  if (existingWalkerBtn) {
    return;
  }

  const headings = findInShadowDOM('.js-heading', iframeDoc);
  if (headings.length === 0) {
    return;
  }

  console.log(`✅ Course content detected (${headings.length} .js-heading sections), adding walker button`);
  createModuleWalkerButton(iframeDoc);
}

function createModuleWalkerButton(targetDocument) {
  const button = targetDocument.createElement('button');
  button.id = 'netacad-ai-walker-btn';
  button.innerHTML = ICON_WALKER;
  button.title = 'Auto-Complete Module';
  button.className = 'ai-helper-button ai-helper-button-walker';

  button.addEventListener('click', () => {
    if (moduleWalkState.running) {
      stopModuleWalk();
    } else {
      startModuleWalk();
    }
  });

  targetDocument.body.appendChild(button);
  console.log('Module walker button added to', targetDocument === document ? 'main page' : 'content iframe');
}

// Sends the extracted question to the background script for an answer, then
// really selects the option(s)/matching choices and submits (not just
// highlights). Shared by the single-question buttons and the full-quiz Web
// AI auto-solve loop so both apply an answer identically.
async function fetchAndApplyAnswer(questionData, modelType) {
  const images =
    modelType === 'gemini' || modelType === 'gpt'
      ? await extractImagesFromContainer(findQuestionImageScope(questionData.containerElement))
      : [];

  const message = questionData.isMatching
    ? { action: 'getAnswer', isMatching: true, rows: questionData.rows, modelType: modelType, images }
    : {
        action: 'getAnswer',
        question: questionData.question,
        options: questionData.options.map((opt) => opt.text),
        modelType: modelType,
        isMultipleAnswer: questionData.isMultipleAnswer,
        requiredAnswers: questionData.requiredAnswers,
        images,
      };

  const response = await untilStopped(chrome.runtime.sendMessage(message));
  if (response && response.stopped) {
    return { success: false, error: 'Stopped by user.', stopped: true };
  }
  console.log('AI Response received:', response);

  if (!response.success) {
    return { success: false, error: response.error };
  }

  let submitted;
  let answerCount;
  if (questionData.isObjectMatching) {
    submitted = await selectAndSubmitObjectMatchingAnswer(questionData, response.rowAnswers);
    answerCount = response.rowAnswers.length;
  } else if (questionData.isMatching) {
    highlightMatchingAnswer(response.rowAnswers);
    submitted = await selectAndSubmitMatchingAnswer(response.rowAnswers);
    answerCount = response.rowAnswers.length;
  } else {
    const answerIndices = Array.isArray(response.answerIndex) ? response.answerIndex : [response.answerIndex];
    highlightCorrectAnswer(answerIndices);
    submitted = await selectAndSubmitMcqAnswer(questionData, answerIndices);
    answerCount = answerIndices.length;
  }

  return { success: true, submitted, answerCount };
}

const quizAutoSolveState = { running: false, stopRequested: false };

function stopQuizAutoSolve() {
  quizAutoSolveState.stopRequested = true;
  notifyStop();
  if (quizAutoSolveState.running) {
    removeOverlayAfterDelay('Stopped by user.', 2000, 'netacad-ai-quizsolve-overlay');
  }
}

// A stable-ish signature for "is this the same question as before" — used to
// detect that Submit actually advanced the quiz to a new question, since
// Netacad keeps every question's DOM mounted and only toggles visibility
// rather than replacing elements (so node identity can't be used).
function questionSignature(questionData) {
  return questionData.isMatching
    ? JSON.stringify(questionData.rows.map((r) => r.prompt))
    : questionData.question;
}

function getProviderDisplayName(modelType) {
  if (modelType === 'gemini') return 'Gemini';
  if (modelType === 'gpt') return 'GPT';
  return 'Web AI';
}

// Solves every remaining question in the current quiz, one after another, with
// no per-question button click required: extract → answer → select real
// option(s) → submit → wait for the next question to render → repeat. Stops
// (leaving the last answer highlighted, unsubmitted, for manual review) the
// moment anything doesn't go as expected — a wrong AI answer submitted
// automatically can't be undone, so failing safe here matters more than
// powering through.
// The full-quiz loop, shared by the quiz buttons (autoSolveQuiz below) and
// the module walker (through the course-frame bridge further down). It only
// reports progress through onProgress and returns a summary; showing it is
// up to the caller. With submitAssessment, the final "Submit my assessment"
// screen is submitted too; otherwise the loop stops there for review.
// Extra pause between quiz questions, from the popup's "Pause between
// questions" setting. Fast (the default) adds nothing.
function quizPacePauseMs(pace, random = Math.random) {
  if (pace === 'normal') return 3000;
  if (pace === 'slow') return 6000 + Math.floor(random() * 4000);
  return 0;
}

async function runQuizSolveLoop(modelType, { onProgress = () => {}, submitAssessment = false } = {}) {
  const providerLabel = getProviderDisplayName(modelType);
  let solvedCount = 0;
  const summary = (text, extra = {}) => ({ text, solved: solvedCount, ...extra });

  if (!chrome.runtime || !chrome.runtime.id) {
    throw new Error('Extension was reloaded — this page still has the old version. Refresh this tab and try again.');
  }
  const { quizPace = 'fast' } =
    chrome.storage && chrome.storage.sync ? await chrome.storage.sync.get({ quizPace: 'fast' }) : {};

  const atSubmissionScreen = async (total) => {
    const counted = total ? `${solvedCount} of ${total}` : `${solvedCount}`;
    if (!submitAssessment) {
      return summary(`Done — solved ${counted} question(s). Review and submit your assessment.`, { finished: true });
    }
    const submitted = await submitFinalAssessment();
    return summary(
      submitted
        ? `Done — solved ${counted} question(s) and submitted the assessment.`
        : `Done — solved ${counted} question(s), but couldn't press "Submit my assessment". Submit it yourself.`,
      { finished: true, submittedAssessment: submitted }
    );
  };

  while (!quizAutoSolveState.stopRequested) {
    if (isOnQuizSubmissionScreen(document)) {
      return atSubmissionScreen(null);
    }

    const questionData = extractQuestionDataSync();
    if (!questionData) {
      return summary(
        solvedCount > 0
          ? `Done — solved ${solvedCount} question(s). No further question found.`
          : 'Could not find a quiz question on this page.',
        { finished: solvedCount > 0 }
      );
    }

    // Netacad's own question progress badge is a far more reliable
    // progress/advancement signal than anything inferred from extracted
    // question content — prefer it, and only fall back to comparing
    // question text if the badge isn't present for some reason.
    const progress = getQuizProgress();
    const progressLabel = progress ? `question ${progress.current} of ${progress.total}` : `question ${solvedCount + 1}`;
    onProgress(`${providerLabel}: solving ${progressLabel}…`);
    const prevSignature = questionSignature(questionData);

    const result = await fetchAndApplyAnswer(questionData, modelType);
    if (quizAutoSolveState.stopRequested) break;
    if (!result.success) {
      return summary(`Stopped after ${solvedCount} question(s): ${result.error}`);
    }
    if (!result.submitted) {
      return summary(`Solved ${solvedCount} question(s), but couldn't submit this one — it's highlighted for manual review.`);
    }

    solvedCount++;
    if (quizAutoSolveState.stopRequested) break;

    if (progress && progress.current >= progress.total) {
      onProgress(`Solved ${progress.current} of ${progress.total} — finalizing…`);
      await waitFor(() => isOnQuizSubmissionScreen(document) || !getQuizProgress(), 3000, 100);
      if (quizAutoSolveState.stopRequested) break;
      return atSubmissionScreen(progress.total);
    }

    onProgress(`Solved ${solvedCount}${progress ? ` of ${progress.total}` : ''} — waiting for next question…`);
    const advanced = await waitFor(() => {
      if (isOnQuizSubmissionScreen(document)) return true;
      const nextProgress = getQuizProgress();
      if (progress && nextProgress) {
        return nextProgress.current !== progress.current;
      }
      const nextData = extractQuestionDataSync();
      return !nextData || questionSignature(nextData) !== prevSignature;
    }, 8000);
    if (quizAutoSolveState.stopRequested) break;

    if (!advanced) {
      return summary(`Solved ${solvedCount} question(s) — stopped (next question didn't load).`);
    }

    // Wait until a different question is the one on screen (the carousel
    // slide takes a moment), then the optional pause from the popup.
    await waitFor(() => {
      if (isOnQuizSubmissionScreen(document)) return true;
      const next = extractQuestionDataSync();
      return !!next && questionSignature(next) !== prevSignature;
    }, 3000, 100);
    await delay(150 + quizPacePauseMs(quizPace));
  }
  return summary(`Stopped by user after ${solvedCount} question(s).`, { stopped: true });
}

// Submits the finished assessment. Confirmed live (Ethical Hacker 3.5.3):
// the final "Submit My Assessment" screen (<finalscreen-view>) has a "Yes,
// confirm my submission." checkbox (#confirm-exam) and a Submit button
// (.adaptive-assessment-submit) that stays greyed out (is-disabled) until the
// box is ticked. Older layouts may instead show a "Submit my assessment"
// button followed by a confirmation dialog. If nothing usable is found,
// nothing is submitted and the caller reports it.
async function submitFinalAssessment() {
  // Never submit unless the final screen is really the one showing
  if (!isOnQuizSubmissionScreen(document)) return false;
  const isOff = (b) => b.disabled || b.classList.contains('is-disabled');

  const confirmBox = findInShadowDOM('input[type="checkbox"]', document).find(
    (i) => i.id === 'confirm-exam' || /confirm|confirmar/i.test(((i.closest && i.closest('label')) || i.parentElement || {}).textContent || '')
  );
  if (confirmBox) {
    if (!confirmBox.checked) await robustClick(confirmBox, () => confirmBox.checked);
    if (isStopRequested() || !confirmBox.checked) return false;
    let submit = null;
    await waitFor(() => {
      submit = findInShadowDOM('button', document).find(
        (b) =>
          (b.classList.contains('adaptive-assessment-submit') || /^(?:submit|enviar)$/i.test((b.textContent || '').trim())) &&
          !isOff(b)
      );
      return !!submit;
    }, 3000, 100);
    if (!submit || isStopRequested()) return false;
    await robustClick(submit);
    return !isStopRequested();
  }

  const submitButton = findInShadowDOM('button', document).find((b) =>
    /submit\s+(?:my\s+)?assessment|enviar\s+(?:minha\s+)?avalia[cç][aã]o/i.test(
      `${b.textContent || ''} ${(b.getAttribute && b.getAttribute('aria-label')) || ''}`
    )
  );
  if (!submitButton || isOff(submitButton)) return false;
  await robustClick(submitButton);
  if (isStopRequested()) return false;

  // Optional confirmation dialog
  let confirm = null;
  await waitFor(() => {
    confirm = findInShadowDOM('[role="dialog"] button, [role="alertdialog"] button, .notify__popup button', document).find((b) =>
      /^(?:submit|yes|confirm|ok|enviar|sim|confirmar)$/i.test((b.textContent || '').trim())
    );
    return !!confirm || !isOnQuizSubmissionScreen(document);
  }, 3000, 100);
  if (confirm) await robustClick(confirm);
  return !isStopRequested();
}

async function autoSolveQuiz(button, modelType, originalIcon) {
  const providerLabel = getProviderDisplayName(modelType);
  const originalTitle = button.title;
  quizAutoSolveState.running = true;
  quizAutoSolveState.stopRequested = false;
  button.innerHTML = ICON_STOP;
  button.title = `Stop ${providerLabel} Auto-Solve`;

  const overlayOpts = {
    overlayId: 'netacad-ai-quizsolve-overlay',
    initialText: `${providerLabel} Auto-Solve — starting…`,
    onStop: stopQuizAutoSolve,
  };
  createOverlay(document, overlayOpts);
  const finish = (text, delayMs) => removeOverlayAfterDelay(text, delayMs, overlayOpts.overlayId);

  try {
    // The quiz buttons follow the same "Press Submit my assessment" setting
    // as the module walk.
    const { walkSubmitQuizzes = false } =
      chrome.storage && chrome.storage.sync ? await chrome.storage.sync.get({ walkSubmitQuizzes: false }) : {};
    const result = await runQuizSolveLoop(modelType, {
      submitAssessment: Boolean(walkSubmitQuizzes),
      onProgress: (text) => updateOverlay(text, overlayOpts.overlayId),
    });
    // A Stop click already updated the overlay on the spot.
    if (!result.stopped) finish(result.text, 6000);
  } catch (error) {
    console.error(`❌ ${providerLabel} auto-solve error:`, error);
    finish(`Stopped: ${error.message}`, 6000);
  } finally {
    quizAutoSolveState.running = false;
    quizAutoSolveState.stopRequested = false;
    button.disabled = false;
    button.innerHTML = originalIcon;
    button.title = originalTitle;
  }
}

// --- Quiz bridge: walker (top page) <-> quiz solver (course frame) ---
// The module walker runs in the top page's content script, but graded quiz
// questions are read and answered by this script's own instance inside the
// course iframe (all_frames). They talk with window.postMessage. The frame
// only accepts requests from its own parent page on the same origin.

function postToQuizFrame(message) {
  if (window.top !== window.self) return false;
  const iframe = getContentIframe();
  if (!iframe || !iframe.contentWindow || typeof iframe.contentWindow.postMessage !== 'function') return false;
  iframe.contentWindow.postMessage(message, window.location.origin);
  return true;
}

// Top page: asks the course frame to solve the quiz on screen. Resolves with
// the frame's summary, or an error summary if the frame never answers.
function solveQuizInFrame({ modelType, submitAssessment, onProgress = () => {} }) {
  return new Promise((resolve) => {
    const iframe = getContentIframe();
    const id = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    let acknowledged = false;
    const finish = (result) => {
      window.removeEventListener('message', onMessage);
      clearTimeout(ackTimer);
      resolve(result);
    };
    function onMessage(event) {
      if (!iframe || event.source !== iframe.contentWindow || event.origin !== window.location.origin) return;
      const data = event.data || {};
      if (data.id !== id) return;
      if (data.type === 'netaicad:quizStarted') acknowledged = true;
      if (data.type === 'netaicad:quizProgress') onProgress(data.text);
      if (data.type === 'netaicad:quizDone') finish(data.result || { text: 'Quiz solver finished.' });
    }
    window.addEventListener('message', onMessage);
    const ackTimer = setTimeout(() => {
      if (!acknowledged) finish({ text: "The quiz solver in the course frame didn't respond. Refresh the page and try again.", error: true });
    }, 5000);
    if (!postToQuizFrame({ type: 'netaicad:solveQuiz', id, modelType, submitAssessment: Boolean(submitAssessment) })) {
      finish({ text: "Couldn't reach the course frame.", error: true });
    }
  });
}

// Course frame: serves the requests above.
if (typeof window !== 'undefined' && window.top !== window.self && typeof window.addEventListener === 'function') {
  window.addEventListener('message', async (event) => {
    if (event.source !== window.parent || event.origin !== window.location.origin) return;
    const data = event.data;
    if (!data || typeof data.type !== 'string') return;

    if (data.type === 'netaicad:stopQuiz') {
      stopQuizAutoSolve();
      return;
    }
    if (data.type !== 'netaicad:solveQuiz' || !data.modelType) return;

    const reply = (message) => event.source.postMessage({ ...message, id: data.id }, event.origin);
    if (quizAutoSolveState.running) {
      reply({ type: 'netaicad:quizDone', result: { text: 'A quiz auto-solve is already running.', error: true } });
      return;
    }
    reply({ type: 'netaicad:quizStarted' });
    quizAutoSolveState.running = true;
    quizAutoSolveState.stopRequested = false;
    let result;
    try {
      result = await runQuizSolveLoop(data.modelType, {
        submitAssessment: data.submitAssessment,
        onProgress: (text) => reply({ type: 'netaicad:quizProgress', text }),
      });
    } catch (error) {
      result = { text: `Quiz solver error: ${error.message}`, error: true };
    } finally {
      quizAutoSolveState.running = false;
      quizAutoSolveState.stopRequested = false;
    }
    reply({ type: 'netaicad:quizDone', result });
  });
}

// Shared button click handler. originalIcon is the SVG markup to restore
// once the loading/success indicator (a plain emoji swap) has run its course.
async function handleButtonClick(button, modelType, originalIcon) {
  const originalTitle = button.title;
  button.disabled = true;
  button.innerHTML = ICON_LOADING;

  const questionData = await extractQuestionData();

  if (!questionData) {
    alert('Could not extract question data. Make sure you are on a quiz page.');
    button.disabled = false;
    button.innerHTML = originalIcon;
    return;
  }

  try {
    // After the extension is reloaded (e.g. from chrome://extensions during
    // development), content scripts already injected into open tabs are
    // orphaned — chrome.runtime goes undefined in that stale context. Detect
    // it explicitly instead of letting a cryptic
    // "Cannot read properties of undefined (reading 'sendMessage')" surface.
    if (!chrome.runtime || !chrome.runtime.id) {
      throw new Error(
        'Extension was reloaded — this page still has the old version. Refresh this tab and try again.'
      );
    }

    const result = await fetchAndApplyAnswer(questionData, modelType);

    if (result.success) {
      button.title = result.submitted
        ? questionData.isMatching
          ? 'Matches selected & submitted ✓'
          : 'Answer selected & submitted ✓'
        : questionData.isMatching
        ? 'Matches highlighted ✓'
        : questionData.isMultipleAnswer
        ? `${result.answerCount} answers highlighted ✓`
        : 'Answer highlighted ✓';
      button.innerHTML = ICON_SUCCESS;
      setTimeout(() => {
        button.innerHTML = originalIcon;
        button.title = originalTitle;
        button.disabled = false;
      }, 2000);
    } else {
      console.error('AI Error Details:', result.error);
      alert('AI Error: ' + result.error);
      button.disabled = false;
      button.innerHTML = originalIcon;
    }
  } catch (error) {
    console.error('Error getting AI answer:', error);
    const isStaleContext = /Extension was reloaded|Extension context invalidated/i.test(error.message || '');
    alert(
      isStaleContext
        ? error.message
        : 'Error communicating with AI. Please check your API key in the extension popup.'
    );
    button.disabled = false;
    button.innerHTML = originalIcon;
  }
}

// Function to check if quiz exists and create buttons
function checkForQuiz() {
  // Check if app-root exists (indicates we're in the quiz iframe)
  const appRoot = document.querySelector('app-root');
  if (!appRoot) return;

  // Only show the GPT/Gemini/Web AI buttons while an actual graded quiz is
  // being taken — reuse the same "N of M Questions" badge signal as the
  // walker button's suppression, since it's the one reliable "is a quiz
  // (as opposed to a reading page) currently on screen" marker. A
  // visibility check on mcq-view elements doesn't work for this: Netacad's
  // reading pages keep every embedded self-check's mcq-view mounted with
  // normal (non-hidden) CSS the whole time (confirmed live — several
  // self-checks all report "visible" simultaneously on one reading page),
  // so it can't distinguish "on a quiz" from "on a reading page with
  // self-checks further down." Self-checks don't need these buttons anyway
  // — the module walker answers them directly (see handleSelfCheckSection),
  // not through Web AI/GPT/Gemini. Skip touching button existence while Web
  // AI auto-solve is actively running: the quiz briefly has no progress
  // badge while transitioning between questions, and removing/recreating
  // the buttons mid-run would orphan the button reference the loop is
  // updating (icon/title state).
  if (quizAutoSolveState.running) return;

  const buttonsExist = document.getElementById('netacad-ai-helper-btn-gpt');
  // Also on the final "Submit My Assessment" screen (no question counter
  // there), so a fully answered quiz can be submitted from the buttons.
  // Checked through its own element, not a text scan, because this runs on
  // every page change.
  const quizActive =
    !!getQuizProgress() ||
    findInShadowDOM('finalscreen-view', document).some((el) => isElementVisible(el, document) && isWithinViewport(el, document));

  if (quizActive && !buttonsExist) {
    console.log('✅ Graded quiz detected, adding GPT/Gemini/Web AI buttons');
    createHelperButton(document);
  } else if (!quizActive && buttonsExist) {
    console.log('No graded quiz active anymore, removing GPT/Gemini/Web AI buttons');
    removeHelperButtons(document);
  }
}

function removeHelperButtons(targetDocument) {
  ['netacad-ai-helper-btn-gpt', 'netacad-ai-helper-btn-gemini', 'netacad-ai-helper-btn-webai'].forEach((id) => {
    const el = targetDocument.getElementById(id);
    if (el) el.remove();
  });
}

// Wait for page to load with multiple attempts
let checkAttempts = 0;
const maxAttempts = 20;

function tryCheckForQuiz() {
  checkAttempts++;

  checkForQuiz();
  checkForCourseContent();

  const found = document.getElementById('netacad-ai-helper-btn-gpt') || document.getElementById('netacad-ai-walker-btn');
  if (checkAttempts < maxAttempts && !found) {
    setTimeout(tryCheckForQuiz, 500);
  }
}

// Initialize when page is fully loaded
function initialize() {
  console.log('Initializing extension in quiz iframe...');

  // Start checking for quiz
  setTimeout(tryCheckForQuiz, 1000);

  // Also observe for dynamic content changes (for SPA navigation). Both
  // checkForQuiz and checkForCourseContent are idempotent and self-managing
  // (they add their button when it should show, remove it when it
  // shouldn't), so there's no "only check until found once" gate here —
  // both buttons have to be added AND removed repeatedly as the user
  // navigates between reading pages, quizzes, and embedded self-checks
  // within the same session.
  const observer = new MutationObserver(() => {
    checkForQuiz();
    checkForCourseContent();
  });

  // Watch the whole document, not <body>: if the page's app replaces <body>
  // while loading, an observer on the old one never fires again, and the
  // quiz buttons never appeared when the page reopened behind Netacad's long
  // "Checking for course progress" screen (seen live on Ethical Hacker
  // 3.5.3). A light check every 2s is the backup if no mutation fires.
  observer.observe(document.documentElement, {
    childList: true,
    subtree: true
  });
  setInterval(() => {
    checkForQuiz();
    checkForCourseContent();
  }, 2000);
}

// Wait for complete page load (including iframes)
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => {
    console.log('DOM Content Loaded');
    // Wait a bit more for iframe to be ready
    setTimeout(initialize, 500);
  });
} else if (document.readyState === 'interactive') {
  console.log('Document interactive');
  setTimeout(initialize, 500);
} else {
  console.log('Document already complete');
  initialize();
}

// --- Module Walker: outline parsing (main frame only) ---

// Returns the course-content iframe (validated only by having a loaded
// contentDocument), or null if it's not present/loaded yet. Centralizes what
// was previously four separate, unvalidated document.querySelector('iframe')
// calls (checkForCourseContent, locateCurrentOutlineGroupIndex, iframeShowsTopic, and
// walkTopicSections) so that if the page ever has more than one iframe, all
// call sites resolve to the same one consistently.
// Kept cheap intentionally — doesn't require .js-heading to already be
// present, since some callers need the iframe before headings render.
function getAccessibleIframeDoc(iframe) {
  if (!iframe) return null;
  try {
    return iframe.contentDocument || null;
  } catch {
    return null;
  }
}

function getContentIframe() {
  const preferred = document.querySelector('iframe[title="Course content"]');
  if (getAccessibleIframeDoc(preferred)) return preferred;

  const iframes = Array.from(document.querySelectorAll('iframe'));
  const authoringIframe = iframes.find((f) => {
    const src = f.getAttribute ? f.getAttribute('src') || '' : '';
    return src.includes('/authoring-resources/') && getAccessibleIframeDoc(f);
  });
  if (authoringIframe) return authoringIframe;

  const appIframe = iframes.find((f) => {
    const doc = getAccessibleIframeDoc(f);
    return doc && (doc.querySelector('app-root') || doc.querySelector('.js-heading'));
  });
  if (appIframe) return appIframe;

  return iframes.find((f) => !!getAccessibleIframeDoc(f)) || null;
}

// Reads Netacad's own "N of M Questions" badge (confirmed live, e.g. "1 of
// 20 Questions" or "1 do 13 Perguntas") — a much more reliable "which question /
// how many total / did we advance" signal than inferring it from extracted
// question content, and it also doubles as "is a graded quiz currently being
// taken" (this badge only renders during quiz-taking, not on reading pages or
// embedded self-checks). Prefers the language-independent .question-label inside
// <assessment-toolbar-view>, falling back to multilingual regex matching;
// shadowAwareText is needed because the badge's digits and "of"/"Questions" text
// are often split across separate shadow-DOM-nested spans that plain textContent
// can't see across.
//
// This content script instance runs both in the top page (where the quiz
// content lives inside a nested iframe found via getContentIframe) and, via
// all_frames, as its own separate instance inside that content iframe
// itself (where the quiz badge is right there in the local `document`, and
// getContentIframe finds no further nested iframe to descend into). Handle
// both: prefer the nested iframe's document when one exists, otherwise fall
// back to the local document.
function getQuizProgress() {
  const iframe = getContentIframe();
  const targetDoc = iframe ? getAccessibleIframeDoc(iframe) : document;
  if (!targetDoc || !targetDoc.body) return null;

  const view = targetDoc.defaultView;
  const toolbars = findInShadowDOM('assessment-toolbar-view', targetDoc);
  for (const toolbar of toolbars) {
    const labels = findInShadowDOM('.question-label', toolbar);
    for (const label of labels) {
      if (view && typeof view.getComputedStyle === 'function') {
        const style = view.getComputedStyle(label);
        if (style && (style.display === 'none' || style.visibility === 'hidden')) {
          continue;
        }
      }
      const parsed = parseQuestionLabelText(shadowAwareText(label));
      if (parsed) return parsed;
    }
  }

  return parseQuizProgressText(shadowAwareText(targetDoc.body));
}

// Outline sidebar buttons use CSS-Modules-hashed classes overall (see Global
// Constraints), but the un-hashed class *prefix* reliably tells a group
// header apart from a topic regardless of naming convention or completion
// badge — confirmed live across every group shape this course has: numbered
// "Module N" groups, and single-topic named groups ("Final Project", "End
// of Course Survey", "Course Final Exam", a certification exam) that don't
// even always show a badge. Group headers render as
// "nodeInfoContainer--<hash> btnLink--<hash>[ showProgress--<hash>]"; their
// topic(s) render as "subModuleBtn--<hash> btnLink--<hash>". Matching only
// the stable prefix survives the hash changing across deployments.
function isOutlineGroupHeaderButton(button) {
  return /\bnodeInfoContainer/.test(button.className || '');
}
function isOutlineTopicButton(button) {
  return /\bsubModuleBtn/.test(button.className || '');
}

// Locked topics still show their outline "N Prerequisite(s)" chip,
// concatenated onto the button's textContent with no separating space —
// walking into one does nothing but waste a navigation attempt, so they're
// treated like Lab/Practice topics: skipped and surfaced for manual review
// instead of opened.

// The iframe's document.title reliably contains the current topic's title
// as "... | 5.1. Exploiting Network-Based Vulnerabilities" (numbered) or
// "... | Final Project" (plain-named — and confirmed live, a group like
// "Final Project" renders both its own group-header button AND a topic
// button with the identical name right after it, so matching must target
// the *topic* button specifically or it'll resolve to the group itself).
// Finds that topic's enclosing group header's index in allButtons: for
// numbered topics, matches the "Module N" heading directly; for
// plain-named topics, finds the topic-level button by text match and walks
// backward to the nearest preceding group header.
function locateCurrentOutlineGroupIndex(allButtons) {
  const iframe = getContentIframe();
  const iframeDoc = getAccessibleIframeDoc(iframe);
  const iframeTitle = iframeDoc && iframeDoc.title ? iframeDoc.title : '';

  let groupLabel = '';
  let topicTitle = '';
  if (iframeTitle.includes('|')) {
    const parts = iframeTitle.split('|');
    groupLabel = parts[0].trim();
    topicTitle = parts[1].trim();
  } else if (document.title && document.title.includes(' - ')) {
    const dashParts = document.title.split(' - ');
    topicTitle = dashParts[dashParts.length - 1].trim();
  }

  if (!topicTitle) return -1;

  // Match "Module N" anywhere in the string, not followed by another digit
  // (so "Module 1" doesn't match inside "Module 10"), followed by "." or ":".
  const moduleNum = parseOutlineModuleNumber(topicTitle);
  if (moduleNum) {
    const idx = allButtons.findIndex(
      (b) => isOutlineGroupHeaderButton(b) && matchesModuleHeading((b.textContent || '').trim(), moduleNum)
    );
    if (idx !== -1) return idx;
  }

  if (groupLabel) {
    const groupLower = groupLabel.toLowerCase();
    const idx = allButtons.findIndex((b) => {
      if (!isOutlineGroupHeaderButton(b)) return false;
      const headerText = (b.textContent || '').trim().toLowerCase();
      return headerText === groupLower || headerText.startsWith(groupLower);
    });
    if (idx !== -1) return idx;
  }

  const topicButtonIndex = allButtons.findIndex((b) => {
    if (!isOutlineTopicButton(b)) return false;
    const text = (b.textContent || '').trim();
    return text.length > 0 && (text === topicTitle || text.startsWith(topicTitle));
  });
  if (topicButtonIndex === -1) return -1;
  for (let i = topicButtonIndex - 1; i >= 0; i--) {
    if (isOutlineGroupHeaderButton(allButtons[i])) {
      return i;
    }
  }
  return -1;
}

// Group and topic buttons are flat siblings in outline order: a group
// header button, followed by that group's topic buttons, followed by the
// next group header. Confirmed live: each topic button's status
// ("start"/"in progress"/"completed") is NOT part of its textContent — it
// only shows up in the accessible name via a child <img alt="...">, e.g.
// <div class="subModuleStatus--..."><img alt="start" src="..."></div>. Read
// that alt attribute directly rather than parsing it out of textContent.
function getCurrentOutlineGroupTopics() {
  const allButtons = Array.from(document.querySelectorAll('button'));
  const groupIndex = locateCurrentOutlineGroupIndex(allButtons);
  if (groupIndex === -1) {
    throw new Error("Couldn't find the module outline (couldn't determine the current module/section).");
  }

  const groupHeaderButton = allButtons[groupIndex];
  // The currently-active "Module N" group auto-expands (confirmed live:
  // aria-expanded="true" plus an "active" class), but single-topic named
  // groups ("Final Project", "Course Final Exam", a certification exam)
  // don't get that treatment until a topic inside them has actually been
  // visited before — until then their topic buttons exist in the DOM (so
  // extraction below still finds them) but sit at `visibility: hidden`
  // under the collapsed accordion, silently swallowing any click. Expand
  // the group's own header first so its topics are real, clickable
  // elements by the time openTopic() gets to them.
  if (groupHeaderButton.getAttribute('aria-expanded') === 'false') {
    groupHeaderButton.click();
  }

  const topics = [];
  for (let i = groupIndex + 1; i < allButtons.length; i++) {
    if (isOutlineGroupHeaderButton(allButtons[i])) break; // reached the next group
    if (!isOutlineTopicButton(allButtons[i])) continue; // unrelated button in between

    // Plain-named topic (no "N.N." prefix) — e.g. "Final Project", "Final
    // Test", "End of Course Survey", a certification exam. Strip whichever
    // status suffix got concatenated onto the button's textContent with no
    // separating space: either the "N Prerequisite(s)" chip on a locked
    // topic, or an "N / M" sub-item count (confirmed live, e.g. a "PCEP ...
    // Certification Exam" topic showing "0 / 5"), mirroring the same
    // optional fraction the numbered-topic regex above already strips. No
    // numeric id exists for these, so the (cleaned) name doubles as its own
    // match key for iframeShowsTopic below.
    const rawText = (allButtons[i].textContent || '').trim();
    const parsed = parseOutlineTopicText(rawText);
    if (!parsed) continue;

    const statusImg = allButtons[i].querySelector('img[alt]');
    const status = statusImg ? (statusImg.getAttribute('alt') || statusImg.alt || '').trim().toLowerCase() : '';

    topics.push({
      button: allButtons[i],
      number: parsed.number,
      name: parsed.name,
      isCompleted: status === 'completed',
      isLocked: parsed.isLocked,
    });
  }
  return topics;
}

function getRemainingTopicsInCurrentModule() {
  const allTopics = getCurrentOutlineGroupTopics();
  if (allTopics.length === 0) {
    throw new Error("Couldn't find the module outline (no topics found in the current module/section).");
  }
  // Lab/Practice topics are recognizable by their OUTLINE (topic) name and
  // open external tools the walker doesn't support — never open them.
  // Locked topics (still showing their "N Prerequisite(s)" chip) can't be
  // opened yet either. Both are surfaced separately for the caller's
  // manual-review summary instead of dropped silently (see
  // getLabPracticeTopicNamesInCurrentModule).
  return allTopics.filter(
    (t) => !t.isCompleted && !t.isLocked && !isLabOrPracticeName(t.name) && !isSurveyOrFinalExamName(t.name)
  );
}

// Names of incomplete Lab/Practice and locked topics in the current module —
// excluded from the walker's own topic list (see getRemainingTopicsInCurrentModule
// above) but still surfaced by name so the caller can add them to the run's
// final "needs manual review" summary instead of silently dropping them.
function getLabPracticeTopicNamesInCurrentModule() {
  let allTopics;
  try {
    allTopics = getCurrentOutlineGroupTopics();
  } catch {
    return [];
  }
  return allTopics
    .filter((t) => !t.isCompleted && !isSurveyOrFinalExamName(t.name) && (t.isLocked || isLabOrPracticeName(t.name)))
    .map((t) => (t.isLocked ? `${t.name} (locked)` : t.name));
}

function iframeShowsTopic(topicMatchKey) {
  const iframe = getContentIframe();
  const iframeDoc = getAccessibleIframeDoc(iframe);
  if (!iframeDoc || !iframeDoc.title) return false;
  const parts = iframeDoc.title.split('|');
  const topicTitle = parts.length >= 2 ? parts[1].trim() : '';
  if (!topicTitle) return false;
  if (/^\d+\.\d+$/.test(topicMatchKey)) {
    return topicTitle.startsWith(topicMatchKey) && !/\d/.test(topicTitle.charAt(topicMatchKey.length));
  }
  // Plain-named topic (e.g. "Final Project") — no numeric id to bounds-check,
  // compare the whole topic title text instead.
  return topicTitle === topicMatchKey || topicTitle.startsWith(topicMatchKey);
}

async function openTopic(topic) {
  // getCurrentOutlineGroupTopics already fires the group-expand click when
  // needed, but that's a synchronous DOM click against a React-controlled
  // accordion — give its visibility update a moment to actually land before
  // trying to click the (until now hidden) topic button itself. Resolves
  // immediately when the topic was already visible (the common case).
  await waitFor(() => {
    const style = window.getComputedStyle(topic.button);
    return (
      style.visibility !== 'hidden' &&
      topic.button.getBoundingClientRect().height > 0 &&
      !topic.button.disabled
    );
  }, 2000, 30);

  // One plain click, then a full wait. Confirmed live (Ethical Hacker
  // 3.4 → 3.5): a topic can take a couple of seconds to load, and the quick
  // second click robustClick makes after 0.5s landed mid-load, leaving the
  // page on the new topic while the course frame stayed on the old one (the
  // "Couldn't navigate" error, right before the module quiz). If the frame
  // really didn't follow, a second click after the wait brings it along;
  // a trusted click is the last resort.
  // No fixed "settle" delay after this: walkTopicSections does its own
  // dynamic wait for .js-heading to actually render before doing anything else.
  const shown = () => iframeShowsTopic(topic.number);
  if (isStopRequested()) return;
  topic.button.click();
  let navigated = await waitFor(shown, 8000, 100);
  if (!navigated && !isStopRequested()) {
    topic.button.click();
    navigated = await waitFor(shown, 8000, 100);
  }
  if (!navigated && !isStopRequested()) {
    await robustClick(topic.button, shown);
    navigated = await waitFor(shown, 8000, 100);
  }
  if (!navigated && !isStopRequested()) {
    throw new Error(`Couldn't navigate to topic "${topic.name}".`);
  }
}

// --- Module Walker: progress overlay ---

// Generalized so both the module walker and the Web AI quiz auto-solver can
// each show their own floating status/Stop overlay (distinct IDs so the two
// features never clash if somehow both were active).
function createOverlay(targetDocument, options = {}) {
  const {
    overlayId = 'netacad-ai-walker-overlay',
    initialText = 'Auto-Complete Module — starting…',
    onStop = stopModuleWalk,
  } = options;

  let overlay = targetDocument.getElementById(overlayId);
  if (overlay) return overlay;

  overlay = targetDocument.createElement('div');
  overlay.id = overlayId;
  overlay.className = 'ai-walker-overlay';
  overlay.innerHTML =
    `<span class="ai-walker-overlay-status">${initialText}</span>` +
    '<button class="ai-walker-overlay-stop">Stop</button>';
  overlay.querySelector('.ai-walker-overlay-stop').addEventListener('click', onStop);
  targetDocument.body.appendChild(overlay);
  return overlay;
}

function updateOverlay(text, overlayId = 'netacad-ai-walker-overlay') {
  const status = document.querySelector(`#${overlayId} .ai-walker-overlay-status`);
  if (status) status.textContent = text;
}

function removeOverlayAfterDelay(finalText, delayMs = 4000, overlayId = 'netacad-ai-walker-overlay') {
  updateOverlay(finalText, overlayId);
  console.log('📖 Overlay finished:', finalText);
  setTimeout(() => {
    const overlay = document.getElementById(overlayId);
    if (overlay) overlay.remove();
  }, delayMs);
}

// --- Module Walker: section classification + handlers ---

function findInShadowDOMMulti(selector, elements) {
  return elements.reduce((acc, el) => acc.concat(findInShadowDOM(selector, el)), []);
}

// A "section" is a .js-heading element plus every sibling after it up to
// (not including) the next .js-heading sibling.
// True if `el` is (or, via its own shadow DOM, contains) a `.js-heading` —
// used to recognize "the next heading" as a section boundary even when it's
// wrapped in a custom element like <heading-view> rather than exposing the
// class directly on itself.
function elementIsOrContainsHeading(el) {
  if (el.classList && el.classList.contains('js-heading')) return true;
  if (el.shadowRoot) return findInShadowDOM('.js-heading', el.shadowRoot).length > 0;
  return false;
}

// textContent does NOT pierce into descendant elements' own shadow roots —
// and Netacad's real content is often several shadow-DOM levels deep inside
// nested custom elements (e.g. <block-view>, <check-view>). Walk the full
// composed tree (including shadow roots) to get a text signal that actually
// reflects what's rendered, not just an empty light-DOM shell.
function shadowAwareText(el) {
  let text = '';
  function walk(node) {
    if (node.nodeType === Node.TEXT_NODE) {
      text += node.textContent;
      return;
    }
    if (node.shadowRoot) walk(node.shadowRoot);
    if (node.childNodes) node.childNodes.forEach(walk);
  }
  walk(el);
  return text;
}

function normalizeHeadingText(raw) {
  return (raw || '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^(Incomplete|Completed|Incompleto|Conclu[íi]do)\s*/i, '')
    .trim();
}

function getHeadingText(heading) {
  if (!heading) return '';
  const direct = normalizeHeadingText(heading.textContent);
  if (direct) return direct;

  const headingView =
    (heading.closest && heading.closest('heading-view')) ||
    (heading.getRootNode && heading.getRootNode().host);
  const attrTitle = headingView && headingView.getAttribute ? headingView.getAttribute('headingtitle') : '';
  const normalizedAttr = normalizeHeadingText(attrTitle);
  if (normalizedAttr) return normalizedAttr;

  const titleContainer =
    (headingView && headingView.closest && headingView.closest('.component__title, .block__title, .article__title')) ||
    (heading.closest && heading.closest('.component__title, .block__title, .article__title'));
  if (titleContainer) {
    const inner = titleContainer.querySelector('.component__title-inner, .block__title-inner, .article__title-inner');
    const innerText = normalizeHeadingText(inner ? inner.textContent : titleContainer.textContent);
    if (innerText) return innerText;
  }

  return '';
}

const COMPONENT_VIEW_TAGS = new Set([
  'MCQ-VIEW',
  'CHECK-VIEW',
  'MEDIA-VIEW',
  'ACCORDION-VIEW',
  'TABS-VIEW',
  'MATCHING-VIEW',
  'HOTGRAPHIC-VIEW',
  'NARRATIVE-VIEW',
  'FLIPCARD-VIEW',
  'DYNAMIC-GRAPHIC-VIEW',
  'EXPOSE-VIEW',
  'OBJECT-MATCHING-VIEW',
  'CATEGORY-MATCHING-VIEW',
]);

function isHeaderOrTitleContainer(el) {
  const tag = el && el.tagName ? el.tagName.toUpperCase() : '';
  if (tag === 'BASE-VIEW' || tag === 'HEADING-VIEW') return true;
  const cls = (el && el.className) || '';
  return /\b(?:component|block|article)__(?:header|title)/.test(cls);
}

function getSectionContainerForHeading(heading) {
  // First check if this heading lives inside a self-contained component
  // (e.g. <mcq-view>, <media-view>, <accordion-view>, .component__inner).
  // Climbing for siblings without this check stops inside .component__header-inner
  // next to .component__content (missing .mcq__widget and <buttons-view>).
  let compWalk = heading.parentNode;
  for (let depth = 0; depth < 15 && compWalk; depth++) {
    if (compWalk.host) {
      compWalk = compWalk.host;
    }
    const tag = compWalk.tagName ? compWalk.tagName.toUpperCase() : '';
    if (COMPONENT_VIEW_TAGS.has(tag)) {
      return [compWalk];
    }
    if (
      compWalk.classList &&
      (compWalk.classList.contains('component__inner') || compWalk.classList.contains('component'))
    ) {
      let outer = compWalk.parentNode;
      if (outer && outer.host) outer = outer.host;
      const outerTag = outer && outer.tagName ? outer.tagName.toUpperCase() : '';
      return [COMPONENT_VIEW_TAGS.has(outerTag) ? outer : compWalk];
    }
    compWalk = compWalk.parentNode;
  }

  // Netacad uses multiple different markup styles for course content across
  // courses, confirmed live on two different templates:
  //   1. Flat: the heading and its content are direct siblings under one
  //      shared container (heading.parentNode already has many children).
  //   2. Deeply componentized: the heading lives alone inside a tiny
  //      per-item ShadowRoot (e.g. a <heading-view> custom element).
  //      Climbing to that shadow host's parent lands on a decoy: a 2-item
  //      [<heading-view>, title-echo-div] wrapper that's just the visible
  //      title chrome (an a11y label + a decorative "<hr>Title<hr>" render),
  //      NOT real content — confirmed by dumping its innerHTML live. The
  //      REAL per-item content (e.g. a <base-view>'s block__container
  //      sibling) is several more single-child levels and one more shadow
  //      crossing further up.
  // To tell a real content sibling apart from a title-echo one without
  // hardcoding Netacad's specific wrapper class names, compare text: an
  // echo's shadow-aware text is empty or just repeats the heading's own
  // title; real content's is longer/different. Keep climbing through
  // shadow boundaries and single/echo-only-child levels until a level has a
  // sibling with genuinely different content.
  const headingText = getHeadingText(heading);
  function isHeadingEcho(el) {
    const text = normalizeHeadingText(shadowAwareText(el));
    if (!text) return true; // not yet rendered, or genuinely empty — skip past
    if (!headingText) return false;
    return text.includes(headingText) && text.length < headingText.length + 20;
  }

  let anchor = heading;
  let parent = anchor.parentNode;
  for (let depth = 0; depth < 15 && parent; depth++) {
    if (parent.host) {
      // Still inside a component's own internal shadow DOM — always cross,
      // regardless of child count; those are internal template details.
      anchor = parent.host;
      parent = anchor.parentNode;
      continue;
    }
    if (!isHeaderOrTitleContainer(parent) && parent.children && parent.children.length > 1) {
      const hasRealContent = Array.from(parent.children).some(
        (c) => c !== anchor && !isHeadingEcho(c)
      );
      if (hasRealContent) break;
    }
    anchor = parent;
    parent = anchor.parentNode;
  }
  if (!parent || !parent.children) return [heading];

  const siblings = Array.from(parent.children);
  const startIndex = siblings.indexOf(anchor);
  if (startIndex === -1) return [heading];
  let endIndex = siblings.length;
  for (let i = startIndex + 1; i < siblings.length; i++) {
    if (elementIsOrContainsHeading(siblings[i])) {
      endIndex = i;
      break;
    }
  }
  return siblings.slice(startIndex, endIndex);
}

function isGradedQuizSection(sectionName, sectionElements) {
  if (
    findInShadowDOMMulti(
      'assessment-toolbar-view, adaptive-start-screen-view, assessment-block-strip-view, #skip-question, #skip-all-question',
      sectionElements
    ).length > 0 ||
    isSurveyOrFinalExamName(sectionName)
  ) {
    return true;
  }

  const hasMcq = findInShadowDOMMulti('mcq-view', sectionElements).length > 0;
  const hasQuizNav = findInShadowDOMMulti('button, input', sectionElements).some((b) =>
    /skip question|skip all question|pular tudo|ignorar pergunta/i.test(
      (b.textContent || (b.getAttribute && b.getAttribute('aria-label')) || '').trim()
    )
  );
  // Err heavily toward detecting a quiz: requiring the "Skip question" nav
  // control (which may render outside this section's narrow sibling range,
  // or not at all in some layouts) is not sufficient on its own — also treat
  // any section whose heading name looks graded (quiz/exam/checkpoint/
  // assessment) plus an mcq-view as graded. Never touching a graded quiz is
  // the single hard non-goal of the module walker.
  const nameLooksGraded = isGradedSectionName(sectionName);
  return hasMcq && (hasQuizNav || nameLooksGraded);
}

function getRevealButtonsInSection(sectionElements) {
  return findInShadowDOMMulti('button', sectionElements).filter((b) => {
    const text = (b.textContent || '').trim();
    if (
      text.length === 0 ||
      b.classList.contains('btn__action') ||
      b.classList.contains('js-btn-action') ||
      b.classList.contains('btn__feedback') ||
      b.classList.contains('js-btn-feedback') ||
      isExcludedRevealButtonText(text)
    ) {
      return false;
    }
    // Require a positive disclosure signal (expand/collapse ARIA state)
    // instead of treating any non-Submit button as a reveal widget — a PDF
    // download link, external-resource button, or transcript toggle should
    // NOT get escalated to a real trusted click.
    return (
      b.hasAttribute('aria-expanded') ||
      b.hasAttribute('aria-controls') ||
      (b.getAttribute && b.getAttribute('role') === 'tab') ||
      b.hasAttribute('aria-selected') ||
      b.classList.contains('accordion__item-btn') ||
      b.classList.contains('tabs__nav-item-btn') ||
      b.classList.contains('hotgraphic__pin')
    );
  });
}

function getResourceTriggersInSection(sectionElements) {
  const hasInteractiveWidget =
    findInShadowDOMMulti('mcq-view, .matching__widget, video', sectionElements).length > 0;

  const links = findInShadowDOMMulti('a', sectionElements).filter((a) => {
    const href = ((a.getAttribute && a.getAttribute('href')) || '').trim();
    const target = ((a.getAttribute && a.getAttribute('target')) || '').trim();
    // Only real downloads. Plain reference links that open in a new tab
    // (target="_blank" to nmap.org, GitHub, Microsoft Learn) are part of the
    // reading text: the section is completed by reading it, and clicking them
    // only opened stray tabs (confirmed live on Ethical Hacker 3.1 and 3.2).
    return (
      a.hasAttribute('download') ||
      /\.(?:pka|pkt|pdf|zip|docx?|txt)(?:[?#]|$)/i.test(href)
    );
  });

  const buttons = findInShadowDOMMulti('button', sectionElements).filter((b) => {
    const text = (b.textContent || '').trim();
    const aria = (b.getAttribute && b.getAttribute('aria-label')) || '';
    if (
      b.classList.contains('btn__action') ||
      b.classList.contains('js-btn-action') ||
      b.classList.contains('btn__feedback') ||
      b.classList.contains('js-btn-feedback') ||
      b.classList.contains('submit-button') ||
      isExcludedRevealButtonText(text) ||
      /skip|pular|ignorar/i.test(`${text} ${aria}`)
    ) {
      return false;
    }
    const cls = b.className || '';
    if (
      /(?:download|resource|link__btn)/i.test(cls) ||
      /download|baixar|packet\s*tracer/i.test(aria)
    ) {
      return true;
    }
    const hasDownloadIcon = findInShadowDOM('material-icon, span', b).some((iconEl) =>
      /^(?:file_download|download|get_app)$/i.test((iconEl.textContent || '').trim())
    );
    if (hasDownloadIcon) return true;

    if (!hasInteractiveWidget && findInShadowDOM('svg, img', b).length > 0 && text.length > 0) {
      return true;
    }
    return false;
  });

  return [...links, ...buttons];
}

function getFlipcardTriggersInSection(sectionElements) {
  const explicitFronts = findInShadowDOMMulti(
    '.flipcard__item-btn, .flipcard__item-front, .expose__item-btn',
    sectionElements
  );
  if (explicitFronts.length > 0) return explicitFronts;

  const explicitItems = findInShadowDOMMulti(
    '.flipcard__item, .expose__item, [class*="flipcard__item"]',
    sectionElements
  );
  if (explicitItems.length > 0) return explicitItems;

  const graphicContainers = findInShadowDOMMulti(
    '.dynamic-graphic, dynamic-graphic-view, .graphic__widget',
    sectionElements
  );
  if (graphicContainers.length > 0) {
    const clickableCards = findInShadowDOMMulti('button, [role="button"], [tabindex="0"]', graphicContainers).filter(
      (el) => {
        if (
          el.classList.contains('btn__action') ||
          el.classList.contains('js-btn-action') ||
          el.classList.contains('btn__feedback') ||
          el.classList.contains('js-btn-feedback')
        ) {
          return false;
        }
        const text = (el.textContent || '').trim();
        if (isExcludedRevealButtonText(text)) return false;
        return findInShadowDOM('img', el).length > 0;
      }
    );
    if (clickableCards.length > 0) return clickableCards;
  }

  return [];
}

// The [class*="category-item"] style selectors also match each item's
// wrapper and inner text nodes (confirmed live on Ethical Hacker 3.3.3:
// "objectMatching-category-item-container", "-inner", "category-item-text",
// "category-item-number", giving 28 "items" for 4 real ones), which threw
// the left/right pairing out of step so Submit never enabled. Keep only the
// clickable items; failing that, keep only the outermost matches.
function pickClickableMatchingItems(elements) {
  const unique = [...new Set(elements)];
  const clickable = unique.filter(
    (el) =>
      el.tagName === 'BUTTON' ||
      (el.getAttribute && (el.getAttribute('role') === 'button' || el.getAttribute('tabindex') === '0'))
  );
  if (clickable.length >= 2) return clickable;
  return unique.filter((el) => !unique.some((other) => other !== el && other.contains && other.contains(el)));
}

function getLineMatchingPairs(sectionElements) {
  if (findInShadowDOMMulti('mcq-view, matching-dropdown-view', sectionElements).length > 0) {
    return null;
  }

  const left = pickClickableMatchingItems(
    findInShadowDOMMulti(
      '.objectMatching__category-item, .matching__category, [class*="category-item"], [class*="category__item"]',
      sectionElements
    )
  );
  const right = pickClickableMatchingItems(
    findInShadowDOMMulti(
      '.objectMatching__option-item, .matching__option, [class*="option-item"], [class*="option__item"]',
      sectionElements
    )
  );
  if (left.length >= 2 && right.length >= 2) {
    return { left, right };
  }

  const matchingRoots = findInShadowDOMMulti(
    'object-matching-view, category-matching-view, .objectMatching__widget, [class*="objectMatching"], [class*="object-matching"]',
    sectionElements
  );
  if (matchingRoots.length > 0) {
    const colCandidates = findInShadowDOMMulti('ul, ol, div', matchingRoots).filter((container) => {
      if (!container.children || container.children.length < 2) return false;
      const directItems = Array.from(container.children).filter(
        (c) =>
          c.tagName === 'BUTTON' ||
          c.tagName === 'LI' ||
          (c.getAttribute && (c.getAttribute('role') === 'button' || c.getAttribute('tabindex') === '0'))
      );
      return directItems.length >= 2;
    });
    if (colCandidates.length >= 2) {
      const colA = Array.from(colCandidates[0].children);
      const colB = Array.from(colCandidates[1].children);
      if (colA.length >= 2 && colB.length >= 2) {
        return { left: colA, right: colB };
      }
    }
  }

  return null;
}

function classifySection(sectionName, sectionElements) {
  if (isLabOrPracticeName(sectionName)) {
    return 'unknown'; // Labs/Practices open external tools — out of scope.
  }
  // <check-view> is an interactive code-writing/checking exercise (confirmed
  // live: a "SECTION QUIZ" heading whose content was actually a Python code
  // editor with "Check" buttons, not an MCQ) — solving it means writing
  // real code, well outside what this walker can do. Recognize it
  // explicitly so it's skipped immediately instead of wasting a full
  // reading-pause + completion-wait cycle before falling back to "unknown".
  if (findInShadowDOMMulti('check-view', sectionElements).length > 0) {
    return 'unknown';
  }
  if (
    findInShadowDOMMulti('video, media-view, .media__widget', sectionElements).length > 0 ||
    /^\d+(?:\.\d+)*\s*v[íi]deo\s*[-–:]/i.test((sectionName || '').trim())
  ) {
    return 'video';
  }
  if (findInShadowDOMMulti('mcq-view', sectionElements).length > 0) {
    return 'selfCheck';
  }
  if (findInShadowDOMMulti('table-dropdown-view, fillblanks-view', sectionElements).length > 0) {
    return 'tableDropdown';
  }
  if (findInShadowDOMMulti('.matching__widget', sectionElements).length > 0) {
    return 'matching';
  }
  if (getLineMatchingPairs(sectionElements)) {
    return 'lineMatching';
  }
  if (findInShadowDOMMulti('hotgraphic-view, .hotgraphic__widget, .hotgraphic__pin, .hotgraphic__tile', sectionElements).length > 0) {
    return 'hotgraphic';
  }
  if (findInShadowDOMMulti('narrative-view, .narrative__widget, .narrative__controls-right, .carousel__control-next', sectionElements).length > 0) {
    return 'narrative';
  }
  if (getFlipcardTriggersInSection(sectionElements).length > 0) {
    return 'flipcard';
  }
  if (getRevealButtonsInSection(sectionElements).length > 0) {
    return 'clickToReveal';
  }
  if (getResourceTriggersInSection(sectionElements).length > 0) {
    return 'resource';
  }
  return 'reading';
}

// The block or article a heading belongs to. Confirmed live (Ethical Hacker
// 3.2.2, 3.2.4): for an article's title heading, getSectionContainerForHeading
// returns only the title area, so the reading handler scrolled through a
// handful of elements and the article's parts (text, tables, command windows)
// never came on screen. A block heading ("Skills Check") maps to its
// <block-view>; an article title maps to the whole <article-view>.
function getSectionScopeRoot(heading) {
  let node = heading;
  for (let depth = 0; depth < 40 && node; depth++) {
    const tag = node.tagName ? node.tagName.toLowerCase() : '';
    if (tag === 'block-view' || tag === 'article-view') return node;
    node = node.parentNode && node.parentNode.host ? node.parentNode.host : node.parentNode;
  }
  return null;
}

// Closes popups and dialogs left open on the page (hotgraphic pins, notify
// popups, dialogs with a Close button), a few at a time in case closing one
// reveals another. Never touches the extension's own overlay.
async function closeOpenPopups(doc) {
  if (!doc || !doc.body) return;
  for (let round = 0; round < 3; round++) {
    if (isStopRequested()) return;
    if (await closeActivePopup(doc)) continue;
    const dialogs = findInShadowDOM('[role="dialog"], [role="alertdialog"], .notify__popup', doc).filter(
      (d) => isElementVisible(d, doc) && !(d.closest && d.closest('.ai-walker-overlay'))
    );
    const closeBtn = findInShadowDOMMulti('button', dialogs).find((b) => {
      if (b.disabled || !isElementVisible(b, doc)) return false;
      const label = `${(b.getAttribute && b.getAttribute('aria-label')) || ''} ${b.textContent || ''}`.trim();
      return /^(?:close|fechar|cerrar|dismiss|×|x)\b/i.test(label) || /close|fechar|cerrar/i.test(label);
    });
    if (!closeBtn) return;
    await robustClick(closeBtn);
    await delay(150);
  }
}

// While a walk runs, link clicks in the course never open anything (unless
// the "open download and resource links" setting is on): the walker's
// synthetic clicks can land on reference links (confirmed live: a Microsoft
// Learn page opened mid-walk). The background also closes any tab the course
// tab opens during the walk, for links opened by page scripts instead.
const walkLinkGuard = { docs: new Set(), allowLinks: false };

function blockLinkClick(event) {
  if (!moduleWalkState.running) return;
  const path = typeof event.composedPath === 'function' ? event.composedPath() : [event.target];
  const link = path.find((el) => el && el.tagName === 'A' && el.getAttribute && el.getAttribute('href'));
  if (!link) return;
  const href = link.getAttribute('href') || '';
  let leavesSite = false;
  try {
    leavesSite = new URL(href, window.location.href).origin !== window.location.origin;
  } catch {
    leavesSite = false;
  }
  // Same-site links in the outline (the walker opens quizzes through them)
  // stay clickable. Downloads are allowed only when the user opted in.
  const isDownload = link.hasAttribute('download') || /\.(?:pka|pkt|pdf|zip|docx?|txt)(?:[?#]|$)/i.test(href);
  if (isDownload && walkLinkGuard.allowLinks) return;
  const opensElsewhere = link.getAttribute('target') === '_blank' || isDownload || leavesSite;
  if (opensElsewhere) event.preventDefault();
}

function armWalkLinkGuard(doc, allowLinks) {
  walkLinkGuard.allowLinks = Boolean(allowLinks);
  if (!doc || walkLinkGuard.docs.has(doc) || typeof doc.addEventListener !== 'function') return;
  doc.addEventListener('click', blockLinkClick, true);
  walkLinkGuard.docs.add(doc);
}

// Tells the background to close tabs this course tab opens while a walk runs.
function setBackgroundWalkGuard(on) {
  try {
    const sent = chrome.runtime.sendMessage({ action: 'walkGuard', on: Boolean(on) });
    if (sent && typeof sent.catch === 'function') sent.catch(() => {});
  } catch {
    // Extension reloaded under this page; nothing to guard.
  }
}

function disarmWalkLinkGuard() {
  for (const doc of walkLinkGuard.docs) {
    try {
      doc.removeEventListener('click', blockLinkClick, true);
    } catch {
      // Document already gone.
    }
  }
  walkLinkGuard.docs.clear();
}

async function handleReadingSection(sectionElements) {
  // Confirmed live (Ethical Hacker 3.3.4): command-window and similar
  // components only mark themselves complete after sitting on screen for a
  // moment, so a single smooth scroll to the section's end flies past them
  // and the section stays incomplete. Bring each unfinished component into
  // view and give it up to 2s to complete before moving on. Only real
  // components carry a layout class (is-full/is-left/is-right); their inner
  // ".component" wrappers never complete, so they are left out.
  const isRealComponent = (c) =>
    c.classList.contains('is-full') || c.classList.contains('is-left') || c.classList.contains('is-right');

  // Lab launchers (confirmed live, Ethical Hacker 3.1.4 "Lab - Using OSINT
  // Tools"): a <pagetracer-view> button that opens the lab instructions in a
  // popup with a Close button. Opening it completes that part; the popup is
  // closed right away.
  for (const launcher of [...new Set(findInShadowDOMMulti('pagetracer-view', sectionElements))]) {
    if (isStopRequested()) break;
    const part = findInShadowDOM('.component', launcher).find(isRealComponent);
    if (part && part.classList.contains('is-complete')) continue;
    const button = findInShadowDOM('button', launcher)[0];
    if (!button) continue;
    if (launcher.scrollIntoView) launcher.scrollIntoView({ block: 'center' });
    button.click();
    if (part) await waitFor(() => part.classList.contains('is-complete'), 2000, 50);
    await delay(300);
    await closeOpenPopups(button.ownerDocument || document);
  }

  const pending = [...new Set(findInShadowDOMMulti('.component', sectionElements))].filter(
    (c) => !c.classList.contains('is-complete') && isRealComponent(c)
  );
  for (const component of pending) {
    if (isStopRequested()) break;
    if (component.scrollIntoView) {
      component.scrollIntoView({ block: 'center' });
    }
    if (await waitFor(() => component.classList.contains('is-complete'), 800, 50)) continue;
    // Confirmed live (Ethical Hacker 3.1.5): a command window taller than
    // the screen tracks each output line as it passes on screen, so it never
    // completes from one centred view. Scroll through it in small steps.
    await scrollThroughComponent(component);
    await waitFor(() => component.classList.contains('is-complete'), 1500, 50);
  }

  const target = sectionElements[sectionElements.length - 1] || sectionElements[0];
  await smoothScrollIntoView(target);
  return true;
}

// Scrolls the page from just above `component` to just past its bottom in
// steps of a quarter screen, pausing briefly at each step.
async function scrollThroughComponent(component) {
  const doc = component.ownerDocument;
  const scroller = doc && (doc.scrollingElement || doc.documentElement);
  if (!scroller || typeof component.getBoundingClientRect !== 'function') return;
  const view = doc.defaultView || {};
  const viewHeight = view.innerHeight || 600;
  const rect = component.getBoundingClientRect();
  const start = scroller.scrollTop + rect.top - viewHeight * 0.25;
  const end = scroller.scrollTop + rect.top + rect.height - viewHeight * 0.5;
  const step = Math.max(60, Math.round(viewHeight * 0.25));
  for (let y = start; y <= end + step; y += step) {
    if (isStopRequested() || component.classList.contains('is-complete')) return;
    scroller.scrollTop = Math.max(0, Math.round(y));
    await delay(120);
  }
}

// A real animated scroll (not an instant jump) — confirmed live: Netacad's
// own "seen" tracking for reading sections reliably fires on a manual,
// gradual scroll but is flaky after an instant scrollIntoView({behavior:
// 'auto'}) jump, most likely because it needs actual incremental scroll
// events as the section passes through the viewport rather than teleporting
// straight there. `behavior: 'smooth'` gets the browser to animate it with
// real scroll events, matching manual scrolling; this then waits for that
// animation to actually settle (polled via rAF, not a fixed guess) so the
// caller doesn't move on before the scroll — and whatever tracking it
// triggers — has finished.
async function smoothScrollIntoView(target, block = 'end') {
  if (!target || !target.scrollIntoView) return;

  const scroller = target.ownerDocument.documentElement;
  const before = scroller.scrollTop;
  target.scrollIntoView({ block, behavior: 'smooth' });

  // Nothing to wait for if this scroll position was already on screen.
  await new Promise((r) => requestAnimationFrame(r));
  if (scroller.scrollTop === before) return;

  let lastTop = scroller.scrollTop;
  let stableTicks = 0;
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    await new Promise((r) => requestAnimationFrame(r));
    const top = scroller.scrollTop;
    if (Math.abs(top - lastTop) < 0.5) {
      stableTicks++;
      if (stableTicks >= 4) break;
    } else {
      stableTicks = 0;
    }
    lastTop = top;
  }
}

async function handleClickToRevealSection(sectionElements) {
  // Keep this filter identical to classifySection's — both must agree on
  // what counts as a disclosure widget.
  const revealButtons = getRevealButtonsInSection(sectionElements);
  for (const btn of revealButtons) {
    // No extra fixed delay after this — robustClick's own verify already
    // confirms the disclosure actually opened (aria-expanded/is-open) before
    // returning, so there's nothing left to wait for here.
    await robustClick(
      btn,
      () =>
        btn.getAttribute('aria-expanded') === 'true' ||
        btn.getAttribute('aria-selected') === 'true' ||
        btn.classList.contains('is-open') ||
        btn.classList.contains('is-selected') ||
        btn.classList.contains('is-visited')
    );
  }
  return true;
}

async function handleResourceSection(sectionElements) {
  const scrollTarget = sectionElements[sectionElements.length - 1] || sectionElements[0];
  await smoothScrollIntoView(scrollTarget);

  const triggers = getResourceTriggersInSection(sectionElements);
  if (triggers.length === 0) return false;

  for (const trigger of triggers) {
    await robustClick(trigger);
  }

  await delay(1000);
  try {
    await chrome.runtime.sendMessage({ action: 'refocusOriginTab' });
  } catch {
    // Ignore refocus failure outside extension context.
  }

  return true;
}

function findActionSubmitButtons(containers) {
  return findInShadowDOMMulti('button', containers).filter((b) => {
    if (
      b.classList.contains('btn__feedback') ||
      b.classList.contains('js-btn-feedback') ||
      b.classList.contains('btn__reset') ||
      b.classList.contains('btn__marking')
    ) {
      return false;
    }
    const text = (b.textContent || '').trim();
    if (/feedback|coment[áa]rios|redefinir|reset|correct\s+answer|resposta\s+correta/i.test(text)) {
      return false;
    }
    const aria = (b.getAttribute && b.getAttribute('aria-label')) || '';
    return (
      b.classList.contains('js-btn-action') ||
      b.classList.contains('submit-button') ||
      b.classList.contains('btn__action') ||
      /^(?:submit|enviar|submeter)\b/i.test(aria.trim()) ||
      isSubmitButtonText(text)
    );
  });
}

async function closeActivePopup(doc = document) {
  if (!doc || !doc.body) return false;
  const closeBtn = findInShadowDOM(
    '.hotgraphic-popup__close, .notify__close-btn, .notify__popup button, .hotgraphic-popup button',
    doc
  ).find((b) => {
    if (!isElementVisible(b, doc) || b.disabled) return false;
    if (b.classList.contains('hotgraphic-popup__close') || b.classList.contains('notify__close-btn')) {
      return true;
    }
    const label = ((b.getAttribute && b.getAttribute('aria-label')) || b.textContent || '').trim();
    return /^(?:close|fechar|×|x)$/i.test(label) || /close|fechar/i.test(label);
  });
  if (!closeBtn) return false;
  await robustClick(closeBtn);
  await delay(150);
  return true;
}

function findVisiblePopupNextButton(doc = document) {
  if (!doc || !doc.body) return null;
  return (
    findInShadowDOM(
      '.hotgraphic-popup__controls.next, .hotgraphic-popup__controls--next, .notify__popup button, .hotgraphic-popup button',
      doc
    ).find((b) => {
      if (!isElementVisible(b, doc) || b.disabled || b.classList.contains('is-disabled') || b.classList.contains('u-display-none')) {
        return false;
      }
      if (
        b.classList.contains('next') ||
        b.classList.contains('hotgraphic-popup__controls--next')
      ) {
        return true;
      }
      const label = ((b.getAttribute && b.getAttribute('aria-label')) || b.textContent || '').trim();
      return /next|pr[óo]ximo|avan[çc]ar/i.test(label);
    }) || null
  );
}

async function handleHotgraphicSection(sectionElements) {
  const scrollTarget = sectionElements[sectionElements.length - 1] || sectionElements[0];
  await smoothScrollIntoView(scrollTarget);

  const pins = findInShadowDOMMulti('.hotgraphic__pin, .hotgraphic__tile, .hotgraphic-pin, button', sectionElements).filter(
    (b) => {
      if (
        b.classList.contains('btn__action') ||
        b.classList.contains('js-btn-action') ||
        b.classList.contains('btn__feedback') ||
        b.classList.contains('js-btn-feedback') ||
        b.classList.contains('hotgraphic-popup__close')
      ) {
        return false;
      }
      const text = (b.textContent || '').trim();
      return !isExcludedRevealButtonText(text);
    }
  );
  if (pins.length === 0) return false;

  const doc = (pins[0] && pins[0].ownerDocument) || document;
  await robustClick(pins[0]);

  const popupOpened = await waitFor(
    () => !!findVisiblePopupNextButton(doc) || findInShadowDOM('.hotgraphic-popup__close, .notify__close-btn', doc).some((el) => isElementVisible(el, doc)),
    800,
    50
  );

  if (popupOpened) {
    const maxNext = Math.max(pins.length + 2, 12);
    for (let step = 0; step < maxNext; step++) {
      const nextBtn = findVisiblePopupNextButton(doc);
      if (!nextBtn) break;
      await robustClick(nextBtn);
      await delay(250);
    }
    await closeActivePopup(doc);
  }

  for (let i = 1; i < pins.length; i++) {
    if (pins[i].classList.contains('is-visited')) continue;
    await robustClick(pins[i]);
    await delay(250);
    await closeActivePopup(doc);
  }

  return true;
}

async function handleNarrativeSection(sectionElements) {
  const scrollTarget = sectionElements[sectionElements.length - 1] || sectionElements[0];
  await smoothScrollIntoView(scrollTarget);

  let clickedAny = false;
  for (let step = 0; step < 20; step++) {
    const nextBtn = findInShadowDOMMulti(
      '.narrative__controls-right, .narrative__controls.right, .carousel__control-next, button',
      sectionElements
    ).find((b) => {
      const doc = (b && b.ownerDocument) || document;
      if (!isElementVisible(b, doc) || b.disabled || b.classList.contains('is-disabled') || b.classList.contains('u-display-none')) {
        return false;
      }
      if (
        b.classList.contains('narrative__controls-right') ||
        b.classList.contains('carousel__control-next') ||
        (b.classList.contains('narrative__controls') && b.classList.contains('right'))
      ) {
        return true;
      }
      const label = ((b.getAttribute && b.getAttribute('aria-label')) || b.textContent || '').trim();
      return /next|pr[óo]ximo|avan[çc]ar/i.test(label);
    });
    if (!nextBtn) break;
    await robustClick(nextBtn);
    clickedAny = true;
    await delay(300);
  }

  const dots = findInShadowDOMMulti('.narrative__progress, .narrative__indicators button', sectionElements);
  for (const dot of dots) {
    if (dot.classList.contains('is-visited') || dot.classList.contains('is-selected')) continue;
    await robustClick(dot);
    clickedAny = true;
    await delay(200);
  }

  return clickedAny;
}

async function handleFlipcardSection(sectionElements) {
  const scrollTarget = sectionElements[sectionElements.length - 1] || sectionElements[0];
  await smoothScrollIntoView(scrollTarget);

  const cards = getFlipcardTriggersInSection(sectionElements);
  if (cards.length === 0) return false;

  const doc = (cards[0] && cards[0].ownerDocument) || document;
  for (const card of cards) {
    await robustClick(card);
    await delay(250);
    await closeActivePopup(doc);
  }
  return true;
}

async function handleLineMatchingSection(sectionElements) {
  const scrollTarget = sectionElements[sectionElements.length - 1] || sectionElements[0];
  await smoothScrollIntoView(scrollTarget);

  const pairs = getLineMatchingPairs(sectionElements);
  if (!pairs) return false;

  const count = Math.min(pairs.left.length, pairs.right.length);
  for (let i = 0; i < count; i++) {
    await robustClick(pairs.left[i]);
    await delay(150);
    await robustClick(pairs.right[i]);
    await delay(150);
  }

  const submitButtons = findActionSubmitButtons(sectionElements);
  await waitFor(() => submitButtons.some((b) => !b.disabled), 500, 30);
  for (const btn of submitButtons) {
    if (!btn.disabled) {
      await robustClick(btn, () => btn.disabled);
    }
  }

  await delay(600);
  await recoverObjectMatchingFromAnswer(sectionElements);
  return true;
}

// Object matching (confirmed live, Ethical Hacker 3.3.3 / 3.3.5): an answer
// guessed in screen order is usually wrong, and a wrong submit leaves the
// part incomplete. After a submit the exercise offers "Show correct answer",
// which puts each description's correct category letter on screen. Read
// those, Reset, pair them up again and Submit, with no AI needed. Also covers
// an exercise left wrongly submitted by an earlier run.
async function recoverObjectMatchingFromAnswer(sectionElements) {
  const parts = () => ({
    cats: findInShadowDOMMulti('button.objectMatching-category-item', sectionElements),
    opts: findInShadowDOMMulti('button.objectMatching-option-item', sectionElements),
  });
  const letterOf = (b) => ((findInShadowDOM('.category-item-number', b)[0] || {}).textContent || '').trim();
  const textOf = (b) => ((findInShadowDOM('.category-item-text', b)[0] || {}).textContent || '').replace(/\s+/g, ' ').trim();
  const realParts = () =>
    findInShadowDOMMulti('.component', sectionElements).filter(
      (c) => c.classList.contains('is-full') || c.classList.contains('is-left') || c.classList.contains('is-right')
    );
  const button = (re) =>
    findInShadowDOMMulti('button', sectionElements).find((b) => !b.disabled && re.test((b.textContent || '').trim()));

  if (parts().opts.length === 0) return false;
  if (realParts().length > 0 && realParts().every((c) => c.classList.contains('is-complete'))) return true;

  const show = button(/^show\s+correct\s+answer$/i);
  if (!show || isStopRequested()) return false;
  await robustClick(show);
  await delay(600);
  const answer = parts()
    .opts.map((o) => ({ text: textOf(o), letter: letterOf(o) }))
    .filter((a) => a.text && a.letter);
  if (answer.length === 0) return false;

  const reset = button(/^reset$/i);
  if (!reset || isStopRequested()) return false;
  await robustClick(reset);
  await delay(800);

  for (const a of answer) {
    if (isStopRequested()) return false;
    const cat = parts().cats.find((b) => letterOf(b) === a.letter);
    const opt = parts().opts.find((b) => textOf(b) === a.text);
    if (!cat || !opt) continue;
    cat.click();
    await delay(200);
    opt.click();
    await delay(200);
  }
  return submitWithin(sectionElements);
}

function findShowAnswerButton(containers) {
  return (
    findInShadowDOMMulti('button', containers).find((b) => {
      if (b.disabled || b.classList.contains('is-disabled')) return false;
      const text = (b.textContent || '').trim();
      const aria = (b.getAttribute && b.getAttribute('aria-label')) || '';
      return (
        b.classList.contains('btn__marking') ||
        b.classList.contains('js-btn-marking') ||
        b.classList.contains('btn__model-answer') ||
        /mostrar\s+resposta|show\s+(?:correct|model)\s+answer/i.test(`${text} ${aria}`)
      );
    }) || null
  );
}

function findResetButton(containers) {
  return (
    findInShadowDOMMulti('button', containers).find((b) => {
      if (b.disabled || b.classList.contains('is-disabled')) return false;
      const text = (b.textContent || '').trim();
      const aria = (b.getAttribute && b.getAttribute('aria-label')) || '';
      return (
        b.classList.contains('btn__reset') ||
        b.classList.contains('js-btn-reset') ||
        /redefinir|reset|tentar\s+novamente|try\s+again/i.test(`${text} ${aria}`)
      );
    }) || null
  );
}

function isScopeMarkedCorrect(containers) {
  const candidates = findInShadowDOMMulti('.mcq__inner, .component__inner, mcq-view', containers);
  for (const el of [...containers, ...candidates]) {
    if (!el || !el.classList) continue;
    if (el.classList.contains('is-correct') && !el.classList.contains('is-incorrect')) {
      return true;
    }
  }
  return false;
}

function getSelfCheckQuestionText(containers) {
  const bodyEl = findInShadowDOMMulti('.mcq__body-inner, .component__body-inner', containers)[0];
  return bodyEl ? (bodyEl.textContent || '').trim() : '';
}

// Formative/embedded self-checks (radio/checkbox groups). Per the design
// spec's explicit decision, any attempted answer is enough — these are
// ungraded and only need to be attempted to complete the section.
// Here we also attempt locally with zero AI API tokens, and if feedback
// reveals "Mostrar resposta" + "Redefinir", recover the correct answer.
async function handleSelfCheckSection(sectionElements) {
  const mcqViews = findInShadowDOMMulti('mcq-view', sectionElements);
  const scopes = mcqViews.length > 0 ? mcqViews.map((m) => [m]) : [sectionElements];
  let anyHandled = false;

  for (const scope of scopes) {
    const items = findInShadowDOMMulti('.mcq__item', scope);
    if (items.length === 0) continue;
    anyHandled = true;

    if (isScopeMarkedCorrect(scope)) continue;

    const questionText = getSelfCheckQuestionText(scope);
    const submitButtons = findActionSubmitButtons(scope);
    const itemsByGroup = new Map();
    for (const item of items) {
      const input = item.querySelector('input');
      const groupKey = input && input.name ? input.name : item.parentElement;
      if (!itemsByGroup.has(groupKey)) {
        itemsByGroup.set(groupKey, []);
      }
      itemsByGroup.get(groupKey).push(item);
    }

    for (const groupItems of itemsByGroup.values()) {
      const firstInput = groupItems[0] && groupItems[0].querySelector('input');
      const isCheckbox = firstInput && firstInput.type === 'checkbox';
      if (!isCheckbox) {
        const alreadyChecked = groupItems.some((item) => {
          const inp = item.querySelector('input');
          return inp && inp.checked;
        });
        if (!alreadyChecked && groupItems[0]) {
          const inp = groupItems[0].querySelector('input');
          const clickTarget = groupItems[0].querySelector('label.mcq__item-label, label') || groupItems[0];
          await robustClick(clickTarget, () => !inp || inp.checked);
        }
      } else {
        const targetCount = Math.min(groupItems.length, detectRequiredAnswers(questionText));
        let checkedCount = groupItems.filter((item) => {
          const inp = item.querySelector('input');
          return inp && inp.checked;
        }).length;
        for (const item of groupItems) {
          if (checkedCount >= targetCount) break;
          const inp = item.querySelector('input');
          if (inp && inp.checked) continue;
          const clickTarget = item.querySelector('label.mcq__item-label, label') || item;
          await robustClick(clickTarget, () => !inp || inp.checked);
          checkedCount++;
        }
      }
    }

    await waitFor(() => submitButtons.some((b) => !b.disabled), 500, 30);
    for (const btn of submitButtons) {
      if (!btn.disabled) {
        await robustClick(btn, () => btn.disabled);
      }
    }

    await waitFor(
      () => isScopeMarkedCorrect(scope) || !!findShowAnswerButton(scope) || !!findResetButton(scope),
      600,
      50
    );

    if (isScopeMarkedCorrect(scope)) continue;

    // Path A: Show correct answer -> read marked indices -> Reset -> select correct -> Submit
    const showAnswerBtn = findShowAnswerButton(scope);
    if (showAnswerBtn) {
      await robustClick(showAnswerBtn);
      await delay(250);
      const revealedItems = findInShadowDOMMulti('.mcq__item', scope);
      const correctIndices = [];
      revealedItems.forEach((item, idx) => {
        const inp = item.querySelector('input');
        if (
          item.classList.contains('is-correct') ||
          item.classList.contains('is-selected') ||
          (inp && inp.checked)
        ) {
          correctIndices.push(idx);
        }
      });

      const resetBtn = findResetButton(scope);
      if (correctIndices.length > 0 && resetBtn) {
        await robustClick(resetBtn);
        await delay(300);
        const freshItems = findInShadowDOMMulti('.mcq__item', scope);
        for (const idx of correctIndices) {
          const targetItem = freshItems[idx];
          if (!targetItem) continue;
          const inp = targetItem.querySelector('input');
          if (inp && inp.checked) continue;
          const clickTarget = targetItem.querySelector('label.mcq__item-label, label') || targetItem;
          await robustClick(clickTarget, () => !inp || inp.checked);
        }
        const freshSubmitButtons = findActionSubmitButtons(scope);
        await waitFor(() => freshSubmitButtons.some((b) => !b.disabled), 500, 30);
        for (const btn of freshSubmitButtons) {
          if (!btn.disabled) {
            await robustClick(btn, () => btn.disabled);
          }
        }
      }
      continue;
    }

    // Path B: Single-choice radio retry via Reset (no Show Answer button available)
    if (itemsByGroup.size === 1) {
      const onlyGroup = Array.from(itemsByGroup.values())[0];
      const firstInput = onlyGroup[0] && onlyGroup[0].querySelector('input');
      const isRadio = !firstInput || firstInput.type !== 'checkbox';
      if (isRadio) {
        for (let tryIdx = 1; tryIdx < Math.min(onlyGroup.length, 6); tryIdx++) {
          if (isScopeMarkedCorrect(scope)) break;
          const resetBtn = findResetButton(scope);
          if (!resetBtn) break;
          await robustClick(resetBtn);
          await delay(250);
          const freshItems = findInShadowDOMMulti('.mcq__item', scope);
          const nextItem = freshItems[tryIdx];
          if (!nextItem) break;
          const inp = nextItem.querySelector('input');
          const clickTarget = nextItem.querySelector('label.mcq__item-label, label') || nextItem;
          await robustClick(clickTarget, () => !inp || inp.checked);
          const freshSubmitButtons = findActionSubmitButtons(scope);
          await waitFor(() => freshSubmitButtons.some((b) => !b.disabled), 500, 30);
          for (const btn of freshSubmitButtons) {
            if (!btn.disabled) {
              await robustClick(btn, () => btn.disabled);
            }
          }
          await waitFor(() => isScopeMarkedCorrect(scope) || !!findResetButton(scope), 500, 50);
        }
      }
    }
  }

  return anyHandled;
}

// --- Module walker: videos, Skills Check dropdowns, Lab Surveys ---

// Confirmed live (Ethical Hacker 3.2 "Video Demonstration", an 8 minute
// video): the player only creates its <video> once Play is pressed, and the
// section completes when the video really plays to its end. Watching from
// the start is not needed: mute it, jump to the last 3 seconds and let it
// finish on its own (a real "ended", not a dispatched fake event).
async function handleVideoSection(sectionElements) {
  const players = findInShadowDOMMulti('media-view', sectionElements);
  const scopes = players.length > 0 ? players : sectionElements;
  let anyPlayed = false;

  for (const scope of scopes) {
    if (moduleWalkState.stopRequested) break;
    if (scope.scrollIntoView) scope.scrollIntoView({ block: 'center' });

    let video = findInShadowDOM('video', scope)[0];
    if (!video) {
      const playButton =
        findInShadowDOM('.vjs-big-play-button', scope)[0] ||
        findInShadowDOM('button', scope).find((b) => /^play\b/i.test((b.getAttribute('aria-label') || '').trim()));
      if (!playButton) continue;
      playButton.click();
      await waitFor(() => !!(video = findInShadowDOM('video', scope)[0]), 6000, 100);
    }
    if (!video) continue;

    await waitFor(() => Number.isFinite(video.duration) && video.duration > 0, 5000, 100);
    if (!(video.duration > 0)) continue;

    video.muted = true;
    if (video.duration > 5) {
      video.currentTime = video.duration - 3;
    }
    try {
      await video.play();
    } catch {
      // Autoplay refusal: the waitFor below just times out and the section
      // is listed for review.
    }
    // Never watched in full: if the last seconds don't play to an end
    // quickly, the video is left for manual review.
    await waitFor(() => video.ended, 8000, 100);
    if (isStopRequested()) {
      if (typeof video.pause === 'function') video.pause();
      break;
    }
    anyPlayed = anyPlayed || video.ended;
  }
  return anyPlayed;
}

function getDropdownItems(container) {
  return findInShadowDOM('.dropdown__item.js-dropdown-list-item', container);
}

function dropdownItemText(item) {
  // Whitespace is folded first: the screen-reader suffix (", 3 of 3, not
  // selected") follows a line break, which ".*$" can't match across, so the
  // raw text used to leak into prompts and fail option matching (seen live
  // on Ethical Hacker 3.2.10).
  return (item.textContent || '').replace(/\s+/g, ' ').replace(/,\s*\d+\s*(?:of|de|do)\s*\d+.*$/i, '').trim();
}

// Picks `optionText` in the dropdown inside `container`. Confirmed live on
// table-dropdown slots: the option list is already in the page while closed,
// and a plain click on the hidden item selects it. If that doesn't register,
// open the dropdown first and click the now-visible item (never a trusted
// click on a hidden item: its coordinates would land on something else).
async function pickDropdownOption(container, optionText) {
  const button = findInShadowDOM('.dropdown__btn.js-dropdown-btn', container)[0];
  if (!button) return false;
  const picked = () => (button.textContent || '').includes(optionText) && !isNotSelectedDropdownText(button.textContent || '');

  if (isStopRequested()) return false;
  const hiddenItem = getDropdownItems(container).find((it) => dropdownItemText(it) === optionText);
  if (hiddenItem) {
    hiddenItem.click();
    if (await waitFor(picked, 500, 30)) return true;
  }

  await robustClick(button, () => button.getAttribute('aria-expanded') === 'true');
  let visible = [];
  await waitFor(() => {
    visible = getDropdownItems(container).filter((it) => it.offsetParent !== null);
    if (visible.length === 0) {
      visible = getDropdownItems(container.ownerDocument || document).filter((it) => it.offsetParent !== null);
    }
    return visible.length > 0;
  }, 1000, 30);
  const target = visible.find((it) => dropdownItemText(it) === optionText);
  if (!target) return false;
  return robustClick(target, picked);
}

async function submitWithin(scopes) {
  const submitButtons = findActionSubmitButtons(scopes);
  await waitFor(() => submitButtons.some((b) => !b.disabled), 1000, 30);
  let clicked = false;
  for (const btn of submitButtons) {
    if (!btn.disabled) {
      await robustClick(btn, () => btn.disabled);
      clicked = true;
    }
  }
  return clicked;
}

// Lab "Skills Check" (confirmed live, Ethical Hacker 3.2.6): a
// <table-dropdown-view> question such as "construct the nmap command that
// created the output below", one dropdown per command part. These need real
// answers, so each one goes to the AI chosen in the popup (same matching
// request and answer format as the quiz buttons); with no AI available the
// section is left for review.
async function handleTableDropdownSection(sectionElements, aiProvider) {
  // Also fill-in-the-blanks Skills Checks (confirmed live, Ethical Hacker
  // 3.2.10: <fillblanks-view>, a sentence with one dropdown per blank).
  const views = findInShadowDOMMulti('table-dropdown-view, fillblanks-view', sectionElements);
  let anyAnswered = false;

  for (const view of views) {
    if (moduleWalkState.stopRequested) break;
    if (view.scrollIntoView) view.scrollIntoView({ block: 'center' });

    const isBlanks = (view.tagName || '').toLowerCase() === 'fillblanks-view';
    const textParts = findInShadowDOM('.component__body-inner, .component__instruction-inner', view).map((el) =>
      (el.textContent || '').trim()
    );
    if (isBlanks) {
      // The sentence with its blanks (the dropdown text itself is left out)
      const sentence = findInShadowDOM('.fillblanks__item', view)[0];
      if (sentence) textParts.push(`Sentence with blanks: ${(sentence.textContent || '').replace(/\s+/g, ' ').trim()}`);
    }
    const question = [...new Set(textParts.filter(Boolean))].join('\n');
    // Looked up afresh when needed: Reset rebuilds the dropdowns, and clicks
    // on the old (removed) ones do nothing.
    const getSlots = () =>
      isBlanks
        ? findInShadowDOM('.fillblanks__select-container', view)
        : findInShadowDOM('table-dropdown-options-view', view);
    const slots = getSlots();
    const rows = slots.map((slot, index) => ({
      index,
      prompt:
        index === 0
          ? `${question}\n\nDropdown 1 of ${slots.length}`
          : `Dropdown ${index + 1} of ${slots.length}`,
      options: getDropdownItems(slot).map(dropdownItemText).filter(Boolean),
    }));
    if (rows.length === 0 || rows.some((r) => r.options.length === 0)) continue;

    // Already answered correctly (or left wrong by an earlier run): no new attempt
    if (await recoverDropdownsFromAnswer(view, getSlots, { onlyIfSubmitted: true })) {
      anyAnswered = true;
      continue;
    }

    if (!aiProvider) {
      // No AI: guess the first option everywhere; the correct answer shown
      // after the submit fixes it below.
      for (let i = 0; i < slots.length; i++) await pickDropdownOption(slots[i], rows[i].options[0]);
      if (await submitWithin([view])) anyAnswered = true;
      await delay(600);
      await recoverDropdownsFromAnswer(view, getSlots);
      continue;
    }

    let response;
    try {
      response = await untilStopped(
        chrome.runtime.sendMessage({ action: 'getAnswer', isMatching: true, rows, modelType: aiProvider, images: [] })
      );
    } catch (error) {
      console.error('❌ Skills Check AI request failed:', error);
      continue;
    }
    if (isStopRequested() || (response && response.stopped)) break;
    if (!response || !response.success || !Array.isArray(response.rowAnswers)) {
      console.warn('⚠️ Skills Check: no usable AI answer', response && response.error);
      continue;
    }

    for (const answer of response.rowAnswers) {
      const slot = slots[answer.index];
      if (slot) await pickDropdownOption(slot, answer.option);
    }
    if (await submitWithin([view])) anyAnswered = true;
    // Confirmed live (3.2.10): the AI can be wrong (it chose "0" bytes, the
    // answer is 262144) and a wrong submit leaves the part incomplete.
    await delay(600);
    await recoverDropdownsFromAnswer(view, getSlots);
  }
  return anyAnswered;
}

// After a submit, a dropdown question offers "Show correct answer", which
// fills each dropdown with its correct choice (shown as "selected <choice>").
// Read those, Reset, pick them again and Submit. Returns true when the part
// ends up complete. With onlyIfSubmitted, does nothing unless the question
// was already submitted (no Submit button left to press).
async function recoverDropdownsFromAnswer(view, getSlots, { onlyIfSubmitted = false } = {}) {
  const isReal = (c) => c.classList.contains('is-full') || c.classList.contains('is-left') || c.classList.contains('is-right');
  const parts = () => findInShadowDOM('.component', view).filter(isReal);
  const allDone = () => parts().length > 0 && parts().every((c) => c.classList.contains('is-complete'));
  const button = (re) => findInShadowDOM('button', view).find((b) => !b.disabled && re.test((b.textContent || '').trim()));

  if (allDone()) return true;
  if (onlyIfSubmitted && button(/^submit$/i)) return false;

  const show = button(/^show\s+correct\s+answer$/i);
  if (!show || isStopRequested()) return false;
  await robustClick(show);
  await delay(600);
  const shown = getSlots().map((slot) => {
    const b = findInShadowDOM('.dropdown__btn.js-dropdown-btn', slot)[0];
    return b ? (b.textContent || '').replace(/\s+/g, ' ').trim().replace(/^selected\s+/i, '') : '';
  });
  if (shown.some((v) => !v || isNotSelectedDropdownText(v))) return false;

  const reset = button(/^reset$/i);
  if (!reset || isStopRequested()) return false;
  await robustClick(reset);
  await delay(800);
  const freshSlots = getSlots();
  for (let i = 0; i < freshSlots.length && i < shown.length; i++) {
    if (isStopRequested()) return false;
    await pickDropdownOption(freshSlots[i], shown[i]);
  }
  await submitWithin([view]);
  await waitFor(allDone, 2000, 100);
  return allDone();
}

// "Lab Survey" (opt-in only): Likert rows from Strongly Disagree to Strongly
// Agree. Every row gets the middle option (Neutral on a 5-point scale).
async function handleSurveySection(sectionElements) {
  const rows = findInShadowDOMMulti('matching-dropdown-view', sectionElements);
  if (rows.length === 0) return false;

  for (const row of rows) {
    if (moduleWalkState.stopRequested) return false;
    let options = getDropdownItems(row).map(dropdownItemText).filter(Boolean);
    if (options.length === 0) {
      // Option list not rendered inside the row: open it to read it.
      const button = findInShadowDOM('.dropdown__btn.js-dropdown-btn', row)[0];
      if (!button) continue;
      await robustClick(button, () => button.getAttribute('aria-expanded') === 'true');
      await waitFor(() => {
        options = getDropdownItems(row.ownerDocument || document)
          .filter((it) => it.offsetParent !== null)
          .map(dropdownItemText)
          .filter(Boolean);
        return options.length > 0;
      }, 1000, 30);
      button.click();
    }
    if (options.length === 0) continue;
    await pickDropdownOption(row, options[Math.ceil((options.length - 1) / 2)]);
  }
  return submitWithin(sectionElements);
}

// Matching-dropdown rows (also used for Likert-scale "Lab Survey" widgets —
// both share the same .matching__widget/matching-dropdown-view markup). Per
// the design spec, embedded matching self-checks accept any answer.
async function handleMatchingSection(sectionElements) {
  const rows = findInShadowDOMMulti('matching-dropdown-view', sectionElements);
  if (rows.length === 0) return false;

  for (const row of rows) {
    const dropdownBtn = findInShadowDOM('.dropdown__btn.js-dropdown-btn', row)[0];
    if (!dropdownBtn) continue;

    await robustClick(dropdownBtn, () => dropdownBtn.getAttribute('aria-expanded') === 'true');

    // aria-expanded flips as soon as the dropdown starts opening, but the
    // option list itself can render a beat later — wait for it dynamically
    // instead of guessing a fixed pause.
    let options = [];
    await waitFor(() => {
      options = findInShadowDOM('.dropdown__item.js-dropdown-list-item', row.ownerDocument).filter(
        (opt) => opt.offsetParent !== null
      );
      return options.length > 0;
    }, 1000, 30);
    if (options.length === 0) continue;

    const beforeText = (dropdownBtn.textContent || '').trim();
    const optText = (options[0].textContent || '').replace(/\s+/g, ' ').replace(/,\s*\d+\s*(?:of|de|do)\s*\d+.*$/i, '').trim();
    await robustClick(options[0], () => {
      const afterText = (dropdownBtn.textContent || '').trim();
      return !isNotSelectedDropdownText(afterText) && (afterText !== beforeText || (optText && afterText.includes(optText)));
    });
  }

  const submitButtons = findActionSubmitButtons(sectionElements);
  for (const btn of submitButtons) {
    if (!btn.disabled) {
      await robustClick(btn, () => btn.disabled);
    }
  }

  return true;
}

const moduleWalkState = { running: false, stopRequested: false };

function resetWalkerButton() {
  const iframe = getContentIframe();
  const doc = iframe ? getAccessibleIframeDoc(iframe) : null;
  const button = doc ? doc.getElementById('netacad-ai-walker-btn') : null;
  if (button) {
    button.innerHTML = ICON_WALKER;
    button.title = 'Auto-Complete Module';
  }
}

// Takes effect on the spot: wakes every pending wait, tells a quiz the walker
// handed to the course frame to stop too, and updates the overlay and button
// right away instead of after the current step unwinds.
function stopModuleWalk() {
  moduleWalkState.stopRequested = true;
  notifyStop();
  if (moduleWalkState.running) {
    postToQuizFrame({ type: 'netaicad:stopQuiz' });
    removeOverlayAfterDelay('Stopped by user.', 2000);
    resetWalkerButton();
  }
}

// Module walker settings from the popup. walkAiProvider picks which AI
// answers lab "Skills Check" questions and module quizzes: 'auto' (the
// default) uses Gemini if a Gemini key is saved, else GPT if an OpenAI key is
// saved, else ChatGPT Web, since most students have no API key and only need
// to be logged in at chatgpt.com. 'off' never calls an AI.
async function getWalkerSettings() {
  const defaults = {
    walkClickResources: false,
    walkAnswerSurveys: false,
    walkAiProvider: 'auto',
    walkSolveQuizzes: true,
    walkSubmitQuizzes: false,
    geminiApiKey: '',
    openAiApiKey: '',
  };
  const stored =
    typeof chrome !== 'undefined' && chrome.storage && chrome.storage.sync
      ? await chrome.storage.sync.get(defaults)
      : defaults;
  let aiProvider = stored.walkAiProvider || 'auto';
  if (aiProvider === 'auto') {
    aiProvider = stored.geminiApiKey ? 'gemini' : stored.openAiApiKey ? 'gpt' : 'chatgpt-web';
  } else if (aiProvider === 'off') {
    aiProvider = null;
  }
  return {
    clickResources: Boolean(stored.walkClickResources),
    answerSurveys: Boolean(stored.walkAnswerSurveys),
    aiProvider,
    solveQuizzes: stored.walkSolveQuizzes !== false,
    submitQuizzes: Boolean(stored.walkSubmitQuizzes),
  };
}

// Graded quizzes listed under the current topic in the outline (e.g.
// "3.5.3 Quiz - Information Gathering ..."), not yet completed. Final exams,
// certification exams and surveys are never included.
function getOpenQuizItemsInOutline() {
  return Array.from(document.querySelectorAll('a[role="treeitem"]'))
    .filter((a) => a.offsetParent !== null)
    .map((a) => {
      const statusImg = a.querySelector('img[alt]');
      return {
        element: a,
        name: (a.textContent || '').trim().replace(/\s+/g, ' '),
        status: statusImg ? (statusImg.getAttribute('alt') || '').trim().toLowerCase() : '',
      };
    })
    .filter((q) => isGradedSectionName(q.name) && !isSurveyOrFinalExamName(q.name) && q.status !== 'completed');
}

function findQuizStartButton() {
  const doc = getAccessibleIframeDoc(getContentIframe());
  if (!doc) return null;
  const startScreens = findInShadowDOM('adaptive-start-screen-view', doc);
  // Confirmed live (Ethical Hacker 4.6.3): Start can be a
  // <div class="start-button" role="button">, not a <button>.
  return (
    findInShadowDOMMulti('button, [role="button"], .start-button', startScreens).find(
      (b) =>
        !b.disabled &&
        /^(?:start|retake|resume|continue|iniciar|come[cç]ar|comenzar|continuar|refazer|retomar)\b/i.test((b.textContent || '').trim())
    ) || null
  );
}

// Starts the graded quiz now on screen (pressing its Start button if the
// start screen shows) and hands it to the quiz solver in the course frame.
async function solveQuizHere(quizName, settings) {
  // A quiz left on its final "Submit My Assessment" screen (every question
  // answered, not yet submitted) has neither a Start button nor a question
  // counter; the solver handles that screen directly.
  const frameDoc = () => getAccessibleIframeDoc(getContentIframe());
  const onSubmitScreen = () => !!frameDoc() && isOnQuizSubmissionScreen(frameDoc());
  await waitFor(() => !!findQuizStartButton() || !!getQuizProgress() || onSubmitScreen(), 10000, 100);
  if (isStopRequested()) return { text: 'Stopped by user.', stopped: true };

  const startButton = findQuizStartButton();
  if (startButton && !getQuizProgress() && !onSubmitScreen()) {
    await robustClick(startButton, () => !!getQuizProgress());
    await waitFor(() => !!getQuizProgress(), 10000, 100);
  }
  if (isStopRequested()) return { text: 'Stopped by user.', stopped: true };
  if (!getQuizProgress() && !onSubmitScreen()) {
    return { text: `couldn't start the quiz`, error: true };
  }

  const result = await untilStopped(
    solveQuizInFrame({
      modelType: settings.aiProvider,
      submitAssessment: settings.submitQuizzes,
      onProgress: (text) => updateOverlay(`${quizName} — ${text}`),
    })
  );
  if (result && result.stopped) return { text: 'Stopped by user.', stopped: true };
  return result || { text: 'no result from the quiz solver', error: true };
}

// After a topic is walked: solve each unfinished quiz listed under it.
// Returns one summary line per quiz.
async function solveOutlineQuizzes(settings) {
  const lines = [];
  for (const quiz of getOpenQuizItemsInOutline()) {
    if (isStopRequested()) break;
    if (!settings.solveQuizzes || !settings.aiProvider) {
      lines.push(`${quiz.name} (quiz — needs manual work: ${settings.solveQuizzes ? 'no AI selected' : 'quiz solving is off'})`);
      continue;
    }
    updateOverlay(`Opening ${quiz.name}…`);
    const prefix = (quiz.name.match(/^\d+(?:\.\d+)+/) || [quiz.name])[0];
    await robustClick(quiz.element, () => document.title.includes(prefix));
    if (!(await waitFor(() => document.title.includes(prefix), 8000, 100))) {
      if (!isStopRequested()) lines.push(`${quiz.name} (quiz — couldn't open it)`);
      continue;
    }
    const result = await solveQuizHere(quiz.name, settings);
    if (result.stopped) break;
    lines.push(`${quiz.name}: ${result.text}`);
  }
  return lines;
}

// Articles whose headings all show complete can still have unfinished parts:
// confirmed live (Ethical Hacker 4.4.8 Lab), the lab launcher and the video
// were incomplete, so the sidebar item stayed "in progress" while the walker,
// which only visits incomplete headings, never looked at it. After the
// headings, play unfinished videos and do the reading pass (scroll, lab
// launchers, popups) on every such article.
async function sweepUnfinishedArticles(doc) {
  const isReal = (c) => c.classList.contains('is-full') || c.classList.contains('is-left') || c.classList.contains('is-right');
  const unfinished = (root) => findInShadowDOM('.component', root).some((c) => isReal(c) && !c.classList.contains('is-complete'));
  const articles = findInShadowDOM('article-view', doc).filter(unfinished);
  for (const article of articles) {
    if (isStopRequested()) return;
    const videos = findInShadowDOM('media-view', article).filter(unfinished);
    if (videos.length > 0) await handleVideoSection(videos);
    if (isStopRequested()) return;
    await handleReadingSection([article]);
    await closeOpenPopups(doc);
  }
}

async function walkTopicSections(options = {}) {
  const skipped = [];
  const skippedHeadings = [];
  const needsStored =
    options.clickResources === undefined || options.answerSurveys === undefined || options.aiProvider === undefined;
  const stored = needsStored ? await getWalkerSettings() : {};
  const clickResources = options.clickResources !== undefined ? options.clickResources : stored.clickResources;
  const answerSurveys = options.answerSurveys !== undefined ? options.answerSurveys : stored.answerSurveys;
  const aiProvider = options.aiProvider !== undefined ? options.aiProvider : stored.aiProvider;

  const iframe = getContentIframe();
  if (!iframe) {
    throw new Error("Couldn't find the course content iframe.");
  }
  const contentDoc = iframe.contentDocument;
  armWalkLinkGuard(contentDoc, clickResources);
  armWalkLinkGuard(document, clickResources);

  // The iframe may still be loading right after openTopic(), or a topic may
  // render no headings at all — give it a grace period before concluding
  // there's nothing to walk (which would otherwise silently mark the topic
  // fully processed).
  const headingsReady = await waitFor(() => findInShadowDOM('.js-heading', contentDoc).length > 0, 5000, 50);
  if (!headingsReady) {
    return { skipped, reachedQuiz: false, stopped: false, notLoaded: true };
  }

  let guardCount = 0;
  while (guardCount < 200) {
    guardCount++;
    if (moduleWalkState.stopRequested) {
      return { skipped, reachedQuiz: false, stopped: true };
    }

    const headings = findInShadowDOM('.js-heading', contentDoc);
    const nextIncomplete = headings.find(
      (h) => h.classList.contains('is-incomplete') && !h.dataset.aiWalkerSkipped
    );
    if (!nextIncomplete) {
      await sweepUnfinishedArticles(contentDoc);
      // Confirmed live (3.2.10, 4.4.7): a lab title only completes after its
      // Skills Check further down, so it was listed although it ended
      // complete. Keep only what is still incomplete now.
      const stillOpen = skipped.filter(
        (_, i) => !skippedHeadings[i] || skippedHeadings[i].classList.contains('is-incomplete')
      );
      return { skipped: stillOpen, reachedQuiz: false, stopped: isStopRequested() };
    }

    const sectionName = getHeadingText(nextIncomplete) || nextIncomplete.textContent.trim().replace(/^(Incomplete|Incompleto)\s*/i, '');
    const section = getSectionContainerForHeading(nextIncomplete);
    const scopeRoot = getSectionScopeRoot(nextIncomplete);
    const readScope = scopeRoot && !section.includes(scopeRoot) ? [...section, scopeRoot] : section;
    // For a block heading ("Skills Check", "Lab Survey"), judge and handle the
    // whole block. Confirmed live (Ethical Hacker 3.2.10): the section finder
    // returned only the heading area, so a fill-in-the-blanks Skills Check
    // was treated as plain reading and never answered.
    const workSection =
      scopeRoot && (scopeRoot.tagName || '').toLowerCase() === 'block-view' && !section.includes(scopeRoot)
        ? [scopeRoot]
        : section;

    // Per-lab "Lab Survey" sections (confirmed live on Ethical Hacker, one
    // after every lab) are ungraded feedback forms rated Strongly Disagree to
    // Strongly Agree. They are not a graded quiz: treating them as one
    // (isGradedQuizSection matches survey names) abandoned the rest of the
    // topic. By default they are skipped; with the opt-in "answer lab
    // surveys" setting every rating gets the middle (neutral) option.
    let kind;
    if (isSurveyName(sectionName)) {
      if (!answerSurveys) {
        skipped.push(`${sectionName} (survey — skipped)`);
        skippedHeadings.push(nextIncomplete);
        nextIncomplete.dataset.aiWalkerSkipped = 'true';
        continue;
      }
      kind = 'survey';
    } else {
      if (isGradedQuizSection(sectionName, workSection)) {
        return { skipped, reachedQuiz: true, quizName: sectionName, stopped: false };
      }
      kind = classifySection(sectionName, workSection);
    }

    if (kind === 'resource' && !clickResources) {
      // Confirmed live (Ethical Hacker 3.1.5, 3.2.2, 3.2.4): long reading
      // sections that merely cite reference links (nmap.org, GitHub, opened
      // with target="_blank") are classified as "resource". Skipping them
      // outright left them unread. Read the section without clicking any of
      // its links; only if that doesn't complete it is it left for review.
      await handleReadingSection(readScope);
      await closeOpenPopups(contentDoc);
      await waitFor(() => !nextIncomplete.classList.contains('is-incomplete'), 3000, 50);
      if (nextIncomplete.classList.contains('is-incomplete')) {
        skipped.push(`${sectionName} (resource — skipped)`);
        skippedHeadings.push(nextIncomplete);
        nextIncomplete.dataset.aiWalkerSkipped = 'true';
      }
      continue;
    }

    let handled = false;
    if (kind === 'survey') {
      handled = await handleSurveySection(workSection);
    } else if (kind === 'video') {
      handled = await handleVideoSection(workSection);
    } else if (kind === 'tableDropdown') {
      handled = await handleTableDropdownSection(workSection, aiProvider);
    } else if (kind === 'selfCheck') {
      handled = await handleSelfCheckSection(workSection);
    } else if (kind === 'matching') {
      handled = await handleMatchingSection(workSection);
    } else if (kind === 'lineMatching') {
      handled = await handleLineMatchingSection(workSection);
    } else if (kind === 'hotgraphic') {
      handled = await handleHotgraphicSection(workSection);
    } else if (kind === 'narrative') {
      handled = await handleNarrativeSection(workSection);
    } else if (kind === 'flipcard') {
      handled = await handleFlipcardSection(workSection);
    } else if (kind === 'clickToReveal') {
      handled = await handleClickToRevealSection(workSection);
    } else if (kind === 'resource') {
      handled = await handleResourceSection(workSection);
      await handleReadingSection(readScope);
    } else if (kind === 'reading') {
      handled = await handleReadingSection(readScope);
    }
    // Whatever kind the heading was classified as, its block or article can
    // also hold parts that only need to be seen or opened. Confirmed live:
    // labs (which also contain the Skills Check questions) were handled as
    // self-checks, so their lab launcher was never opened; 3.3.7's image was
    // never shown. Read what's still incomplete.
    if (kind !== 'reading' && kind !== 'survey' && nextIncomplete.classList.contains('is-incomplete') && !isStopRequested()) {
      await handleReadingSection(readScope);
      handled = true;
    }
    await closeOpenPopups(contentDoc);

    // Give Netacad's own async completion tracking a grace period to flip
    // the class before concluding the section is still incomplete. Poll
    // faster than the default 200ms so a quick flip doesn't sit waiting.
    await waitFor(() => !nextIncomplete.classList.contains('is-incomplete'), 3000, 50);
    // Feedback popups ("That's Correct!" with "Close popup") can open a moment
    // after a submit, i.e. after the close above; close those too.
    await closeOpenPopups(contentDoc);
    const stillIncomplete = nextIncomplete.classList.contains('is-incomplete');
    if (!handled || stillIncomplete) {
      // The topic's own title heading ("3.1. Performing Passive
      // Reconnaissance", note the "N.N." form) only completes once every
      // section under it does, so it stays incomplete whenever anything
      // else was skipped. Listing it for review is just noise.
      if (!/^\d+\.\d+\.\s/.test(sectionName)) {
        skipped.push(sectionName);
        skippedHeadings.push(nextIncomplete);
      }
      nextIncomplete.dataset.aiWalkerSkipped = 'true';
    }
  }

  throw new Error('Module walker stopped after 200 sections — this looks like a loop, aborting to be safe.');
}

// End of Course Survey (opt-in with the "answer surveys" setting; confirmed
// live on Ethical Hacker): 8 single-choice questions (mcq-view), a rating
// grid (likert-view: rows with role="radiogroup", choices role="radio"), a
// 0-10 score (surveyrating-view) and one Submit for the whole survey. Every
// question gets a random choice, then the survey is submitted.
async function fillCourseSurvey(doc, random = Math.random) {
  if (!doc) return false;
  const pick = (list) => list[Math.min(list.length - 1, Math.floor(random() * list.length))];
  await waitFor(() => findInShadowDOM('mcq-view, likert-view, surveyrating-view', doc).length > 0, 10000, 200);

  for (const mcq of findInShadowDOM('mcq-view', doc)) {
    if (isStopRequested()) return false;
    const items = findInShadowDOM('.mcq__item', mcq);
    const inputOf = (it) => findInShadowDOM('input', it)[0];
    if (items.length === 0 || items.some((it) => inputOf(it) && inputOf(it).checked)) continue;
    const item = pick(items);
    const input = inputOf(item);
    await robustClick(item, () => !input || input.checked, { trustedFirst: true });
  }

  for (const row of findInShadowDOM('likert-view', doc).flatMap((v) => findInShadowDOM('[role="radiogroup"]', v))) {
    if (isStopRequested()) return false;
    const choices = findInShadowDOM('[role="radio"]', row);
    if (choices.length === 0 || choices.some((c) => c.getAttribute('aria-checked') === 'true')) continue;
    const choice = pick(choices);
    await robustClick(choice, () => choice.getAttribute('aria-checked') === 'true');
  }

  for (const scaleView of findInShadowDOM('surveyrating-view', doc)) {
    if (isStopRequested()) return false;
    const items = findInShadowDOM('.surveyrating__item', scaleView);
    const inputOf = (it) => findInShadowDOM('input', it)[0];
    if (items.length === 0 || items.some((it) => inputOf(it) && inputOf(it).checked)) continue;
    const item = pick(items);
    const input = inputOf(item);
    await robustClick(item, () => !input || input.checked);
  }

  if (isStopRequested()) return false;
  const submitViews = findInShadowDOM('assessment-single-submit-button-view', doc);
  let submit = null;
  await waitFor(() => {
    submit = findInShadowDOMMulti('button', submitViews).find(
      (b) => /^(?:submit|enviar)$/i.test((b.textContent || '').trim()) && !b.disabled && !b.classList.contains('is-disabled')
    );
    return !!submit;
  }, 3000, 100);
  if (!submit) return false;
  await robustClick(submit);
  return !isStopRequested();
}

async function startModuleWalk() {
  if (moduleWalkState.running) return;
  moduleWalkState.running = true;
  moduleWalkState.stopRequested = false;

  createOverlay(document);
  setBackgroundWalkGuard(true);
  // The walker button lives in the content iframe's own document (see
  // checkForCourseContent), not the top document this function runs in.
  const walkerIframe = getContentIframe();
  const walkerButton = walkerIframe ? walkerIframe.contentDocument.getElementById('netacad-ai-walker-btn') : null;
  if (walkerButton) {
    walkerButton.innerHTML = ICON_STOP;
    walkerButton.title = 'Stop Auto-Complete';
  }

  const allSkipped = [];
  const quizResults = [];
  let processedCount = 0;

  try {
    const topics = getRemainingTopicsInCurrentModule();
    // Lab/Practice topics are never opened, but they must still show up by
    // name in the final "needs manual review" summary.
    allSkipped.push(...getLabPracticeTopicNamesInCurrentModule());

    const walkerSettings = await getWalkerSettings();
    // Unfinished End of Course Survey topics in this group, answered at
    // random when the "answer surveys" setting is on (left out otherwise,
    // as before).
    const surveyTopics = walkerSettings.answerSurveys
      ? getCurrentOutlineGroupTopics().filter((t) => !t.isCompleted && !t.isLocked && isSurveyName(t.name))
      : [];

    if (topics.length === 0 && surveyTopics.length === 0) {
      const summary =
        allSkipped.length > 0
          ? `Nothing left to auto-complete — ${allSkipped.length} need manual review (${allSkipped.join(', ')})`
          : 'Nothing left to complete in this module.';
      removeOverlayAfterDelay(summary);
      return;
    }

    for (let i = 0; i < topics.length; i++) {
      const topic = topics[i];
      if (moduleWalkState.stopRequested) {
        removeOverlayAfterDelay('Stopped by user.');
        return;
      }

      updateOverlay(`Auto-Complete Module — ${topic.name} (${processedCount + 1}/${topics.length})`);
      await openTopic(topic);

      const result = await walkTopicSections(walkerSettings);
      if (result.notLoaded) {
        // Content never loaded for this topic (iframe still loading, or a
        // topic that renders no headings) — flag it for manual review
        // instead of silently marking it processed.
        allSkipped.push(`${topic.name} (content didn't load)`);
        continue;
      }
      allSkipped.push(...result.skipped);

      if (result.reachedQuiz && walkerSettings.solveQuizzes && walkerSettings.aiProvider) {
        // The quiz is on this topic's own page: solve it here.
        const quizResult = await solveQuizHere(result.quizName, walkerSettings);
        if (quizResult.stopped) return;
        quizResults.push(`${result.quizName}: ${quizResult.text}`);
        processedCount++;
        continue;
      }

      if (result.reachedQuiz) {
        // Confirmed live: per-SECTION quizzes ("N.N.NN SECTION QUIZ") are
        // their own topic partway through the module and also trip
        // isGradedQuizSection (mcq-view + a "quiz"-looking name) — the same
        // detection that correctly identifies the module's real, final
        // graded test. Only the module's own completion test — always the
        // last remaining topic in outline order — should stop the whole
        // walk; a mid-module section quiz can't be answered automatically
        // either, but should just be skipped so sections after it (which
        // were wrongly never reached before this fix) still get walked.
        const isModuleFinalQuiz = i === topics.length - 1;
        if (isModuleFinalQuiz) {
          removeOverlayAfterDelay(`Reached "${result.quizName}" — use Get Answer / Web AI to continue.`);
          return;
        }
        allSkipped.push(`${topic.name} (reached "${result.quizName}" — needs manual review)`);
        processedCount++;
        continue;
      }
      if (result.stopped) {
        removeOverlayAfterDelay('Stopped by user.');
        return;
      }

      // Quizzes listed under this topic in the outline (e.g. "3.5.3 Quiz")
      // open on their own page, which walking the topic never visits.
      quizResults.push(...(await solveOutlineQuizzes(walkerSettings)));
      if (moduleWalkState.stopRequested) return;

      processedCount++;
    }

    for (const surveyTopic of surveyTopics) {
      if (moduleWalkState.stopRequested) return;
      updateOverlay(`Answering ${surveyTopic.name}…`);
      await openTopic(surveyTopic);
      const answered = await fillCourseSurvey(getAccessibleIframeDoc(getContentIframe()));
      if (moduleWalkState.stopRequested) return;
      quizResults.push(`${surveyTopic.name}: ${answered ? 'answered at random and submitted' : "couldn't submit, needs manual work"}`);
    }

    const quizText = quizResults.length > 0 ? ` Quizzes and surveys: ${quizResults.join('; ')}.` : '';
    const summary =
      allSkipped.length > 0
        ? `Done — ${processedCount}/${topics.length} completed, ${allSkipped.length} need manual review (${allSkipped.join(', ')}).${quizText}`
        : `Done — ${processedCount}/${topics.length} completed.${quizText}`;
    removeOverlayAfterDelay(summary, quizResults.length > 0 ? 15000 : 4000);
  } catch (error) {
    if (moduleWalkState.stopRequested) {
      // Stopping makes pending waits give up, which can surface as an error
      // (e.g. "Couldn't navigate"); the overlay already says Stopped.
      console.log('Module walk stopped by user.');
    } else {
      console.error('❌ Module walk error:', error);
      removeOverlayAfterDelay('Error: ' + error.message);
    }
  } finally {
    disarmWalkLinkGuard();
    setBackgroundWalkGuard(false);
    moduleWalkState.running = false;
    moduleWalkState.stopRequested = false;
    if (walkerButton) {
      walkerButton.innerHTML = ICON_WALKER;
      walkerButton.title = 'Auto-Complete Module';
    }
  }
}
