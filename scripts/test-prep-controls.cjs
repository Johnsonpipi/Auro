// Runs in the isolated Electron profile set up by test-startup.cjs.
const assert = require('node:assert/strict');
const { setTimeout: delay } = require('node:timers/promises');
const { BrowserWindow, nativeTheme } = require('electron');

async function seed() {
  const { createWiki, saveWikiDetail, loadWikiChatStore, saveWikiChatStore } = require('../build/wiki-store');
  const { createMeeting } = require('../build/meeting-store');
  const store = require('../build/studio-store');
  const fixture = require('./studio-chart-seed.cjs');
  await fixture.seedReview();
  for (let i = 1; i <= 8; i++) await createWiki({ name: '跨团队项目资料整理 ' + i });
  const project = await createWiki({ name: '产品更新与季度项目复盘' });
  project.pages.find(p => p.slug === 'facts-and-metrics').markdown = '# 核心指标\n\n季度转化率提升至 37%';
  await saveWikiDetail(project);
  const deck = await store.loadStudioProject(fixture.id);
  deck.wikiId = project.id;
  const createdAt = new Date().toISOString();
  const chats = await loadWikiChatStore(project.id);
  chats.sessions[0].messages.push({ id: 'ask', role: 'user', text: '复盘资料', createdAt });
  await saveWikiChatStore(project.id, chats);
  deck.messages = [
    { id: 'ask', role: 'user', text: '对比每季度的营收', createdAt },
    { id: 'answer', role: 'assistant', text: '第四季度收入最高。', createdAt, runStatus: 'done',
      steps: [{ id: 'review', kind: 'thinking', text: '核对季度数据' },
        { id: 'reply', kind: 'text', text: '第四季度收入最高。' }],
      usage: { inputTokens: 2000, outputTokens: 215, totalTokens: 2215, cachedInputTokens: 1500 } },
  ];
  await store.saveStudioProject(deck);
  await createMeeting({ title: '版本评审', projectId: project.id, mode: 'online', status: 'ready' });
  for (const title of ['周会', '复盘', '沟通记录']) {
    await createMeeting({ title, mode: 'offline', status: 'ready' });
  }
}

async function waitFor(js, expression) {
  for (let i = 0; i < 100; i++) {
    if (await js(expression)) return;
    await delay(40);
  }
  assert.fail('Timed out waiting for ' + expression);
}

// Exercise Chromium's OS-file drop path. A File created in the renderer has no
// native path, so it cannot exercise Electron's webUtils or the main-process reader.
async function checkLocalFileDrop(win, js) {
  const fs = require('node:fs');
  const path = require('node:path');
  const dir = require('electron').app.getPath('userData');
  const files = ['参考资料.MD', '旧版.ppt'].map(name => path.join(dir, name));
  for (const file of files) fs.writeFileSync(file, 'Local drop fixture');
  const folder = path.join(dir, '资料夹');
  fs.mkdirSync(folder);
  fs.writeFileSync(path.join(folder, '不应导入.txt'), 'Nested fixture');
  files.push(folder);
  await waitFor(js, "!!document.querySelector('.studio-hub-input')");
  const { dialog } = require('electron');
  const showOpenDialog = dialog.showOpenDialog;
  const picked = [];
  dialog.showOpenDialog = async (_win, options) => {
    picked.push(options);
    return { canceled: false, filePaths: [files[0]] };
  };
  const dev = win.webContents.debugger;
  dev.attach('1.3');
  try {
    const point = await js(`(async () => {
      await document.fonts.ready;
      const r = document.querySelector('.studio-hub-input').getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`);
    const drag = type => dev.sendCommand('Input.dispatchDragEvent', {
      type, ...point, data: { items: [], files, dragOperationsMask: 1 },
    });
    await drag('dragEnter');
    await drag('dragOver');
    await waitFor(js, "document.querySelector('.studio-hub-composer .file-drop-hint')?.textContent.includes('3 个文件')");
    await drag('drop');
    await waitFor(js, "!!document.querySelector('.studio-hub-input [data-att-id]')");
    assert.deepEqual(await js("Array.from(document.querySelectorAll('.studio-hub-input .inline-att-chip__name'), el => el.textContent)"), ['参考资料.MD']);
    await waitFor(js, "document.body.innerText.includes('另存为 .pptx') && document.body.innerText.includes('文件夹')");
    assert.ok(await js("!document.querySelector('.file-drop-hint')"));
    assert.equal(picked.length, 0);
    await js("document.querySelector('.studio-hub-input .inline-att-chip__rm').click()");
    await js("document.querySelector('.studio-hub-composer [aria-label=添加文件]').click()");
    await waitFor(js, "document.querySelector('.studio-hub-input .inline-att-chip__name')?.textContent === '参考资料.MD'");
    assert.equal(picked.length, 1);
    assert.ok(picked[0].filters[0].extensions.includes('md'));
    await js("document.querySelector('.studio-hub-input .inline-att-chip__rm').click()");
  } finally {
    dialog.showOpenDialog = showOpenDialog;
    dev.detach();
  }
}

async function checkEngineSettings(win, js) {
  const state = await js('window.api.getPrepState()');
  const agent = state.settings.studioAgent;
  try {
    for (const [engine, tab] of [['codex-cli', '创作坊引擎'], ['builtin', '模型服务']]) {
      win.webContents.send('prep-state', { ...state, settings: { ...state.settings, apiKeySource: 'none',
        studioAgent: { ...agent, engine, codexDetected: false } } });
      await js('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))');
      await waitFor(js, "!!document.querySelector('.studio-hub .ak-chip')");
      await js("document.querySelector('.studio-hub .ak-chip').click()");
      await waitFor(js, "!!document.querySelector('.settings-nav__item.is-active')");
      assert.equal(await js("document.querySelector('.settings-nav__item.is-active').textContent.trim()"), tab);
      await js("document.querySelector('.settings-close-btn').click()");
      await waitFor(js, "!document.querySelector('.settings-modal')");
    }
  } finally {
    win.webContents.send('prep-state', state);
  }
}

async function checkProjectUploads(win, js) {
  const { app, dialog } = require('electron');
  const fs = require('node:fs');
  const path = require('node:path');
  await js("document.querySelector('.sb-proj-main[title^=产品更新]').click()");
  await waitFor(js, "!!document.querySelector('.wk-ed-thread-row')");
  const wiki = await js('window.api.getWikiState()');
  win.webContents.send('wiki-state', { ...wiki, busy: {
    wikiId: wiki.activeWiki.id, kind: 'ingest', label: '测试编译', startedAt: Date.now(),
  } });
  await waitFor(js, "document.querySelector('.wk-ed-rail__add-btn')?.disabled");
  await js(`(() => {
    const dataTransfer = new DataTransfer();
    dataTransfer.items.add(new File(['fixture'], 'test.md'));
    for (const type of ['dragenter', 'dragover', 'dragover']) {
      document.querySelector('.wk-ed-rail').dispatchEvent(new DragEvent(type, { dataTransfer, bubbles: true, cancelable: true }));
    }
  })()`);
  await waitFor(js, "document.body.innerText.includes('当前有资料正在编译')");
  assert.equal(await js("document.querySelectorAll('.wk-ed-rail .file-drop-hint').length"), 0);
  await js("document.dispatchEvent(new DragEvent('dragend', { bubbles: true }))");
  win.webContents.send('wiki-state', wiki);
  await js("document.querySelector('.wk-ed-thread-row').click()");
  const editor = '.wk-chat-stage .studio-composer-card__editor';
  await waitFor(js, `!!document.querySelector('${editor}')`);
  const png = await js("document.createElement('canvas').toDataURL().split(',')[1]");
  const files = ['1.png', '2.png', '3.png', '4.png', '5.png', '附录.txt'].map(name => {
    const file = path.join(app.getPath('userData'), name);
    fs.writeFileSync(file, name.endsWith('.png') ? Buffer.from(png, 'base64') : '资料');
    return file;
  });
  const show = dialog.showOpenDialog;
  try {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: files });
    await js("document.querySelector('[aria-label=添加图片或文件]').click()");
    await waitFor(js, "document.body.innerText.includes('每轮最多添加 4 张图片')");
    const chips = () => js(`Array.from(document.querySelectorAll('${editor} .inline-att-chip__name'), el => el.textContent)`);
    assert.deepEqual(await chips(), ['1.png', '2.png', '3.png', '4.png', '附录.txt']);
    for (const type of ['paste', 'drop']) {
      await js(`(async () => {
        const el = document.querySelector('${editor}');
        el.querySelector('.inline-att-chip__rm').click();
        const data = new DataTransfer();
        const png = await new Promise(resolve => document.createElement('canvas').toBlob(resolve));
        for (const i of [1, 2]) data.items.add(new File([png], '${type}' + i + '.png', {type: 'image/png'}));
        const opts = { bubbles: true, cancelable: true };
        el.dispatchEvent('${type}' === 'paste' ? new ClipboardEvent('paste', { ...opts, clipboardData: data })
          : new DragEvent('drop', { ...opts, dataTransfer: data }));
      })()`);
      await waitFor(js, `document.querySelector('${editor}').innerText.includes('${type}1.png')`);
      assert.equal((await chips()).length, 5, type + ' exceeded remaining image slots');
    }
  } finally {
    dialog.showOpenDialog = show;
  }
  await js("Array.from(document.querySelectorAll('.sb-nav-row')).find(b => b.textContent === '新建 PPT').click()");
  await waitFor(js, "!!document.querySelector('.studio-hub-input')");
}

// This function is executed in the production prep renderer.
async function checkControls() {
  const $ = (selector) => document.querySelector(selector);
  const all = (selector) => [...document.querySelectorAll(selector)];
  const rect = (selector) => $(selector).getBoundingClientRect();
  const check = (ok, message) => { if (!ok) throw new Error(message); };
  const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
  async function until(predicate, description) {
    const start = performance.now();
    while (!predicate()) {
      check(performance.now() - start < 5000, 'Timed out waiting for ' + description);
      await frame();
    }
  }
  const find = (selector) => until(() => $(selector), selector);
  async function checkDropTarget(selector, hint, name, cancel) {
    const el = $(selector);
    const dataTransfer = new DataTransfer();
    const drag = type => el.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer }));
    dataTransfer.setData('text/plain', 'Internal drag');
    check(drag('dragenter') && drag('dragover') && !$(hint), 'File target intercepted text on ' + selector);
    dataTransfer.clearData();
    dataTransfer.items.add(new File(['fixture'], name));
    check(!drag('dragenter') && !drag('dragover'), 'File drop not enabled on ' + selector);
    await find(hint);
    if (cancel === 'blur') window.dispatchEvent(new Event('blur'));
    else drag(cancel);
    await until(() => !$(hint), 'dismissed file hint on ' + selector);
  }
  async function press(key, modifiers = {}) {
    document.activeElement.dispatchEvent(new KeyboardEvent('keydown', {
      key, bubbles: true, cancelable: true, ...modifiers,
    }));
    await frame();
    await frame();
  }

  function contrast(selector, minimum) {
    const el = $(selector);
    const ctx = document.createElement('canvas').getContext('2d');
    const layers = [];
    let opacity = 1;
    for (let node = el; node; node = node.parentElement) {
      const css = getComputedStyle(node);
      layers.unshift(css.backgroundColor);
      opacity *= Number(css.opacity);
    }
    const paint = (color) => {
      ctx.fillStyle = color;
      ctx.fillRect(0, 0, 1, 1);
    };
    const luminance = () => {
      const rgb = Array.from(ctx.getImageData(0, 0, 1, 1).data, c => c / 255)
        .map(c => c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
      return 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2];
    };
    paint('white');
    layers.forEach(paint);
    const bg = luminance();
    ctx.globalAlpha = opacity;
    paint(getComputedStyle(el).color);
    const fg = luminance();
    const ratio = (Math.max(bg, fg) + 0.05) / (Math.min(bg, fg) + 0.05);
    check(ratio >= minimum, selector + ' contrast ' + ratio);
  }

  async function tabKeys(label) {
    const selector = '[role=tablist][aria-label="' + label + '"] [role=tab]';
    await find(selector);
    const last = all(selector).length - 1;
    all(selector)[0].focus();
    for (const [key, index] of [['Home', 0], ['ArrowRight', 1], ['End', last], ['ArrowRight', 0], ['ArrowLeft', last], ['Home', 0]]) {
      await press(key);
      const tabs = all(selector);
      check(tabs[index] === document.activeElement, label + ' focus ' + key);
      check(tabs.every((el, i) => el.tabIndex === (index === i ? 0 : -1) &&
        el.ariaSelected === String(i === index)), label + ' selection ' + key);
    }
  }

  async function modal(trigger, input) {
    $(trigger).focus();
    $(trigger).click();
    await find(input);
    await until(() => document.activeElement.closest('[role=dialog]'), 'dialog focus');
    $(input).focus();
    for (const shortcut of [{ metaKey: true }, { ctrlKey: true }]) {
      await press('k', shortcut);
      check(document.activeElement === $(input) && !$('.global-search'), 'Search took dialog focus');
    }
    await press('Escape');
    await until(() => document.activeElement === $(trigger), 'return focus to ' + trigger);
  }

  async function overview(page, label) {
    all('.sb-nav-row').find(b => b.textContent === page).click();
    await tabKeys(label);
    await find('.overview-search input');
    await press('/', { isComposing: true });
    check(document.activeElement !== $('.overview-search input'), 'IME shortcut on ' + page);
    await press('/');
    check(document.activeElement === $('.overview-search input'), 'Search shortcut on ' + page);
    await press('Escape');
  }

  async function toggleViews() {
    for (const label of ['列表视图', '卡片视图']) {
      const button = $('.overview-view [aria-label="' + label + '"]');
      button.click();
      await until(() => button.ariaPressed === 'true', label);
    }
  }

  await find('.sb-proj-empty');
  await document.fonts.ready;
  await tabKeys('创作模式');
  contrast('.sb-proj-empty', 4.5);
  const width = rect('.sb-proj-name').width;
  $('.sb-proj-add').focus();
  await frame();
  check(rect('.sb-proj-name').width === width, 'Sidebar project name resized on focus');
  check($('.sb-sec-title-btn[title*="未归类文稿"]') && $('.sb-pages').textContent === '3 页', 'Sidebar labels');
  await modal('.sb-foot-link[aria-label="设置"]', '.settings-search__input');
  async function searchFor(text) {
    await press('k', { ctrlKey: true });
    await find('.global-search [cmdk-input]:focus');
    const input = $('.global-search [cmdk-input]');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, text);
    input.dispatchEvent(new InputEvent('input', { bubbles: true }));
    await frame();
    await frame();
  }
  await press('k', { metaKey: true, isComposing: true });
  check(!$('.global-search'), 'Search opened while composing');
  const trigger = $('[aria-label="全局搜索"].sb-header-action');
  trigger.focus();
  trigger.click();
  await find('.global-search [cmdk-input]:focus');
  const selected = () => $('.global-search [cmdk-item][aria-selected="true"]');
  const first = selected();
  await press('ArrowDown');
  check(selected() && selected() !== first, 'Keyboard navigation in search');
  await press('Tab');
  check($('.global-search .gs-scope.is-active')?.textContent.includes('文稿'), 'Tab scope switch');
  await press('Tab', { shiftKey: true });
  check($('.global-search .gs-scope.is-active')?.textContent.includes('全部'), 'Shift+Tab scope switch');
  await until(() => Number(getComputedStyle($('.global-search')).opacity) >= 0.99, 'search dialog settled');
  contrast('.global-search [cmdk-item] .gs-title', 4.5);
  contrast('.global-search .gs-scope:not(.is-active)', 4.5);
  contrast('.global-search .gs-foot', 4.5);
  await press('k', { metaKey: true });
  check(!$('.global-search') && document.activeElement === trigger, 'Search did not return focus');
  await searchFor('分页演练');
  await until(() => $('.gs-status')?.textContent.includes('共 47 项，已显示 40 项'), 'search total');
  await press('Tab');
  await press('Tab');
  await press('Tab');
  check($('.gs-scope.is-active')?.textContent.includes('素材'), 'asset scope');
  await press('Tab');
  check($('.gs-scope.is-active')?.textContent === '会议47', 'meeting total');
  await press('End');
  check(selected()?.classList.contains('gs-more'), 'more results keyboard access');
  await press('Enter');
  await until(() => all('.global-search .gs-title').length === 47, 'all meeting results');
  check(selected()?.querySelector('.gs-title') === all('.global-search .gs-title')[40], 'selection after expanding');
  check(!$('.gs-more') && $('.gs-status').textContent === '共 47 项结果', 'expanded total');
  await press('Escape');
  await searchFor('分页演练');
  await find('.global-search .gs-more');
  $('.global-search .gs-more').click();
  await until(() => all('.global-search .gs-title').length === 47, 'expand all by mouse');
  await press('Escape');
  const meetings = (await window.api.getMeetingState()).meetings;
  const recent = meetings.find(item => item.title === '版本评审');
  await searchFor(new Date(recent.startedAt).toLocaleDateString('zh-CN'));
  await until(() => all('.global-search .gs-title').some(el => el.textContent === recent.title), 'recent meeting date');
  await press('Escape');
  for (const query of ['2025/3/4', '2025-03-04', '时间缺失']) {
    await searchFor(query);
    await until(() => selected()?.textContent.includes('分页演练'), 'date lookup ' + query);
    check(!selected().textContent.includes('Invalid Date'), 'invalid date in search');
    await press('Escape');
  }
  $('.app__toggle, .sb-header-collapse').click();
  await searchFor('转化率');
  await until(() => selected()?.textContent.includes('37%'), 'knowledge search');
  check(Boolean($('.global-search .gs-mark')), 'Search keyword highlight');
  await press('Enter', { isComposing: true });
  check($('.global-search'), 'Composition selected a result');
  await press('Enter');
  await until(() => $('.wk-ed-sheet')?.textContent.includes('转化率'), 'knowledge deep link');
  await checkDropTarget('.wk-ed-sheet__body', '.wk-ed-sheet__drop-veil', '资料.pdf', 'dragleave');
  $('.wk-drawer-close-btn').click();
  await until(() => !$('.wk-ed-sheet'), 'knowledge panel close');
  $('.app__toggle').click();
  await searchFor('模型服务');
  await press('Enter');
  await until(() => $('.settings-breadcrumb__current')?.textContent === '模型服务', 'settings command');
  $('.settings-close-btn').click();
  await until(() => !$('.settings-modal-backdrop'), 'settings closed');
  await searchFor('不存在的搜索词');
  await until(() => $('.gs-empty')?.textContent.includes('没有找到'), 'empty search');
  await press('Escape');

  await overview('项目空间', '项目空间视图切换');
  await find('.wk-space-card__stage');
  await checkDropTarget('.wk-space-card__stage', '.wk-scroll--overview.is-drag', 'test.pptx', 'dragleave');
  contrast('.wk-space-card .overview-more', 3);
  const search = rect('.overview-search');
  const top = rect('.wk-space-card__stage').top;
  check($('#wk-tab-inbox').textContent.includes('未归类文稿'), 'Inbox naming');
  await toggleViews();
  await overview('设计资产', '模板分类筛选');
  await find('.tpl-card__thumb');
  await checkDropTarget('.tpl-card__thumb', '.tpl-drop-veil', 'test.zip', 'blur');
  contrast('.tpl-card .overview-more', 3);
  const other = rect('.overview-search');
  check(search.width === other.width && search.left === other.left && search.top === other.top &&
    top === rect('.tpl-card__thumb').top, 'Gallery alignment');
  await toggleViews();
  await modal('.tpl-card__thumb', '.tpl-rail-search__input');

  await overview('会议助手', '录制模式');
  for (const [trigger, title, canRecord] of [
    ['.mtg-topbar-ghost-btn', '请先配置语音转写 API Key', false],
    ['.mtg-dock__start', '尚未配置语音转写 API Key', true],
  ]) {
    $(trigger).click();
    await find('.ak-dialog');
    const dialog = $('.ak-dialog').closest('[role=dialog]');
    const label = document.getElementById(dialog.getAttribute('aria-labelledby'));
    check(label?.textContent.trim() === title, 'Missing ASR dialog name');
    check(dialog.textContent.includes('仍然开始录音') === canRecord, 'Wrong ASR actions');
    dialog.querySelector('.ant-modal-footer button').click();
    await until(() => !$('.ak-dialog'), 'dismiss ASR dialog');
  }
  await checkDropTarget('.mtg-dock', '.mtg-drop-overlay', 'test.wav', 'dragend');
  check($('.mtg-dock') && all('.mtg-index-row__title').length === 4, 'Mode change started a recording');
  const filter = rect('.mtg-project-filter');
  const row = $('.mtg-filter-row');
  check(filter.top === rect('.overview-search').top && filter.right < rect('.overview-search').left &&
    row.scrollWidth === row.clientWidth, 'Meeting toolbar overflow');
  $('.mtg-project-filter input').focus();
  await press('ArrowDown', { keyCode: 40 });
  const option = () => all('.ant-select-item-option').find(el => el.textContent === '产品更新与季度项目复盘');
  await until(option, 'meeting project option');
  option().click();
  await until(() => all('.mtg-index-row__title').length === 1, 'project filter');
  check($('.mtg-index-row__title').textContent === '版本评审', 'Wrong meeting');
  await until(() => !$('.ant-select-dropdown:not(.ant-select-dropdown-hidden)'), 'project filter closed');
  await searchFor('版本评审');
  await press('Enter');
  await find('.mtg-detail-split');
  await searchFor('组件联动验收');
  check(all('.global-search [cmdk-item]').length === 1, 'Duplicate presentation');
  await press('Enter');
  await find('.studio-project-picker');
  await find('.studio-composer-scope-pill');
  const editor = $('.studio-composer-card__editor');
  const transfer = new DataTransfer();
  const png = await new Promise(resolve => document.createElement('canvas').toBlob(resolve));
  transfer.items.add(new File([png], '示例.png', { type: 'image/png' }));
  const drag = type => editor.dispatchEvent(new DragEvent(type, { dataTransfer: transfer, bubbles: true, cancelable: true }));
  drag('dragenter');
  await find('.studio-composer-card .file-drop-hint');
  check(!drag('drop'), 'Native insert on editor drop');
  await find('.studio-composer-card__editor [data-att-id]');
  await frame();
  check(!$('.file-drop-hint') && editor.querySelectorAll('[data-att-id]').length === 1, 'Duplicate editor file drop');
  editor.querySelector('.inline-att-chip__rm').click();
  await until(() => !editor.querySelector('[data-att-id]'), 'removing dropped image');
  editor.dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true }));
  await find('.studio-composer-card__editor [data-att-id]');
  await frame();
  check(editor.querySelectorAll('[data-att-id]').length === 1, 'Duplicate pasted image');
  editor.querySelector('.inline-att-chip__rm').click();
  contrast('.sb-pages', 4.5);
  for (const [step, scope] of [[2, '仅 P01'], [3, '仅 P01 讲稿']]) {
    $('.studio-step-btn:nth-child(' + step + ')').click();
    await until(() => $('.studio-composer-scope-pill')?.textContent === scope, scope);
    const hint = $('.studio-composer-card__editor').dataset.placeholder;
    check(hint.includes('「' + scope + '」'), 'Scope hint: ' + hint);
  }

  const estimate = '.studio-sb-pace-summary strong [aria-label]';
  await find(estimate);
  const before = $(estimate).ariaLabel;
  $('.studio-sb-script-read').click();
  await find('.studio-sb-textarea');
  const draft = $('.studio-sb-textarea');
  draft.focus();
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(draft, '讲稿'.repeat(180));
  draft.dispatchEvent(new Event('input', { bubbles: true }));
  await until(() => $(estimate).ariaLabel !== before, 'live script duration');
  const digits = all(estimate + ' number-flow-react');
  check(digits.length === 2 && digits.every(el => el.shadowRoot && el.offsetWidth), 'Missing clock digits');
  check(digits.map(el => JSON.parse(el.getAttribute('data')).valueAsString).join('') === $(estimate).ariaLabel,
    'Duration differs from accessible text');
  await press('Escape');
  await until(() => $(estimate).ariaLabel === before, 'cancelled script duration');
}

async function checkOutlineSorting(win, js) {
  const rows = '.studio-outline-slides > [data-outline-slide-id]';
  const ids = () => js(`Array.from(document.querySelectorAll('${rows}'), el => el.dataset.outlineSlideId)`);
  const waitFor = async (check, label) => {
    for (let i = 0; i < 100; i++) {
      if (await check()) return;
      await delay(40);
    }
    throw new Error(label + ': ' + JSON.stringify(await ids()));
  };
  const key = (keyCode) => {
    win.webContents.sendInputEvent({ type: 'keyDown', keyCode });
    win.webContents.sendInputEvent({ type: 'keyUp', keyCode });
  };
  win.setSize(1330, 850);
  await js("document.querySelector('.studio-step-btn').click()");
  await waitFor(async () => (await ids()).length === 3, 'Outline did not load');
  const [a, b, c] = await ids();
  const grip = '.studio-ol-grip';
  await js(`document.querySelector('${grip}').scrollIntoView({block:'start', behavior:'instant'})`);
  await delay(350);
  const [start, end] = await js(`Array.from(document.querySelectorAll('${grip}'), el => {
    const box = el.getBoundingClientRect();
    return [Math.round(box.left + box.width / 2), Math.round(box.top + box.height / 2)];
  })`);
  const mouse = (type, y) => win.webContents.sendInputEvent({
    type, x: start[0], y, button: 'left', clickCount: 1, modifiers: type === 'mouseUp' ? [] : ['leftButtonDown'],
  });
  mouse('mouseDown', start[1]);
  for (let y = start[1] + 8; y <= end[1] + 52; y += 8) {
    mouse('mouseMove', y);
    await delay(16);
  }
  await delay(200);
  mouse('mouseUp', end[1] + 52);
  const persisted = async (order) => {
    const stored = await js('window.api.getStudioState().then(({project:p}) => [p.outline.slides, p.slides].map(list => list.map(s => s.id)))');
    return [await ids(), ...stored].every(list => list.join() === order.join());
  };
  await waitFor(() => persisted([b, a, c]), 'Pointer sort was not saved');
  assert.equal(await js("!!document.querySelector('.studio-slide-item.is-editing')"), false);
  await delay(400);
  for (const finish of ['Escape', 'Space']) {
    await js(`document.querySelector('${grip}').focus()`);
    key('Space');
    await waitFor(() => js("!!document.querySelector('[data-sorting]')"), 'Keyboard drag did not start');
    key('Down');
    await delay(350);
    key(finish);
    await delay(400);
    await waitFor(() => persisted(finish === 'Escape' ? [b, a, c] : [a, b, c]), 'Keyboard ' + finish);
  }
}

async function checkFloatingControls() {
  const $ = selector => document.querySelector(selector);
  const wait = async (predicate, label) => {
    const start = performance.now();
    do {
      await new Promise(resolve => requestAnimationFrame(resolve));
      if (performance.now() - start > 4000) throw new Error(label);
    } while (!predicate());
  };
  const visible = selector => $(selector)?.offsetWidth && getComputedStyle($(selector)).visibility === 'visible';
  $('.studio-step-btn:nth-child(2)').click();
  await wait(() => visible('.studio-point-btn') && visible('.studio-minimap__tick'), 'Missing canvas or timeline');
  const head = $('.studio-rt__head');
  if (head?.ariaExpanded === 'false') head.click();
  await wait(() => visible('.studio-rt__usage-bar'), 'Missing token usage');
  const usage = $('.studio-rt__usage-bar');
  if (!usage.title.includes('1.5k tokens (75%)') || usage.querySelectorAll('number-flow-react').length !== 4) {
    throw new Error('Incorrect token summary: ' + usage.title);
  }
  const tick = $('.studio-minimap__tick');
  tick.focus();
  await wait(() => visible('.studio-minimap__preview'), 'Missing timeline preview');
  const preview = $('.studio-minimap__preview');
  if (preview.id !== tick.getAttribute('aria-describedby') || !preview.textContent.includes('每季度')) {
    throw new Error('Timeline preview did not follow focus');
  }
  const editor = $('.studio-composer-card__editor');
  editor.focus();
  document.execCommand('insertText', false, '/');
  await wait(() => visible('.studio-slash-menu') && !$('.studio-minimap__preview'), 'Missing slash menu');
  const list = $('.studio-slash-menu');
  if (list.getBoundingClientRect().bottom > list.parentElement.getBoundingClientRect().top || document.activeElement !== editor) {
    throw new Error('Slash menu overlapped the composer or stole focus');
  }
  const key = key => editor.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
  key('ArrowDown');
  await wait(() => list.children[1]?.ariaSelected === 'true', 'Slash menu navigation');
  key('Escape');
  await wait(() => !$('.studio-slash-menu'), 'Slash menu dismissal');
  document.execCommand('delete');
}

async function checkCanvasFloats(win, js) {
  const frame = win.webContents.mainFrame.frames.find(f => f.url.startsWith('studio://project'));
  assert.ok(frame, 'Canvas frame');
  const guest = code => frame.executeJavaScript(code);
  const wait = async (check, label) => {
    for (let i = 0; i < 100; i++) {
      if (await check()) return;
      await delay(40);
    }
    throw new Error(label);
  };
  const inside = selector => js(`(() => {
    const box = document.querySelector('.studio-iframe-wrap').getBoundingClientRect();
    const el = document.querySelector('${selector}');
    if (!el || getComputedStyle(el).visibility !== 'visible') return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.left >= box.left + 7 && r.right <= box.right - 7 &&
      r.top >= box.top + 7 && r.bottom <= box.bottom - 7;
  })()`);
  const heading = "document.querySelector('deck-stage > section h1')";
  await wait(() => guest(heading + '?.offsetWidth > 0'), 'No editable slide title');
  const shadow = "document.querySelector('deck-stage').shadowRoot";
  await wait(() => guest(`!document.querySelector('deck-stage').hasAttribute('data-fonts-pending') && !!${shadow}.querySelector('.thumb')`), 'Canvas paint');
  await guest(`${shadow}.querySelector('.thumb').dispatchEvent(new MouseEvent('contextmenu', {
    bubbles: true, clientX: 42, clientY: innerHeight - 4,
  }))`);
  const menuFits = () => guest(`(() => {
    const box = ${shadow}.querySelector('.ctxmenu').getBoundingClientRect();
    return box.width > 0 && box.left >= 4 && box.top >= 4 &&
      box.right <= innerWidth - 4 && box.bottom <= innerHeight - 4;
  })()`);
  assert.ok(await menuFits(), 'Thumbnail menu extends outside viewport');
  win.setSize(1330, 730);
  await wait(() => guest('innerHeight < 700'), 'Canvas did not resize');
  await wait(menuFits, 'Thumbnail menu extends outside resized viewport');
  await guest(heading + '.click()');
  await wait(() => inside('.studio-float-bar'), 'Title toolbar outside canvas');
  await guest(`(() => {
    const node = ${heading}.firstChild;
    window.getSelection().setBaseAndExtent(node, 4, node, 9);
  })()`);
  const belowTitle = async selector => {
    const titleBottom = await guest(heading + '.getBoundingClientRect().bottom');
    const y = await js(`document.querySelector('${selector}').getBoundingClientRect().top -
      document.querySelector('.studio-iframe').getBoundingClientRect().top`);
    return y >= titleBottom - 1;
  };
  await wait(() => belowTitle('.studio-float-bar'), 'Toolbar covered text at the top of the canvas');
  win.setSize(1080, 695);
  await wait(() => guest('innerWidth < 500'), 'Narrow canvas');
  await wait(() => inside('.studio-float-bar'), 'Selection was lost on resize');
  await js("document.querySelector('.studio-point-btn').click()");
  await wait(() => guest("document.documentElement.dataset.studioPointMode === '1'"), 'Point mode');
  await guest(`(() => {
    const h = ${heading};
    const box = h.getBoundingClientRect();
    h.dispatchEvent(new MouseEvent('click', {
      clientX: box.right - 3, clientY: box.top + box.height / 2, bubbles: true,
    }));
  })()`);
  await wait(() => inside('.studio-point-capsule'), 'Point input outside canvas');
  await wait(() => inside('.studio-point-corner'), 'Point label outside canvas');
  await wait(() => js("document.activeElement.matches('.studio-point-capsule__input')"), 'Point input focus');
  const draft = '突出第四季度的增长幅度，把收入数字加粗。保留前几个季度的对比，并在标题里写清楚金额单位。';
  await js(`document.execCommand('insertText', false, ${JSON.stringify(draft)})`);
  await delay(300);
  assert.ok(await inside('.studio-point-capsule'), 'Expanded point input outside canvas');
  assert.ok(await belowTitle('.studio-point-capsule'), 'Point input obscured the title');
  win.setSize(1200, 730);
  await wait(() => guest('innerWidth > 500'), 'Wider canvas');
  await wait(() => inside('.studio-point-capsule'), 'Point input was lost on resize');
  assert.equal(await js("document.querySelector('.studio-point-capsule__input').value"), draft);
}

async function run() {
  nativeTheme.themeSource = 'light';
  const { StudioService } = require('../build/studio-service');
  const init = StudioService.prototype.init;
  StudioService.prototype.init = async function () {
    await seed();
    return init.call(this);
  };
  require('../build/main');
  let win;
  for (let i = 0; i < 150 && !win; i++) {
    await delay(100);
    win = BrowserWindow.getAllWindows().find(w => w.webContents.getURL().endsWith('/prep.html') &&
      !w.webContents.isLoadingMainFrame());
  }
  assert.ok(win, 'Prep window');
  win.webContents.setBackgroundThrottling(false);
  win.setSize(1080, 695);
  const js = code => win.webContents.executeJavaScript(code);
  await checkLocalFileDrop(win, js);
  // A background test window can own the active element without matching
  // :focus. Keep keyboard tests isolated from the desktop's foreground app.
  let attachedDebugger = false;
  if (!await js('document.hasFocus()')) {
    const dev = win.webContents.debugger;
    if (!dev.isAttached()) {
      dev.attach('1.3');
      attachedDebugger = true;
    }
    await dev.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
  }
  try {
    await checkEngineSettings(win, js);
  await checkProjectUploads(win, js);
  // Keep the real meeting list intact for the recording and filtering checks.
  const state = await js('window.api.getMeetingState()');
  const extra = Array.from({ length: 47 }, (_, i) => ({
    ...state.meetings[0], id: 'fixture-' + i, title: '分页演练 ' + (i || '时间缺失'),
    startedAt: i ? new Date(2025, 2, 4, 12).getTime() : undefined, updatedAt: undefined,
  }));
  win.webContents.send('meeting-state', { ...state, meetings: [...state.meetings, ...extra] });
  await js('(' + checkControls.toString() + ')()');
  win.webContents.send('meeting-state', state);
  for (const width of [1200, 1330, 1080]) {
    win.setSize(width, 695);
    await js('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))');
    const layout = await js(`(() => {
      const title = document.querySelector('.studio-topbar__title');
      const picker = document.querySelector('.studio-project-picker');
      const steps = document.querySelector('.studio-steps');
      return { width: innerWidth, title: title.clientWidth, clipped: title.scrollWidth > title.clientWidth,
        gap: steps.getBoundingClientRect().left - picker.getBoundingClientRect().right,
        counts: !!steps.querySelector('.studio-step-count').offsetWidth };
    })()`);
    assert.equal(layout.width, width);
    assert.ok(layout.title > 0 && !layout.clipped && layout.gap > 0, JSON.stringify(layout));
    if (width === 1080) assert.equal(layout.counts, false);
  }
  await checkOutlineSorting(win, js);
  await js('(' + checkFloatingControls.toString() + ')()');
    await checkCanvasFloats(win, js);
    console.log('Prep controls passed (file drops, search, navigation, drag and keyboard sorting, dialogs, filters, contrast, layout, floating controls and rolling metrics)');
  } finally {
    if (attachedDebugger && !win.isDestroyed() && win.webContents.debugger.isAttached()) {
      win.webContents.debugger.detach();
    }
  }
}

module.exports = { run };
