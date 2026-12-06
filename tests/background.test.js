const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function loadBackgroundContext({ fetchImpl, storageSyncData = {} } = {}) {
  const listeners = [];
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
  return { sandbox, listeners };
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
