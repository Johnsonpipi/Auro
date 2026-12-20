import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  extractCompletedArrayObjects,
  isLikelyTruncatedJsonError,
  isLocalEndpoint,
  parseModelJson,
  schemaPrompt,
  stripThinking,
} from './llm-json';

test('schemaPrompt keeps propertyOrdering and field descriptions', () => {
  const prompt = schemaPrompt({
    type: 'OBJECT',
    properties: {
      note: { type: 'STRING', description: '兜底提醒' },
      question: { type: 'STRING', description: '最新问题' },
      answer: { type: 'ARRAY', items: { type: 'STRING' }, description: '最多 3 条' },
    },
    propertyOrdering: ['question', 'answer', 'note'],
  });
  const qPos = prompt.indexOf('"question"');
  const aPos = prompt.indexOf('"answer"');
  const nPos = prompt.indexOf('"note"');
  assert.ok(qPos > 0 && qPos < aPos && aPos < nPos, 'follows propertyOrdering');
  assert.ok(prompt.includes('最新问题'));
  assert.ok(prompt.includes('string[]'));
});

test('stripThinking hides unfinished <think> while streaming and removes finished ones', () => {
  assert.deepEqual(stripThinking('<think>先想一下'), { text: '', hadThought: true });
  assert.deepEqual(stripThinking('<think>想完了</think>\n{"question":"你好"}'), {
    text: '{"question":"你好"}',
    hadThought: true,
  });
  assert.deepEqual(stripThinking('{"question":"直接答"}'), {
    text: '{"question":"直接答"}',
    hadThought: false,
  });
});

test('parseModelJson handles plain JSON, markdown fences, and <think> prefixes', () => {
  assert.deepEqual(parseModelJson('{"a":1}'), { a: 1 });
  assert.deepEqual(parseModelJson('```json\n{"a":2}\n```'), { a: 2 });
  assert.deepEqual(parseModelJson('<think>reasoning</think>\n好的，结果如下：\n```json\n{"a":3}\n```'), { a: 3 });
});

test('isLocalEndpoint recognises localhost and loopback addresses', () => {
  assert.equal(isLocalEndpoint('http://127.0.0.1:11434/v1'), true);
  assert.equal(isLocalEndpoint('http://localhost:8000/v1'), true);
  assert.equal(isLocalEndpoint('https://api.deepseek.com/v1'), false);
});

test('extractCompletedArrayObjects salvages completed slide items and narrativeArc from truncated/streaming JSON', () => {
  const truncated = `<think>先理一遍全篇脉络</think>
\`\`\`json
{
  "narrativeArc": "从痛点切入，以双模块破局，最后落到实测成效",
  "slides": [
    {
      "slideNumber": 1,
      "guidance": {
        "headline": "破题：\\"双模块\\"是什么",
        "flow": ["背景", "定位 {AtlasX + OrbitX}"],
        "keyFacts": ["99.9%"],
        "transition": "下面看底层架构"
      },
      "script": "各位老师好，今天汇报主题包含 {核心架构} 和 \\"双模块\\"。"
    },
    {
      "slideNumber": 2,
      "guidance": {
        "headline": "三层架构全景",
        "flow": ["数据层", "目录层"],
        "keyFacts": [],
        "transition": "再看案例"
      },
      "script": "顺着刚才的定位，第二页看三层架构。"
    },
    {
      "slideNumber": 3,
      "guidance": {
        "headline": "截断在这一半`;

  const res = extractCompletedArrayObjects<{ slideNumber: number; script: string }>(truncated, 'slides');
  assert.equal(res.narrativeArc, '从痛点切入，以双模块破局，最后落到实测成效');
  assert.equal(res.items.length, 2);
  assert.equal(res.items[0].slideNumber, 1);
  assert.ok(res.items[0].script.includes('"双模块"'));
  assert.equal(res.items[1].slideNumber, 2);

  // parseModelJson attaches partialText and isLikelyTruncatedJsonError recognises it
  let caught: unknown = null;
  try {
    parseModelJson(truncated);
  } catch (err) {
    caught = err;
  }
  assert.ok(caught);
  assert.equal(isLikelyTruncatedJsonError(caught), true);
  assert.equal(typeof (caught as { partialText?: unknown }).partialText, 'string');
});
