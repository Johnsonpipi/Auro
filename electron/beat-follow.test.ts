import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BeatTracker, spokenKey } from './beat-follow';

const SCRIPT = `今天我想先讲为什么要做这件事，学校的数据不能离开校内网络。
所以我们把模型部署在校内服务器上，**三千**台终端都能访问。
接下来看效果，课堂笔记的书写时间平均缩短了一半。
最后说下一步的计划，我们准备再扩展到教研室。`;

test('numbers and punctuation are left out of the comparison', () => {
  assert.equal(spokenKey('**三千**台，3000 台/终端'), '台台终端');
});

test('heard words move the line on, in order', () => {
  const t = new BeatTracker(SCRIPT);
  assert.equal(t.beat(), 0);
  assert.equal(t.heard('今天我想先讲为什么要做这件事'), true);
  assert.equal(t.beat(), 0);
  assert.equal(t.heard('所以我们把模型部署在校内服务器上'), true);
  assert.equal(t.beat(), 1);
  assert.equal(t.heard('接下来看效果 课堂笔记的书写时间'), true);
  assert.equal(t.beat(), 2);
});

test('recognition slips still match, and numbers written either way', () => {
  const t = new BeatTracker(SCRIPT);
  t.heard('今天我想先讲为什么要做这件事，学校的数据不能离开校内网络');
  assert.equal(t.heard('所以我们把魔性部署在校内服务器上，3000台终端都能访问'), true);
  assert.equal(t.beat(), 2);
});

test('words not in the script change nothing', () => {
  const t = new BeatTracker(SCRIPT);
  t.heard('所以我们把模型部署在校内服务器上');
  assert.equal(t.heard('大家能听到我说话吗，后面的同学举个手'), false);
  assert.equal(t.heard('嗯对'), false);
  assert.equal(t.beat(), 1);
});

test('going back to repeat a line does not move it back', () => {
  const t = new BeatTracker(SCRIPT);
  t.heard('接下来看效果，课堂笔记的书写时间平均缩短了一半');
  assert.equal(t.heard('今天我想先讲为什么要做这件事'), false);
  assert.equal(t.beat(), 3);
});

test('a jump ahead has to be a clear match', () => {
  const t = new BeatTracker(SCRIPT);
  assert.equal(t.heard('最后说下一步的计划，我们准备再扩展到教研室'), true);
  assert.equal(t.beat(), 3);
});

test('the voice carries the line on, but only one past what was heard', () => {
  const t = new BeatTracker(SCRIPT);
  const rate = 4 / 1000; // 240 characters a minute
  assert.equal(t.beat(1000, rate), 0);
  assert.equal(t.beat(9000, rate), 1);
  assert.equal(t.beat(600_000, rate), 1, 'off script it stops and waits');
  t.heard('所以我们把模型部署在校内服务器上，三千台终端都能访问');
  assert.equal(t.beat(600_000, rate), 2);
});

test('a slide without a script has no line', () => {
  assert.equal(new BeatTracker('').beat(), null);
  assert.equal(new BeatTracker('').heard('今天我想先讲'), false);
});
