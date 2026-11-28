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

test('handleVideoSection mutes, seeks to end, and dispatches timeupdate and ended events', async () => {
  const dispatched = [];
  const videoEl = makeElement({ tagName: 'VIDEO' });
  videoEl.duration = 120;
  videoEl.currentTime = 0;
  videoEl.muted = false;
  videoEl.play = () => Promise.resolve();
  videoEl.dispatchEvent = (evt) => {
    dispatched.push(evt.type);
    return true;
  };

  const mediaContainer = makeElement({ tagName: 'MEDIA-VIEW', children: [videoEl] });
  const topDoc = makeDoc({ bodyChildren: [mediaContainer] });
  const ctx = loadContentContext({ topDoc });

  const handled = await ctx.handleVideoSection([mediaContainer]);
  assert.equal(handled, true);
  assert.equal(videoEl.muted, true);
  assert.equal(videoEl.currentTime, 119.75);
  assert.equal(dispatched.includes('timeupdate'), true);
  assert.equal(dispatched.includes('ended'), true);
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
