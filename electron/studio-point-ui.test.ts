import { displayElementRole } from './studio-locale';
import { rendererRequire } from './test-support/renderer-locale';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import * as vm from 'node:vm';
import ts from 'typescript';
import { createCanvasSync, createPointProgress, type CanvasSyncCommand } from './studio-canvas-sync';
import { pointCommand, resolveStudioRefTarget } from './studio-ref-target';
import type { StudioSendChatParams } from './types';

const noop = () => {};
const ref = <T>(current: T) => ({ current });
const read = (file: string) => readFileSync(file, 'utf8');
const compile = (source: string) => ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
}).outputText;

test('guest tracks the original hit across shadow scroll, resize and parent expansion without reposting HTML', async () => {
  const guest = read('resources/ppt-studio/runtime/studio-guest.js');
  assert.doesNotMatch(guest, /set-point-busy|preview-section-temp/);
  const protocol = { exports: {} as { readGuestMessage: (msg: unknown) => any } };
  vm.runInNewContext(compile(read('src/prep/studio/protocol.ts')), protocol);
  const { readGuestMessage } = protocol.exports;
  const posted: any[] = [];
  const parent = { postMessage: (msg: unknown) => posted.push(readGuestMessage(msg)) };
  const listeners: Record<string, (event?: any) => void> = {};
  const listen = (name: string, fn: () => void) => { listeners[name] = fn; };
  const frames: Array<() => void> = [];
  const element = (tagName: string, left: number, top: number, width: number, height: number) => ({
    tagName, nodeType: 1, isConnected: true, children: [] as unknown[], childNodes: [],
    rect: { left, top, width, height },
    getBoundingClientRect() { return this.rect; },
    getAttribute: (name: string) => name === 'data-slide-id' ? 's-2' : null,
    setAttribute: noop, removeAttribute: noop, hasAttribute: () => false,
  });
  const section = { ...element('SECTION', 0, 0, 960, 540), contains: () => true };
  const card = { ...element('DIV', 50, 80, 420, 240), parentElement: section,
    querySelector: (selector: string) => selector === 'svg', closest: () => section };
  const svg = { ...element('SVG', 100, 120, 200, 100), parentElement: card,
    closest(selector: string) { return selector === 'section' ? section : selector === 'svg' ? this : null; } };
  section.children.push(card);
  card.children.push(svg);
  const stage = {
    children: [section], index: 0, addEventListener: listen, setAttribute: noop,
    shadowRoot: { querySelector: (s: string) => s === '.stage' ? { addEventListener: listen } : null },
  };
  vm.runInNewContext(guest, {
    URLSearchParams, location: { search: '' }, customElements: { whenDefined: () => Promise.resolve() },
    window: { parent, addEventListener: listen, postMessage: noop },
    document: {
      documentElement: { style: {}, setAttribute: noop }, createElement: () => ({ setAttribute: noop }),
      getElementById: () => true, querySelector: () => stage, querySelectorAll: () => [], addEventListener: listen,
    },
    getComputedStyle: () => ({ display: 'flex', fontSize: '32px' }),
    requestAnimationFrame: (fn: () => void) => frames.push(fn), cancelAnimationFrame: noop,
  });
  await Promise.resolve();
  const command = (data: object) => listeners.message({ source: parent, data });
  command({ __studioCmd: 'set-point-mode', active: true });
  const click = () => listeners.click({
    composedPath: () => [svg, card, section], clientX: 150, clientY: 160, preventDefault: noop, stopPropagation: noop,
  });
  click();
  const pick = posted.at(-1);
  assert.equal(pick.type, 'point-pick');
  assert.equal(pick.slideId, 's-2');
  assert.equal(pick.boxMetrics.fontSize, 32);
  assert.equal(pick.boxMetrics.width, 400);
  assert.equal(pick.parentRole, '图示容器');
  assert.equal(readGuestMessage({ __studio: true, ...pick, elementPath: [] }), null);
  assert.equal(readGuestMessage({ __studio: true, ...pick, slideId: 12 }), null);
  command({ __studioCmd: 'expand-point-target', anchorId: pick.anchorId });
  assert.equal(posted.at(-1).anchorId, pick.anchorId);
  assert.equal(posted.at(-1).elementPath.length, 1);

  svg.rect.top -= 40;
  card.rect.top -= 40;
  listeners.scroll();
  listeners.scroll();
  assert.equal(frames.length, 1);
  frames.shift()!();
  const moved = posted.at(-1);
  assert.equal(moved.type, 'point-geometry');
  assert.equal(moved.anchorId, pick.anchorId);
  assert.equal(moved.clickY, 120);
  assert.equal(moved.rect.top, 40);
  assert.ok(!('outerHtmlSnippet' in moved));
  svg.rect = { left: 50, top: 40, width: 100, height: 50 };
  listeners.resize();
  frames.shift()!();
  assert.equal(posted.at(-1).clickX, 75);
  assert.equal(posted.at(-1).clickY, 60);
  click();
  assert.notEqual(posted.at(-1).anchorId, pick.anchorId, 'a new click at the same coordinates starts a new draft');
  listeners.keydown({ key: 'Escape', isComposing: true });
  assert.equal(posted.at(-1).type, 'point-pick');
  command({ __studioCmd: 'clear-point-target' });
  listeners.scroll();
  assert.equal(frames.length, 0);

  // The same SVG hit belongs to a specific row once it is inside a component.
  const key = '1234567890abcdef12345678';
  const attrs = (data: Record<string, string>) => (name: string) => data[name] ?? null;
  Object.assign(section, {
    hasAttribute: (name: string) => name === 'data-chart-root',
    getAttribute: attrs({ 'data-slide-id': 's-2', 'data-chart-key': key, 'data-chart-revision': '3' }),
  });
  Object.assign(card, {
    getAttribute: attrs({ 'data-chart-id': 'income', 'data-chart-kind': 'column' }),
    closest: () => card,
  });
  Object.assign(svg, {
    getAttribute: attrs({ 'data-chart-part': 'q3', 'data-chart-row': 'q3', 'data-label': 'Q3' }),
    closest: (selector: string) => selector === '[data-chart-id]' ? card : selector === 'section' ? section : svg,
  });
  click();
  const row = posted.at(-1);
  assert.equal(row.blockId, 'income');
  assert.equal(row.partId, 'q3');
  assert.equal(row.compositionRevision, 3);
  assert.equal(row.compositionKey, key);
  assert.equal(readGuestMessage({ __studio: true, ...row, compositionRevision: 0 }), null);
  command({ __studioCmd: 'expand-point-target', anchorId: row.anchorId });
  assert.equal(posted.at(-1).blockId, 'income');
  assert.equal(posted.at(-1).partId, undefined);
});

const page = read('src/prep/StudioPage.tsx');

// Keep the component callbacks in their UI context. Resolve declarations by name, independent
// of comments, whitespace, adjacent callbacks and hook order.
const pageSource = ts.createSourceFile('StudioPage.tsx', page, ts.ScriptTarget.ES2022);
const workspace = pageSource.statements.find((node): node is ts.FunctionDeclaration =>
  ts.isFunctionDeclaration(node) && node.name?.text === 'StudioWorkspace');
assert.ok(workspace?.body, 'Missing StudioWorkspace component');
const declarations = workspace.body.statements.filter(ts.isVariableStatement)
  .flatMap(statement => [...statement.declarationList.declarations]);

function pageCallbacks(...names: string[]) {
  const code = names.map(name => {
    const declaration = declarations.find(d => ts.isIdentifier(d.name) && d.name.text === name);
    assert.ok(declaration, 'Missing StudioPage callback: ' + name);
    return 'const ' + declaration.getText(pageSource) + ';';
  });
  return compile([...code, '({' + names.join(',') + '});'].join('\n'));
}

function canvasFixture() {
  const sent: CanvasSyncCommand[] = [];
  let reloads = 0;
  const sync = createCanvasSync(cmd => sent.push(cmd), () => reloads++);
  sync.open('deck');
  const reload = () => sync.railReconciled({ studioId: 'deck' });
  const edit = (sectionHtml: string) => sync.sectionUpdated({ studioId: 'deck', slideIndex: 2, sectionHtml });
  const ready = () => sync.ready('edit', true, 2);
  const commands = () => sent.splice(0).map(c => c.__studioCmd);
  return { sync, reload, edit, ready, sent, commands, reloadCount: () => reloads };
}

test('canvas reload uses the saved deck and replays only edits made during navigation in order', () => {
  const { sync, reload, edit, ready, sent, commands, reloadCount } = canvasFixture();
  const load = ['set-mode', 'set-point-mode', 'goto'];
  ready();
  assert.deepEqual(commands(), load);
  reload();
  assert.equal(reloadCount(), 1);
  sync.mounted();
  ready();
  assert.deepEqual(commands(), load, 'a stale host snapshot must not overwrite the newly loaded deck');

  reload();
  edit('新进度');
  assert.deepEqual(commands(), []);
  sync.mounted();
  ready();
  assert.deepEqual(sent[2], { __studioCmd: 'replace-section', index: 2, sectionHtml: '新进度' });
  assert.deepEqual(commands(), ['set-mode', 'set-point-mode', 'replace-section', 'goto']);

  sync.railReconciled({ studioId: 'deck', sections: ['当前顺序'] });
  edit('改完');
  assert.deepEqual(commands(), ['sync-sections', 'replace-section']);
  reload();
  edit('上一次加载');
  reload();
  sync.mounted();
  ready();
  assert.deepEqual(commands(), load);
});

test('late ready from the old iframe cannot consume queued edits before the new iframe mounts', () => {
  const { sync, reload, edit, ready, sent } = canvasFixture();
  reload();
  sync.mounted();
  reload();
  edit('before commit');
  assert.equal(ready(), false);
  sync.mounted();
  edit('during load');
  assert.equal(sent.length, 0);
  assert.equal(ready(), true);
  assert.deepEqual(sent.filter(c => c.__studioCmd === 'replace-section').map(c => c.sectionHtml),
    ['before commit', 'during load']);
});

test('switching projects drops pending edits and ignores stale rail and section events', () => {
  const { sync, reload, edit, sent, reloadCount } = canvasFixture();
  edit('旧项目');
  sync.open('new');
  reload();
  edit('延迟到达');
  sync.railReconciled({ studioId: 'new', sections: ['新项目'] });
  sync.ready('preview', true, 0);
  assert.equal(reloadCount(), 0);
  assert.deepEqual(sent, [
    { __studioCmd: 'set-mode', mode: 'preview' },
    { __studioCmd: 'sync-sections', sections: ['新项目'] },
  ]);
});

test('history chips follow slide IDs, renumber template layouts and never jump to a deleted target', () => {
  const jumps: number[] = [];
  let chip!: { onClick(): void; disabled: boolean; children: string[] };
  const jsx = (_tag: unknown, props: typeof chip & { className?: string }) => {
    if (props.className === 'studio-user-bubble__ref') chip = props;
  };
  const mod = {
    exports: {} as { ChatMessageRow: (props: object) => void },
    require: rendererRequire((name: string) => {
      if (name === 'react') return { memo: (fn: unknown) => fn, useCallback: (fn: unknown) => fn, useMemo: (fn: () => unknown) => fn() };
      if (name === 'react/jsx-runtime') return { jsx, jsxs: jsx };
      if (name.endsWith('/studio-ref-target')) return { resolveStudioRefTarget };
      if (name === './agentTimeline') return { shouldShowTimeDivider: () => false };
      return {};
    }),
  };
  vm.runInNewContext(compile(read('src/prep/studio/ChatMessageRow.tsx')), mod);
  const refTarget = { slideIndex: 1, slideId: 'picked', label: 'P02 · 卡片', snippet: '原文', elementPath: [1] };
  const render = (slideIds: string[], isTemplateProject = false) => mod.exports.ChatMessageRow({
    message: { id: 'user', role: 'user', text: '改成红色', refTarget },
    slideIds, isTemplateProject, onJumpSlide: (idx: number) => jumps.push(idx),
  });
  render(['a', 'b', 'picked']);
  assert.equal(chip.children.join(''), '@P03 · 卡片');
  chip.onClick();
  render(['picked', 'a', 'b'], true);
  assert.equal(chip.children.join(''), '@L01 · 卡片');
  chip.onClick();
  render(['a', 'b']);
  assert.equal(chip.disabled, true);
  assert.match(chip.children.join(''), /已删除/);
  chip.onClick();
  assert.deepEqual(jumps, [2, 0]);
  assert.equal(refTarget.slideIndex, 1, 'rendering must not rewrite stored history');
});

test('the capsule keeps the draft when moving or expanding and ignores IME Enter/Escape in both listeners', () => {
  // Run the TSX handlers without a browser. Keep hook state between renders of the same anchor.
  const state: unknown[] = [];
  let hook = 0;
  const hooks = {
    useState(initial: unknown) {
      const i = hook++;
      return [state[i] ?? initial, (value: unknown) => { state[i] = value; }];
    },
    useRef: ref, useEffect: (fn: () => void) => fn(), useLayoutEffect: noop,
  };
  let input: any;
  const jsx = (tag: unknown, props: unknown) => { if (tag === 'textarea') input = props; };
  const mod = {
    exports: {} as { PointEditCapsule: (props: object) => void },
    require: rendererRequire((name: string) => name === 'react' ? hooks : { jsx, jsxs: jsx }),
  };
  vm.runInNewContext(compile(read('src/prep/studio/PointEditCapsule.tsx')), mod);
  const actions: string[] = [];
  const close = () => actions.push('close');
  const pick = { anchorId: 1, clickX: 50, clickY: 100, rect: { top: 0, left: 0 }, elementPath: [0, 1] };
  const render = () => {
    hook = 0;
    mod.exports.PointEditCapsule({ pick, wrapRef: ref(null), onSubmit: (s: string) => actions.push(s), onClose: close });
  };
  render();
  input.onChange({ target: { value: ' 改成红色 ' } });
  pick.clickY = 70;
  pick.elementPath = [0];
  render();
  render();
  assert.equal(input.value, ' 改成红色 ');
  assert.match(page, /<PointEditCapsule\s+key=\{pointPick\.anchorId\}/);

  let overlayOpen = false;
  const { handlePointEscape: hostKey } = vm.runInNewContext(pageCallbacks('handlePointEscape'), {
    useCallback: (fn: unknown) => fn, pointPickRef: ref(pick), handleClosePointPick: close,
    hasBlockingOverlayOpen: () => overlayOpen,
  });
  const key = (key: string, extra: object = {}) => {
    const nativeEvent = { key, ...extra, preventDefault: noop, stopPropagation: noop };
    input.onKeyDown({ ...nativeEvent, nativeEvent });
  };
  for (const ime of [{ isComposing: true }, { keyCode: 229 }]) {
    key('Enter', ime);
    key('Escape', ime);
    hostKey({ key: 'Escape', ...ime, preventDefault: noop });
  }
  key('Enter', { shiftKey: true });
  overlayOpen = true;
  hostKey({ key: 'Escape', preventDefault: () => assert.fail('settings must receive Escape') });
  overlayOpen = false;
  // The IME can clear the native flag before compositionend, or send an unmarked Enter
  // immediately after compositionend. A held key is not a second intentional submission.
  input.onCompositionStart();
  key('Enter', { timeStamp: 100 });
  key('Escape', { timeStamp: 101 });
  input.onCompositionEnd({ timeStamp: 102 });
  key('Enter', { timeStamp: 104 });
  key('Escape', { timeStamp: 105 });
  key('Enter', { timeStamp: 800, repeat: true });
  assert.deepEqual(actions, []);
  input.onKeyUp();
  key('Enter', { timeStamp: 130 });
  input.onCompositionEnd({ timeStamp: 200 });
  key('Enter', { timeStamp: 500 }); // mouse-selected candidate without keyup
  hostKey({ key: 'Escape', preventDefault: noop });
  key('Escape', { timeStamp: 600 });
  assert.deepEqual(actions, ['改成红色', '改成红色', 'close', 'close']);
});

function makeChatContext() {
  const pick = { anchorId: 1, slideId: 's-2', slideIndex: 1, elementPath: [0], role: '卡片', text: '原文' };
  const calls: StudioSendChatParams[] = [];
  const projectIdRef = ref('project-a');
  const pointPickRef = ref<typeof pick | null>(pick);
  const stopPhaseRef = ref('landed');
  const suppression: boolean[] = [];
  const context = {
    useCallback: (fn: unknown) => fn, running: false, stopPhaseRef, sendingChatRef: ref(false),
    stepRef: ref('slides'), chatChannelRef: ref('deck'), activeSlideIndexRef: ref(0), refTargetRef: ref(null),
    editingMessageIdRef: ref(null), editingMessageAttachmentsRef: ref(null), editScopeRef: ref('active-slide'),
    guardKey: () => true, flushOutlineSave: noop, flushDirtyScripts: noop, activeStyleId: 'cobalt-white',
    setWorkbenchCollapsed: noop, setRightTab: noop, scrollChatToBottom: noop, setRefTarget: noop, setEditScope: noop,
    webSearch: false, webSearchRef: ref(false), message: { error: noop, warning: noop }, cleanRpcError: String,
    latestSlidesRef: ref([{ id: 's-1' }, { id: 's-3' }, { id: 's-2' }]), isTemplateProject: false,
    pointPickRef, mountedRef: ref(true), projectIdRef, project: null, setPointMode: noop,
    setPointPick: (value: typeof pick | null) => { pointPickRef.current = value; },
    displayElementRole, pointCommand, pointProgress: createPointProgress(value => suppression.push(value)),
    api: { studioSendChat: async (params: StudioSendChatParams) => {
      calls.push(params);
      if (calls.length === 1) throw new Error('IPC rejected');
    } },
  };
  const { handleSubmitPointPatch: submit, handleSendChat } = vm.runInNewContext(
    pageCallbacks('handleSendChat', 'handleSubmitPointPatch'), context,
  );
  return { context, calls, pick, pointPickRef, stopPhaseRef, projectIdRef, suppression, submit, handleSendChat };
}

test('submission keeps the capsule on cooldown or failed IPC, and aborts on a project switch during saves', async () => {
  const { context, calls, pick, pointPickRef, stopPhaseRef, projectIdRef, suppression, submit } = makeChatContext();
  await submit('改为红色');
  assert.equal(pointPickRef.current, pick);
  assert.deepEqual(suppression, []);
  stopPhaseRef.current = 'idle';
  context.flushOutlineSave = () => { projectIdRef.current = 'project-b'; };
  await submit('改为红色');
  assert.equal(calls.length, 0);
  assert.deepEqual(suppression, []);
  context.flushOutlineSave = noop;
  projectIdRef.current = 'project-a';
  await submit('改为红色');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].expectedProjectId, 'project-a');
  assert.equal(calls[0].activeSlideIndex, 2);
  assert.equal(calls[0].refTarget?.slideId, 's-2');
  assert.equal(pointPickRef.current, pick);
  assert.deepEqual(suppression, [true, false]);
  await submit('改为红色');
  assert.equal(calls.length, 2);
  assert.equal(pointPickRef.current, null);
  assert.deepEqual(suppression, [true, false, true, false]);
});

test('regeneration hides canvas progress only for point edits through the running-to-idle transition', async () => {
  const { context, suppression, handleSendChat, stopPhaseRef } = makeChatContext();
  const refTarget = { slideIndex: 1, slideId: 's-2', label: 'P02 · 卡片', snippet: '原文', elementPath: [0] };
  const messages = [
    { id: 'u', role: 'user', text: '重试', refTarget },
    { id: 'a', role: 'assistant', text: '已完成' },
  ];
  const { handleRegenerateFromAssistant: retry } = vm.runInNewContext(pageCallbacks('handleRegenerateFromAssistant'), {
    ...context, handleSendChat, latestMessagesRef: ref(messages), hasOutline: true, hasSlides: true,
    pendingOutlineCount: 0, outlineDraft: null, project: null, modal: {},
  });
  const setRunning = context.pointProgress.runningChanged;
  stopPhaseRef.current = 'idle';
  const observed: boolean[] = [];
  context.api.studioSendChat = async (params) => {
    observed.push(suppression.at(-1)!);
    if (params.refTarget) setRunning(true);
  };
  await retry('a');
  assert.deepEqual(observed, [true]);
  assert.deepEqual(suppression, [true]);
  setRunning(false);
  assert.deepEqual(suppression, [true, false]);
  await handleSendChat('普通聊天', undefined, { overrideSlideIndex: 0 });
  assert.deepEqual(observed, [true, false]);
  assert.deepEqual(suppression, [true, false]);
});
