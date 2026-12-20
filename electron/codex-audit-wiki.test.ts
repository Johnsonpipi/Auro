import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import Module from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import type { Part } from './llm';
import { MeetingService } from './meeting-service';
import { createMeeting, loadMeeting, saveMeeting } from './meeting-store';
import type { WikiLlmCaller } from './wiki-compiler';
import { captureQaDraftsIntoWiki } from './wiki-compiler';
import { WikiService } from './wiki-service';
import { createWiki } from './wiki-store';

async function withTempDir<T>(prefix: string, fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

// ── 1. P1-4: removeMeeting & MeetingService.deleteMeeting must NOT permanently rm when trashItem fails ──

test('P1-4: removeMeeting throws and preserves meeting directory when shell.trashItem fails outside MEETING_TEST_ROOT', async () => {
  await withTempDir('auro-codex-trash-store-', async (userDataDir) => {
    const prevMtgRoot = process.env.MEETING_TEST_ROOT;
    delete process.env.MEETING_TEST_ROOT;

    const trashCalls: string[] = [];
    let shouldFailTrash = true;

    const modAny = Module as unknown as {
      _load: (request: string, parent: unknown, isMain: boolean) => unknown;
    };
    const origLoad = modAny._load;
    const storePath = require.resolve('./meeting-store');
    const prevStore = require.cache[storePath];
    delete require.cache[storePath];

    modAny._load = function (request: string, parent: unknown, isMain: boolean) {
      if (request === 'electron') {
        return {
          app: { getPath: () => userDataDir },
          shell: {
            trashItem: async (target: string) => {
              trashCalls.push(target);
              if (shouldFailTrash) {
                throw new Error('Failed to move item to trash: permission denied');
              }
              await rm(target, { recursive: true, force: true });
            },
          },
        };
      }
      return origLoad.call(this, request, parent, isMain);
    };

    try {
      const mockedStore = require('./meeting-store') as typeof import('./meeting-store');
      const created = await mockedStore.createMeeting({
        id: 'mtg_20261209_trash1',
        mode: 'offline',
        status: 'ready',
        title: '重要客户复盘会',
      });
      const dir = mockedStore.meetingDir(created.id);
      const audioFile = mockedStore.meetingAudioPath(created.id, 'audio.m4a');
      await writeFile(audioFile, Buffer.from('important-audio-data'));
      assert.equal(existsSync(dir), true);

      // When shell.trashItem fails, removeMeeting must throw and keep all files intact
      await assert.rejects(
        () => mockedStore.removeMeeting(created.id),
        /Failed to move item to trash: permission denied/,
      );
      assert.equal(trashCalls.length, 1);
      assert.equal(trashCalls[0], dir);
      assert.equal(existsSync(dir), true, 'meeting directory must be preserved when trash fails');
      assert.equal(existsSync(audioFile), true, 'meeting audio must NOT be permanently deleted');
      const stillLoaded = await mockedStore.loadMeeting(created.id);
      assert.ok(stillLoaded, 'session.json must still be readable after failed trash');
      assert.equal(stillLoaded.title, '重要客户复盘会');

      // When shell.trashItem succeeds, removeMeeting returns true
      shouldFailTrash = false;
      assert.equal(await mockedStore.removeMeeting(created.id), true);
      assert.equal(trashCalls.length, 2);
      assert.equal(existsSync(dir), false);
    } finally {
      modAny._load = origLoad;
      if (prevStore) require.cache[storePath] = prevStore;
      else delete require.cache[storePath];
      if (prevMtgRoot === undefined) delete process.env.MEETING_TEST_ROOT;
      else process.env.MEETING_TEST_ROOT = prevMtgRoot;
    }
  });
});

test('P1-4: MeetingService.deleteMeeting preserves state/list and rethrows when shell.trashItem fails', async () => {
  await withTempDir('auro-codex-trash-svc-', async (userDataDir) => {
    const prevMtgRoot = process.env.MEETING_TEST_ROOT;
    const prevWikiRoot = process.env.WIKI_TEST_ROOT;
    delete process.env.MEETING_TEST_ROOT;
    process.env.WIKI_TEST_ROOT = path.join(userDataDir, 'wikis');

    const modAny = Module as unknown as {
      _load: (request: string, parent: unknown, isMain: boolean) => unknown;
    };
    const origLoad = modAny._load;
    const storePath = require.resolve('./meeting-store');
    const svcPath = require.resolve('./meeting-service');
    const prevStore = require.cache[storePath];
    const prevSvc = require.cache[svcPath];
    delete require.cache[storePath];
    delete require.cache[svcPath];

    modAny._load = function (request: string, parent: unknown, isMain: boolean) {
      if (request === 'electron') {
        return {
          BrowserWindow: class {},
          systemPreferences: {
            getMediaAccessStatus: () => 'granted',
            askForMediaAccess: async () => true,
          },
          app: { getPath: () => userDataDir },
          shell: {
            trashItem: async () => {
              throw new Error('Trash volume unavailable');
            },
          },
        };
      }
      if (request === './pages') {
        return { loadPage: async () => {} };
      }
      return origLoad.call(this, request, parent, isMain);
    };

    try {
      const mockedStore = require('./meeting-store') as typeof import('./meeting-store');
      const { MeetingService: MockedMeetingService } = require('./meeting-service') as typeof import('./meeting-service');

      const created = await mockedStore.createMeeting({
        id: 'mtg_20261209_trash2',
        mode: 'online',
        status: 'ready',
        title: '不可误删的评审会',
      });

      const wikiSvc = new WikiService();
      await wikiSvc.init();
      const mtgSvc = new MockedMeetingService({ preload: '', page: 'listen' }, wikiSvc);
      await mtgSvc.init();

      assert.equal(mtgSvc.state().meetings.length, 1);
      assert.equal(mtgSvc.state().activeMeeting?.id, created.id);

      await assert.rejects(() => mtgSvc.deleteMeeting(created.id), /Trash volume unavailable/);

      // State and disk must both remain intact so the user keeps the meeting
      assert.equal(existsSync(mockedStore.meetingDir(created.id)), true);
      assert.equal(mtgSvc.state().meetings.length, 1);
      assert.equal(mtgSvc.state().meetings[0].id, created.id);
      assert.equal(mtgSvc.state().activeMeeting?.id, created.id);

      // Re-opening must still work (meetingId must not remain stuck in deletedIds)
      const reopened = await mtgSvc.openMeeting(created.id);
      assert.ok(reopened);
      assert.equal(reopened.id, created.id);
    } finally {
      modAny._load = origLoad;
      if (prevStore) require.cache[storePath] = prevStore;
      else delete require.cache[storePath];
      if (prevSvc) require.cache[svcPath] = prevSvc;
      else delete require.cache[svcPath];
      if (prevMtgRoot === undefined) delete process.env.MEETING_TEST_ROOT;
      else process.env.MEETING_TEST_ROOT = prevMtgRoot;
      if (prevWikiRoot === undefined) delete process.env.WIKI_TEST_ROOT;
      else process.env.WIKI_TEST_ROOT = prevWikiRoot;
    }
  });
});

// ── 2. P2-3: Per-candidate applied QA tracking prevents omitted drafts from being falsely marked committed ──

test('P2-3: captureQaDraftsIntoWiki maps by explicit draftIndex and normalized question without blind fallback on partial batch', async () => {
  await withTempDir('auro-codex-qa-map-', async (dir) => {
    const prevWikiRoot = process.env.WIKI_TEST_ROOT;
    process.env.WIKI_TEST_ROOT = dir;

    try {
      const wiki = await createWiki({ name: 'QA 精准归档测试库' });
      let seenPrompt = '';
      const seenSchemas: Array<{ properties?: { operations?: { items?: { required?: string[] } } } }> = [];

      // Case 1: 2 distinct drafts, LLM omits draft #1 and returns ONLY 1 operation with explicit draftIndex: 2
      const partialExplicitLlm: WikiLlmCaller = async <T>(
        _sys: string,
        parts: Part[],
        schema: object,
      ) => {
        seenPrompt = parts.map((p) => ('text' in p ? p.text : '')).join('\n');
        seenSchemas.push(schema as (typeof seenSchemas)[number]);
        return {
          operations: [
            {
              draftIndex: 2,
              action: 'create',
              targetId: '',
              badge: '交付周期',
              question: '私有化上线周期需要几周？',
              addedVariant: '',
              lead: '标准单校私有化 3 周完成上线。',
              items: ['第 1 周环境部署', '第 2-3 周接口联调'],
              note: '',
            },
          ],
        } as T;
      };

      const res1 = await captureQaDraftsIntoWiki(
        wiki,
        [
          {
            sourceId: 'cand_q1',
            question: '你们的借阅抽查准确率能达到多少？',
            lead: '核心规则准确率 96.4%。',
            items: ['试点教学验证'],
          },
          {
            sourceId: 'cand_q2',
            question: '私有化上线周期需要几周？',
            lead: '3 周上线。',
            items: ['标准容器镜像'],
          },
        ],
        partialExplicitLlm,
      );

      assert.match(seenPrompt, /\[draftIndex=1\]/);
      assert.match(seenPrompt, /\[draftIndex=2\]/);
      assert.ok(seenSchemas[0]?.properties?.operations?.items?.required?.includes('draftIndex'));
      assert.equal(res1.created, 1);
      assert.equal(res1.merged, 0);
      assert.deepEqual(res1.appliedDraftIds, ['cand_q2']);
      assert.deepEqual(res1.appliedDraftIndices, [2]);
      assert.equal(res1.skippedCount, 1);

      // Case 2: 2 distinct drafts, LLM omits draftIndex AND returns ONLY 1 operation matching draft #2 by normalized question
      const partialNormalizedLlm: WikiLlmCaller = async <T>() =>
        ({
          operations: [
            {
              action: 'create',
              targetId: '',
              badge: '合规',
              question: '是否支持国产化信创适配?',
              addedVariant: '',
              lead: '全面兼容麒麟与鲲鹏环境。',
              items: ['已获互认证书'],
              note: '',
            },
          ],
        }) as T;

      const res2 = await captureQaDraftsIntoWiki(
        wiki,
        [
          {
            sourceId: 'cand_a',
            question: '收费模式是按并发还是按校区？',
            lead: '按校区授权。',
            items: ['标准年费'],
          },
          {
            sourceId: 'cand_b',
            question: '是否支持国产化信创适配？',
            lead: '支持信创。',
            items: ['麒麟与鲲鹏'],
          },
        ],
        partialNormalizedLlm,
      );

      assert.deepEqual(res2.appliedDraftIds, ['cand_b'], 'must match draft #2 by normalized question, NOT validDrafts[0]');
      assert.deepEqual(res2.appliedDraftIndices, [2]);
      assert.equal(res2.skippedCount, 1);

      // Case 3: 2 distinct drafts, LLM returns 1 unrecognized operation with no draftIndex -> must NOT blindly mark draft #1 applied
      const partialUnrecognizedLlm: WikiLlmCaller = async <T>() =>
        ({
          operations: [
            {
              action: 'create',
              targetId: '',
              badge: '其他',
              question: '完全不相关的改写问题',
              addedVariant: '',
              lead: '示例回应',
              items: ['要点一'],
              note: '',
            },
          ],
        }) as T;

      const res3 = await captureQaDraftsIntoWiki(
        wiki,
        [
          { sourceId: 'cand_x', question: 'SLA 可用性保障是多少？', lead: '99.9%', items: ['双活'] },
          { sourceId: 'cand_y', question: '是否支持多校区统一管控？', lead: '支持集团版', items: ['分级权限'] },
        ],
        partialUnrecognizedLlm,
      );

      assert.deepEqual(res3.appliedDraftIds, []);
      assert.deepEqual(res3.appliedDraftIndices, []);
      assert.equal(res3.skippedCount, 2);
    } finally {
      if (prevWikiRoot === undefined) delete process.env.WIKI_TEST_ROOT;
      else process.env.WIKI_TEST_ROOT = prevWikiRoot;
    }
  });
});

test('P2-3: MeetingService.commitMemories marks only applied QA candidates committed, leaves omitted pending for retry, and handles full 2-of-2 batch', async () => {
  await withTempDir('auro-codex-commit-qa-', async (dir) => {
    const prevWikiRoot = process.env.WIKI_TEST_ROOT;
    const prevMtgRoot = process.env.MEETING_TEST_ROOT;
    process.env.WIKI_TEST_ROOT = path.join(dir, 'wikis');
    process.env.MEETING_TEST_ROOT = path.join(dir, 'meetings');

    try {
      // Phase 1: Mock LLM omits 2nd question on first call, then handles the retried question on second call
      let qaCall = 0;
      const partialThenRetryLlm: WikiLlmCaller = async <T>() => {
        qaCall += 1;
        if (qaCall === 1) {
          return {
            operations: [
              {
                draftIndex: 1,
                action: 'create',
                targetId: '',
                badge: '数据安全',
                question: '笔记数据会不会离开校内？',
                addedVariant: '',
                lead: '100% 校内私有化部署，绝不出校。',
                items: ['物理隔离', '三级等保'],
                note: '',
              },
            ],
          } as T;
        }
        return {
          operations: [
            {
              draftIndex: 1,
              action: 'create',
              targetId: '',
              badge: '交付周期',
              question: 'LMS 接口对接周期要多久？',
              addedVariant: '',
              lead: '标准 HL7/FHIR 适配器 2 周联调完成。',
              items: ['提供标准前置机'],
              note: '',
            },
          ],
        } as T;
      };

      const wikiSvc = new WikiService(partialThenRetryLlm);
      await wikiSvc.init();
      const project = await wikiSvc.create({ name: '示范学校项目' });

      const mtgSvc = new MeetingService({ preload: '', page: 'listen' }, wikiSvc);
      const mtgNotices: Array<{ kind: string; text: string }> = [];
      mtgSvc.on('notice', (n: { kind: string; text: string }) => mtgNotices.push(n));

      const session = await createMeeting({
        id: 'mtg_20261209_qa001',
        title: '技术架构沟通会',
        mode: 'online',
        status: 'ready',
        projectId: project.id,
      });
      session.candidates = [
        {
          id: 'cand_q1',
          kind: 'question',
          status: 'pending',
          badge: '数据安全',
          question: '笔记数据会不会离开校内？',
          lead: '校内私有化部署，绝不出校。',
          items: ['物理隔离'],
        },
        {
          id: 'cand_q2',
          kind: 'question',
          status: 'pending',
          badge: '交付周期',
          question: 'LMS 接口对接周期要多久？',
          lead: '2 周完成接口联调。',
          items: ['标准前置机'],
        },
      ];
      await saveMeeting(session);

      // Submit both questions, LLM only applies cand_q1
      const partialRes = await mtgSvc.commitMemories(session.id, {
        projectId: project.id,
        candidateIds: ['cand_q1', 'cand_q2'],
      });

      assert.equal(partialRes.qaCreated, 1);
      assert.deepEqual(partialRes.appliedQaIds, ['cand_q1']);
      assert.equal(partialRes.skippedQaCount, 1);
      assert.ok(
        mtgNotices.some((n) => n.kind === 'warning' && n.text.includes('1 条问题未归档')),
        'must notify user when a question candidate was omitted',
      );

      const afterPartial = await loadMeeting(session.id);
      assert.ok(afterPartial);
      const q1After = afterPartial.candidates.find((c) => c.id === 'cand_q1')!;
      const q2After = afterPartial.candidates.find((c) => c.id === 'cand_q2')!;
      assert.equal(q1After.status, 'committed');
      assert.equal(q1After.committedWikiId, project.id);
      assert.equal(q2After.status, 'pending', 'omitted question must stay pending for retry');
      assert.equal(q2After.committedWikiId, undefined);
      assert.equal(q2After.committedAt, undefined);

      // Retry the omitted candidate -> now succeeds and transitions to committed
      const retryRes = await mtgSvc.commitMemories(session.id, {
        projectId: project.id,
        candidateIds: ['cand_q2'],
      });
      assert.equal(retryRes.qaCreated, 1);
      assert.deepEqual(retryRes.appliedQaIds, ['cand_q2']);
      assert.equal(retryRes.skippedQaCount, 0);

      const afterRetry = await loadMeeting(session.id);
      assert.ok(afterRetry);
      assert.equal(afterRetry.candidates.find((c) => c.id === 'cand_q2')?.status, 'committed');

      // Phase 2: Full 2-of-2 batch marks both candidates committed in one shot
      const fullBatchLlm: WikiLlmCaller = async <T>() =>
        ({
          operations: [
            {
              draftIndex: 1,
              action: 'create',
              targetId: '',
              badge: '性能指标',
              question: '高并发下响应延迟是多少？',
              addedVariant: '',
              lead: 'P95 延迟控制在 800ms 以内。',
              items: ['本地量化加速'],
              note: '',
            },
            {
              draftIndex: 2,
              action: 'create',
              targetId: '',
              badge: '商务底线',
              question: '是否赠送免费二次开发？',
              addedVariant: '',
              lead: '标准版不含定制开发，定制需求单独评估人天。',
              items: ['标准接口免适配费'],
              note: '',
            },
          ],
        }) as T;

      const fullWikiSvc = new WikiService(fullBatchLlm);
      await fullWikiSvc.init();
      const fullMtgSvc = new MeetingService({ preload: '', page: 'listen' }, fullWikiSvc);
      const fullNotices: Array<{ kind: string; text: string }> = [];
      fullMtgSvc.on('notice', (n: { kind: string; text: string }) => fullNotices.push(n));

      const session2 = await createMeeting({
        id: 'mtg_20261209_qa002',
        title: '全量归档验证会',
        mode: 'offline',
        status: 'ready',
        projectId: project.id,
      });
      session2.candidates = [
        {
          id: 'cand_full_1',
          kind: 'question',
          status: 'pending',
          question: '高并发下响应延迟是多少？',
          lead: '800ms 以内。',
          items: ['本地加速'],
        },
        {
          id: 'cand_full_2',
          kind: 'question',
          status: 'pending',
          question: '是否赠送免费二次开发？',
          lead: '定制需求单算。',
          items: ['标准接口免费'],
        },
      ];
      await saveMeeting(session2);

      const fullRes = await fullMtgSvc.commitMemories(session2.id, {
        projectId: project.id,
        candidateIds: ['cand_full_1', 'cand_full_2'],
      });

      assert.equal(fullRes.qaCreated, 2);
      assert.deepEqual(fullRes.appliedQaIds, ['cand_full_1', 'cand_full_2']);
      assert.equal(fullRes.skippedQaCount, 0);
      assert.equal(fullNotices.filter((n) => n.kind === 'warning').length, 0);

      const afterFull = await loadMeeting(session2.id);
      assert.ok(afterFull);
      assert.equal(afterFull.candidates[0].status, 'committed');
      assert.equal(afterFull.candidates[1].status, 'committed');
    } finally {
      if (prevWikiRoot === undefined) delete process.env.WIKI_TEST_ROOT;
      else process.env.WIKI_TEST_ROOT = prevWikiRoot;
      if (prevMtgRoot === undefined) delete process.env.MEETING_TEST_ROOT;
      else process.env.MEETING_TEST_ROOT = prevMtgRoot;
    }
  });
});
