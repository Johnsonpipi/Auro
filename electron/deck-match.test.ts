import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deckTitle, isLegacyPptPath, isPdfPath, isSupportedDeckPath, samePresentation, showsDeck } from './deck-match';
import { parsePollLine } from './ppt-bridge';

test('a poll line carries the name and the full path', () => {
  assert.deepEqual(parsePollLine('SHOW|3|28|汇报|终稿.pptx\t/Users/me/汇报|终稿.pptx'), { kind: 'show', slide: 3, total: 28, name: '汇报|终稿.pptx', path: '/Users/me/汇报|终稿.pptx' });
  assert.deepEqual(parsePollLine('EDIT|1|5|未命名\t未命名'), { kind: 'edit', slide: 1, total: 5, name: '未命名', path: '未命名' });
  assert.deepEqual(parsePollLine('NONE'), { kind: 'none' });
});

test('two files of the same name are different decks', () => {
  const ppt = { kind: 'show', slide: 1, total: 5, name: '汇报.pptx', path: '/a/汇报.pptx' } as const;
  assert.equal(showsDeck(ppt, { sourcePath: '/a/汇报.pptx' }), true);
  assert.equal(showsDeck(ppt, { sourcePath: '/b/汇报.pptx' }), false);
  assert.equal(showsDeck({ kind: 'none' }, { sourcePath: '/a/汇报.pptx' }), false);
  assert.equal(showsDeck(ppt, null), false);
});

test('paths match across Unicode forms', () => {
  assert.equal(samePresentation('/a/é.pptx'.normalize('NFD'), '/a/é.pptx'.normalize('NFC')), true);
});

test('recognizes presentation formats and strips extensions cleanly', () => {
  assert.equal(isPdfPath('/Users/me/季度复盘.pdf'), true);
  assert.equal(isPdfPath('DECK.PDF'), true);
  assert.equal(isPdfPath('/Users/me/季度复盘.pptx'), false);
  assert.equal(isSupportedDeckPath('demo.pptx'), true);
  assert.equal(isSupportedDeckPath('demo.ppt'), false);
  assert.equal(isLegacyPptPath('demo.ppt'), true);
  assert.equal(isLegacyPptPath('demo.pptx'), false);
  assert.equal(isSupportedDeckPath('demo.pdf'), true);
  assert.equal(isSupportedDeckPath('notes.docx'), false);
  assert.equal(deckTitle('2026年度总结.pptx'), '2026年度总结');
  assert.equal(deckTitle('架构评审.PDF'), '架构评审');
  assert.equal(deckTitle('旧版方案.ppt'), '旧版方案');
});
