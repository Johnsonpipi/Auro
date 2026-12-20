import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatBriefContext } from './brief-reader';
import { indexPassages, splitPassages, topPassages } from './recall';
import type { DeckBrief } from './types';

const filler = (n: number) => Array.from({ length: n }, (_, i) => `第${i}段：本项目按计划推进各项工作，团队保持沟通，确保交付节奏稳定，并持续总结阶段经验。`).join('\n');
const needle = '售后服务：提供 7×24 小时驻场运维，故障响应不超过 30 分钟，质保期三年。';
const stance = '报价不在现场讨论';

test('passages stay short, and nothing is lost', () => {
  const text = `${filler(40)}\n${'很长的一段没有换行。'.repeat(200)}`;
  const passages = splitPassages(text, 500);
  assert.ok(passages.every((p) => p.length <= 500));
  assert.equal(passages.join('').replace(/\n/g, ''), text.replace(/\n/g, ''));
});

test('the passage that answers comes first, misheard words and all', () => {
  const index = indexPassages(splitPassages(`${filler(300)}\n${needle}\n${filler(300)}`).map((text) => ({ source: '标书', text })));
  assert.match(topPassages(index, '你们的售后服务响应时间怎么样', 3)[0].text, /7×24/);
  assert.match(topPassages(index, '手后服务的响应多快，质保几年', 3)[0].text, /7×24/);
  assert.deepEqual(topPassages(index, '量子纠缠', 3), []);
});

test('a brief that fits goes whole; one that does not keeps the stance and the answer', () => {
  const brief = (text: string): DeckBrief => ({ background: stance, notes: '', files: [{ name: '标书.docx', chars: text.length, text }] });
  const small = formatBriefContext(brief(filler(20)), undefined, '售后');
  assert.match(small, /第19段/);
  const large = formatBriefContext(brief(`${filler(800)}\n${needle}`), undefined, '你们的售后服务怎么样');
  assert.ok(large.length < 32_000);
  assert.match(large, new RegExp(stance));
  assert.match(large, /7×24/);
  const cards = formatBriefContext(brief(`${filler(800)}\n${needle}`), 3500);
  assert.ok(cards.length < 3600 && !cards.includes('7×24'), 'without a question, the cards keep the opening of the files');
});
