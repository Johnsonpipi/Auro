import test from 'node:test';
import assert from 'node:assert/strict';
import { diffText, isInlineDiffReadable, tokenize } from '../src/prep/studio/textDiff.ts';

test('preserve percentages, labels and non-BMP code points', () => {
  assert.deepEqual(tokenize('借阅率12.5% A/B📖'), ['借', '阅', '率', '12.5%', ' ', 'A/B', '📖']);
  const result = diffText('借阅率12.5%', '借阅率25%');
  assert.deepEqual(result.map(part => part.text), ['借阅率', '12.5%', '25%']);
  assert.equal(isInlineDiffReadable(result), false); // Three of eight characters remain.
  assert.ok(isInlineDiffReadable(diffText('本周借阅率12.5%', '本周借阅率25%')));
});

test('both original and revised scripts survive the diff, including large edits', () => {
  for (const [a, b] of [
    ['', ''], ['原文', '原文'], ['开头', ''], ['', '新增'], ['一行\n两行', '一行\n三行'],
    ['甲'.repeat(1200), '乙'.repeat(1200)], ['甲'.repeat(35000), '稿'],
  ]) {
    const spans = diffText(a, b);
    assert.equal(spans.filter(s => s.op !== 'insert').map(s => s.text).join(''), a);
    assert.equal(spans.filter(s => s.op !== 'delete').map(s => s.text).join(''), b);
  }
  assert.equal(isInlineDiffReadable(diffText('在这里', '阅读')), false);
  assert.equal(isInlineDiffReadable(diffText('', '稿'.repeat(361))), false);
  assert.equal(isInlineDiffReadable(diffText('书'.repeat(451), '书'.repeat(451))), false);
});
