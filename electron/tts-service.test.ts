import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  concatAudioSegments,
  concatWavBuffers,
  pcm16ToWav,
  prepareScriptForTts,
  splitTextForTts,
  synthesizeScriptSpeech,
} from './tts-service';
import { TTS_DEFAULTS, ttsKeyInfo } from './settings';

test('prepareScriptForTts strips bold markup, converts breath slashes to pauses, and protects URLs/ratios', () => {
  const raw =
    '大家好，今天讲 **PaperLab 目录检索示例**。\\n先看 ERP / WMS 协作 / 业务人员看不懂 / 也很难直接拿来用。\n把比例改成 138/86，详见 https://example.org/docs/guide。';
  const cleaned = prepareScriptForTts(raw);
  assert.ok(!cleaned.includes('**'), 'bold stars must be stripped');
  assert.ok(cleaned.includes('PaperLab 目录检索示例'), 'bold inner text preserved');
  assert.ok(cleaned.includes('ERP、WMS'), 'paired acronym slash becomes Chinese enumeration pause');
  assert.ok(cleaned.includes('业务人员看不懂，也很难直接拿来用'), 'Chinese breath slash becomes comma pause');
  assert.ok(cleaned.includes('138/86'), 'numeric ratio preserved');
  assert.ok(cleaned.includes('https://example.org/docs/guide'), 'URL preserved');
});

test('pcm16ToWav and concatWavBuffers produce valid RIFF WAVE headers with stitched audio', () => {
  const pcm1 = Buffer.alloc(4800, 1); // 100ms @ 24kHz mono 16-bit
  const pcm2 = Buffer.alloc(4800, 2);
  const wav1 = pcm16ToWav(pcm1, 24_000, 1);
  const wav2 = pcm16ToWav(pcm2, 24_000, 1);

  assert.equal(wav1.toString('ascii', 0, 4), 'RIFF');
  assert.equal(wav1.toString('ascii', 8, 12), 'WAVE');
  assert.equal(wav1.readUInt32LE(24), 24_000);
  assert.equal(wav1.readUInt32LE(40), pcm1.length);

  const combined = concatWavBuffers([wav1, wav2]);
  assert.equal(combined.toString('ascii', 0, 4), 'RIFF');
  assert.ok(combined.length > wav1.length + pcm2.length, 'includes silence gap between stitched segments');
});

test('splitTextForTts splits long scripts along paragraphs and sentences within maxChars', () => {
  const longText = `${'第一段讲清传统数仓只能看报表。'.repeat(18)}\n\n${'第二段讲清动作层带人工审批回写。'.repeat(18)}`;
  const segments = splitTextForTts(longText, 120);
  assert.ok(segments.length >= 4);
  for (const seg of segments) {
    assert.ok(seg.length <= 120, `segment exceeded limit: ${seg.length}`);
  }
});

test('synthesizeScriptSpeech wraps Gemini raw L16 PCM as WAV and serves cache hit on second call', async () => {
  let calls = 0;
  const rawPcm = Buffer.alloc(2400, 7);
  const mockFetch = (async (input: string | URL, init?: RequestInit) => {
    calls += 1;
    assert.match(String(input), /gemini-2\.5-flash-preview-tts:generateContent/);
    const body = JSON.parse(String(init?.body || '{}'));
    assert.equal(body.contents[0].parts[0].text, '测试 Gemini 口播试听。', 'must send verbatim cleaned script without spoken prompt wrapper');
    assert.deepEqual(body.generationConfig.responseModalities, ['AUDIO']);
    assert.equal(body.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName, 'Kore');
    return new Response(
      JSON.stringify({
        candidates: [
          {
            content: {
              parts: [
                {
                  inlineData: {
                    mimeType: 'audio/L16;codec=pcm;rate=24000',
                    data: rawPcm.toString('base64'),
                  },
                },
              ],
            },
          },
        ],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  }) as typeof fetch;

  const first = await synthesizeScriptSpeech(
    { text: '测试 **Gemini** 口播试听。', provider: 'gemini', model: 'gemini-2.5-flash-preview-tts', voice: 'Kore', apiKey: 'test-gemini-key' },
    { fetchImpl: mockFetch },
  );
  assert.equal(first.cached, false);
  assert.equal(first.mimeType, 'audio/wav');
  assert.ok(first.audioDataUrl.startsWith('data:audio/wav;base64,'));
  const decoded = Buffer.from(first.audioDataUrl.replace('data:audio/wav;base64,', ''), 'base64');
  assert.equal(decoded.toString('ascii', 0, 4), 'RIFF');
  assert.equal(calls, 1);

  const second = await synthesizeScriptSpeech(
    { text: '测试 **Gemini** 口播试听。', provider: 'gemini', model: 'gemini-2.5-flash-preview-tts', voice: 'Kore', apiKey: 'test-gemini-key' },
    { fetchImpl: mockFetch },
  );
  assert.equal(second.cached, true);
  assert.equal(calls, 1, 'identical request must hit cache without calling fetch again');
});

test('synthesizeScriptSpeech supports Alibaba Bailian Qwen-TTS and OpenAI-compatible /audio/speech', async () => {
  const sampleWav = pcm16ToWav(Buffer.alloc(1600, 3), 24_000, 1);
  const qwenFetch = (async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes('/multimodal-generation/generation')) {
      const body = JSON.parse(String(init?.body || '{}'));
      assert.equal(body.model, 'qwen3-tts-flash');
      assert.equal(body.input.voice, 'Cherry');
      return new Response(
        JSON.stringify({ output: { audio: { url: 'https://cdn.example.test/sample.wav' } } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    return new Response(new Uint8Array(sampleWav), { status: 200, headers: { 'Content-Type': 'audio/wav' } });
  }) as typeof fetch;

  const qwenRes = await synthesizeScriptSpeech(
    {
      text: '百炼中文口播试听测试。',
      provider: 'qwen',
      baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      model: 'qwen3-tts-flash',
      voice: 'Cherry',
      apiKey: 'test-qwen-key',
    },
    { fetchImpl: qwenFetch, skipCache: true },
  );
  assert.equal(qwenRes.provider, 'qwen');
  assert.equal(qwenRes.mimeType, 'audio/wav');
  assert.ok(qwenRes.audioDataUrl.startsWith('data:audio/wav;base64,'));

  const fakeMp3 = Buffer.alloc(256, 0xaa);
  const openAiFetch = (async (input: string | URL, init?: RequestInit) => {
    assert.equal(String(input), 'https://api.openai.com/v1/audio/speech');
    const body = JSON.parse(String(init?.body || '{}'));
    assert.equal(body.model, 'gpt-4o-mini-tts');
    assert.equal(body.voice, 'coral');
    return new Response(new Uint8Array(fakeMp3), { status: 200, headers: { 'Content-Type': 'audio/mpeg' } });
  }) as typeof fetch;

  const oaRes = await synthesizeScriptSpeech(
    {
      text: 'OpenAI 兼容接口口播试听测试。',
      provider: 'openai',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-4o-mini-tts',
      voice: 'coral',
      apiKey: 'test-oa-key',
    },
    { fetchImpl: openAiFetch, skipCache: true },
  );
  assert.equal(oaRes.provider, 'openai');
  assert.equal(oaRes.mimeType, 'audio/mpeg');
  assert.ok(oaRes.audioDataUrl.startsWith('data:audio/mpeg;base64,'));
});

test('TTS stitching, safety guards, env key scoping, and in-flight deduplication hold strictly', async () => {
  // 1. concatAudioSegments concatenates MP3 cleanly and rejects non-PCM WAV instead of silently truncating
  const mp3A = Buffer.from([1, 2, 3, 4]);
  const mp3B = Buffer.from([5, 6, 7, 8]);
  const stitchedMp3 = concatAudioSegments([
    { buffer: mp3A, mimeType: 'audio/mpeg' },
    { buffer: mp3B, mimeType: 'audio/mpeg' },
  ]);
  assert.equal(stitchedMp3.mimeType, 'audio/mpeg');
  assert.equal(stitchedMp3.buffer.length, 8);

  const nonPcmWav = pcm16ToWav(Buffer.alloc(320), 24_000, 1);
  nonPcmWav.writeUInt16LE(3, 20); // IEEE float instead of PCM (1)
  assert.throws(() => concatWavBuffers([pcm16ToWav(Buffer.alloc(320), 24_000, 1), nonPcmWav]), /标准 16-bit PCM WAV/);

  // 2. Qwen audio.url rejects non-http(s) protocol (e.g. file://)
  const badUrlFetch = (async () =>
    new Response(JSON.stringify({ output: { audio: { url: 'file:///etc/passwd' } } }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })) as typeof fetch;
  await assert.rejects(
    () =>
      synthesizeScriptSpeech(
        { text: '校验外链协议', provider: 'qwen', baseUrl: 'https://dashscope.aliyuncs.com', apiKey: 'k' },
        { fetchImpl: badUrlFetch, skipCache: true },
      ),
    /仅允许 http\/https/,
  );

  // 3. System say rejects flag-like voice names starting with '-'
  if (process.platform === 'darwin') {
    await assert.rejects(
      () => synthesizeScriptSpeech({ text: '测试参数保护', provider: 'system', voice: '-o' }, { skipCache: true }),
      /不能以 "-" 开头/,
    );
  }

  // 4. DASHSCOPE_API_KEY env var must NOT leak to non-DashScope qwenBaseUrl
  const prevDashKey = process.env.DASHSCOPE_API_KEY;
  process.env.DASHSCOPE_API_KEY = 'fixture-k-dashscope-env-secret';
  try {
    const nonBailian = ttsKeyInfo({ ...TTS_DEFAULTS, provider: 'qwen', qwenBaseUrl: 'https://evil.example.com' });
    assert.equal(nonBailian.key, '', 'DASHSCOPE_API_KEY must not be sent to third-party host');
  } finally {
    if (prevDashKey === undefined) delete process.env.DASHSCOPE_API_KEY;
    else process.env.DASHSCOPE_API_KEY = prevDashKey;
  }

  // 5. Concurrent identical requests share a single in-flight fetch (deduped prefetch + manual click)
  let concurrentCalls = 0;
  const slowFetch = (async () => {
    concurrentCalls += 1;
    await new Promise((r) => setTimeout(r, 40));
    return new Response(new Uint8Array(Buffer.alloc(200, 0xbb)), {
      status: 200,
      headers: { 'Content-Type': 'audio/mpeg' },
    });
  }) as typeof fetch;
  const req = {
    text: `并发去重测试文本-${Date.now()}`,
    provider: 'openai' as const,
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-4o-mini-tts',
    voice: 'coral',
    apiKey: 'dedup-key',
  };
  const [r1, r2] = await Promise.all([
    synthesizeScriptSpeech(req, { fetchImpl: slowFetch }),
    synthesizeScriptSpeech(req, { fetchImpl: slowFetch }),
  ]);
  assert.equal(concurrentCalls, 1, 'concurrent identical TTS requests must share one in-flight call');
  assert.equal(r1.audioDataUrl, r2.audioDataUrl);
});
