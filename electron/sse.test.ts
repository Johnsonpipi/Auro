import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SseReader } from './sse';

const bytes = (text: string) => new TextEncoder().encode(text);

test('events come out whole, however the network cut them', () => {
  const whole = bytes('data: {"text":"你好"}\r\n\r\ndata: {"text":"再见"}\n\n');
  for (let cut = 1; cut < whole.length; cut++) {
    const reader = new SseReader();
    const events = [...reader.push(whole.slice(0, cut)), ...reader.push(whole.slice(cut)), ...reader.end()];
    assert.deepEqual(events, ['{"text":"你好"}', '{"text":"再见"}'], `cut at byte ${cut}`);
  }
});

test('a last event without its blank line still counts', () => {
  const reader = new SseReader();
  assert.deepEqual(reader.push(bytes('data: {"a":1}\n')), []);
  assert.deepEqual(reader.end(), ['{"a":1}']);
});

test('lines that are not data are skipped, and data lines join', () => {
  const reader = new SseReader();
  assert.deepEqual(reader.push(bytes(': ping\n\nevent: x\ndata: a\ndata: b\n\n')), ['a\nb']);
  assert.deepEqual(reader.end(), []);
});
