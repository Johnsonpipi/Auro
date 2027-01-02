import { rendererRequire } from './test-support/renderer-locale';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import * as path from 'node:path';
import test from 'node:test';
import ts from 'typescript';
import {
  eventToAccelerator,
  findShortcutConflict,
  formatAcceleratorForPlatform,
  formatAcceleratorMac,
  formatShortcutHint,
  hasAnyCustomShortcut,
  isShortcutCustomized,
  normalizeAccelerator,
  normalizePlatformAccelerator,
  resolveShortcutBindings,
  SHORTCUT_ACTION_IDS,
  SHORTCUT_DEFAULTS,
  toPlatformAccelerator,
  validateShortcutAccelerator,
} from './shortcuts';

test('normalizeAccelerator canonicalizes modifier order and casing', () => {
  assert.equal(normalizeAccelerator('Command+Alt+Shift+t'), 'Alt+Shift+Command+T');
  assert.equal(normalizeAccelerator('ctrl+cmd+arrowdown'), 'Control+Command+Down');
  assert.equal(normalizeAccelerator('f6'), 'F6');
  assert.equal(normalizeAccelerator('Alt+Alt+S'), null);
  assert.equal(normalizeAccelerator('Command+A+B'), null);
  assert.equal(normalizeAccelerator('Command'), null);
});

test('validateShortcutAccelerator allows modifier combos and standalone F1-F12, rejects bare keys and reserved combos', () => {
  assert.deepEqual(validateShortcutAccelerator('Alt+Command+H'), { ok: true, accelerator: 'Alt+Command+H' });
  assert.deepEqual(validateShortcutAccelerator('F5'), { ok: true, accelerator: 'F5' });
  assert.deepEqual(validateShortcutAccelerator('Shift+F12'), { ok: true, accelerator: 'Shift+F12' });
  assert.deepEqual(validateShortcutAccelerator('Control+Space'), { ok: true, accelerator: 'Control+Space' });

  // Single keys & Shift-only keys must be blocked so typing/PowerPoint aren't hijacked.
  assert.equal(validateShortcutAccelerator('A').ok, false);
  assert.equal(validateShortcutAccelerator('Space').ok, false);
  assert.equal(validateShortcutAccelerator('Shift+A').ok, false);

  // macOS reserved shortcuts must be blocked.
  assert.equal(validateShortcutAccelerator('Command+Q').ok, false);
  assert.equal(validateShortcutAccelerator('Command+Tab').ok, false);
  assert.equal(validateShortcutAccelerator('Command+Space').ok, false);
  assert.equal(validateShortcutAccelerator('Command+,').ok, false);
});

test('eventToAccelerator maps macOS Option-key dead/extended chars reliably via e.code', () => {
  // On macOS, pressing Option+Command+S emits e.key = "ß", Option+Command+1 emits "¡"
  assert.deepEqual(
    eventToAccelerator({ code: 'KeyS', key: 'ß', ctrlKey: false, altKey: true, shiftKey: false, metaKey: true }),
    { kind: 'ok', accelerator: 'Alt+Command+S' },
  );
  assert.deepEqual(
    eventToAccelerator({ code: 'Digit1', key: '¡', ctrlKey: false, altKey: true, shiftKey: false, metaKey: true }),
    { kind: 'ok', accelerator: 'Alt+Command+1' },
  );
  assert.deepEqual(
    eventToAccelerator({ code: 'F8', key: 'F8', ctrlKey: false, altKey: false, shiftKey: false, metaKey: false }),
    { kind: 'ok', accelerator: 'F8' },
  );
  assert.deepEqual(
    eventToAccelerator({ code: 'Escape', key: 'Escape', ctrlKey: false, altKey: false, shiftKey: false, metaKey: false }),
    { kind: 'cancel' },
  );
  assert.deepEqual(
    eventToAccelerator({ code: 'Backspace', key: 'Backspace', ctrlKey: false, altKey: false, shiftKey: false, metaKey: false }),
    { kind: 'clear' },
  );
  assert.deepEqual(
    eventToAccelerator({ code: 'AltLeft', key: 'Alt', ctrlKey: true, altKey: true, shiftKey: false, metaKey: false }),
    { kind: 'modifier-only', preview: '⌃⌥' },
  );
});

test('formatAcceleratorMac renders standard macOS modifier glyphs and handles unbound null', () => {
  assert.equal(formatAcceleratorMac('Alt+Command+H'), '⌥⌘H');
  assert.equal(formatAcceleratorMac('Alt+Shift+Command+T'), '⌥⇧⌘T');
  assert.equal(formatAcceleratorMac('Control+Alt+Shift+Command+Down'), '⌃⌥⇧⌘↓');
  assert.equal(formatAcceleratorMac('F6'), 'F6');
  assert.equal(formatAcceleratorMac(null), '');
});

test('formatShortcutHint falls back to defaults only when bindings absent, respects explicit null', () => {
  assert.equal(formatShortcutHint(undefined, 'hud.toggle'), '⌥⌘H');
  assert.equal(formatShortcutHint({ 'hud.toggle': 'F6' }, 'hud.toggle'), 'F6');
  assert.equal(formatShortcutHint({ 'hud.toggle': null }, 'hud.toggle'), '');
});

test('findShortcutConflict detects duplicate bindings across other actions only', () => {
  assert.equal(findShortcutConflict(SHORTCUT_DEFAULTS, 'hud.toggle', 'Alt+Command+H'), null);
  assert.equal(findShortcutConflict(SHORTCUT_DEFAULTS, 'hud.toggle', 'Alt+Command+L'), 'qa.toggle');
  assert.equal(findShortcutConflict(SHORTCUT_DEFAULTS, 'hud.toggle', 'F6'), null);
});

test('resolveShortcutBindings merges defaults, preserves explicit null, ignores invalid entries, deduplicates', () => {
  const empty = resolveShortcutBindings(undefined);
  assert.deepEqual(empty, SHORTCUT_DEFAULTS);
  assert.equal(hasAnyCustomShortcut(empty), false);

  const custom = resolveShortcutBindings({
    'hud.toggle': 'F6',
    'hud.dragToggle': null,
    'qa.toggle': 'InvalidKey',
  });
  assert.equal(custom['hud.toggle'], 'F6');
  assert.equal(custom['hud.dragToggle'], null);
  assert.equal(custom['qa.toggle'], SHORTCUT_DEFAULTS['qa.toggle']);
  assert.equal(hasAnyCustomShortcut(custom), true);

  // Duplicate in hand-edited settings.json: later duplicate gets disabled rather than colliding.
  const dedup = resolveShortcutBindings({
    'hud.modeGuidance': 'F7',
    'hud.modeVerbatim': 'F7',
  });
  assert.equal(dedup['hud.modeGuidance'], 'F7');
  assert.equal(dedup['hud.modeVerbatim'], null);
  assert.equal(SHORTCUT_ACTION_IDS.length, 8);
});

test('P1-4: shortcuts normalize Command/Control/CommandOrControl on non-darwin, block Windows system hotkeys, and catch conflicts', () => {
  assert.equal(normalizePlatformAccelerator('Alt+Command+H', 'win32'), 'Control+Alt+H');
  assert.equal(normalizePlatformAccelerator('Alt+CommandOrControl+H', 'win32'), 'Control+Alt+H');
  assert.equal(normalizePlatformAccelerator('Control+Alt+H', 'win32'), 'Control+Alt+H');
  assert.equal(normalizePlatformAccelerator('Shift+Control+Z', 'win32'), 'Control+Shift+Z');
  assert.equal(normalizePlatformAccelerator('Shift+Command+Z', 'win32'), 'Control+Shift+Z');
  assert.equal(toPlatformAccelerator('Alt+Command+1', 'win32'), 'Control+Alt+1');
  assert.equal(toPlatformAccelerator('Alt+Command+1', 'darwin'), 'Alt+Command+1');
  assert.equal(formatAcceleratorForPlatform('Control+Shift+Z', 'win32'), 'Ctrl+Shift+Z');

  const blockedWin = [
    'Control+C',
    'Control+V',
    'Control+X',
    'Control+A',
    'Control+Z',
    'Control+Y',
    'Control+W',
    'Control+Q',
    'Shift+Control+Z',
    'Control+Shift+Z',
    'Alt+F4',
    'Alt+Tab',
    'Command+C',
    'CommandOrControl+V',
    'Shift+Command+Z',
    'Control+,',
  ];
  for (const acc of blockedWin) {
    assert.equal(validateShortcutAccelerator(acc, 'win32').ok, false, `win32 must reject ${acc}`);
    assert.equal(validateShortcutAccelerator(acc, 'linux').ok, false, `linux must reject ${acc}`);
  }

  assert.equal(
    eventToAccelerator(
      { code: 'KeyC', key: 'c', ctrlKey: true, altKey: false, shiftKey: false, metaKey: false },
      'win32',
    ).kind,
    'invalid',
  );
  assert.equal(
    eventToAccelerator(
      { code: 'F4', key: 'F4', ctrlKey: false, altKey: true, shiftKey: false, metaKey: false },
      'win32',
    ).kind,
    'invalid',
  );
  assert.deepEqual(
    eventToAccelerator(
      { code: 'KeyK', key: 'k', ctrlKey: true, altKey: true, shiftKey: false, metaKey: false },
      'win32',
    ),
    { kind: 'ok', accelerator: 'Control+Alt+K' },
  );

  assert.equal(findShortcutConflict(SHORTCUT_DEFAULTS, 'qa.toggle', 'Control+Alt+H', 'win32'), 'hud.toggle');
  assert.equal(findShortcutConflict(SHORTCUT_DEFAULTS, 'hud.toggle', 'Control+Alt+H', 'win32'), null);
  assert.equal(findShortcutConflict(SHORTCUT_DEFAULTS, 'qa.toggle', 'Alt+CommandOrControl+H', 'win32'), 'hud.toggle');
  assert.equal(findShortcutConflict(SHORTCUT_DEFAULTS, 'qa.toggle', 'Control+Alt+H', 'darwin'), null);

  const resolvedWin = resolveShortcutBindings(
    {
      'qa.toggle': 'Control+Alt+H',
      'pace.toggle': 'Control+C',
    },
    'win32',
  );
  assert.equal(resolvedWin['qa.toggle'], 'Control+Alt+H');
  assert.equal(resolvedWin['hud.toggle'], null);
  assert.equal(resolvedWin['pace.toggle'], SHORTCUT_DEFAULTS['pace.toggle']);

  assert.equal(isShortcutCustomized({ ...SHORTCUT_DEFAULTS, 'hud.toggle': 'Control+Alt+H' }, 'hud.toggle', 'win32'), false);
  assert.equal(isShortcutCustomized({ ...SHORTCUT_DEFAULTS, 'hud.toggle': 'Control+Alt+H' }, 'hud.toggle', 'darwin'), true);
});

test('P2-21: formatShortcutLabel converts default shortcut hints to Ctrl+ labels on Windows and preserves glyphs on macOS', async () => {
  const src = await readFile(path.resolve(__dirname, '../src/shared/platform.ts'), 'utf8');
  const compiled = ts.transpileModule(src, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const exportsObj: Record<string, unknown> = {};
  const modObj = { exports: exportsObj };
  new Function('exports', 'require', 'module', compiled)(
    exportsObj,
    rendererRequire((id: string) => {
      if (id === '../api') return { api: { platform: 'win32' } };
      throw new Error(`Unexpected require: ${id}`);
    }),
    modObj,
  );
  const { formatShortcutLabel } = modObj.exports as {
    formatShortcutLabel(macLabel: string, platform?: 'darwin' | 'win32' | 'linux'): string;
  };

  for (const id of ['hud.toggle', 'hud.modeGuidance', 'hud.modeVerbatim', 'qa.toggle', 'hud.dragToggle', 'pace.toggle'] as const) {
    const raw = formatShortcutHint(undefined, id);
    assert.ok(raw.length > 0, `expected default hint for ${id}`);
    assert.equal(formatShortcutLabel(raw, 'darwin'), raw);
    const winLabel = formatShortcutLabel(raw, 'win32');
    assert.doesNotMatch(winLabel, /[⌘⌥⇧⌃↩]/, `${id} win32 label must not leak macOS glyphs: ${winLabel}`);
    assert.match(winLabel, /Ctrl\+/, `${id} win32 label should map CommandOrControl to Ctrl+: ${winLabel}`);
  }
  assert.equal(formatShortcutLabel('', 'win32'), '');
  assert.equal(formatShortcutLabel('⌘S', 'win32'), 'Ctrl+S');
  assert.equal(formatShortcutLabel('⌘,', 'win32'), 'Ctrl+,');
});

test('v0.1.1: global shortcuts include hud.scrollUp and hud.scrollDown defaults', () => {
  assert.equal(SHORTCUT_DEFAULTS['hud.scrollUp'], 'Alt+Command+Up');
  assert.equal(SHORTCUT_DEFAULTS['hud.scrollDown'], 'Alt+Command+Down');
});
