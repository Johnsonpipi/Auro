import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, test } from 'node:test';
import { IdleActivityWatchdog, LineStreamBuffer } from './cli-runtime';
import { StreamThinkSplitter } from './llm-agent';
import { createStreamChunkReader } from './llm-json';
import { SseReader } from './sse';
import { TURN_EMIT_THROTTLE_MS, TurnRecorder } from './studio-agent';
import type { StudioChatMessage, WikiChatMessage, WikiChatTurnPayload } from './types';
import {
  runWikiChatTurn,
  WIKI_STREAM_EMIT_THROTTLE_MS,
  type WikiChatTurnRunner,
} from './wiki-chat-agent';
import { WikiService } from './wiki-service';
import { buildWikiRecallBundle, loadWiki } from './wiki-store';

let tmpRoot = '';

before(async () => {
  tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'auro-stream-runtime-test-'));
  process.env.WIKI_TEST_ROOT = tmpRoot;
});

after(async () => {
  delete process.env.WIKI_TEST_ROOT;
  if (tmpRoot) await rm(tmpRoot, { recursive: true, force: true });
});

test('runWikiChatTurn coalesces high-frequency text/thinking deltas while flushing immediately on structural transitions and trailing window', async () => {
  const svc = new WikiService();
  const wiki = await svc.create({ name: '流式性能验证项目' });
  await svc.updatePage(wiki.id, 'product-and-tech', '# 产品架构\n- 低延迟流式推理引擎。');
  const loaded = (await loadWiki(wiki.id))!;
  const bundle = buildWikiRecallBundle(loaded);

  const updates: WikiChatMessage[] = [];
  let round = 0;

  const runner: WikiChatTurnRunner = async (_sys, _msgs, _tools, options) => {
    round += 1;
    if (round === 1) {
      // Burst 150 tiny thinking deltas synchronously -> should coalesce drastically
      for (let i = 0; i < 150; i += 1) {
        options.onThinkingDelta?.(`思考${i} `);
      }
      return {
        text: '',
        thinking: '',
        toolCalls: [{ id: 'tc-1', name: 'read_wiki_page', args: { slug: 'product-and-tech' } }],
      };
    }

    // Burst 200 tiny text deltas synchronously, including an inline citation split across ':' boundary
    for (let i = 0; i < 190; i += 1) {
      options.onTextDelta?.(`片段${i}`);
    }
    options.onTextDelta?.(' 详见 [脉络');
    options.onTextDelta?.(':product-and-tech]。');

    // Wait slightly past throttle window so trailing flush fires mid-stream before completion
    await new Promise((r) => setTimeout(r, WIKI_STREAM_EMIT_THROTTLE_MS + 20));
    return {
      text: '',
      thinking: '',
      toolCalls: [],
    };
  };

  const finalMsg = await runWikiChatTurn({
    wiki: loaded,
    bundle,
    sessionId: loaded.activeChatSessionId!,
    history: [],
    userPrompt: '介绍一下产品架构',
    turnRunner: runner,
    onUpdate: (snap) => updates.push(snap),
  });

  // Total deltas pushed: 150 thinking + 192 text = 342 deltas; coalesced snapshots must be dramatically fewer.
  assert.ok(updates.length >= 6, `expected structural + leading/trailing snapshots, got ${updates.length}`);
  assert.ok(updates.length < 25, `expected coalesced snapshots (<25 for 342 deltas), got ${updates.length}`);

  // Structural transitions must have been observed in-order:
  // 1) Initial empty running snapshot
  assert.equal(updates[0].text, '');
  assert.equal(updates[0].streaming, true);
  // 2) Tool start (running) and tool done were both flushed immediately (never swallowed by throttle)
  const sawToolRunning = updates.some((u) =>
    u.steps?.some((s) => s.kind === 'tool' && s.name === 'read_wiki_page' && s.status === 'running'),
  );
  const sawToolDone = updates.some((u) =>
    u.steps?.some((s) => s.kind === 'tool' && s.name === 'read_wiki_page' && s.status === 'done'),
  );
  assert.equal(sawToolRunning, true, 'tool start must flush immediately');
  assert.equal(sawToolDone, true, 'tool done must flush immediately');

  // Trailing flush must have delivered the full burst text (with inline citation token stripped) before settlement
  const lastLive = updates[updates.length - 1];
  assert.match(lastLive.text, /片段189/);
  assert.doesNotMatch(lastLive.text, /\[脉络:/);
  assert.ok(lastLive.citations?.some((c) => c.kind === 'page' && c.slug === 'product-and-tech'));

  // Final settled message preserves complete content, stripped prose, and validated citation
  assert.equal(finalMsg.streaming, false);
  assert.equal(finalMsg.runStatus, 'done');
  assert.match(finalMsg.text, /片段0.*片段189.*详见。/);
  assert.doesNotMatch(finalMsg.text, /\[脉络:/);
  assert.ok(finalMsg.citations?.some((c) => c.kind === 'page' && c.slug === 'product-and-tech'));

  // No stale timer may emit after turn returns
  const countAtReturn = updates.length;
  await new Promise((r) => setTimeout(r, WIKI_STREAM_EMIT_THROTTLE_MS + 25));
  assert.equal(updates.length, countAtReturn, 'no stale trailing emit after turn completion');
});

test('runWikiChatTurn + WikiService cancel pending coalesce timer immediately on abort and settle atomically with message: null', async () => {
  const turnEvents: WikiChatTurnPayload[] = [];
  let markTimerArmed!: () => void;
  const timerArmed = new Promise<void>((resolve) => {
    markTimerArmed = resolve;
  });
  let releaseAbort!: () => void;
  const abortGate = new Promise<void>((resolve) => {
    releaseAbort = resolve;
  });

  const runner: WikiChatTurnRunner = async (_sys, _msgs, _tools, options) => {
    options.onTextDelta?.('开头');
    // Immediately queue a second burst inside the 24ms throttle window (arms pending timer)
    for (let i = 0; i < 40; i += 1) {
      options.onTextDelta?.(`增量${i}`);
    }
    markTimerArmed();
    await new Promise<void>((_resolve, reject) => {
      options.signal?.addEventListener(
        'abort',
        async () => {
          // Wait past throttle window before rejecting to verify abort cancelled the pending timer immediately
          await abortGate;
          reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
        },
        { once: true },
      );
    });
    return { text: '', thinking: '', toolCalls: [] };
  };

  const svc = new WikiService(undefined, runner);
  const wiki = await svc.create({ name: '中止零幽灵刷新项目' });
  svc.on('chat-turn', (p: WikiChatTurnPayload) => turnEvents.push(p));

  const p = svc.chat({ wikiId: wiki.id, prompt: '流式输出测试' });
  await timerArmed;

  // Initial running snapshot + leading '开头' snapshot emitted; 40 rapid deltas are pending in coalesce timer
  assert.equal(turnEvents.length, 2);
  svc.stopChat(wiki.id);
  const countRightAfterStop = turnEvents.length;
  // Wait longer than the throttle interval while abort is still unwinding
  await new Promise((r) => setTimeout(r, WIKI_STREAM_EMIT_THROTTLE_MS + 25));
  assert.equal(turnEvents.length, countRightAfterStop, 'pending throttle timer must not fire after abort');

  releaseAbort();
  const settled = await p;
  assert.ok(settled);
  const lastEvt = turnEvents[turnEvents.length - 1];
  assert.equal(lastEvt.message, null, 'final wiki-chat-turn event must clear active turn atomically');
  const reply = settled.chatMessages![settled.chatMessages!.length - 1];
  assert.equal(reply.runStatus, 'stopped');
  assert.match(reply.text, /增量39/);
});

test('TurnRecorder coalesces rapid deltas (~24ms), flushes structural events immediately, and returns immutable finalized snapshot', async () => {
  assert.ok(TURN_EMIT_THROTTLE_MS >= 16 && TURN_EMIT_THROTTLE_MS <= 33);
  const updates: Array<StudioChatMessage | null> = [];
  const recorder = new TurnRecorder('builtin', (u) => updates.push(u));

  // First thinking delta flushes immediately; next 120 deltas coalesce
  for (let i = 0; i < 120; i += 1) {
    recorder.appendThinking(`t${i} `);
  }
  const afterThinkingBurst = updates.length;
  assert.equal(afterThinkingBurst, 1, 'thinking burst in one tick should emit only leading snapshot');

  // Structural transition: thinking -> text flushes immediately
  recorder.appendText('第一句');
  assert.equal(updates.length, 2, 'thinking->text transition must flush immediately');
  assert.equal(updates[1]?.steps?.[0].kind === 'thinking' && updates[1].steps[0].done, true);
  assert.equal(updates[1]?.text, '第一句');

  // Rapid text deltas coalesce
  for (let i = 0; i < 150; i += 1) {
    recorder.appendText(`字${i}`);
  }
  assert.equal(updates.length, 2, 'subsequent text deltas within throttle window should coalesce');

  // Wait for trailing flush
  await new Promise((r) => setTimeout(r, TURN_EMIT_THROTTLE_MS + 20));
  assert.equal(updates.length, 3, 'trailing flush must emit accumulated text');
  assert.match(updates[2]?.text ?? '', /字149$/);

  // Structural event: startTool flushes immediately even right after trailing emit
  const toolId = recorder.startTool('check_deck_layout', '检查版面');
  assert.equal(updates.length, 4, 'startTool must flush immediately');
  recorder.updateTool(toolId, { status: 'done', detail: '通过' }, true);
  assert.equal(updates.length, 5, 'immediate tool completion must flush immediately');

  // Queue another pending text delta then finalize immediately -> timer must be cancelled and null emitted
  recorder.appendText('收尾说明');
  recorder.appendText('完整');
  const finalized = recorder.finalize({
    kind: 'deck-ready',
    delivery: { scope: 'incremental', slideIds: ['s-1'], slideNumbers: [1], totalSlides: 3 },
    fallbackText: 'done',
  });
  assert.equal(updates[updates.length - 1], null, 'finalize must emit null to clear active turn');
  assert.equal(finalized.text, '收尾说明完整');
  assert.equal(finalized.streaming, false);
  assert.equal(finalized.runStatus, 'done');

  // Mutating finalized delivery/steps must not affect internal recorder.msg (proves deep clone)
  finalized.delivery?.slideNumbers?.push(99);
  assert.deepEqual(recorder.msg.delivery?.slideNumbers, [1]);

  const countAfterFinalize = updates.length;
  await new Promise((r) => setTimeout(r, TURN_EMIT_THROTTLE_MS + 25));
  assert.equal(updates.length, countAfterFinalize, 'no stale emit after finalize');
});

test('LineStreamBuffer parses multi-line chunks linearly, enforces maxLineBytes, and respects shouldContinue', () => {
  const buf = new LineStreamBuffer(64);
  const lines: string[] = [];

  const bigChunk = Array.from({ length: 500 }, (_, i) => `{"n":${i}}`).join('\n') + '\n{"tail":';
  assert.equal(buf.push(bigChunk, (l) => lines.push(l)), true);
  assert.equal(lines.length, 500);
  assert.equal(lines[0], '{"n":0}');
  assert.equal(lines[499], '{"n":499}');

  assert.equal(buf.push('true}\n{"eof":1}', (l) => lines.push(l)), true);
  assert.equal(lines[500], '{"tail":true}');
  buf.flush((l) => lines.push(l));
  assert.equal(lines[501], '{"eof":1}');

  // shouldContinue stops mid-chunk cleanly
  const stopped: string[] = [];
  let keepGoing = true;
  buf.push(
    'a\nb\nc\n',
    (l) => {
      stopped.push(l);
      if (l === 'a') keepGoing = false;
    },
    () => keepGoing,
  );
  assert.deepEqual(stopped, ['a']);

  // Oversized unterminated line returns false
  assert.equal(buf.push('x'.repeat(100), () => {}), false);
});

test('IdleActivityWatchdog stays alive across touch() pulses and fires promptly once truly idle', async () => {
  let fired = 0;
  const watchdog = new IdleActivityWatchdog(50, () => {
    fired += 1;
  });

  // Touch every 20ms for 80ms (> 50ms initial window) — must NOT fire
  for (let i = 0; i < 4; i += 1) {
    await new Promise((r) => setTimeout(r, 20));
    watchdog.touch();
  }
  assert.equal(fired, 0, 'watchdog must not time out while active');

  // Now go silent for > 70ms — must fire exactly once
  await new Promise((r) => setTimeout(r, 85));
  assert.equal(fired, 1, 'watchdog must fire once idle timeout elapses');
  watchdog.cancel();
});

test('SseReader fast-path + createStreamChunkReader handle rapid chunks, idle timeout, and instant abort', async () => {
  // SseReader: chunk without newlines followed by CRLF split across boundary
  const sse = new SseReader();
  const enc = new TextEncoder();
  assert.deepEqual(sse.push(enc.encode('data: {"part":1')), []);
  assert.deepEqual(sse.push(enc.encode(',"ok":true}\r')), []);
  assert.deepEqual(sse.push(enc.encode('\n\r\n')), ['{"part":1,"ok":true}']);
  assert.deepEqual(sse.end(), []);

  // createStreamChunkReader: rapid chunks succeed with single timer
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (let i = 0; i < 200; i += 1) {
        controller.enqueue(enc.encode(`data: ${i}\n\n`));
      }
      controller.close();
    },
  });
  const rawReader = stream.getReader();
  const chunkReader = createStreamChunkReader(rawReader, 200);
  let count = 0;
  try {
    for (let res = await chunkReader.read(); !res.done; res = await chunkReader.read()) {
      count += 1;
    }
  } finally {
    chunkReader.close();
  }
  assert.equal(count, 200);

  // createStreamChunkReader: instant abort on stalled stream
  const ctrl = new AbortController();
  const stalled = new ReadableStream<Uint8Array>({
    start() {
      // never enqueues
    },
  });
  const stalledReader = stalled.getReader();
  const abortable = createStreamChunkReader(stalledReader, 5_000, ctrl.signal);
  setTimeout(() => ctrl.abort(), 15);
  await assert.rejects(
    async () => {
      try {
        await abortable.read();
      } finally {
        abortable.close();
      }
    },
    (err: unknown) => err instanceof Error && err.name === 'AbortError',
  );
});

test('StreamThinkSplitter fast-path handles plain chunks, mixed-case tags, and byte-by-byte boundaries', () => {
  const splitter = new StreamThinkSplitter();
  let thought = '';
  let text = '';
  for (const ch of ['  <TH', 'INK>先思考', '一下</th', 'ink>\r\n正文第一段', '无尖括号快速路径', ' 含 <b>标签</b> 文本']) {
    const out = splitter.push(ch);
    thought += out.thinkingDelta;
    text += out.textDelta;
  }
  const tail = splitter.flush();
  thought += tail.thinkingDelta;
  text += tail.textDelta;
  assert.equal(thought, '先思考一下');
  assert.equal(text, '正文第一段无尖括号快速路径 含 <b>标签</b> 文本');
});
