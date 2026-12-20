import assert from 'node:assert/strict';
import test from 'node:test';
import {
  eventToAccelerator,
  findShortcutConflict,
  formatAcceleratorMac,
  formatShortcutHint,
  hasAnyCustomShortcut,
  normalizeAccelerator,
  resolveShortcutBindings,
  SHORTCUT_ACTION_IDS,
  SHORTCUT_DEFAULTS,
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
