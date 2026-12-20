import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildGeminiContents,
  buildOpenAiMessages,
  createGeminiPartAccumulator,
  createOpenAiStreamAccumulator,
  parseToolArgs,
  StreamThinkSplitter,
  toGeminiSchema,
} from './llm-agent';

test('StreamThinkSplitter separates <think> blocks cleanly across arbitrary chunk boundaries', () => {
  const splitter = new StreamThinkSplitter();
  let thought = '';
  let visible = '';

  for (const piece of ['<thi', 'nk>先分析材料', '，选 8 页版式</th', 'ink>\n好的，这是**大纲**：']) {
    const d = splitter.push(piece);
    thought += d.thinkingDelta;
    visible += d.textDelta;
  }
  const tail = splitter.flush();
  thought += tail.thinkingDelta;
  visible += tail.textDelta;

  assert.equal(thought, '先分析材料，选 8 页版式');
  assert.equal(visible, '好的，这是**大纲**：');
});

test('createOpenAiStreamAccumulator reassembles indexed tool_calls and reasoning_content', () => {
  const thoughts: string[] = [];
  const texts: string[] = [];
  const acc = createOpenAiStreamAccumulator({
    onThinkingDelta: (d) => thoughts.push(d),
    onTextDelta: (d) => texts.push(d),
  });

  const chunks = [
    { choices: [{ delta: { reasoning_content: '先看参考资料' } }] },
    { choices: [{ delta: { reasoning_content: '与风格清单' } }] },
    { choices: [{ delta: { content: '我先读取项目资料并查阅版式规范。' } }] },
    {
      choices: [
        {
          delta: {
            tool_calls: [
              { index: 0, id: 'call_1', type: 'function', function: { name: 'read_', arguments: '{"act' } },
              { index: 1, id: 'call_2', type: 'function', function: { name: 'read_style_spec', arguments: '{"styleId":' } },
            ],
          },
        },
      ],
    },
    {
      choices: [
        {
          delta: {
            tool_calls: [
              { index: 0, function: { name: 'brief', arguments: 'ion":"overview"}' } },
              { index: 1, function: { arguments: '"azure-white"}' } },
            ],
          },
        },
      ],
    },
  ];

  for (const c of chunks) acc.feedEvent(JSON.stringify(c));
  acc.feedEvent('[DONE]');
  const res = acc.finish();

  assert.equal(res.thinking, '先看参考资料与风格清单');
  assert.equal(res.hadReasoningField, true);
  assert.equal(res.text, '我先读取项目资料并查阅版式规范。');
  assert.equal(res.toolCalls.length, 2);
  assert.deepEqual(res.toolCalls[0], {
    id: 'call_1',
    name: 'read_brief',
    args: { action: 'overview' },
  });
  assert.deepEqual(res.toolCalls[1], {
    id: 'call_2',
    name: 'read_style_spec',
    args: { styleId: 'azure-white' },
  });

  // Ensure DeepSeek reasoning_content is preserved when replaying assistant tool_calls
  const replay = buildOpenAiMessages(
    'sys',
    [
      { role: 'user', text: '做一份 PPT' },
      {
        role: 'assistant',
        text: res.text,
        thinking: res.thinking,
        hadReasoningField: res.hadReasoningField,
        toolCalls: res.toolCalls,
      },
      {
        role: 'tool',
        results: [
          { callId: 'call_1', name: 'read_brief', output: { ok: true } },
          { callId: 'call_2', name: 'read_style_spec', output: { ok: true } },
        ],
      },
    ],
    true,
  );
  assert.equal((replay[2] as { reasoning_content?: string }).reasoning_content, '先看参考资料与风格清单');
  assert.equal(replay.length, 5);
});

test('createGeminiPartAccumulator preserves thoughtSignature on thought and functionCall parts for Gemini 2.5/3', () => {
  const acc = createGeminiPartAccumulator();
  acc.feedEvent(
    JSON.stringify({
      candidates: [{ content: { parts: [{ thought: true, text: '先检查' }] } }],
    }),
  );
  acc.feedEvent(
    JSON.stringify({
      candidates: [{ content: { parts: [{ thought: true, text: '大纲结构', thoughtSignature: 'sig-thought-1' }] } }],
    }),
  );
  acc.feedEvent(
    JSON.stringify({
      candidates: [
        {
          content: {
            parts: [
              {
                functionCall: { name: 'check_deck_layout', args: {} },
                thoughtSignature: 'sig-fn-1',
              },
            ],
          },
        },
      ],
    }),
  );

  const res = acc.result();
  assert.equal(res.thinking, '先检查大纲结构');
  assert.equal(res.toolCalls.length, 1);
  assert.equal(res.toolCalls[0].name, 'check_deck_layout');
  assert.equal(res.geminiParts?.length, 2);
  assert.equal(res.geminiParts?.[0].thoughtSignature, 'sig-thought-1');
  assert.equal(res.geminiParts?.[1].thoughtSignature, 'sig-fn-1');

  const contents = buildGeminiContents([
    { role: 'user', text: '检查版面' },
    { role: 'assistant', text: res.text, thinking: res.thinking, toolCalls: res.toolCalls, geminiParts: res.geminiParts },
    {
      role: 'tool',
      results: [
        {
          callId: res.toolCalls[0].id,
          name: 'check_deck_layout',
          output: { ok: true },
          image: { mimeType: 'image/jpeg', data: 'AAAA' },
        },
      ],
    },
  ]);

  assert.equal(contents.length, 3);
  assert.deepEqual((contents[1].parts as unknown[])[1], res.geminiParts?.[1]);
  assert.equal(((contents[2].parts as Record<string, unknown>[])[1].inlineData as { data: string }).data, 'AAAA');
});

test('toGeminiSchema uppercases types and omits empty required arrays', () => {
  const converted = toGeminiSchema({
    type: 'object',
    properties: {
      slideNumber: { type: 'integer', description: '1-based slide index' },
    },
    required: [],
  });
  assert.deepEqual(converted, {
    type: 'OBJECT',
    properties: {
      slideNumber: { type: 'INTEGER', description: '1-based slide index' },
    },
  });
  assert.deepEqual(parseToolArgs('```json\n{"slideNumber": 3}\n```'), { slideNumber: 3 });
});

test('Wave 3B: parseToolArgs repairs double-encoded JSON, trailing commas, unescaped newlines, and returns _rawArgs when invalid', () => {
  // Double-encoded JSON string
  assert.deepEqual(parseToolArgs('"{\\"slideNumber\\": 2, \\"reason\\": \\"调色\\"}"'), {
    slideNumber: 2,
    reason: '调色',
  });
  // Trailing comma + raw newline inside string literal
  assert.deepEqual(parseToolArgs('{"title": "第一行\n第二行", "slideNumber": 4,}'), {
    title: '第一行\n第二行',
    slideNumber: 4,
  });
  // Balanced first object with leading prose
  assert.deepEqual(parseToolArgs('好的，调用参数如下：{"slideNumber": 5} 谢谢'), {
    slideNumber: 5,
  });
  // Truly invalid input preserves _rawArgs so executeStudioTool can reject instead of silently executing
  const broken = parseToolArgs('{not valid json at all');
  assert.equal(typeof broken._rawArgs, 'string');
});

test('Wave 3B: buildGeminiContents & buildOpenAiMessages merge adjacent user messages, attach extraImages, and echo native functionResponse.id', () => {
  const geminiContents = buildGeminiContents([
    { role: 'user', text: '先看下第 1 页' },
    { role: 'user', text: '顺便把标题调小一点' },
    {
      role: 'assistant',
      text: '',
      toolCalls: [
        { id: 'native-call-99', name: 'view_slide_screenshot', args: { slideNumbers: [1, 2] } },
        { id: 'gcall_local_1_2', name: 'get_deck_status', args: {} },
      ],
    },
    {
      role: 'tool',
      results: [
        {
          callId: 'native-call-99',
          name: 'view_slide_screenshot',
          output: { ok: true },
          image: { mimeType: 'image/jpeg', data: 'IMG1' },
          extraImages: [{ mimeType: 'image/jpeg', data: 'IMG2' }],
        },
        {
          callId: 'gcall_local_1_2',
          name: 'get_deck_status',
          output: { ok: true },
        },
      ],
    },
  ]);

  // Leading two adjacent user messages merged into 1 user content
  assert.equal(geminiContents.length, 3);
  assert.equal(geminiContents[0].role, 'user');
  assert.equal((geminiContents[0].parts as unknown[]).length, 2);

  // Tool response carries native id for native-call-99, omits synthetic gcall_local_*, and includes both IMG1 & IMG2
  const toolParts = geminiContents[2].parts as Record<string, unknown>[];
  const fnResp1 = toolParts[0].functionResponse as { id?: string; name: string };
  assert.equal(fnResp1.id, 'native-call-99');
  const fnResp2 = toolParts.find((p) => (p.functionResponse as { name?: string } | undefined)?.name === 'get_deck_status')
    ?.functionResponse as { id?: string };
  assert.equal(fnResp2.id, undefined);
  const imgData = toolParts
    .map((p) => (p.inlineData as { data?: string } | undefined)?.data)
    .filter(Boolean);
  assert.deepEqual(imgData, ['IMG1', 'IMG2']);

  // OpenAI adjacent user merge + extraImages attachment
  const openAiMsgs = buildOpenAiMessages(
    'sys',
    [
      { role: 'user', text: '消息 A' },
      { role: 'user', text: '消息 B' },
      {
        role: 'assistant',
        text: '',
        toolCalls: [{ id: 'oc-1', name: 'view_slide_screenshot', args: { slideNumbers: [1, 2] } }],
      },
      {
        role: 'tool',
        results: [
          {
            callId: 'oc-1',
            name: 'view_slide_screenshot',
            output: { ok: true },
            image: { mimeType: 'image/jpeg', data: 'O1' },
            extraImages: [{ mimeType: 'image/jpeg', data: 'O2' }],
          },
        ],
      },
      { role: 'user', text: '追加插话' },
    ],
    true,
  );
  // [system, mergedUser(A+B), assistant, tool, mergedUser(screenshots + 追加插话)] -> 5 messages (no consecutive user roles!)
  assert.equal(openAiMsgs.length, 5);
  assert.equal(openAiMsgs[1].role, 'user');
  assert.equal(openAiMsgs[4].role, 'user');
  const finalUserBlocks = openAiMsgs[4].content as { type: string; image_url?: { url: string }; text?: string }[];
  const imageUrls = finalUserBlocks.filter((b) => b.type === 'image_url').map((b) => b.image_url?.url);
  assert.equal(imageUrls.length, 2);
  assert.ok(imageUrls[0]?.endsWith('O1'));
  assert.ok(imageUrls[1]?.endsWith('O2'));
  assert.ok(finalUserBlocks.some((b) => b.type === 'text' && b.text?.includes('追加插话')));
});

test('Wave 3B: createGeminiPartAccumulator counts thoughtsTokenCount in outputTokens and preserves cachedInputTokens: 0', () => {
  const acc = createGeminiPartAccumulator();
  acc.feedEvent(
    JSON.stringify({
      candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }],
      usageMetadata: {
        promptTokenCount: 1000,
        cachedContentTokenCount: 0,
        candidatesTokenCount: 120,
        thoughtsTokenCount: 380,
        totalTokenCount: 1500,
      },
    }),
  );
  const res = acc.result();
  assert.equal(res.usage?.inputTokens, 1000);
  assert.equal(res.usage?.outputTokens, 500);
  assert.equal(res.usage?.cachedInputTokens, 0);
  assert.equal(res.finishReason, 'STOP');
});
