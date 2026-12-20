import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import test from 'node:test';
import { buildClaudeEnv } from './claude-cli';
import { buildCodexResumeArgs } from './codex-cli';
import { hasOverlappingDisplayBounds, resolveMirrorFuseState } from './displays';
import { deinterleaveStereoWavFile, inspectWavFile, mixRawPcmFilesToWav, readPcmSliceRange } from './meeting-audio';
import { SHORTCUT_DEFAULTS } from './shortcuts';
import { formatCardsAsSpeakerNotes } from './studio-pptx-export';

test('v0.1.1: formatCardsAsSpeakerNotes preserves URLs, paths, CI/CD, ratios and exports guidance.flow', () => {
  const notes = formatCardsAsSpeakerNotes({
    guidance: {
      headline: '核心架构升级',
      flow: ['先看痛点', '再讲架构', '最后给量化收益'],
      keyFacts: ['7/24 稳定运行', 'CI/CD 提速 3 倍'],
      transition: '下面看落地节奏',
    },
    verbatim: {
      script: '我们通过 **CI/CD** 和 TCP/IP 专线实现 7/24 部署 / 详情见 https://auro.ai/docs/v1 和 /项目资料/架构.pdf，先看痛点 / 再看方案。',
      forSec: 25,
    },
  });

  assert.match(notes, /CI\/CD/);
  assert.match(notes, /TCP\/IP/);
  assert.match(notes, /7\/24/);
  assert.match(notes, /https:\/\/auro\.ai\/docs\/v1/);
  assert.match(notes, /\/项目资料\/架构\.pdf/);
  assert.match(notes, /先看痛点，再看方案/);
  assert.match(notes, /【讲演脉络】先看痛点 → 再讲架构 → 最后给量化收益/);
});

test('v0.1.1: buildCodexResumeArgs forwards -i image paths before --json and threadId', () => {
  const args = buildCodexResumeArgs(
    'thr-123',
    'mcp_servers.studio={url="http://127.0.0.1:9/mcp"}',
    'gpt-5.4',
    'medium',
    ['/tmp/a.png', '/tmp/b.jpg'],
  );
  const imgIdx1 = args.indexOf('-i');
  const jsonIdx = args.indexOf('--json');
  assert.ok(imgIdx1 > 0 && imgIdx1 < jsonIdx, 'image flags should appear before --json');
  assert.equal(args[imgIdx1 + 1], '/tmp/a.png');
  assert.equal(args[imgIdx1 + 2], '-i');
  assert.equal(args[imgIdx1 + 3], '/tmp/b.jpg');
  assert.equal(args[jsonIdx + 1], 'thr-123');
});

test('v0.1.1: buildClaudeEnv sets default MCP_TOOL_TIMEOUT=600000 without overriding custom value', () => {
  const prev = process.env.MCP_TOOL_TIMEOUT;
  try {
    delete process.env.MCP_TOOL_TIMEOUT;
    const envDefault = buildClaudeEnv('/opt/homebrew/bin/claude');
    assert.equal(envDefault.MCP_TOOL_TIMEOUT, '600000');

    process.env.MCP_TOOL_TIMEOUT = '900000';
    const envCustom = buildClaudeEnv('/opt/homebrew/bin/claude');
    assert.equal(envCustom.MCP_TOOL_TIMEOUT, '900000');
  } finally {
    if (prev === undefined) delete process.env.MCP_TOOL_TIMEOUT;
    else process.env.MCP_TOOL_TIMEOUT = prev;
  }
});

test('v0.1.1: stereo online meeting archive preserves L=mic and R=remote losslessly across deinterleave', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'auro-stereo-test-'));
  try {
    const micPath = path.join(dir, 'recording.mic.pcm');
    const remotePath = path.join(dir, 'recording.remote.pcm');
    const stereoWavPath = path.join(dir, 'stereo.wav');
    const leftWavPath = path.join(dir, 'left.wav');
    const rightWavPath = path.join(dir, 'right.wav');

    const micSamples = new Int16Array([1000, 2000, 3000, 4000, -1000, -2000, -3000, -4000]);
    const remoteSamples = new Int16Array([500, -500, 1500, -1500, 2500, -2500, 3500, -3500]);
    await writeFile(micPath, Buffer.from(micSamples.buffer));
    await writeFile(remotePath, Buffer.from(remoteSamples.buffer));

    const wav = await mixRawPcmFilesToWav({
      micPath,
      remotePath,
      outWavPath: stereoWavPath,
      sampleRate: 16000,
      stereo: true,
    });
    assert.ok(wav);
    assert.equal(wav.channels, 2);
    assert.equal(wav.totalSamples, 8);

    const inspected = await inspectWavFile(stereoWavPath);
    assert.equal(inspected.channels, 2);
    assert.equal(inspected.totalSamples, 8);

    const { left, right } = await deinterleaveStereoWavFile(inspected, leftWavPath, rightWavPath);
    assert.equal(left.channels, 1);
    assert.equal(right.channels, 1);
    assert.equal(left.totalSamples, 8);
    assert.equal(right.totalSamples, 8);

    const leftBuf = await readPcmSliceRange(left, 0, 8);
    const rightBuf = await readPcmSliceRange(right, 0, 8);
    assert.deepEqual([...new Int16Array(leftBuf.buffer, leftBuf.byteOffset, 8)], [...micSamples]);
    assert.deepEqual([...new Int16Array(rightBuf.buffer, rightBuf.byteOffset, 8)], [...remoteSamples]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('v0.1.1: mirror fuse fails closed on unknown probe when display bounds overlap', () => {
  assert.equal(resolveMirrorFuseState(true, false, 'unknown', true), true);
  assert.equal(resolveMirrorFuseState(true, false, 'unknown', false), false);
  assert.equal(resolveMirrorFuseState(true, true, 'extended', true), false);

  const overlapping = [
    { bounds: { x: 0, y: 0, width: 1920, height: 1080 } },
    { bounds: { x: 0, y: 0, width: 1920, height: 1080 } },
  ] as unknown as Electron.Display[];
  const extended = [
    { bounds: { x: 0, y: 0, width: 1512, height: 982 } },
    { bounds: { x: 1512, y: 0, width: 1920, height: 1080 } },
  ] as unknown as Electron.Display[];
  assert.equal(hasOverlappingDisplayBounds(overlapping), true);
  assert.equal(hasOverlappingDisplayBounds(extended), false);
});

test('v0.1.1: global shortcuts include hud.scrollUp and hud.scrollDown defaults', () => {
  assert.equal(SHORTCUT_DEFAULTS['hud.scrollUp'], 'Alt+Command+Up');
  assert.equal(SHORTCUT_DEFAULTS['hud.scrollDown'], 'Alt+Command+Down');
});
