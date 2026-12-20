import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isEcho, sameWords } from './echo';

const mic = (text: string, startedAt = 0, endedAt = 3000) => ({ channel: 'mic' as const, startedAt, endedAt, text });
const remote = (text: string, startedAt = 40, endedAt = 3040) => ({ channel: 'remote' as const, startedAt, endedAt, text });

test('the same sentence on both channels is one sentence', () => {
  assert.equal(isEcho(mic('今天感觉怎么样。'), remote('今天感觉怎么样？')), true, 'punctuation differs');
  assert.equal(isEcho(mic('可以吗？可以吗？可以吗？'), remote('可以吗可以吗可以吗？')), true);
  assert.equal(isEcho(mic('数据安全怎么保证，模型会不会把笔迹传到校外'), remote('数据安全怎么保证？模型会不会把笔记传到校外？')), true, 'a homophone off');
  assert.equal(isEcho(mic('数据安全怎么保证，模型会不会传到校外', 0, 6000), remote('数据安全怎么保证', 40, 3000)), true, 'cut at another pause');
});

test('what is not an echo stays', () => {
  assert.equal(isEcho(mic('这个问题很关键'), remote('预算大概是多少')), false, 'two people at once');
  assert.equal(isEcho(mic('数据安全怎么保证', 4000, 7000), remote('数据安全怎么保证', 0, 3000)), false, 'the speaker repeating the question');
  assert.equal(isEcho(mic('好的'), mic('好的')), false, 'one channel, said twice');
  assert.equal(sameWords('嗯', '嗯嗯好的'), false);
  assert.equal(sameWords('', '好的'), false);
});
