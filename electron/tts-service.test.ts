import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setUiLocale } from './i18n';
import {
  clearGeminiVoicesCache,
  clearTtsMemoryCache,
  concatAudioSegments,
  concatWavBuffers,
  detectGeminiTtsLanguage,
  isGeminiCustomVoiceId,
  isGeminiInteractionsTtsModel,
  listTtsVoicesAsync,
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

test('Gemini 3.8 TTS uses Interactions API with cmn-CN lock, baseline style, native WAV passthrough, and custom voice_... handling', async () => {
  assert.equal(isGeminiInteractionsTtsModel('gemini-3.8-flash-tts'), true);
  assert.equal(isGeminiInteractionsTtsModel('gemini-3.8-flash-lite-tts'), true);
  assert.equal(isGeminiInteractionsTtsModel('gemini-2.5-flash-preview-tts'), false);
  assert.equal(isGeminiInteractionsTtsModel('gemini-3.1-flash-tts-preview'), false);

  assert.equal(detectGeminiTtsLanguage('PaperLab 之所以跑得稳，是因为它拆分了三个平面。'), 'cmn-CN');
  assert.equal(detectGeminiTtsLanguage('Welcome to our Q4 architecture walkthrough.'), undefined);
  assert.equal(
    detectGeminiTtsLanguage('Welcome everyone to our annual engineering summit in 上海, where we will review Q4 metrics.'),
    undefined,
    'English talk with occasional Chinese place name must NOT lock cmn-CN',
  );
  assert.equal(detectGeminiTtsLanguage('Go to 上海'), undefined, '50/50 short mixed phrase stays auto-detect');
  assert.equal(detectGeminiTtsLanguage('これは業務本体の紹介です。'), undefined);
  assert.equal(detectGeminiTtsLanguage('안녕하세요 업무 본체입니다.'), undefined);
  assert.equal(isGeminiCustomVoiceId('voice_abc123'), true);
  assert.equal(isGeminiCustomVoiceId('voicekey_xyz'), true);
  assert.equal(isGeminiCustomVoiceId('Orus'), false);

  // 1. Prebuilt voice on gemini-3.8-flash-tts: sends Interactions payload, locks cmn-CN, keeps WAV intact without double-wrapping
  const nativeWav = pcm16ToWav(Buffer.alloc(2400, 5), 24_000, 1);
  let calls = 0;
  const mock38Fetch = (async (input: string | URL, init?: RequestInit) => {
    calls += 1;
    assert.match(String(input), /\/v1beta\/interactions$/);
    const headers = init?.headers as Record<string, string>;
    assert.equal(headers['x-goog-api-key'], 'test-38-key');
    assert.equal(headers['Api-Revision'], '2026-05-20');
    const body = JSON.parse(String(init?.body || '{}'));
    assert.equal(body.model, 'gemini-3.8-flash-tts');
    assert.equal(body.store, false);
    assert.deepEqual(body.response_format, { type: 'audio' });
    assert.deepEqual(body.generation_config.speech_config, [{ voice: 'Orus', language: 'cmn-CN' }]);
    assert.equal(body.input[0].type, 'user_input');
    assert.equal(body.input[0].content[0].text, 'PaperLab 之所以跑得稳，是因为三个平面解耦。');
    assert.equal(body.input[0].content[0].annotations[0].type, 'speech_metadata');
    assert.equal(typeof body.input[0].content[0].annotations[0].style, 'string');
    return new Response(
      JSON.stringify({
        steps: [
          {
            type: 'model_output',
            content: [{ type: 'audio', mime_type: 'audio/wav', data: nativeWav.toString('base64') }],
          },
        ],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  }) as typeof fetch;

  const first = await synthesizeScriptSpeech(
    {
      text: 'PaperLab 之所以跑得稳，是因为三个平面解耦。',
      provider: 'gemini',
      model: 'gemini-3.8-flash-tts',
      voice: 'Orus',
      apiKey: 'test-38-key',
    },
    { fetchImpl: mock38Fetch },
  );
  assert.equal(first.cached, false);
  assert.equal(first.mimeType, 'audio/wav');
  const decoded = Buffer.from(first.audioDataUrl.replace('data:audio/wav;base64,', ''), 'base64');
  assert.equal(decoded.length, nativeWav.length, 'must pass through native RIFF WAV directly without double-wrapping');
  assert.equal(calls, 1);

  const second = await synthesizeScriptSpeech(
    {
      text: 'PaperLab 之所以跑得稳，是因为三个平面解耦。',
      provider: 'gemini',
      model: 'gemini-3.8-flash-tts',
      voice: 'Orus',
      apiKey: 'test-38-key',
    },
    { fetchImpl: mock38Fetch },
  );
  assert.equal(second.cached, true);
  assert.equal(calls, 1);

  // 2. Custom Voice Design ID (voice_...) omits style annotation and retries cleanly if language tag gets 400
  let customAttempt = 0;
  const customFetch = (async (_input: string | URL, init?: RequestInit) => {
    customAttempt += 1;
    const body = JSON.parse(String(init?.body || '{}'));
    assert.equal(body.input[0].content[0].annotations, undefined, 'custom voice_... must omit style annotation');
    assert.equal(body.generation_config.speech_config[0].voice, 'voice_cn_host_01');
    if (customAttempt === 1) {
      assert.equal(body.generation_config.speech_config[0].language, 'cmn-CN');
      return new Response(JSON.stringify({ error: { message: 'Unsupported language cmn-CN in speech_config' } }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    assert.equal(body.generation_config.speech_config[0].language, undefined, 'retry drops language after 400');
    return new Response(
      JSON.stringify({
        steps: [
          {
            type: 'model_output',
            content: [{ type: 'audio', mime_type: 'audio/l16', sample_rate: 24000, data: Buffer.alloc(1600, 2).toString('base64') }],
          },
        ],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  }) as typeof fetch;

  const customRes = await synthesizeScriptSpeech(
    {
      text: '测试自定义音色与语言降级重试。',
      provider: 'gemini',
      model: 'gemini-3.8-flash-lite-tts',
      voice: 'voice_cn_host_01',
      apiKey: 'test-38-key',
    },
    { fetchImpl: customFetch, skipCache: true },
  );
  assert.equal(customAttempt, 2);
  assert.equal(customRes.mimeType, 'audio/wav');
  const customBuf = Buffer.from(customRes.audioDataUrl.replace('data:audio/wav;base64,', ''), 'base64');
  assert.equal(customBuf.toString('ascii', 0, 4), 'RIFF');

  // 3. Legacy 2.5 model explicitly rejects incompatible voice_... custom voice IDs
  await assert.rejects(
    () =>
      synthesizeScriptSpeech(
        {
          text: '旧模型不支持自定义音色。',
          provider: 'gemini',
          model: 'gemini-2.5-flash-preview-tts',
          voice: 'voice_cn_host_01',
          apiKey: 'test-25-key',
        },
        { fetchImpl: mock38Fetch, skipCache: true },
      ),
    /不支持自定义音色/,
  );
});

test('voice choices reflect the current language and reuse the original custom voice metadata', async () => {
  clearGeminiVoicesCache();
  const calls: string[] = [];
  const fetchImpl = (async (input: URL | string) => {
    const url = String(input);
    calls.push(url);
    const custom = url.includes('type=prompted');
    const id = custom ? 'voice_demo' : url.includes('language_code=en-US') ? 'en_demo' : 'zh_demo';
    return Response.json({ voices: [{ id, display_name: custom ? 'My speaker' : 'Demo', gender: 'female' }] });
  }) as typeof fetch;
  const remote = () => listTtsVoicesAsync('gemini', {
    apiKey: 'localized-voices-key', model: 'gemini-3.8-flash-tts', fetchImpl,
  });
  try {
    const zh = await remote();
    assert.match(zh[0].label, /自定义女声/);
    setUiLocale('en');
    const en = await remote();
    assert.equal(en[0].label, 'My speaker (Custom · female)');
    assert.equal(en[1].id, 'en_demo');
    assert.equal(en[1].label, 'Demo (English · female)');
    assert.ok(!en.some(v => v.id === 'zh_demo'));
    assert.equal(calls.length, 3);
    for (const platform of ['win32', 'darwin'] as const) {
      const voices = await listTtsVoicesAsync('system', { platform });
      assert.equal(voices[0].id, '');
      assert.match(voices[1].label, /English/);
      assert.ok(voices.some(v => v.label.includes('Mandarin')));
      assert.doesNotMatch(JSON.stringify(voices), /[\p{Script=Han}（）]/u);
    }
    setUiLocale('zh-CN');
    assert.equal((await remote())[0].label, zh[0].label);
    assert.equal(calls.length, 3);
  } finally {
    clearGeminiVoicesCache();
    setUiLocale('zh-CN');
  }
});

test('listTtsVoicesAsync supports pagination, isolates partial-failure cache, and filters out custom/extended voices on legacy Gemini models', async () => {
  clearGeminiVoicesCache();
  let calls = 0;
  const mockVoicesFetch = (async (input: string | URL) => {
    calls += 1;
    const url = String(input);
    if (url.includes('type=prompted')) {
      return new Response(
        JSON.stringify({
          voices: [
            {
              id: 'voice_my_presenter',
              display_name: '我的汇报男声',
              type: 'prompted',
              language_code: 'cmn-CN',
              gender: 'male',
              persona: 'Calm Presenter',
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (!url.includes('page_token=')) {
      return new Response(
        JSON.stringify({
          voices: [
            {
              id: 'zh_male_anchor',
              display_name: 'Chen',
              type: 'prebuilt',
              language_code: 'cmn-CN',
              accent: 'Mandarin',
              gender: 'male',
              persona: 'Clear, Informative',
            },
            {
              id: 'Orus',
              display_name: 'Orus',
              type: 'prebuilt',
              language_code: 'cmn-CN',
              gender: 'male',
            },
          ],
          next_page_token: 'page-2-token',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    assert.match(url, /page_token=page-2-token/);
    return new Response(
      JSON.stringify({
        voices: [
          {
            id: 'zh_female_page2',
            display_name: 'Lin',
            type: 'prebuilt',
            language_code: 'cmn-CN',
            gender: 'female',
          },
        ],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  }) as typeof fetch;

  // Legacy 2.5 model skips Voices API completely and returns only curated studio voices
  const legacyList = await listTtsVoicesAsync('gemini', {
    model: 'gemini-2.5-flash-preview-tts',
    apiKey: 'voices-test-key',
    fetchImpl: mockVoicesFetch,
  });
  assert.equal(calls, 0, 'legacy model must not fetch Gemini 3.8 custom/extended voices');
  assert.ok(!legacyList.some((v) => v.id.startsWith('voice_')));

  // Gemini 3.8 model fetches both categories + follows next_page_token
  const merged = await listTtsVoicesAsync('gemini', {
    model: 'gemini-3.8-flash-tts',
    apiKey: 'voices-test-key',
    fetchImpl: mockVoicesFetch,
  });
  assert.equal(calls, 3, '1 custom page + 2 paginated zh pages');
  assert.equal(merged[0].id, 'voice_my_presenter');
  assert.match(merged[0].label, /自定义男声/);
  assert.equal(merged[1].id, 'zh_male_anchor');
  assert.match(merged[1].label, /原生中文男声/);
  assert.ok(merged.some((v) => v.id === 'zh_female_page2'), 'page 2 voices must be included');
  assert.equal(merged.filter((v) => v.id === 'Orus').length, 1, 'duplicate voice IDs must be deduplicated');
  assert.ok(merged.some((v) => v.id === 'Kore'), 'curated studio voices remain available');

  // Cached hit avoids refetching
  const cached = await listTtsVoicesAsync('gemini', {
    model: 'gemini-3.8-flash-tts',
    apiKey: 'voices-test-key',
    fetchImpl: mockVoicesFetch,
  });
  assert.equal(calls, 3);
  assert.equal(cached.length, merged.length);

  // Partial failure isolation: custom fails 500 while zh succeeds -> zh is cached, custom is NOT cached and recovers on next call
  clearGeminiVoicesCache();
  let customCalls = 0;
  let zhCalls = 0;
  const flakyFetch = (async (input: string | URL) => {
    const url = String(input);
    if (url.includes('type=prompted')) {
      customCalls += 1;
      if (customCalls === 1) return new Response('transient 500', { status: 500 });
      return new Response(
        JSON.stringify({
          voices: [{ id: 'voice_recovered', display_name: '恢复音色', type: 'prompted', gender: 'male' }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    zhCalls += 1;
    return new Response(
      JSON.stringify({
        voices: [{ id: 'zh_stable', display_name: 'StableZh', type: 'prebuilt', language_code: 'cmn-CN' }],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  }) as typeof fetch;

  const partial = await listTtsVoicesAsync('gemini', {
    model: 'gemini-3.8-flash-tts',
    apiKey: 'voices-partial-key',
    fetchImpl: flakyFetch,
  });
  assert.ok(partial.some((v) => v.id === 'zh_stable'));
  assert.ok(!partial.some((v) => v.id === 'voice_recovered'));
  assert.equal(customCalls, 1);
  assert.equal(zhCalls, 1);

  const recovered = await listTtsVoicesAsync('gemini', {
    model: 'gemini-3.8-flash-tts',
    apiKey: 'voices-partial-key',
    fetchImpl: flakyFetch,
  });
  assert.equal(customCalls, 2, 'failed custom category must retry immediately instead of reading stale partial cache');
  assert.equal(zhCalls, 1, 'healthy zh category stays served from cache');
  assert.ok(recovered.some((v) => v.id === 'voice_recovered'));
  assert.ok(recovered.some((v) => v.id === 'zh_stable'));

  // Full network error falls back silently to curated defaults
  clearGeminiVoicesCache();
  const failFetch = (async () => new Response('boom', { status: 500 })) as typeof fetch;
  const fallback = await listTtsVoicesAsync('gemini', {
    model: 'gemini-3.8-flash-tts',
    apiKey: 'voices-fail-key',
    fetchImpl: failFetch,
  });
  assert.ok(fallback.some((v) => v.id === 'Kore'));
  assert.ok(fallback.some((v) => v.id === 'Orus'));
});

test('English previews keep words, spaces, punctuation, decimals and URLs intact', () => {
  const spoken = prepareScriptForTts('**Welcome** / let’s start with 3.14 and https://example.org/a/b at 9/10.');
  assert.equal(spoken, 'Welcome, let’s start with 3.14 and https://example.org/a/b at 9/10.');
  assert.equal(prepareScriptForTts('/ One. / Two! / Three? /'), 'One. Two! Three?');
  assert.equal(prepareScriptForTts('First / **second** / third.'), 'First, second, third.');
  assert.equal(prepareScriptForTts('10% / 20% / 30%'), '10%, 20%, 30%');
  const technical = 'Run CI/CD and HIS / EMR at 24/7. See https://example.org/a/b?q=3.5.';
  assert.equal(prepareScriptForTts(technical + ' / Thanks.'), technical + ' Thanks.');
  assert.equal(prepareScriptForTts('Revenue grew by 3.5%. / We earned $1,200.'), 'Revenue grew by 3.5%. We earned $1,200.');
  const long = 'Hello! How are you? Sales grew 3.5%. We added a long sentence with several small but important words.';
  const chunks = splitTextForTts(long, 30);
  assert.ok(chunks.length > 1);
  assert.ok(chunks.every(chunk => chunk.length <= 30));
  assert.equal(chunks.join(' '), long);
});

test('Qwen voice previews use the script language independently of the interface', async () => {
  const sample = pcm16ToWav(Buffer.alloc(400), 24_000, 1).toString('base64');
  for (const [text, language] of [
    ['Welcome to the review.', 'English'],
    ['欢迎大家。', 'Chinese'],
    ['Welcome to 上海.', 'Auto'],
    ['スライドです。', 'Auto'],
  ]) {
    const fetchImpl: typeof fetch = async (_, init) => {
      const body = JSON.parse(String(init?.body));
      assert.equal(body.input.language_type, language);
      assert.equal(body.input.text, text);
      return Response.json({ output: { audio: { data: sample } } });
    };
    await synthesizeScriptSpeech(
      { text, provider: 'qwen', apiKey: 'test-qwen', model: 'qwen3-tts-flash', voice: 'Cherry' },
      { fetchImpl, skipCache: true },
    );
  }
});

function stallingTtsBodyResponse(
  status: number,
  contentType: string,
  opts?: { onCancel?: () => void; initialBytes?: Uint8Array; signal?: AbortSignal },
): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      if (opts?.initialBytes && opts.initialBytes.byteLength > 0) {
        controller.enqueue(opts.initialBytes);
      }
      if (opts?.signal) {
        const onAbort = () => {
          try {
            controller.error(opts.signal?.reason ?? new DOMException('Aborted', 'AbortError'));
          } catch {
            // already closed/cancelled
          }
        };
        if (opts.signal.aborted) onAbort();
        else opts.signal.addEventListener('abort', onAbort, { once: true });
      }
    },
    cancel() {
      opts?.onCancel?.();
    },
  });
  return new Response(stream, { status, headers: { 'Content-Type': contentType } });
}

test('P1-9: TTS timeout aborts stalled JSON/audio body reads across Gemini, Qwen OSS download, and OpenAI, freeing inflightSyntheses', async () => {
  clearTtsMemoryCache();

  // 1. OpenAI audio body stalls after 200 headers -> times out, frees inflightSyntheses, retry succeeds
  let openAiAttempt = 0;
  let openAiBodyCancelled = false;
  const openAiFetch: typeof fetch = async () => {
    openAiAttempt += 1;
    if (openAiAttempt === 1) {
      return stallingTtsBodyResponse(200, 'audio/mpeg', {
        onCancel: () => {
          openAiBodyCancelled = true;
        },
        initialBytes: new Uint8Array([0x49, 0x44, 0x33]),
      });
    }
    return new Response(new Uint8Array(Buffer.alloc(200, 0xaa)), {
      status: 200,
      headers: { 'Content-Type': 'audio/mpeg' },
    });
  };
  const oaReq = {
    text: 'P1-9 OpenAI 音频流卡死释放去重槽测试',
    provider: 'openai' as const,
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-4o-mini-tts',
    voice: 'coral',
    apiKey: 'sk-tts-test',
  };
  await assert.rejects(
    () => synthesizeScriptSpeech(oaReq, { fetchImpl: openAiFetch, timeoutMs: 50 }),
    /超时/,
  );
  assert.equal(openAiBodyCancelled, true, 'stalled OpenAI audio reader must be cancelled on timeout');
  const oaRetry = await synthesizeScriptSpeech(oaReq, { fetchImpl: openAiFetch, timeoutMs: 2000 });
  assert.equal(oaRetry.mimeType, 'audio/mpeg');
  assert.equal(openAiAttempt, 2, 'inflightSyntheses must be cleared so subsequent call executes cleanly');

  // 2. DashScope Qwen OSS audio download stalls after 200 headers -> times out, frees inflightSyntheses, retry succeeds
  let qwenOssAttempt = 0;
  let qwenOssCancelled = false;
  const goodWav = pcm16ToWav(Buffer.alloc(1600, 5), 24_000, 1);
  const qwenFetch: typeof fetch = async (input) => {
    const url = String(input);
    if (url.includes('/multimodal-generation/generation')) {
      return new Response(
        JSON.stringify({ output: { audio: { url: 'https://oss.example.test/speech.wav' } } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    qwenOssAttempt += 1;
    if (qwenOssAttempt === 1) {
      return stallingTtsBodyResponse(200, 'audio/wav', {
        onCancel: () => {
          qwenOssCancelled = true;
        },
      });
    }
    return new Response(new Uint8Array(goodWav), {
      status: 200,
      headers: { 'Content-Type': 'audio/wav' },
    });
  };
  const qwenReq = {
    text: 'P1-9 百炼 OSS 音频下载卡死释放去重槽测试',
    provider: 'qwen' as const,
    baseUrl: 'https://dashscope.aliyuncs.com',
    model: 'qwen3-tts-flash',
    voice: 'Cherry',
    apiKey: 'sk-qwen-tts',
  };
  await assert.rejects(
    () => synthesizeScriptSpeech(qwenReq, { fetchImpl: qwenFetch, timeoutMs: 50 }),
    /超时/,
  );
  assert.equal(qwenOssCancelled, true, 'stalled Qwen OSS download stream must be cancelled on timeout');
  const qwenRetry = await synthesizeScriptSpeech(qwenReq, { fetchImpl: qwenFetch, timeoutMs: 2000 });
  assert.equal(qwenRetry.mimeType, 'audio/wav');
  assert.equal(qwenOssAttempt, 2);

  // 3. Gemini TTS JSON response body stalls after 200 headers -> times out, frees inflightSyntheses, retry succeeds
  let geminiAttempt = 0;
  const rawPcm = Buffer.alloc(1200, 9);
  const geminiFetch: typeof fetch = async (_url, init) => {
    geminiAttempt += 1;
    if (geminiAttempt === 1) {
      return stallingTtsBodyResponse(200, 'application/json', { signal: init?.signal ?? undefined });
    }
    return new Response(
      JSON.stringify({
        candidates: [
          {
            content: {
              parts: [{ inlineData: { mimeType: 'audio/L16;codec=pcm;rate=24000', data: rawPcm.toString('base64') } }],
            },
          },
        ],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  };
  const geminiReq = {
    text: 'P1-9 Gemini JSON 响应体卡死测试',
    provider: 'gemini' as const,
    model: 'gemini-2.5-flash-preview-tts',
    voice: 'Kore',
    apiKey: 'AIza-tts-test',
  };
  await assert.rejects(
    () => synthesizeScriptSpeech(geminiReq, { fetchImpl: geminiFetch, timeoutMs: 50 }),
    /超时/,
  );
  const geminiRetry = await synthesizeScriptSpeech(geminiReq, { fetchImpl: geminiFetch, timeoutMs: 2000 });
  assert.equal(geminiRetry.mimeType, 'audio/wav');
  assert.equal(geminiAttempt, 2);
});
