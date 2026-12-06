const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function makeElement({
  tagName = 'DIV',
  id = '',
  className = '',
  textContent = '',
  attrs = {},
  children = [],
  shadowRoot = null,
  ownerDocument = null,
  disabled = false,
  type = '',
  name = '',
  checked = false,
  computedStyle = { display: 'block', visibility: 'visible', opacity: '1' },
} = {}) {
  const el = {
    tagName: tagName.toUpperCase(),
    nodeType: 1,
    id,
    className,
    disabled,
    type,
    name,
    checked,
    alt: attrs.alt || '',
    shadowRoot,
    ownerDocument,
    children: [],
    childNodes: [],
    parentNode: null,
    parentElement: null,
    dataset: {},
    style: {},
    _attrs: {
      ...(type ? { type } : {}),
      ...(name ? { name } : {}),
      ...attrs,
    },
    _computedStyle: computedStyle,
    classList: {
      contains(cls) {
        return (el.className || '').split(/\s+/).filter(Boolean).includes(cls);
      },
      add(cls) {
        if (!this.contains(cls)) {
          el.className = [el.className, cls].filter(Boolean).join(' ');
        }
      },
      remove(cls) {
        el.className = (el.className || '').split(/\s+/).filter((c) => c && c !== cls).join(' ');
      },
    },
    getAttribute(key) {
      return Object.prototype.hasOwnProperty.call(this._attrs, key) ? this._attrs[key] : null;
    },
    hasAttribute(key) {
      return Object.prototype.hasOwnProperty.call(this._attrs, key);
    },
    getBoundingClientRect() {
      return { left: 0, top: 0, width: 100, height: 24 };
    },
    matches(selector) {
      return matchesSimpleSelector(this, selector);
    },
    closest(selector) {
      let cur = this;
      while (cur) {
        if (cur.matches && cur.matches(selector)) return cur;
        cur = cur.parentElement;
      }
      return null;
    },
    getRootNode() {
      let cur = this;
      while (cur && cur.parentNode) cur = cur.parentNode;
      return cur || this;
    },
    querySelector(selector) {
      return queryAll(this, selector, false)[0] || null;
    },
    querySelectorAll(selector) {
      return queryAll(this, selector, false);
    },
  };

  Object.defineProperty(el, 'textContent', {
    get() {
      if (this.children.length === 0) return textContent;
      return textContent + this.children.map((c) => c.textContent).join('');
    },
  });

  if (textContent) {
    el.childNodes.push({ nodeType: 3, textContent });
  }

  for (const child of children) {
    child.parentNode = el;
    child.parentElement = el;
    if (!child.ownerDocument && ownerDocument) {
      assignOwnerDoc(child, ownerDocument);
    }
    el.children.push(child);
    el.childNodes.push(child);
  }

  if (shadowRoot) {
    shadowRoot.host = el;
  }

  return el;
}

function assignOwnerDoc(node, doc) {
  node.ownerDocument = doc;
  if (node.shadowRoot) {
    assignOwnerDoc(node.shadowRoot, doc);
  }
  if (node.children) {
    for (const c of node.children) assignOwnerDoc(c, doc);
  }
}

function matchesSingleSelector(el, sel) {
  sel = sel.trim();
  if (!sel || el.nodeType !== 1) return false;
  if (sel === '*') return true;

  const attrValMatch = sel.match(/^([a-z0-9_-]*)\[([a-z0-9_-]+)="([^"]*)"(?:\s+i)?\]$/i);
  if (attrValMatch) {
    const [, tag, attr, val] = attrValMatch;
    if (tag && el.tagName.toLowerCase() !== tag.toLowerCase()) return false;
    const actual = el.getAttribute(attr);
    if (sel.endsWith(' i]')) {
      return actual !== null && actual.toLowerCase() === val.toLowerCase();
    }
    return actual === val;
  }

  const attrPresenceMatch = sel.match(/^([a-z0-9_-]*)\[([a-z0-9_-]+)\]$/i);
  if (attrPresenceMatch) {
    const [, tag, attr] = attrPresenceMatch;
    if (tag && el.tagName.toLowerCase() !== tag.toLowerCase()) return false;
    return el.hasAttribute(attr);
  }

  if (sel.includes('[class*="')) {
    const m = sel.match(/\[class\*="([^"]+)"\]/);
    return m ? (el.className || '').includes(m[1]) : false;
  }

  if (sel.startsWith('#')) {
    return el.id === sel.slice(1);
  }

  const parts = sel.split('.');
  const tagPart = parts[0];
  if (tagPart && el.tagName.toLowerCase() !== tagPart.toLowerCase()) {
    return false;
  }
  for (let i = 1; i < parts.length; i++) {
    if (!el.classList.contains(parts[i])) return false;
  }
  return true;
}

function matchesSimpleSelector(el, selector) {
  return selector.split(',').some((s) => matchesSingleSelector(el, s));
}

function queryAll(root, selector, includeSelf = false) {
  const results = [];
  function walk(node, isRoot) {
    if (!isRoot && node.nodeType === 1 && matchesSimpleSelector(node, selector)) {
      results.push(node);
    }
    if (node.children) {
      for (const c of node.children) walk(c, false);
    }
  }
  if (includeSelf && root.nodeType === 1 && matchesSimpleSelector(root, selector)) {
    results.push(root);
  }
  walk(root, true);
  return results;
}

function makeDoc({ title = '', bodyChildren = [], defaultView = null } = {}) {
  const doc = {
    title,
    readyState: 'loading',
    addEventListener() {},
    defaultView,
    documentElement: { scrollTop: 0 },
    body: null,
    querySelector(sel) {
      return this.body ? queryAll(this.body, sel, false)[0] || null : null;
    },
    querySelectorAll(sel) {
      return this.body ? queryAll(this.body, sel, false) : [];
    },
    getElementById(id) {
      return this.body ? queryAll(this.body, '#' + id, false)[0] || null : null;
    },
  };
  doc.body = makeElement({ tagName: 'BODY', children: bodyChildren, ownerDocument: doc });
  assignOwnerDoc(doc.body, doc);
  return doc;
}

function loadContentContext({ topDoc }) {
  const sharedCode = fs.readFileSync(path.join(__dirname, '../shared.js'), 'utf8');
  const contentCode = fs.readFileSync(path.join(__dirname, '../content.js'), 'utf8');

  const win = {
    location: { href: 'https://www.netacad.com/pt/launch' },
    getComputedStyle(el) {
      return el._computedStyle || { display: 'block', visibility: 'visible', opacity: '1' };
    },
  };
  win.top = win;
  win.self = win;
  topDoc.defaultView = win;

  const sandbox = {
    console: { log() {}, error() {}, warn() {} },
    window: win,
    document: topDoc,
    Node: { TEXT_NODE: 3 },
    chrome: {
      runtime: { id: 'test-ext', sendMessage: async () => ({ success: true }) },
      storage: { sync: { get: async () => ({}) } },
    },
    setTimeout,
    clearTimeout,
    requestAnimationFrame: (cb) => setTimeout(cb, 0),
    MutationObserver: class { observe() {} },
    Event: class { constructor(type) { this.type = type; } },
    URL,
    RegExp,
    Array,
    Set,
    Map,
    JSON,
    Number,
    String,
    Boolean,
    Date,
    Math,
    Error,
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(sharedCode, sandbox);
  vm.runInContext(contentCode, sandbox);
  return sandbox;
}

test('getQuizProgress detects PT-BR "1 do 13 Perguntas" inside Course content iframe and skips hidden labels', () => {
  const hiddenLabel = makeElement({
    tagName: 'DIV',
    className: 'question-label is-mobile',
    textContent: '99 do 99 Perguntas',
    computedStyle: { display: 'none', visibility: 'hidden', opacity: '0' },
  });
  const visibleLabel = makeElement({
    tagName: 'DIV',
    className: 'question-label is-desktop',
    children: [
      makeElement({ tagName: 'SPAN', textContent: '1 do 13 ' }),
      makeElement({ tagName: 'SPAN', className: 'secure-question-label', textContent: 'Perguntas' }),
    ],
  });
  const toolbar = makeElement({
    tagName: 'ASSESSMENT-TOOLBAR-VIEW',
    attrs: { language: 'pt-BR' },
    children: [hiddenLabel, visibleLabel],
  });
  const iframeDoc = makeDoc({
    title: 'Módulo 36: Solucionar problemas comuns de rede | 36.6. Resumo',
    bodyChildren: [makeElement({ tagName: 'APP-ROOT', children: [toolbar] })],
  });
  iframeDoc.defaultView = {
    getComputedStyle(el) {
      return el._computedStyle || { display: 'block', visibility: 'visible', opacity: '1' };
    },
  };
  const courseIframe = makeElement({
    tagName: 'IFRAME',
    attrs: { title: 'Course content', src: '/authoring-resources/index.html?lang=pt-BR' },
  });
  courseIframe.contentDocument = iframeDoc;

  const emptyIframe = makeElement({ tagName: 'IFRAME', attrs: { title: '' } });
  const topDoc = makeDoc({ bodyChildren: [emptyIframe, courseIframe] });

  const ctx = loadContentContext({ topDoc });
  const progress = ctx.getQuizProgress();
  assert.ok(progress);
  assert.equal(progress.current, 1);
  assert.equal(progress.total, 13);
});

test('extractMcqQuestionData extracts PT-BR Light-DOM mcq-view with "(Escolha três.)"', () => {
  const makeOption = (idx, text) =>
    makeElement({
      tagName: 'DIV',
      className: 'mcq__item js-mcq-item',
      children: [
        makeElement({ tagName: 'INPUT', type: 'checkbox', name: 'q1-item' }),
        makeElement({
          tagName: 'LABEL',
          children: [makeElement({ tagName: 'DIV', className: 'mcq__item-text-inner', textContent: text })],
        }),
      ],
    });

  const mcqView = makeElement({
    tagName: 'MCQ-VIEW',
    children: [
      makeElement({
        tagName: 'DIV',
        className: 'component__inner mcq__inner',
        children: [
          makeElement({
            tagName: 'DIV',
            className: 'component__header-container',
            children: [
              makeElement({
                tagName: 'BASE-VIEW',
                children: [
                  makeElement({
                    tagName: 'DIV',
                    className: 'component__body-inner mcq__body-inner',
                    textContent: 'Quais as três perguntas mais úteis? (Escolha três.)',
                  }),
                ],
              }),
            ],
          }),
          makeOption(0, 'Opção A'),
          makeOption(1, 'Opção B'),
          makeOption(2, 'Opção C'),
          makeOption(3, 'Opção D'),
        ],
      }),
    ],
  });

  const topDoc = makeDoc({ bodyChildren: [mcqView] });
  const ctx = loadContentContext({ topDoc });
  const extracted = ctx.extractMcqQuestionData();
  assert.ok(extracted);
  assert.equal(extracted.isMultipleAnswer, true);
  assert.equal(extracted.requiredAnswers, 3);
  assert.equal(extracted.options.length, 4);
  assert.equal(extracted.options[0].text, 'Opção A');
});

test('extractMcqQuestionData still works with Shadow-DOM mcq-view and base-view', () => {
  const baseShadow = makeElement({
    tagName: 'SHADOW-ROOT',
    children: [
      makeElement({
        tagName: 'DIV',
        className: 'component__body-inner mcq__body-inner',
        textContent: 'What is ARP?',
      }),
    ],
  });
  const baseView = makeElement({ tagName: 'BASE-VIEW', shadowRoot: baseShadow });
  const mcqShadow = makeElement({
    tagName: 'SHADOW-ROOT',
    children: [
      makeElement({
        tagName: 'DIV',
        children: [
          makeElement({ tagName: 'DIV', className: 'component__header-container', children: [baseView] }),
          makeElement({
            tagName: 'DIV',
            className: 'mcq__item',
            children: [
              makeElement({ tagName: 'INPUT', type: 'radio', name: 'r1' }),
              makeElement({ tagName: 'DIV', className: 'mcq__item-text-inner', textContent: 'Address Resolution Protocol' }),
            ],
          }),
        ],
      }),
    ],
  });
  const mcqView = makeElement({ tagName: 'MCQ-VIEW', shadowRoot: mcqShadow });
  const topDoc = makeDoc({ bodyChildren: [mcqView] });
  const ctx = loadContentContext({ topDoc });
  const extracted = ctx.extractMcqQuestionData();
  assert.ok(extracted);
  assert.equal(extracted.isMultipleAnswer, false);
  assert.equal(extracted.requiredAnswers, 1);
  assert.equal(extracted.options[0].text, 'Address Resolution Protocol');
});

test('findQuizSubmitButton locates Portuguese "Enviar" button inside assessment-toolbar-view', () => {
  const sendBtn = makeElement({
    tagName: 'BUTTON',
    className: 'btn-icon btn__action abs__btn-arrow submit-button',
    attrs: { 'aria-label': 'submit' },
    children: [makeElement({ tagName: 'DIV', className: 'submit', textContent: 'Enviar' })],
  });
  const toolbar = makeElement({ tagName: 'ASSESSMENT-TOOLBAR-VIEW', children: [sendBtn] });
  const topDoc = makeDoc({ bodyChildren: [toolbar] });
  const ctx = loadContentContext({ topDoc });
  assert.equal(ctx.findQuizSubmitButton(), sendBtn);
});

test('getHeadingText resolves headingtitle and .component__title-inner when .js-heading is empty', () => {
  const jsHeading = makeElement({ tagName: 'DIV', className: 'js-heading is-incomplete' });
  const headingView = makeElement({
    tagName: 'HEADING-VIEW',
    attrs: { headingtitle: 'Pergunta 7' },
    children: [jsHeading],
  });
  const titleInner = makeElement({ tagName: 'DIV', className: 'component__title-inner', textContent: '36.1.2 Visão geral' });
  const titleWrapper = makeElement({
    tagName: 'DIV',
    className: 'component__title',
    children: [makeElement({ tagName: 'HEADING-VIEW', children: [makeElement({ tagName: 'DIV', className: 'js-heading' })] }), titleInner],
  });
  const topDoc = makeDoc({ bodyChildren: [headingView, titleWrapper] });
  const ctx = loadContentContext({ topDoc });

  assert.equal(ctx.getHeadingText(jsHeading), 'Pergunta 7');
  assert.equal(ctx.getHeadingText(titleWrapper.querySelector('.js-heading')), '36.1.2 Visão geral');
});

test('isGradedQuizSection distinguishes PT-BR graded quizzes from self-checks', () => {
  const topDoc = makeDoc();
  const ctx = loadContentContext({ topDoc });
  const toolbarSection = [makeElement({ tagName: 'ASSESSMENT-TOOLBAR-VIEW' })];
  const selfCheckSection = [makeElement({ tagName: 'MCQ-VIEW' })];

  assert.equal(ctx.isGradedQuizSection('36.6.3 Questionário', selfCheckSection), true);
  assert.equal(ctx.isGradedQuizSection('Qualquer seção', toolbarSection), true);
  assert.equal(ctx.isGradedQuizSection('36.1.6 Verifique a sua compreensão', selfCheckSection), false);
});

test('outline helpers match "Módulo 36" and exclude Pesquisa de Fim do Curso', () => {
  const iframeDoc = makeDoc({
    title: 'Módulo 36: Solucionar problemas comuns de rede | 36.1. O Processo de Solução de Problemas',
  });
  const courseIframe = makeElement({
    tagName: 'IFRAME',
    attrs: { title: 'Course content', src: '/authoring-resources/index.html' },
  });
  courseIframe.contentDocument = iframeDoc;

  const mod36Btn = makeElement({
    tagName: 'BUTTON',
    className: 'nodeInfoContainer--V7fAp btnLink--RBmH-',
    attrs: { 'aria-expanded': 'true' },
    textContent: 'Módulo 36: Solucionar problemas comuns de rede 14%',
  });
  const sub0 = makeElement({
    tagName: 'BUTTON',
    className: 'subModuleBtn--lZq5k btnLink--4KCVB',
    textContent: '36.0. Introdução 2 / 2',
    children: [makeElement({ tagName: 'IMG', attrs: { alt: 'completed' } })],
  });
  const sub1 = makeElement({
    tagName: 'BUTTON',
    className: 'subModuleBtn--lZq5k btnLink--4KCVB',
    textContent: '36.1. O Processo de Solução de Problemas 0 / 6',
    children: [makeElement({ tagName: 'IMG', attrs: { alt: 'start' } })],
  });
  const surveyBtn = makeElement({
    tagName: 'BUTTON',
    className: 'subModuleBtn--lZq5k btnLink--4KCVB',
    textContent: 'Pesquisa de Fim do Curso 0 %',
    children: [makeElement({ tagName: 'IMG', attrs: { alt: 'in progress' } })],
  });

  const topDoc = makeDoc({ bodyChildren: [courseIframe, mod36Btn, sub0, sub1, surveyBtn] });
  const ctx = loadContentContext({ topDoc });

  const topics = ctx.getRemainingTopicsInCurrentModule();
  assert.equal(topics.length, 1);
  assert.equal(topics[0].number, '36.1');
  assert.equal(topics[0].name, 'O Processo de Solução de Problemas');
});

test('getSectionContainerForHeading resolves mcq-view root and excludes feedback button from submit buttons', () => {
  const jsHeading = makeElement({ tagName: 'DIV', className: 'js-heading is-incomplete' });
  const headingView = makeElement({
    tagName: 'HEADING-VIEW',
    attrs: { headingtitle: 'Pergunta 1' },
    children: [jsHeading],
  });
  const enviarBtn = makeElement({
    tagName: 'BUTTON',
    className: 'btn-text btn__action js-btn-action is-disabled',
    attrs: { 'aria-label': 'Enviar Your answer will be submitted' },
    textContent: 'Enviar',
    disabled: true,
  });
  const feedbackBtn = makeElement({
    tagName: 'BUTTON',
    className: 'btn-text btn__action btn__feedback js-btn-feedback is-disabled',
    attrs: { 'aria-label': 'Mostrar feedback' },
    textContent: 'Mostrar feedback',
    disabled: true,
  });
  const mcqView = makeElement({
    tagName: 'MCQ-VIEW',
    children: [
      makeElement({
        tagName: 'DIV',
        className: 'component__inner mcq__inner',
        children: [
          makeElement({
            tagName: 'DIV',
            className: 'component__header-container',
            children: [
              makeElement({
                tagName: 'BASE-VIEW',
                children: [
                  makeElement({
                    tagName: 'DIV',
                    className: 'component__header-inner mcq__header-inner',
                    children: [
                      makeElement({ tagName: 'DIV', className: 'component__title mcq__title', children: [headingView] }),
                      makeElement({
                        tagName: 'DIV',
                        className: 'component__content',
                        textContent: 'O que NÃO é considerado um problema da camada física?',
                      }),
                    ],
                  }),
                ],
              }),
            ],
          }),
          makeElement({
            tagName: 'DIV',
            className: 'component__widget mcq__widget',
            children: [
              makeElement({
                tagName: 'DIV',
                className: 'mcq__item',
                children: [
                  makeElement({ tagName: 'INPUT', type: 'radio', name: 'q1' }),
                  makeElement({ tagName: 'LABEL', className: 'mcq__item-label', textContent: 'configuração Sem Fio' }),
                ],
              }),
            ],
          }),
          makeElement({
            tagName: 'BUTTONS-VIEW',
            children: [enviarBtn, feedbackBtn],
          }),
        ],
      }),
    ],
  });

  const topDoc = makeDoc({ bodyChildren: [mcqView] });
  const ctx = loadContentContext({ topDoc });

  const section = ctx.getSectionContainerForHeading(jsHeading);
  assert.equal(section.length, 1);
  assert.equal(section[0], mcqView);
  assert.equal(ctx.classifySection('Pergunta 1', section), 'selfCheck');

  const submitBtns = ctx.findActionSubmitButtons(section);
  assert.equal(submitBtns.length, 1);
  assert.equal(submitBtns[0], enviarBtn);
});

test('classifySection detects Packet Tracer download resource sections as "resource"', () => {
  const jsHeading = makeElement({
    tagName: 'DIV',
    className: 'js-heading is-incomplete',
    textContent: '36.3.3 Packet Tracer - Solucionar problemas de uma conexão sem fio',
  });
  const downloadBtn = makeElement({
    tagName: 'BUTTON',
    className: 'btn-text',
    children: [
      makeElement({ tagName: 'MATERIAL-ICON', textContent: 'file_download' }),
      makeElement({ tagName: 'SPAN', textContent: 'Solucionar problemas de uma conexão sem fio' }),
    ],
  });
  const pkaLink = makeElement({
    tagName: 'A',
    attrs: { href: '/assets/lab.pka', download: '' },
    textContent: 'Download PKA',
  });

  const block = makeElement({ tagName: 'DIV', className: 'block', children: [jsHeading, downloadBtn, pkaLink] });
  const topDoc = makeDoc({ bodyChildren: [block] });
  const ctx = loadContentContext({ topDoc });

  const section = [jsHeading, downloadBtn, pkaLink];
  assert.equal(ctx.classifySection('36.3.3 Packet Tracer - Solucionar problemas de uma conexão sem fio', section), 'resource');
  assert.equal(ctx.getResourceTriggersInSection(section).length, 2);
});

test('classifySection classifies <media-view>/<video> as "video" and walkTopicSections skips video sections', async () => {
  const videoEl = makeElement({ tagName: 'VIDEO' });
  videoEl.play = () => {
    throw new Error('video.play should not be called when skipping video sections');
  };
  const jsHeading = makeElement({
    tagName: 'DIV',
    className: 'js-heading is-incomplete',
    textContent: '1.2.3 Vídeo - Demonstração',
  });
  const mediaContainer = makeElement({ tagName: 'MEDIA-VIEW', children: [videoEl] });
  const block = makeElement({ tagName: 'DIV', className: 'block', children: [jsHeading, mediaContainer] });
  const iframeDoc = makeDoc({ bodyChildren: [block] });
  const courseIframe = makeElement({
    tagName: 'IFRAME',
    attrs: { title: 'Course content', src: '/authoring-resources/index.html' },
  });
  courseIframe.contentDocument = iframeDoc;

  const topDoc = makeDoc({ bodyChildren: [courseIframe] });
  const ctx = loadContentContext({ topDoc });

  assert.equal(ctx.classifySection('1.2.3 Vídeo - Demonstração', [jsHeading, mediaContainer]), 'video');
  const result = await ctx.walkTopicSections();
  assert.deepEqual([...result.skipped], ['1.2.3 Vídeo - Demonstração (video — skipped)']);
  assert.equal(jsHeading.dataset.aiWalkerSkipped, 'true');
});

test('walkTopicSections skips resource sections by default and clicks only when opt-in is enabled', async () => {
  function buildResourceHarness() {
    let linkClicks = 0;
    const jsHeading = makeElement({
      tagName: 'DIV',
      className: 'js-heading is-incomplete',
      textContent: '36.3.3 Packet Tracer - Troubleshooting',
    });
    const pkaLink = makeElement({
      tagName: 'A',
      attrs: { href: '/assets/lab.pka', download: '' },
      textContent: 'Download PKA',
    });
    pkaLink.click = () => {
      linkClicks++;
      jsHeading.classList.remove('is-incomplete');
    };
    const block = makeElement({ tagName: 'DIV', className: 'block', children: [jsHeading, pkaLink] });
    const iframeDoc = makeDoc({ bodyChildren: [block] });
    const courseIframe = makeElement({
      tagName: 'IFRAME',
      attrs: { title: 'Course content', src: '/authoring-resources/index.html' },
    });
    courseIframe.contentDocument = iframeDoc;
    const topDoc = makeDoc({ bodyChildren: [courseIframe] });
    return { ctx: loadContentContext({ topDoc }), getClicks: () => linkClicks };
  }

  const defaultRun = buildResourceHarness();
  const skippedResult = await defaultRun.ctx.walkTopicSections();
  assert.equal(defaultRun.getClicks(), 0);
  assert.deepEqual([...skippedResult.skipped], ['36.3.3 Packet Tracer - Troubleshooting (resource — skipped)']);

  const optInRun = buildResourceHarness();
  const optedInResult = await optInRun.ctx.walkTopicSections({ clickResources: true });
  assert.equal(optInRun.getClicks(), 1);
  assert.deepEqual([...optedInResult.skipped], []);
});

test('isOnQuizSubmissionScreen detects "Enviar minha avaliação" and blocks hidden mcq-view extraction', () => {
  const hiddenMcq = makeElement({
    tagName: 'MCQ-VIEW',
    children: [
      makeElement({
        tagName: 'DIV',
        className: 'component__inner mcq__inner',
        children: [
          makeElement({
            tagName: 'DIV',
            className: 'component__header-container',
            children: [
              makeElement({
                tagName: 'BASE-VIEW',
                children: [
                  makeElement({
                    tagName: 'DIV',
                    className: 'component__body-inner mcq__body-inner',
                    textContent: 'Questão 20',
                  }),
                ],
              }),
            ],
          }),
          makeElement({
            tagName: 'DIV',
            className: 'mcq__item',
            children: [makeElement({ tagName: 'DIV', className: 'mcq__item-text-inner', textContent: 'A' })],
          }),
        ],
      }),
    ],
  });
  const submitScreenHeading = makeElement({ tagName: 'H2', textContent: 'Enviar minha avaliação' });
  const topDoc = makeDoc({ bodyChildren: [hiddenMcq, submitScreenHeading] });
  const ctx = loadContentContext({ topDoc });

  assert.equal(ctx.isOnQuizSubmissionScreen(topDoc), true);
  assert.equal(ctx.extractMcqQuestionData(), null);
});

test('extractImagesFromContainer captures exhibit images and skips tiny/UI icons', async () => {
  const exhibitImg = makeElement({
    tagName: 'IMG',
    attrs: { src: 'data:image/png;base64,iVBORw0KGgo=' },
  });
  exhibitImg.naturalWidth = 640;
  exhibitImg.naturalHeight = 360;
  exhibitImg.getBoundingClientRect = () => ({ left: 0, top: 0, width: 640, height: 360 });

  const tinyIcon = makeElement({
    tagName: 'IMG',
    attrs: { src: 'https://www.netacad.com/assets/diagram-small.png' },
  });
  tinyIcon.naturalWidth = 24;
  tinyIcon.naturalHeight = 24;
  tinyIcon.getBoundingClientRect = () => ({ left: 0, top: 0, width: 24, height: 24 });

  const sfaUiIcon = makeElement({
    tagName: 'IMG',
    attrs: { src: '/sfa-assets/images/svg/ico_completed.svg' },
  });
  sfaUiIcon.naturalWidth = 100;
  sfaUiIcon.naturalHeight = 100;
  sfaUiIcon.getBoundingClientRect = () => ({ left: 0, top: 0, width: 100, height: 100 });

  const block = makeElement({
    tagName: 'DIV',
    className: 'block__container',
    children: [
      exhibitImg,
      tinyIcon,
      sfaUiIcon,
      makeElement({ tagName: 'MCQ-VIEW' }),
    ],
  });
  const topDoc = makeDoc({ bodyChildren: [block] });
  const ctx = loadContentContext({ topDoc });

  const images = await ctx.extractImagesFromContainer(ctx.findQuestionImageScope(block.querySelector('mcq-view')));
  assert.equal(images.length, 1);
  assert.equal(images[0].mimeType, 'image/png');
  assert.equal(images[0].data, 'iVBORw0KGgo=');
});

test('handleSelfCheckSection selects required checkbox count for "(Escolha duas.)" even if submit enables after 1', async () => {
  const inputs = [];
  const submitBtn = makeElement({
    tagName: 'BUTTON',
    className: 'btn-text btn__action js-btn-action',
    textContent: 'Enviar',
    disabled: true,
  });
  let submittedCount = 0;
  submitBtn.click = () => {
    submittedCount++;
    submitBtn.disabled = true;
    mcqInner.classList.add('is-correct');
  };

  const makeCheckboxItem = (labelText) => {
    const inp = makeElement({ tagName: 'INPUT', type: 'checkbox', name: 'cb1', checked: false });
    inputs.push(inp);
    const lbl = makeElement({ tagName: 'LABEL', className: 'mcq__item-label', textContent: labelText });
    lbl.click = () => {
      inp.checked = !inp.checked;
      // Simulate Adapt enabling Submit after just 1 checkbox is ticked
      submitBtn.disabled = !inputs.some((i) => i.checked);
    };
    return makeElement({ tagName: 'DIV', className: 'mcq__item', children: [inp, lbl] });
  };

  const mcqInner = makeElement({
    tagName: 'DIV',
    className: 'component__inner mcq__inner',
    children: [
      makeElement({
        tagName: 'DIV',
        className: 'component__body-inner mcq__body-inner',
        textContent: 'Quais são as duas melhores maneiras de garantir a segurança das WLANs? (Escolha duas.)',
      }),
      makeCheckboxItem('Criptografia'),
      makeCheckboxItem('Autenticação'),
      makeCheckboxItem('Filtragem de endereços MAC'),
      submitBtn,
    ],
  });
  const mcqView = makeElement({ tagName: 'MCQ-VIEW', children: [mcqInner] });
  const topDoc = makeDoc({ bodyChildren: [mcqView] });
  const ctx = loadContentContext({ topDoc });

  const handled = await ctx.handleSelfCheckSection([mcqView]);
  assert.equal(handled, true);
  assert.equal(inputs.filter((i) => i.checked).length, 2);
  assert.equal(submittedCount, 1);
});

test('handleSelfCheckSection recovers from wrong guess via Mostrar resposta + Redefinir without AI', async () => {
  const inputs = [];
  const items = [];
  const submitBtn = makeElement({
    tagName: 'BUTTON',
    className: 'btn-text btn__action js-btn-action',
    textContent: 'Enviar',
    disabled: true,
  });
  const showAnswerBtn = makeElement({
    tagName: 'BUTTON',
    className: 'btn-text btn__marking js-btn-marking',
    textContent: 'Mostrar resposta',
    disabled: true,
  });
  const resetBtn = makeElement({
    tagName: 'BUTTON',
    className: 'btn-text btn__reset js-btn-reset',
    textContent: 'Redefinir',
    disabled: true,
  });

  const makeRadioItem = (labelText, idx) => {
    const inp = makeElement({ tagName: 'INPUT', type: 'radio', name: 'r2', checked: false });
    inputs.push(inp);
    const lbl = makeElement({ tagName: 'LABEL', className: 'mcq__item-label', textContent: labelText });
    lbl.click = () => {
      inputs.forEach((i) => { i.checked = false; });
      inp.checked = true;
      submitBtn.disabled = false;
    };
    const item = makeElement({ tagName: 'DIV', className: 'mcq__item', children: [inp, lbl] });
    items.push(item);
    return item;
  };

  const mcqInner = makeElement({
    tagName: 'DIV',
    className: 'component__inner mcq__inner',
    children: [
      makeElement({ tagName: 'DIV', className: 'component__body-inner mcq__body-inner', textContent: 'Qual método NÃO utiliza senha?' }),
      makeRadioItem('WEP', 0),
      makeRadioItem('Aberto', 1), // index 1 is correct
      submitBtn,
      showAnswerBtn,
      resetBtn,
    ],
  });

  let submitCalls = 0;
  submitBtn.click = () => {
    submitCalls++;
    submitBtn.disabled = true;
    if (inputs[1].checked) {
      mcqInner.classList.remove('is-incorrect');
      mcqInner.classList.add('is-correct');
      showAnswerBtn.disabled = true;
      resetBtn.disabled = true;
    } else {
      mcqInner.classList.add('is-incorrect');
      showAnswerBtn.disabled = false;
      resetBtn.disabled = false;
    }
  };
  showAnswerBtn.click = () => {
    items[0].classList.remove('is-selected');
    inputs[0].checked = false;
    items[1].classList.add('is-correct');
    inputs[1].checked = true;
  };
  resetBtn.click = () => {
    inputs.forEach((i) => { i.checked = false; });
    items.forEach((it) => { it.classList.remove('is-correct'); it.classList.remove('is-selected'); });
    mcqInner.classList.remove('is-incorrect');
    resetBtn.disabled = true;
    showAnswerBtn.disabled = true;
  };

  const mcqView = makeElement({ tagName: 'MCQ-VIEW', children: [mcqInner] });
  const topDoc = makeDoc({ bodyChildren: [mcqView] });
  const ctx = loadContentContext({ topDoc });

  const handled = await ctx.handleSelfCheckSection([mcqView]);
  assert.equal(handled, true);
  assert.equal(submitCalls, 2);
  assert.equal(inputs[1].checked, true);
  assert.equal(mcqInner.classList.contains('is-correct'), true);
});

test('classifySection and handleHotgraphicSection step through popup Next and Close modal', async () => {
  let step = 0;
  let popupOpen = false;
  let closedCount = 0;
  const pins = [
    makeElement({ tagName: 'BUTTON', className: 'hotgraphic__pin', textContent: 'Pin 1' }),
    makeElement({ tagName: 'BUTTON', className: 'hotgraphic__pin', textContent: 'Pin 2' }),
    makeElement({ tagName: 'BUTTON', className: 'hotgraphic__pin', textContent: 'Pin 3' }),
  ];
  const nextBtn = makeElement({
    tagName: 'BUTTON',
    className: 'hotgraphic-popup__controls next',
    attrs: { 'aria-label': 'Próximo' },
    computedStyle: { display: 'none', visibility: 'hidden', opacity: '0' },
  });
  const closeBtn = makeElement({
    tagName: 'BUTTON',
    className: 'hotgraphic-popup__close',
    attrs: { 'aria-label': 'Fechar' },
    computedStyle: { display: 'none', visibility: 'hidden', opacity: '0' },
  });

  pins[0].click = () => {
    popupOpen = true;
    step = 1;
    pins[0].classList.add('is-visited');
    nextBtn._computedStyle = { display: 'block', visibility: 'visible', opacity: '1' };
    closeBtn._computedStyle = { display: 'block', visibility: 'visible', opacity: '1' };
  };
  nextBtn.click = () => {
    step++;
    if (pins[step - 1]) pins[step - 1].classList.add('is-visited');
    if (step >= 3) nextBtn.disabled = true;
  };
  closeBtn.click = () => {
    popupOpen = false;
    closedCount++;
    nextBtn._computedStyle = { display: 'none', visibility: 'hidden', opacity: '0' };
    closeBtn._computedStyle = { display: 'none', visibility: 'hidden', opacity: '0' };
  };

  const popup = makeElement({ tagName: 'DIV', className: 'hotgraphic-popup', children: [nextBtn, closeBtn] });
  const hgView = makeElement({ tagName: 'HOTGRAPHIC-VIEW', children: pins });
  const topDoc = makeDoc({ bodyChildren: [hgView, popup] });
  const ctx = loadContentContext({ topDoc });

  assert.equal(ctx.classifySection('38.3.1 Malware', [hgView]), 'hotgraphic');
  const handled = await ctx.handleHotgraphicSection([hgView]);
  assert.equal(handled, true);
  assert.equal(step, 3);
  assert.equal(popupOpen, false);
  assert.equal(closedCount, 1);
  assert.equal(pins.every((p) => p.classList.contains('is-visited')), true);
});

test('classifySection and handleNarrativeSection advance carousel arrows until disabled', async () => {
  let slide = 1;
  const nextArrow = makeElement({
    tagName: 'BUTTON',
    className: 'narrative__controls-right',
    attrs: { 'aria-label': 'Próximo' },
  });
  nextArrow.click = () => {
    slide++;
    if (slide >= 3) nextArrow.disabled = true;
  };
  const narrativeView = makeElement({ tagName: 'NARRATIVE-VIEW', children: [nextArrow] });
  const topDoc = makeDoc({ bodyChildren: [narrativeView] });
  const ctx = loadContentContext({ topDoc });

  assert.equal(ctx.classifySection('38.4.2 Pontos de acesso não autorizados', [narrativeView]), 'narrative');
  const handled = await ctx.handleNarrativeSection([narrativeView]);
  assert.equal(handled, true);
  assert.equal(slide, 3);
});

test('classifySection and handleFlipcardSection click all image cards', async () => {
  const clicked = [];
  const card1 = makeElement({
    tagName: 'BUTTON',
    className: 'flipcard__item-front',
    children: [makeElement({ tagName: 'IMG', attrs: { src: '/mitm.png' } })],
  });
  const card2 = makeElement({
    tagName: 'BUTTON',
    className: 'flipcard__item-front',
    children: [makeElement({ tagName: 'IMG', attrs: { src: '/mitmo.png' } })],
  });
  card1.click = () => clicked.push('c1');
  card2.click = () => clicked.push('c2');

  const flipView = makeElement({ tagName: 'FLIPCARD-VIEW', children: [card1, card2] });
  const topDoc = makeDoc({ bodyChildren: [flipView] });
  const ctx = loadContentContext({ topDoc });

  assert.equal(ctx.classifySection('38.3.8 Man-in-the-Middle', [flipView]), 'flipcard');
  const handled = await ctx.handleFlipcardSection([flipView]);
  assert.equal(handled, true);
  assert.deepEqual(clicked, ['c1', 'c2']);
});

test('classifySection and handleLineMatchingSection pair categories with options and submit', async () => {
  const clicks = [];
  const cat1 = makeElement({ tagName: 'BUTTON', className: 'objectMatching__category-item', textContent: 'Trojan' });
  const cat2 = makeElement({ tagName: 'BUTTON', className: 'objectMatching__category-item', textContent: 'Ransomware' });
  const opt1 = makeElement({ tagName: 'BUTTON', className: 'objectMatching__option-item', textContent: 'Desc 1' });
  const opt2 = makeElement({ tagName: 'BUTTON', className: 'objectMatching__option-item', textContent: 'Desc 2' });
  const submitBtn = makeElement({ tagName: 'BUTTON', className: 'btn__action js-btn-action', textContent: 'Enviar', disabled: true });

  cat1.click = () => clicks.push('cat1');
  cat2.click = () => clicks.push('cat2');
  opt1.click = () => clicks.push('opt1');
  opt2.click = () => {
    clicks.push('opt2');
    submitBtn.disabled = false;
  };
  submitBtn.click = () => {
    clicks.push('submit');
    submitBtn.disabled = true;
  };

  const view = makeElement({
    tagName: 'OBJECT-MATCHING-VIEW',
    children: [cat1, cat2, opt1, opt2, submitBtn],
  });
  const topDoc = makeDoc({ bodyChildren: [view] });
  const ctx = loadContentContext({ topDoc });

  assert.equal(ctx.classifySection('Pergunta 1', [view]), 'lineMatching');
  const handled = await ctx.handleLineMatchingSection([view]);
  assert.equal(handled, true);
  assert.deepEqual(clicks, ['cat1', 'opt1', 'cat2', 'opt2', 'submit']);
});
