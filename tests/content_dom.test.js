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
    configurable: true,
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

test('classifySection classifies <media-view>/<video> as "video"', async () => {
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

// --- Module walker regressions found live on the Ethical Hacker course ---

function buildWalkerIframe(blocks) {
  const iframeDoc = makeDoc({ bodyChildren: blocks });
  const courseIframe = makeElement({
    tagName: 'IFRAME',
    attrs: { title: 'Course content', src: '/authoring-resources/index.html' },
  });
  courseIframe.contentDocument = iframeDoc;
  const topDoc = makeDoc({ bodyChildren: [courseIframe] });
  return { ctx: loadContentContext({ topDoc }), iframeDoc, topDoc };
}

test('walkTopicSections skips a per-lab "Lab Survey" section and keeps walking the topic', async () => {
  const surveyHeading = makeElement({ tagName: 'DIV', className: 'js-heading is-incomplete', textContent: 'Lab Survey' });
  const surveyRadio = makeElement({ tagName: 'INPUT', type: 'radio', name: 'survey-q1' });
  surveyRadio.click = () => {
    throw new Error('the walker must never answer a survey');
  };
  const surveyBody = makeElement({ tagName: 'DIV', className: 'survey-body', children: [surveyRadio], textContent: 'How useful was this lab?' });

  const readingHeading = makeElement({ tagName: 'DIV', className: 'js-heading is-incomplete', textContent: '3.1.5 DNS Lookups' });
  const readingBody = makeElement({ tagName: 'P', textContent: 'DNS lookups reveal hosts and mail servers.' });
  readingBody.scrollIntoView = () => readingHeading.classList.remove('is-incomplete');

  const { ctx } = buildWalkerIframe([
    makeElement({ tagName: 'DIV', className: 'block', children: [surveyHeading, surveyBody] }),
    makeElement({ tagName: 'DIV', className: 'block', children: [readingHeading, readingBody] }),
  ]);

  const result = await ctx.walkTopicSections();
  assert.equal(result.reachedQuiz, false);
  assert.deepEqual([...result.skipped], ['Lab Survey (survey — skipped)']);
  assert.equal(readingHeading.classList.contains('is-incomplete'), false);
});

test('openTopic waits for a topic that takes ~1.5s to load instead of failing', async () => {
  const iframeDoc = makeDoc({ title: 'Module 3: Info Gathering | 3.4. Analyze Scan Results' });
  const courseIframe = makeElement({ tagName: 'IFRAME', attrs: { title: 'Course content', src: '/authoring-resources/index.html' } });
  courseIframe.contentDocument = iframeDoc;
  const topicButton = makeElement({ tagName: 'BUTTON', textContent: '3.5. Summary' });
  topicButton.click = () => {
    setTimeout(() => {
      iframeDoc.title = 'Module 3: Info Gathering | 3.5. Summary';
    }, 1500);
  };
  const topDoc = makeDoc({ bodyChildren: [courseIframe, topicButton] });
  const ctx = loadContentContext({ topDoc });

  await ctx.openTopic({ button: topicButton, number: '3.5', name: 'Summary' });
  assert.equal(ctx.iframeShowsTopic('3.5'), true);
});

test('handleReadingSection brings each unfinished component into view until it completes', async () => {
  const heading = makeElement({ tagName: 'DIV', className: 'js-heading is-incomplete', textContent: '3.3.4 Types of Vulnerability Scans' });
  const components = [1, 2, 3].map((n) =>
    makeElement({ tagName: 'DIV', className: 'component is-full', textContent: `nmap output ${n}` })
  );
  // Netacad only marks a command window complete once it has been on screen
  for (const comp of components) {
    comp.scrollIntoView = () => {
      setTimeout(() => {
        comp.classList.add('is-complete');
        if (components.every((c) => c.classList.contains('is-complete'))) heading.classList.remove('is-incomplete');
      }, 300);
    };
  }
  const content = makeElement({ tagName: 'DIV', className: 'block__container', children: components });

  const { ctx } = buildWalkerIframe([makeElement({ tagName: 'DIV', className: 'block', children: [heading, content] })]);

  const result = await ctx.walkTopicSections();
  assert.deepEqual([...result.skipped], []);
  assert.equal(heading.classList.contains('is-incomplete'), false);
});

test('walkTopicSections reads a reading section that only cites reference links, without clicking them', async () => {
  const heading = makeElement({ tagName: 'DIV', className: 'js-heading is-incomplete', textContent: '3.2.2 Nmap Scan Types' });
  const refLink = makeElement({ tagName: 'A', attrs: { href: 'https://nmap.org/book/man-port-specification.html', target: '_blank' }, textContent: 'nmap docs' });
  refLink.click = () => {
    throw new Error('reference links must not be clicked when resource clicking is off');
  };
  const para = makeElement({ tagName: 'P', textContent: 'A TCP connect scan completes the three-way handshake.', children: [refLink] });
  para.scrollIntoView = () => heading.classList.remove('is-incomplete');

  const { ctx } = buildWalkerIframe([makeElement({ tagName: 'DIV', className: 'block', children: [heading, para] })]);
  // Plain reference links (target="_blank") no longer make a section a "resource"
  assert.equal(ctx.classifySection('3.2.2 Nmap Scan Types', [heading, para]), 'reading');

  const result = await ctx.walkTopicSections();
  assert.deepEqual([...result.skipped], []);
  assert.equal(heading.classList.contains('is-incomplete'), false);
});

test('walkTopicSections does not list the topic title heading for review', async () => {
  const topicHeading = makeElement({ tagName: 'DIV', className: 'js-heading is-incomplete', textContent: '3.1. Performing Passive Reconnaissance' });
  const hero = makeElement({ tagName: 'DIV', className: 'hero', textContent: 'Scroll to begin' });
  const labHeading = makeElement({ tagName: 'DIV', className: 'js-heading is-incomplete', textContent: '3.1.4 Lab - Using OSINT Tools' });
  const labBody = makeElement({ tagName: 'DIV', className: 'lab-body', textContent: 'Open the Kali VM.' });

  const { ctx } = buildWalkerIframe([
    makeElement({ tagName: 'DIV', className: 'block', children: [topicHeading, hero] }),
    makeElement({ tagName: 'DIV', className: 'block', children: [labHeading, labBody] }),
  ]);

  const result = await ctx.walkTopicSections();
  assert.deepEqual([...result.skipped], ['3.1.4 Lab - Using OSINT Tools']);
  assert.equal(topicHeading.dataset.aiWalkerSkipped, 'true');
});

test('walkTopicSections still stops at a final exam section after the survey check', async () => {
  const examHeading = makeElement({ tagName: 'DIV', className: 'js-heading is-incomplete', textContent: 'Ethical Hacker Course Final Exam' });
  const examBody = makeElement({ tagName: 'DIV', className: 'exam-intro', textContent: 'You have 120 minutes.' });
  const { ctx } = buildWalkerIframe([makeElement({ tagName: 'DIV', className: 'block', children: [examHeading, examBody] })]);

  const result = await ctx.walkTopicSections();
  assert.equal(result.reachedQuiz, true);
  assert.equal(result.quizName, 'Ethical Hacker Course Final Exam');
});

test('handleReadingSection stops stepping through components once Stop is pressed', async () => {
  const visited = [];
  const components = [1, 2, 3, 4].map((n) => {
    const comp = makeElement({ tagName: 'DIV', className: 'component is-full', textContent: `part ${n}` });
    comp.scrollIntoView = () => visited.push(n);
    return comp;
  });
  const heading = makeElement({ tagName: 'DIV', className: 'js-heading is-incomplete', textContent: '3.2.4 Types of Enumeration' });
  const content = makeElement({ tagName: 'DIV', className: 'block__container', children: components });
  const { ctx } = buildWalkerIframe([makeElement({ tagName: 'DIV', className: 'block', children: [heading, content] })]);

  // Components never complete on their own here, so each waits its full 2s;
  // press Stop while the first one is waiting.
  setTimeout(() => ctx.stopModuleWalk(), 500);
  await ctx.handleReadingSection([heading, content]);
  assert.deepEqual(visited, [1]);
});

test('getLineMatchingPairs keeps only the clickable object-matching items, not their wrappers and text nodes', () => {
  function item(side, n) {
    const button = makeElement({
      tagName: 'BUTTON',
      className: `base objectMatching-${side}-item`,
      children: [
        makeElement({
          tagName: 'DIV',
          className: `objectMatching-${side}-item-inner`,
          children: [
            makeElement({ tagName: 'DIV', className: `${side}-item-text`, textContent: `${side} ${n}` }),
            makeElement({ tagName: 'DIV', className: `${side}-item-number`, textContent: String(n) }),
          ],
        }),
      ],
    });
    return makeElement({ tagName: 'DIV', className: `objectMatching-${side}-item-container item`, children: [button] });
  }
  const categories = [1, 2, 3, 4].map((n) => item('category', n));
  const options = [1, 2, 3, 4].map((n) => item('option', n));
  const widget = makeElement({ tagName: 'OBJECT-MATCHING-VIEW', children: [...categories, ...options] });
  const { ctx } = buildWalkerIframe([makeElement({ tagName: 'DIV', className: 'block', children: [widget] })]);

  const pairs = ctx.getLineMatchingPairs([widget]);
  assert.deepEqual([...pairs.left].map((b) => b.tagName), ['BUTTON', 'BUTTON', 'BUTTON', 'BUTTON']);
  assert.deepEqual([...pairs.left].map((b) => b.textContent), ['category 11', 'category 22', 'category 33', 'category 44']);
  assert.deepEqual([...pairs.right].map((b) => b.textContent), ['option 11', 'option 22', 'option 33', 'option 44']);
});

// --- Automating more section types (videos, Skills Check, Lab Survey) ---

function addChild(parent, child) {
  child.parentNode = parent;
  child.parentElement = parent;
  child.ownerDocument = parent.ownerDocument;
  parent.children.push(child);
  parent.childNodes.push(child);
}

test('walkTopicSections plays a video from its last seconds to a real end instead of skipping it', async () => {
  const heading = makeElement({ tagName: 'DIV', className: 'js-heading is-incomplete', textContent: 'Video Demonstration' });
  const playButton = makeElement({ tagName: 'BUTTON', className: 'vjs-big-play-button', attrs: { 'aria-label': 'Play Video' } });
  const mediaView = makeElement({ tagName: 'MEDIA-VIEW', textContent: 'Nmap scan demo', children: [playButton] });
  let video = null;
  playButton.click = () => {
    // The player only creates its <video> once Play is pressed
    video = makeElement({ tagName: 'VIDEO' });
    Object.assign(video, { duration: 497.6, currentTime: 0, muted: false, ended: false, paused: true });
    video.play = async () => {
      video.paused = false;
      if (video.currentTime >= video.duration - 5) {
        setTimeout(() => {
          video.currentTime = video.duration;
          video.ended = true;
          heading.classList.remove('is-incomplete');
        }, 200);
      }
    };
    addChild(mediaView, video);
  };

  const { ctx } = buildWalkerIframe([makeElement({ tagName: 'DIV', className: 'block', children: [heading, mediaView] })]);
  const result = await ctx.walkTopicSections();

  assert.deepEqual([...result.skipped], []);
  assert.equal(heading.classList.contains('is-incomplete'), false);
  assert.equal(video.muted, true);
  assert.equal(video.ended, true);
});

function buildTableDropdownSection() {
  const heading = makeElement({ tagName: 'DIV', className: 'js-heading is-incomplete', textContent: 'Skills Check' });
  const body = makeElement({
    tagName: 'DIV',
    className: 'component__body-inner',
    textContent: 'Construct the nmap command that created the output below. 8888/tcp open http nginx 1.18.0',
  });
  const clicked = [];
  const slotOptions = [['-O', '-sV'], ['10.6.6.11', '10.6.6.23']];
  const slots = slotOptions.map((opts) => {
    const btn = makeElement({ tagName: 'BUTTON', className: 'dropdown__btn js-dropdown-btn', textContent: 'Select' });
    const items = opts.map((o) => {
      const li = makeElement({ tagName: 'LI', className: 'dropdown__item js-dropdown-list-item', attrs: { role: 'option' }, textContent: o });
      li.click = () => {
        clicked.push(o);
        btn.label = o;
      };
      return li;
    });
    Object.defineProperty(btn, 'textContent', { get() { return this.label || 'Select'; } });
    return makeElement({ tagName: 'TABLE-DROPDOWN-OPTIONS-VIEW', children: [btn, ...items] });
  });
  const submit = makeElement({ tagName: 'BUTTON', className: 'btn-text btn__action', textContent: 'Submit' });
  Object.defineProperty(submit, 'disabled', {
    get() { return this.submitted || slots.some((s) => s.children[0].textContent === 'Select'); },
  });
  submit.click = () => {
    submit.submitted = true;
    heading.classList.remove('is-incomplete');
  };
  const view = makeElement({ tagName: 'TABLE-DROPDOWN-VIEW', children: [body, ...slots, submit] });
  return { heading, view, clicked, submit };
}

test('walkTopicSections answers a Skills Check table dropdown with the selected AI provider', async () => {
  const { heading, view, clicked, submit } = buildTableDropdownSection();
  const { ctx } = buildWalkerIframe([makeElement({ tagName: 'DIV', className: 'block', children: [heading, view] })]);
  const sent = [];
  ctx.chrome.runtime.sendMessage = async (msg) => {
    sent.push(msg);
    return { success: true, rowAnswers: [{ index: 0, option: '-sV' }, { index: 1, option: '10.6.6.11' }] };
  };

  assert.equal(ctx.classifySection('Skills Check', [heading, view]), 'tableDropdown');
  const result = await ctx.walkTopicSections({ aiProvider: 'gemini' });

  assert.equal(sent.length, 1);
  assert.equal(sent[0].modelType, 'gemini');
  assert.equal(sent[0].isMatching, true);
  assert.match(sent[0].rows[0].prompt, /Construct the nmap command/);
  assert.deepEqual([...sent[0].rows[1].options], ['10.6.6.11', '10.6.6.23']);
  assert.deepEqual(clicked, ['-sV', '10.6.6.11']);
  assert.equal(submit.submitted, true);
  assert.deepEqual([...result.skipped], []);
});

test('walkTopicSections answers a Skills Check without AI by guessing the first options', async () => {
  // No AI: guess, then (on the real page) "Show correct answer" fixes it
  const { heading, view, clicked, submit } = buildTableDropdownSection();
  const { ctx } = buildWalkerIframe([makeElement({ tagName: 'DIV', className: 'block', children: [heading, view] })]);
  ctx.chrome.runtime.sendMessage = async (msg) => {
    if (msg.action === 'getAnswer') throw new Error('no AI call expected without a provider');
    return { success: true };
  };

  const result = await ctx.walkTopicSections({ aiProvider: null });
  assert.deepEqual(clicked, ['-O', '10.6.6.11']);
  assert.equal(submit.submitted, true);
  assert.deepEqual([...result.skipped], []);
});

function buildLikertSurvey() {
  const heading = makeElement({ tagName: 'DIV', className: 'js-heading is-incomplete', textContent: 'Lab Survey' });
  const ratings = ['Strongly Disagree', 'Disagree', 'Neutral', 'Agree', 'Strongly Agree'];
  const picked = [];
  const rows = [0, 1].map(() => {
    const btn = makeElement({ tagName: 'BUTTON', className: 'dropdown__btn js-dropdown-btn', textContent: 'Select' });
    Object.defineProperty(btn, 'textContent', { get() { return this.label || 'Select'; } });
    const items = ratings.map((r) => {
      const li = makeElement({ tagName: 'LI', className: 'dropdown__item js-dropdown-list-item', attrs: { role: 'option' }, textContent: r });
      li.click = () => {
        picked.push(r);
        btn.label = r;
      };
      return li;
    });
    return makeElement({ tagName: 'MATCHING-DROPDOWN-VIEW', children: [btn, ...items] });
  });
  const submit = makeElement({ tagName: 'BUTTON', className: 'btn-text btn__action', textContent: 'Submit' });
  submit.click = () => {
    submit.submitted = true;
    heading.classList.remove('is-incomplete');
  };
  const widget = makeElement({ tagName: 'DIV', className: 'matching__widget', children: [...rows, submit] });
  return { heading, widget, picked, submit };
}

test('walkTopicSections answers a Lab Survey with the neutral rating only when the setting is on', async () => {
  const off = buildLikertSurvey();
  const offRun = buildWalkerIframe([makeElement({ tagName: 'DIV', className: 'block', children: [off.heading, off.widget] })]);
  const offResult = await offRun.ctx.walkTopicSections({ answerSurveys: false });
  assert.deepEqual(off.picked, []);
  assert.deepEqual([...offResult.skipped], ['Lab Survey (survey — skipped)']);

  const on = buildLikertSurvey();
  const onRun = buildWalkerIframe([makeElement({ tagName: 'DIV', className: 'block', children: [on.heading, on.widget] })]);
  const onResult = await onRun.ctx.walkTopicSections({ answerSurveys: true });
  assert.deepEqual(on.picked, ['Neutral', 'Neutral']);
  assert.equal(on.submit.submitted, true);
  assert.deepEqual([...onResult.skipped], []);
});

// --- Stop must take effect on the spot ---

test('waitFor returns at once when Stop is pressed instead of running out its timer', async () => {
  const { ctx } = buildWalkerIframe([]);
  const started = Date.now();
  setTimeout(() => ctx.stopModuleWalk(), 50);
  const result = await ctx.waitFor(() => false, 5000, 200);
  assert.equal(result, false);
  assert.ok(Date.now() - started < 300, `waitFor took ${Date.now() - started}ms after Stop`);
});

test('Stop during a video ends the walk immediately and pauses the video', async () => {
  const heading = makeElement({ tagName: 'DIV', className: 'js-heading is-incomplete', textContent: 'Video Demonstration' });
  const video = makeElement({ tagName: 'VIDEO' });
  let paused = false;
  Object.assign(video, { duration: 600, currentTime: 0, muted: false, ended: false });
  video.play = async () => {}; // never reaches its end on its own
  video.pause = () => { paused = true; };
  const mediaView = makeElement({ tagName: 'MEDIA-VIEW', textContent: 'Lecture', children: [video] });
  const { ctx } = buildWalkerIframe([makeElement({ tagName: 'DIV', className: 'block', children: [heading, mediaView] })]);

  const started = Date.now();
  setTimeout(() => ctx.stopModuleWalk(), 300);
  const result = await ctx.walkTopicSections({ clickResources: false, answerSurveys: false, aiProvider: null });
  assert.equal(result.stopped, true);
  assert.ok(Date.now() - started < 800, `walk took ${Date.now() - started}ms after Stop`);
  assert.equal(paused, true);
});

test('Stop while waiting for an AI answer does not apply the late answer', async () => {
  const { heading, view, clicked } = buildTableDropdownSection();
  const { ctx } = buildWalkerIframe([makeElement({ tagName: 'DIV', className: 'block', children: [heading, view] })]);
  ctx.chrome.runtime.sendMessage = () =>
    new Promise((resolve) => setTimeout(() => resolve({ success: true, rowAnswers: [{ index: 0, option: '-sV' }] }), 1500));

  const started = Date.now();
  setTimeout(() => ctx.stopModuleWalk(), 200);
  const result = await ctx.walkTopicSections({ clickResources: false, answerSurveys: false, aiProvider: 'gemini' });
  assert.equal(result.stopped, true);
  assert.ok(Date.now() - started < 700, `walk took ${Date.now() - started}ms after Stop`);
  await new Promise((r) => setTimeout(r, 1600));
  assert.deepEqual(clicked, []);
});

// --- Walker + quiz solver ---

test('getOpenQuizItemsInOutline lists unfinished module quizzes only, never final exams or surveys', () => {
  function treeItem(text, status) {
    return makeElement({
      tagName: 'A',
      attrs: { role: 'treeitem' },
      textContent: text,
      children: [makeElement({ tagName: 'IMG', attrs: { alt: status } })],
    });
  }
  const topDoc = makeDoc({
    bodyChildren: [
      treeItem('3.5.1 What Did I Learn in this Module?', 'completed'),
      treeItem('3.5.3 Quiz - Information Gathering and Vulnerability Scanning', 'in progress'),
      treeItem('2.4.3 Quiz - Planning and Scoping', 'completed'),
      treeItem('Ethical Hacker Course Final Exam', 'not started'),
      treeItem('End of Course Survey', 'not started'),
    ],
  });
  topDoc.querySelectorAll = (sel) => (sel === 'a[role="treeitem"]' ? queryAll(topDoc.body, 'a[role="treeitem"]') : queryAll(topDoc.body, sel));
  const ctx = loadContentContext({ topDoc });

  const quizzes = ctx.getOpenQuizItemsInOutline();
  assert.deepEqual([...quizzes].map((q) => q.name), ['3.5.3 Quiz - Information Gathering and Vulnerability Scanning']);
});

test('solveQuizHere presses Start and hands the quiz to the course-frame solver with the walker settings', async () => {
  const startButton = makeElement({ tagName: 'BUTTON', textContent: 'Start' });
  const startScreen = makeElement({ tagName: 'ADAPTIVE-START-SCREEN-VIEW', children: [startButton] });
  const iframeDoc = makeDoc({ title: 'Module 3 | 3.5. Summary', bodyChildren: [startScreen] });
  iframeDoc.defaultView = { getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }) };
  startButton.click = () => {
    const label = makeElement({ tagName: 'DIV', className: 'question-label', textContent: '1 of 25 Questions' });
    const toolbar = makeElement({ tagName: 'ASSESSMENT-TOOLBAR-VIEW', children: [label] });
    toolbar.ownerDocument = iframeDoc;
    toolbar.parentNode = iframeDoc.body;
    iframeDoc.body.children.push(toolbar);
  };
  const courseIframe = makeElement({ tagName: 'IFRAME', attrs: { title: 'Course content', src: '/authoring-resources/index.html' } });
  courseIframe.contentDocument = iframeDoc;
  const ctx = loadContentContext({ topDoc: makeDoc({ bodyChildren: [courseIframe] }) });

  const calls = [];
  ctx.solveQuizInFrame = async (opts) => {
    calls.push(opts);
    return { text: 'Done — solved 25 of 25 question(s). Review and submit your assessment.', finished: true };
  };

  const result = await ctx.solveQuizHere('3.5.3 Quiz', { aiProvider: 'gemini', submitQuizzes: false });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].modelType, 'gemini');
  assert.equal(calls[0].submitAssessment, false);
  assert.match(result.text, /solved 25 of 25/);
});

test('solveOutlineQuizzes leaves quizzes for manual work when no AI is selected', async () => {
  const quizLink = makeElement({
    tagName: 'A',
    attrs: { role: 'treeitem' },
    textContent: '3.5.3 Quiz - Information Gathering',
    children: [makeElement({ tagName: 'IMG', attrs: { alt: 'not started' } })],
  });
  quizLink.click = () => {
    throw new Error('the quiz must not be opened without an AI');
  };
  const topDoc = makeDoc({ bodyChildren: [quizLink] });
  const ctx = loadContentContext({ topDoc });

  const lines = await ctx.solveOutlineQuizzes({ solveQuizzes: true, aiProvider: null, submitQuizzes: false });
  assert.deepEqual([...lines], ['3.5.3 Quiz - Information Gathering (quiz — needs manual work: no AI selected)']);
});

// --- Section scope, popups ---

test('getSectionScopeRoot finds the block for block headings and the article for title headings', () => {
  const titleHeading = makeElement({ tagName: 'DIV', className: 'js-heading is-incomplete', textContent: '3.2.2 Nmap Scan Types' });
  const blockHeading = makeElement({ tagName: 'DIV', className: 'js-heading is-incomplete', textContent: 'Skills Check' });
  const block = makeElement({ tagName: 'BLOCK-VIEW', children: [blockHeading, makeElement({ tagName: 'DIV', className: 'component is-full' })] });
  const header = makeElement({ tagName: 'DIV', className: 'article__header', children: [titleHeading] });
  const article = makeElement({ tagName: 'ARTICLE-VIEW', children: [header, block] });
  const { ctx } = buildWalkerIframe([article]);

  assert.equal(ctx.getSectionScopeRoot(titleHeading), article);
  assert.equal(ctx.getSectionScopeRoot(blockHeading), block);
});

test('walkTopicSections reads every part of the article when the heading is the article title', async () => {
  const heading = makeElement({ tagName: 'DIV', className: 'js-heading is-incomplete', textContent: '3.2.2 Nmap Scan Types' });
  const header = makeElement({ tagName: 'DIV', className: 'article__header', textContent: 'Nmap Scan Types', children: [heading] });
  const parts = [1, 2, 3, 4].map((n) => makeElement({ tagName: 'DIV', className: 'component is-full', textContent: `scan type ${n}` }));
  for (const part of parts) {
    part.scrollIntoView = () => {
      part.classList.add('is-complete');
      if (parts.every((p) => p.classList.contains('is-complete'))) heading.classList.remove('is-incomplete');
    };
  }
  const blocks = makeElement({ tagName: 'DIV', className: 'article__inner', children: parts });
  const article = makeElement({ tagName: 'ARTICLE-VIEW', children: [makeElement({ tagName: 'DIV', className: 'wrap', children: [header] }), blocks] });
  const { ctx } = buildWalkerIframe([article]);

  const result = await ctx.walkTopicSections({ clickResources: false, answerSurveys: false, aiProvider: null });
  assert.deepEqual([...result.skipped], []);
  assert.equal(heading.classList.contains('is-incomplete'), false);
});

test('closeOpenPopups closes a visible dialog by its close button', async () => {
  let closed = 0;
  const closeBtn = makeElement({ tagName: 'BUTTON', attrs: { 'aria-label': 'Close' } });
  closeBtn.click = () => { closed++; dialog.className = 'is-closed'; dialog._computedStyle = { display: 'none', visibility: 'hidden', opacity: '0' }; };
  const dialog = makeElement({ tagName: 'DIV', attrs: { role: 'dialog' }, children: [makeElement({ tagName: 'P', textContent: 'Lab info' }), closeBtn] });
  const { ctx, iframeDoc } = buildWalkerIframe([dialog]);
  iframeDoc.defaultView = { getComputedStyle: (el) => el._computedStyle || { display: 'block', visibility: 'visible', opacity: '1' } };

  await ctx.closeOpenPopups(iframeDoc);
  assert.equal(closed, 1);
});

test('openTopic clicks again after a full wait when the page moved but the course frame did not', async () => {
  const iframeDoc = makeDoc({ title: 'Module 3 | 3.4. Analyze Scan Results' });
  const courseIframe = makeElement({ tagName: 'IFRAME', attrs: { title: 'Course content', src: '/authoring-resources/index.html' } });
  courseIframe.contentDocument = iframeDoc;
  const topicButton = makeElement({ tagName: 'BUTTON', textContent: '3.5. Summary' });
  const clickTimes = [];
  const started = Date.now();
  topicButton.click = () => {
    clickTimes.push(Date.now() - started);
    // Confirmed live: the first click moves the page but not the frame; a second one does
    if (clickTimes.length === 2) iframeDoc.title = 'Module 3 | 3.5. Summary';
  };
  const ctx = loadContentContext({ topDoc: makeDoc({ bodyChildren: [courseIframe, topicButton] }) });

  await ctx.openTopic({ button: topicButton, number: '3.5', name: 'Summary' });
  assert.equal(clickTimes.length, 2);
  assert.ok(clickTimes[1] >= 7500, `second click came after ${clickTimes[1]}ms; a quick re-click is what desyncs the frame`);
});

test('resource sections never click reference links, even with resource clicking on', async () => {
  const heading = makeElement({ tagName: 'DIV', className: 'js-heading is-incomplete', textContent: '3.1.4 Lab - Using OSINT Tools' });
  const refLink = makeElement({ tagName: 'A', attrs: { href: 'https://kali.org', target: '_blank' }, textContent: 'kali.org' });
  refLink.click = () => { throw new Error('reference links must never be clicked'); };
  let downloaded = 0;
  const pkaLink = makeElement({ tagName: 'A', attrs: { href: '/assets/lab.pka', download: '' }, textContent: 'Download lab' });
  pkaLink.click = () => { downloaded++; heading.classList.remove('is-incomplete'); };
  const body = makeElement({ tagName: 'P', textContent: 'Install Kali first.', children: [refLink, pkaLink] });
  const { ctx } = buildWalkerIframe([makeElement({ tagName: 'DIV', className: 'block', children: [heading, body] })]);

  const result = await ctx.walkTopicSections({ clickResources: true, answerSurveys: false, aiProvider: null });
  assert.equal(downloaded, 1);
  assert.deepEqual([...result.skipped], []);
});

test('handleReadingSection scrolls through a tall command window step by step until it completes', async () => {
  const heading = makeElement({ tagName: 'DIV', className: 'js-heading is-incomplete', textContent: '3.1.5 DNS Lookups' });
  const tall = makeElement({ tagName: 'DIV', className: 'component is-full', textContent: '$ dig h4cker.org mx' });
  tall.getBoundingClientRect = () => ({ left: 0, top: 200 - iframeDocRef.doc.documentElement.scrollTop, width: 600, height: 1400 });
  const seen = new Set();
  tall.scrollIntoView = () => {};
  const content = makeElement({ tagName: 'DIV', className: 'block__container', children: [tall] });
  const iframeDocRef = {};
  const { ctx, iframeDoc } = buildWalkerIframe([makeElement({ tagName: 'DIV', className: 'block', children: [heading, content] })]);
  iframeDocRef.doc = iframeDoc;
  iframeDoc.defaultView = { innerHeight: 546, getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }) };
  // Each output line is tracked as it passes on screen: completes once the
  // page has been scrolled through several positions over the box
  let top = 0;
  Object.defineProperty(iframeDoc.documentElement, 'scrollTop', {
    get() { return top; },
    set(v) {
      top = v;
      seen.add(Math.round(v / 100));
      if (seen.size >= 6) tall.classList.add('is-complete');
    },
  });

  await ctx.handleReadingSection([heading, content]);
  assert.equal(tall.classList.contains('is-complete'), true);
});

test('handleReadingSection opens each unfinished lab launcher and closes the popup it shows', async () => {
  const heading = makeElement({ tagName: 'DIV', className: 'js-heading is-incomplete', textContent: '3.1.4 Lab - Using OSINT Tools' });
  const launcherComp = makeElement({ tagName: 'DIV', className: 'component is-full', textContent: 'Lab' });
  const launchBtn = makeElement({ tagName: 'BUTTON', textContent: 'Lab - Using OSINT Tools' });
  const closeBtn = makeElement({ tagName: 'BUTTON', className: 'btn-text btn__action close-btn', textContent: 'Close' });
  const popup = makeElement({ tagName: 'DIV', className: 'notify__popup', children: [closeBtn], computedStyle: { display: 'none', visibility: 'hidden', opacity: '0' } });
  let launched = 0;
  launchBtn.click = () => {
    launched++;
    launcherComp.classList.add('is-complete');
    popup._computedStyle = { display: 'flex', visibility: 'visible', opacity: '1' };
    closeBtn._computedStyle = { display: 'block', visibility: 'visible', opacity: '1' };
  };
  closeBtn.click = () => { popup._computedStyle = { display: 'none', visibility: 'hidden', opacity: '0' }; };
  const launcher = makeElement({ tagName: 'PAGETRACER-VIEW', children: [launcherComp, launchBtn] });
  const { ctx, iframeDoc } = buildWalkerIframe([makeElement({ tagName: 'DIV', className: 'block', children: [heading, launcher] }), popup]);
  iframeDoc.defaultView = { innerHeight: 546, getComputedStyle: (el) => el._computedStyle || { display: 'block', visibility: 'visible', opacity: '1' } };

  await ctx.handleReadingSection([heading, launcher]);
  assert.equal(launched, 1);
  assert.equal(popup._computedStyle.display, 'none');

  await ctx.handleReadingSection([heading, launcher]);
  assert.equal(launched, 1, 'a completed launcher is not opened again');
});

test('submitFinalAssessment ticks "Yes, confirm my submission." and then presses Submit', async () => {
  const box = makeElement({ tagName: 'INPUT', id: 'confirm-exam', type: 'checkbox' });
  const submit = makeElement({ tagName: 'BUTTON', className: 'btn-text btn__action adaptive-assessment-submit disabled is-disabled', textContent: 'Submit' });
  let submitted = false;
  box.click = () => {
    box.checked = true;
    submit.className = 'btn-text btn__action adaptive-assessment-submit';
  };
  submit.click = () => {
    if (!submit.classList.contains('is-disabled')) submitted = true;
  };
  const label = makeElement({ tagName: 'LABEL', textContent: 'Yes, confirm my submission.', children: [box] });
  const finalScreen = makeElement({ tagName: 'FINALSCREEN-VIEW', textContent: 'Submit My Assessment', children: [label, submit] });
  const doc = makeDoc({ bodyChildren: [finalScreen] });
  const ctx = loadContentContext({ topDoc: doc });

  assert.equal(await ctx.submitFinalAssessment(), true);
  assert.equal(box.checked, true);
  assert.equal(submitted, true);
});

test('isOnQuizSubmissionScreen ignores the final screen while it sits off-screen in the quiz carousel', () => {
  function build(finalLeft, showLabel) {
    const label = makeElement({ tagName: 'DIV', className: 'question-label', textContent: '1 of 25 Questions' });
    const toolbar = makeElement({ tagName: 'ASSESSMENT-TOOLBAR-VIEW', children: showLabel ? [label] : [] });
    const heading = makeElement({ tagName: 'H2', textContent: 'Submit My Assessment' });
    const finalScreen = makeElement({ tagName: 'FINALSCREEN-VIEW', children: [heading] });
    finalScreen.getBoundingClientRect = () => ({ left: finalLeft, top: 116, width: 1024, height: 342, right: finalLeft + 1024, bottom: 458 });
    heading.getBoundingClientRect = () => ({ left: finalLeft + 300, top: 150, width: 300, height: 30, right: finalLeft + 600, bottom: 180 });
    const doc = makeDoc({ bodyChildren: [toolbar, finalScreen] });
    doc.defaultView = { innerWidth: 1138, innerHeight: 546, getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }) };
    const ctx = loadContentContext({ topDoc: doc });
    return ctx.isOnQuizSubmissionScreen(doc);
  }
  // Confirmed live on Ethical Hacker 3.5.3: on question 1 the final screen is
  // mounted ~28000px to the right and the question counter is showing
  assert.equal(build(28293, true), false);
  assert.equal(build(53, false), true);
});

function buildObjectMatching({ alreadySubmittedWrong = false } = {}) {
  // Confirmed live (Ethical Hacker 3.3.5): categories A-F and descriptions;
  // a wrong submit leaves the part incomplete, and "Show correct answer"
  // then shows each description's correct letter.
  const truth = { 'shows only network services': 'D', 'tests compliance': 'A', 'finds live hosts': 'B', 'uses credentials': 'C' };
  const letters = ['A', 'B', 'C', 'D'];
  const comp = makeElement({ tagName: 'DIV', className: 'component is-full', textContent: 'Match each scan type' });
  let selectedCat = null;
  let submitted = alreadySubmittedWrong;
  let showingAnswer = false;
  const made = (cls, letter, text) => {
    const numEl = makeElement({ tagName: 'DIV', className: 'category-item-number', textContent: letter });
    const textEl = makeElement({ tagName: 'DIV', className: 'category-item-text', textContent: text });
    const b = makeElement({ tagName: 'BUTTON', className: `base ${cls}`, children: [numEl, textEl] });
    b.numEl = numEl;
    return b;
  };
  const cats = letters.map((l, i) => made('objectMatching-category-item', l, ['compliance', 'discovery', 'authenticated', 'unauthenticated'][i]));
  const opts = Object.keys(truth).map((t, i) => made('objectMatching-option-item', alreadySubmittedWrong ? letters[i] : '', t));
  const textOf = (o) => o.children[1].textContent;
  const setNum = (o, v) => { o.numEl.textContent = v; o.numEl.childNodes = [{ nodeType: 3, textContent: v }]; };
  Object.defineProperty(opts[0].numEl, 'textContent', { configurable: true, get() { return this._v || ''; }, set(v) { this._v = v; } });
  for (const o of opts) {
    Object.defineProperty(o.numEl, 'textContent', { configurable: true, get() { return this._v || ''; }, set(v) { this._v = v; } });
    o.numEl.textContent = alreadySubmittedWrong ? letters[opts.indexOf(o)] : '';
  }
  cats.forEach((c) => { c.click = () => { if (!submitted) selectedCat = c.children[0].textContent; }; });
  opts.forEach((o) => { o.click = () => { if (!submitted && selectedCat) { setNum(o, selectedCat); o.numEl.textContent = selectedCat; selectedCat = null; } }; });
  const allCorrect = () => opts.every((o) => o.numEl.textContent === truth[textOf(o)]);
  const submit = makeElement({ tagName: 'BUTTON', className: 'btn-text btn__action js-btn-action', textContent: 'Submit' });
  Object.defineProperty(submit, 'disabled', { get() { return submitted || opts.some((o) => !o.numEl.textContent); } });
  submit.click = () => { submitted = true; if (allCorrect()) comp.classList.add('is-complete'); };
  const reset = makeElement({ tagName: 'BUTTON', className: 'btn-text btn__action', textContent: 'Reset' });
  reset.click = () => { submitted = false; showingAnswer = false; opts.forEach((o) => { o.numEl.textContent = ''; }); };
  const show = makeElement({ tagName: 'BUTTON', className: 'btn__action show-answer-on-submit', textContent: 'Show correct answer' });
  show.click = () => { if (submitted) { showingAnswer = true; opts.forEach((o) => { o.numEl.textContent = truth[textOf(o)]; }); } };
  const heading = makeElement({ tagName: 'DIV', className: 'js-heading is-incomplete', textContent: '3.3.5 Practice - Types of Vulnerability Scans' });
  const view = makeElement({ tagName: 'OBJECT-MATCHING-VIEW', textContent: 'Match each type of scan', children: [comp, ...cats, ...opts, submit, reset, show] });
  return { heading, view, comp, isShowing: () => showingAnswer };
}

test('object matching: a wrong guess is fixed from "Show correct answer", then Reset, re-pair and Submit', async () => {
  const { heading, view, comp } = buildObjectMatching();
  const { ctx } = buildWalkerIframe([makeElement({ tagName: 'DIV', className: 'block', children: [heading, view] })]);
  await ctx.handleLineMatchingSection([heading, view]);
  assert.equal(comp.classList.contains('is-complete'), true);
});

test('object matching left wrong by an earlier run is recovered the same way', async () => {
  const { heading, view, comp } = buildObjectMatching({ alreadySubmittedWrong: true });
  const { ctx } = buildWalkerIframe([makeElement({ tagName: 'DIV', className: 'block', children: [heading, view] })]);
  await ctx.handleLineMatchingSection([heading, view]);
  assert.equal(comp.classList.contains('is-complete'), true);
});

test('a lab classified as a self-check still gets its lab launcher opened by the reading pass', async () => {
  const heading = makeElement({ tagName: 'DIV', className: 'js-heading is-incomplete', textContent: '3.4.3 Lab - Investigate Vulnerability Information Sources' });
  const part = makeElement({ tagName: 'DIV', className: 'component is-full', textContent: 'Lab' });
  const launchBtn = makeElement({ tagName: 'BUTTON', textContent: 'Lab - Investigate' });
  launchBtn.click = () => { part.classList.add('is-complete'); heading.classList.remove('is-incomplete'); };
  const launcher = makeElement({ tagName: 'PAGETRACER-VIEW', children: [part, launchBtn] });
  const mcqDone = makeElement({ tagName: 'MCQ-VIEW', textContent: 'Skills Check question', children: [makeElement({ tagName: 'DIV', className: 'component is-full is-complete' })] });
  const article = makeElement({ tagName: 'ARTICLE-VIEW', children: [makeElement({ tagName: 'DIV', className: 'article__header', children: [heading] }), makeElement({ tagName: 'DIV', className: 'blocks', textContent: 'lab', children: [launcher, mcqDone] })] });
  const { ctx } = buildWalkerIframe([article]);

  const result = await ctx.walkTopicSections({ clickResources: false, answerSurveys: true, aiProvider: null });
  assert.equal(part.classList.contains('is-complete'), true);
  assert.deepEqual([...result.skipped], []);
});

test('a fill-in-the-blanks Skills Check is answered with the selected AI like the table dropdowns', async () => {
  const heading = makeElement({ tagName: 'DIV', className: 'js-heading is-incomplete', textContent: 'Skills Check' });
  const body = makeElement({ tagName: 'DIV', className: 'component__body-inner', textContent: 'What will this tcpdump statement do? sudo tcpdump -i eth0 -s 0 -w packetdump.pcap' });
  const sentence = makeElement({ tagName: 'DIV', className: 'fillblanks__item', textContent: 'With privileges, it will capture bytes of data and save a file called packetdump.pcap to the directory.' });
  const clicked = [];
  const blanks = [['admin', 'guest', 'root'], ['0', '64', '262144'], ['current working', 'kali/home/']].map((opts, i) => {
    const btn = makeElement({ tagName: 'BUTTON', className: 'dropdown__btn js-dropdown-btn', textContent: 'Please select an option' });
    Object.defineProperty(btn, 'textContent', { get() { return this.label || 'Please select an option'; } });
    const items = opts.map((o, j) => {
      const li = makeElement({ tagName: 'LI', className: 'dropdown__item js-dropdown-list-item', textContent: `${o} , ${j + 1} of ${opts.length}, not selected` });
      li.click = () => { clicked.push(o); btn.label = o; };
      return li;
    });
    return makeElement({ tagName: 'DIV', className: 'fillblanks__select-container', children: [btn, ...items] });
  });
  const submit = makeElement({ tagName: 'BUTTON', className: 'btn-text btn__action', textContent: 'Submit' });
  submit.click = () => { heading.classList.remove('is-incomplete'); };
  const view = makeElement({ tagName: 'FILLBLANKS-VIEW', children: [body, sentence, ...blanks, submit] });
  const { ctx } = buildWalkerIframe([makeElement({ tagName: 'DIV', className: 'block', children: [heading, view] })]);
  const sent = [];
  ctx.chrome.runtime.sendMessage = async (msg) => {
    if (msg.action !== 'getAnswer') return { success: true }; // e.g. the Submit click fallback
    sent.push(msg);
    return { success: true, rowAnswers: [{ index: 0, option: 'root' }, { index: 1, option: '262144' }, { index: 2, option: 'current working' }] };
  };

  const result = await ctx.walkTopicSections({ clickResources: false, answerSurveys: true, aiProvider: 'chatgpt-web' });
  assert.equal(sent.length, 1);
  assert.match(sent[0].rows[0].prompt, /tcpdump/);
  assert.match(sent[0].rows[0].prompt, /With privileges, it will capture/);
  assert.deepEqual([...sent[0].rows[0].options], ['admin', 'guest', 'root']);
  assert.deepEqual(clicked, ['root', '262144', 'current working']);
  assert.deepEqual([...result.skipped], []);
});

test('a wrong Skills Check answer is fixed from "Show correct answer", then Reset, re-pick and Submit', async () => {
  // Confirmed live (Ethical Hacker 3.2.10): the AI chose "0" bytes; the
  // correct answer shown is 262144. A wrong submit leaves the part incomplete.
  const truth = ['root', '262144', 'current working'];
  const heading = makeElement({ tagName: 'DIV', className: 'js-heading is-incomplete', textContent: 'Skills Check' });
  const comp = makeElement({ tagName: 'DIV', className: 'component is-full', textContent: 'tcpdump' });
  let submitted = false;
  const blanks = [['admin', 'guest', 'root'], ['0', '64', '262144'], ['current working', 'kali/home/']].map((opts) => {
    const btn = makeElement({ tagName: 'BUTTON', className: 'dropdown__btn js-dropdown-btn', textContent: 'Please select an option.' });
    Object.defineProperty(btn, 'textContent', { get() { return this.label ? `selected ${this.label}` : 'Please select an option.'; } });
    const items = opts.map((o, j) => {
      const li = makeElement({ tagName: 'LI', className: 'dropdown__item js-dropdown-list-item', textContent: `${o} , ${j + 1} of ${opts.length}, not selected` });
      li.click = () => { if (!submitted) btn.label = o; };
      return li;
    });
    const slot = makeElement({ tagName: 'DIV', className: 'fillblanks__select-container', children: [btn, ...items] });
    slot.btn = btn;
    return slot;
  });
  const submit = makeElement({ tagName: 'BUTTON', className: 'btn-text btn__action', textContent: 'Submit' });
  Object.defineProperty(submit, 'disabled', { get() { return submitted || blanks.some((b) => !b.btn.label); } });
  submit.click = () => {
    submitted = true;
    if (blanks.every((b, i) => b.btn.label === truth[i])) { comp.classList.add('is-complete'); heading.classList.remove('is-incomplete'); }
  };
  const reset = makeElement({ tagName: 'BUTTON', className: 'btn-text btn__action', textContent: 'Reset' });
  reset.click = () => { submitted = false; blanks.forEach((b) => { b.btn.label = null; }); };
  const show = makeElement({ tagName: 'BUTTON', className: 'btn__action', textContent: 'Show correct answer' });
  show.click = () => { if (submitted) blanks.forEach((b, i) => { b.btn.label = truth[i]; }); };
  const view = makeElement({ tagName: 'FILLBLANKS-VIEW', textContent: 'What will this tcpdump statement do?', children: [comp, ...blanks, submit, reset, show] });
  const { ctx } = buildWalkerIframe([makeElement({ tagName: 'DIV', className: 'block', children: [heading, view] })]);
  ctx.chrome.runtime.sendMessage = async (msg) => {
    if (msg.action !== 'getAnswer') return { success: true };
    return { success: true, rowAnswers: [{ index: 0, option: 'root' }, { index: 1, option: '0' }, { index: 2, option: 'current working' }] };
  };

  await ctx.handleTableDropdownSection([view], 'chatgpt-web');
  assert.equal(comp.classList.contains('is-complete'), true);
});

test('with no AI, a Skills Check is guessed and then fixed from "Show correct answer"', async () => {
  const truth = ['root', '262144'];
  const comp = makeElement({ tagName: 'DIV', className: 'component is-full', textContent: 'q' });
  let submitted = false;
  const blanks = [['admin', 'root'], ['0', '262144']].map((opts) => {
    const btn = makeElement({ tagName: 'BUTTON', className: 'dropdown__btn js-dropdown-btn', textContent: 'Please select an option.' });
    Object.defineProperty(btn, 'textContent', { get() { return this.label ? `selected ${this.label}` : 'Please select an option.'; } });
    const items = opts.map((o) => {
      const li = makeElement({ tagName: 'LI', className: 'dropdown__item js-dropdown-list-item', textContent: o });
      li.click = () => { if (!submitted) btn.label = o; };
      return li;
    });
    const slot = makeElement({ tagName: 'DIV', className: 'fillblanks__select-container', children: [btn, ...items] });
    slot.btn = btn;
    return slot;
  });
  const submit = makeElement({ tagName: 'BUTTON', className: 'btn-text btn__action', textContent: 'Submit' });
  Object.defineProperty(submit, 'disabled', { get() { return submitted || blanks.some((b) => !b.btn.label); } });
  submit.click = () => { submitted = true; if (blanks.every((b, i) => b.btn.label === truth[i])) comp.classList.add('is-complete'); };
  const reset = makeElement({ tagName: 'BUTTON', className: 'btn-text btn__action', textContent: 'Reset' });
  reset.click = () => { submitted = false; blanks.forEach((b) => { b.btn.label = null; }); };
  const show = makeElement({ tagName: 'BUTTON', className: 'btn__action', textContent: 'Show correct answer' });
  show.click = () => { if (submitted) blanks.forEach((b, i) => { b.btn.label = truth[i]; }); };
  const view = makeElement({ tagName: 'FILLBLANKS-VIEW', textContent: 'q', children: [comp, ...blanks, submit, reset, show] });
  const { ctx } = buildWalkerIframe([makeElement({ tagName: 'DIV', className: 'block', children: [view] })]);
  ctx.chrome.runtime.sendMessage = async (msg) => {
    if (msg.action === 'getAnswer') throw new Error('no AI call expected');
    return { success: true };
  };

  await ctx.handleTableDropdownSection([view], null);
  assert.equal(comp.classList.contains('is-complete'), true);
});

test('dropdownItemText strips the screen-reader suffix even when it spans a line break', () => {
  const { ctx } = buildWalkerIframe([]);
  // Confirmed live (Ethical Hacker 3.2.10): "root\n   , 3  of  3, not selected\n "
  const li = makeElement({ tagName: 'LI', textContent: 'root\n                  , 3  of  3, not selected\n   ' });
  assert.equal(ctx.dropdownItemText(li), 'root');
  const plain = makeElement({ tagName: 'LI', textContent: 'current working' });
  assert.equal(ctx.dropdownItemText(plain), 'current working');
});

// --- Module 4 findings (Ethical Hacker) ---

test('findQuizStartButton finds the Start "button" that is a div with role="button"', () => {
  // Confirmed live (4.6.3): <div class="start-button start" role="button">Start</div>
  const start = makeElement({ tagName: 'DIV', className: 'start-button start', attrs: { role: 'button' }, textContent: 'Start' });
  const screen = makeElement({ tagName: 'ADAPTIVE-START-SCREEN-VIEW', children: [makeElement({ tagName: 'P', textContent: 'The exam consists of 25 questions.' }), start] });
  const { ctx } = buildWalkerIframe([screen]);
  assert.equal(ctx.findQuizStartButton(), start);
});

test('after the headings, walkTopicSections sweeps articles whose headings are done but parts are not', async () => {
  // Confirmed live (4.4.8 Lab): every heading complete, but the lab launcher
  // and the video were not, so the sidebar item stayed "in progress".
  const heading = makeElement({ tagName: 'DIV', className: 'js-heading', textContent: '4.4.8 Lab - Using BeEF' });
  const part = makeElement({ tagName: 'DIV', className: 'component is-full', textContent: 'Lab' });
  const launchBtn = makeElement({ tagName: 'BUTTON', textContent: 'Lab - Using BeEF' });
  launchBtn.click = () => part.classList.add('is-complete');
  const launcher = makeElement({ tagName: 'PAGETRACER-VIEW', children: [part, launchBtn] });
  const article = makeElement({ tagName: 'ARTICLE-VIEW', children: [makeElement({ tagName: 'DIV', className: 'article__header', children: [heading] }), launcher] });
  const { ctx } = buildWalkerIframe([article]);

  const result = await ctx.walkTopicSections({ clickResources: false, answerSurveys: true, aiProvider: null });
  assert.equal(part.classList.contains('is-complete'), true);
  assert.deepEqual([...result.skipped], []);
});

test('a section listed for review is dropped once it completes later in the same topic', async () => {
  // Confirmed live (3.2.10, 4.4.7): the lab title only completes after its
  // Skills Check further down, so it was listed although it ended complete.
  const labHeading = makeElement({ tagName: 'DIV', className: 'js-heading is-incomplete', textContent: '4.4.7 Lab - Explore SET' });
  const labBody = makeElement({ tagName: 'DIV', className: 'lab-intro', textContent: 'Use SET in Kali.' });
  const checkHeading = makeElement({ tagName: 'DIV', className: 'js-heading is-incomplete', textContent: 'Skills Check' });
  const checkBody = makeElement({ tagName: 'P', textContent: 'Read the results.' });
  checkBody.scrollIntoView = () => {
    checkHeading.classList.remove('is-incomplete');
    labHeading.classList.remove('is-incomplete');
  };
  const { ctx } = buildWalkerIframe([
    makeElement({ tagName: 'DIV', className: 'block', children: [labHeading, labBody] }),
    makeElement({ tagName: 'DIV', className: 'block', children: [checkHeading, checkBody] }),
  ]);
  const result = await ctx.walkTopicSections({ clickResources: false, answerSurveys: true, aiProvider: null });
  assert.deepEqual([...result.skipped], []);
});

test('robustClick with trustedFirst uses the trusted click straight away (quiz options)', async () => {
  // Confirmed live: on quiz options a plain click never registers, so the
  // old order cost a 0.5s wait on every option before the trusted click.
  const { ctx } = buildWalkerIframe([]);
  const order = [];
  let checked = false;
  const option = makeElement({ tagName: 'DIV', className: 'mcq__item' });
  option.click = () => order.push('plain');
  ctx.chrome.runtime.sendMessage = async (msg) => {
    order.push(msg.action);
    checked = true;
    return { success: true };
  };
  const started = Date.now();
  const ok = await ctx.robustClick(option, () => checked, { trustedFirst: true });
  assert.equal(ok, true);
  assert.deepEqual(order, ['robustClickCdp']);
  assert.ok(Date.now() - started < 300, `took ${Date.now() - started}ms`);

  // If the trusted click doesn't register, it still tries a plain click
  const order2 = [];
  const other = makeElement({ tagName: 'DIV', className: 'mcq__item' });
  let picked = false;
  other.click = () => { order2.push('plain'); picked = true; };
  ctx.chrome.runtime.sendMessage = async (msg) => { order2.push(msg.action); return { success: false }; };
  assert.equal(await ctx.robustClick(other, () => picked, { trustedFirst: true }), true);
  assert.deepEqual(order2, ['robustClickCdp', 'plain']);
});

test('quizPacePauseMs: fast adds nothing, normal ~3s, slow 6 to 10s', () => {
  const { ctx } = buildWalkerIframe([]);
  assert.equal(ctx.quizPacePauseMs('fast'), 0);
  assert.equal(ctx.quizPacePauseMs(undefined), 0);
  assert.equal(ctx.quizPacePauseMs('normal'), 3000);
  assert.equal(ctx.quizPacePauseMs('slow', () => 0), 6000);
  assert.equal(ctx.quizPacePauseMs('slow', () => 0.999), 9996);
});

// --- Quiz: question shown in the carousel, object matching (Ethical Hacker 5.3.3) ---

function buildQuizWithObjectMatching() {
  // Confirmed live: question 1 (an mcq-view) stays mounted ~28000px off to
  // the left while question 2, an object matching question, is on screen.
  const offLeft = { left: -28000, top: 120, width: 1000, height: 300, right: -27000, bottom: 420 };
  const onScreen = { left: 60, top: 120, width: 1000, height: 400, right: 1060, bottom: 520 };
  const oldOpt = makeElement({ tagName: 'DIV', className: 'mcq__item', children: [makeElement({ tagName: 'INPUT', type: 'radio' })] });
  const oldMcq = makeElement({ tagName: 'MCQ-VIEW', children: [makeElement({ tagName: 'DIV', className: 'mcq__body-inner', textContent: 'Old question 1?' }), oldOpt] });
  oldMcq.getBoundingClientRect = () => offLeft;

  const clicks = [];
  const mk = (cls, letter, text) => {
    const b = makeElement({ tagName: 'BUTTON', className: `base ${cls}`, children: [
      makeElement({ tagName: 'DIV', className: 'category-item-number', textContent: letter }),
      makeElement({ tagName: 'DIV', className: 'category-item-text', textContent: text }),
    ] });
    b.click = () => clicks.push(text);
    return b;
  };
  const cats = [['A', 'TCP port 135'], ['B', 'UDP port 138'], ['C', 'UDP port 137']].map(([l, t]) => mk('objectMatching-category-item', l, t));
  const opts = ['NetBIOS Datagram Service', 'MS-RPC', 'NetBIOS Name Service'].map((t) => mk('objectMatching-option-item', '', t));
  const om = makeElement({ tagName: 'OBJECT-MATCHING-VIEW', children: [
    makeElement({ tagName: 'DIV', className: 'component__body-inner', textContent: 'Match the port with the NetBIOS service.' }), ...cats, ...opts] });
  om.getBoundingClientRect = () => onScreen;

  let submitted = false;
  const submit = makeElement({ tagName: 'BUTTON', className: 'submit-button', textContent: 'Submit' });
  submit.click = () => { submitted = true; };
  const label = makeElement({ tagName: 'DIV', className: 'question-label', textContent: '2 of 25 Questions' });
  const toolbar = makeElement({ tagName: 'ASSESSMENT-TOOLBAR-VIEW', children: [label, submit] });
  const doc = makeDoc({ bodyChildren: [makeElement({ tagName: 'APP-ROOT', children: [oldMcq, om, toolbar] })] });
  doc.defaultView = { innerWidth: 1138, innerHeight: 546, getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }) };
  const ctx = loadContentContext({ topDoc: doc });
  return { ctx, clicks, isSubmitted: () => submitted };
}

test('extractQuestionDataSync reads the object matching question on screen, not the old mcq off-screen', () => {
  const { ctx } = buildQuizWithObjectMatching();
  const data = ctx.extractQuestionDataSync();
  assert.equal(data && data.isObjectMatching, true);
  assert.deepEqual([...data.rows].map((r) => r.options.length), [3, 3, 3]);
  assert.match(data.rows[0].prompt, /Match the port/);
  assert.match(data.rows[0].prompt, /NetBIOS Datagram Service/);
  assert.deepEqual([...data.rows[0].options], ['TCP port 135', 'UDP port 138', 'UDP port 137']);
});

test('an object matching quiz answer clicks category then option for each pair and submits', async () => {
  const { ctx, clicks, isSubmitted } = buildQuizWithObjectMatching();
  ctx.chrome.runtime.sendMessage = async (msg) => {
    if (msg.action !== 'getAnswer') return { success: true };
    return { success: true, rowAnswers: [
      { index: 0, option: 'UDP port 138' },
      { index: 1, option: 'TCP port 135' },
      { index: 2, option: 'UDP port 137' },
    ] };
  };
  const data = ctx.extractQuestionDataSync();
  const result = await ctx.fetchAndApplyAnswer(data, 'chatgpt-web');
  assert.equal(result.success, true);
  assert.deepEqual(clicks, [
    'UDP port 138', 'NetBIOS Datagram Service',
    'TCP port 135', 'MS-RPC',
    'UDP port 137', 'NetBIOS Name Service',
  ]);
  assert.equal(isSubmitted(), true);
});

test('isHorizontallyOnScreen ignores a question still sliding out of the quiz carousel', () => {
  const { ctx } = buildWalkerIframe([]);
  const doc = { defaultView: { innerWidth: 1138 } };
  const at = (left) => ({ getBoundingClientRect: () => ({ left, width: 1000, height: 300, right: left + 1000 }) });
  assert.equal(ctx.isHorizontallyOnScreen(at(60), doc), true);       // settled on screen
  assert.equal(ctx.isHorizontallyOnScreen(at(-28000), doc), false);  // far off to the side
  // Confirmed live (5.3.3): 0.15s after Submit, question 6 was still mostly
  // on screen while sliding out and got read again instead of question 7.
  assert.equal(ctx.isHorizontallyOnScreen(at(-450), doc), false);    // 55% visible, leaving
  assert.equal(ctx.isHorizontallyOnScreen(at(-300), doc), true);     // 70% visible
});

// --- End of Course Survey (Ethical Hacker): random answers, then Submit ---

test('fillCourseSurvey answers every survey question at random and submits', async () => {
  // Confirmed live: 8 mcq-view radio questions, a likert-view grid of
  // [role=radiogroup] rows with [role=radio] buttons, a surveyrating-view
  // 0-10 scale, and one Submit in assessment-single-submit-button-view.
  const picked = [];
  const mcqs = [5, 6, 9].map((n, q) => {
    const items = Array.from({ length: n }, (_, i) => {
      const input = makeElement({ tagName: 'INPUT', type: 'radio' });
      const item = makeElement({ tagName: 'DIV', className: `mcq__item js-mcq-item item-${i}`, children: [input] });
      item.click = () => { input.checked = true; picked.push(`mcq${q}:${i}`); };
      return item;
    });
    return makeElement({ tagName: 'MCQ-VIEW', children: items });
  });
  const rows = [0, 1, 2, 3].map((r) => {
    const btns = ['Very much', 'Quite a bit', 'Somewhat', 'Very little', 'Not at all', 'N/A'].map((label, i) => {
      const b = makeElement({ tagName: 'BUTTON', className: 'component-item-text-color', attrs: { role: 'radio', 'aria-checked': 'false', 'aria-label': label } });
      b.click = () => { b._attrs['aria-checked'] = 'true'; picked.push(`likert${r}:${i}`); };
      return b;
    });
    return makeElement({ tagName: 'DIV', className: 'likert-item-wrapper', attrs: { role: 'radiogroup' }, children: btns });
  });
  const likert = makeElement({ tagName: 'LIKERT-VIEW', children: rows });
  const scale = Array.from({ length: 11 }, (_, i) => {
    const input = makeElement({ tagName: 'INPUT', type: 'radio' });
    const item = makeElement({ tagName: 'DIV', className: 'surveyrating__item', textContent: String(i), children: [input] });
    item.click = () => { input.checked = true; picked.push(`rating:${i}`); };
    return item;
  });
  const rating = makeElement({ tagName: 'SURVEYRATING-VIEW', children: scale });
  let submitted = false;
  const submit = makeElement({ tagName: 'BUTTON', className: 'btn-text btn__action', textContent: 'Submit' });
  submit.click = () => { submitted = true; };
  const submitView = makeElement({ tagName: 'ASSESSMENT-SINGLE-SUBMIT-BUTTON-VIEW', children: [submit] });
  const { ctx, iframeDoc } = buildWalkerIframe([...mcqs, likert, rating, submitView]);
  ctx.chrome.runtime.sendMessage = async () => ({ success: false }); // trusted click unavailable: plain click fallback

  const result = await ctx.fillCourseSurvey(iframeDoc, () => 0.5);
  assert.equal(result, true);
  assert.deepEqual(picked, ['mcq0:2', 'mcq1:3', 'mcq2:4', 'likert0:3', 'likert1:3', 'likert2:3', 'likert3:3', 'rating:5']);
  assert.equal(submitted, true);
});
