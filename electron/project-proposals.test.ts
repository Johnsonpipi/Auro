import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, test } from 'node:test';
import { loadDeck, saveDeck } from './deck-store';
import { countProposalsByProject, mergeProjectProposals } from './project-proposals';
import { StudioService } from './studio-service';
import { WikiService } from './wiki-service';
import type { Deck, DeckSummary, StudioProjectSummary } from './types';

let tmpRoot = '';

before(async () => {
  tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'project-proposals-test-'));
  process.env.STUDIO_TEST_ROOT = path.join(tmpRoot, 'studio');
  process.env.DECK_TEST_ROOT = path.join(tmpRoot, 'decks');
  process.env.WIKI_TEST_ROOT = path.join(tmpRoot, 'wikis');
});

after(async () => {
  delete process.env.STUDIO_TEST_ROOT;
  delete process.env.DECK_TEST_ROOT;
  delete process.env.WIKI_TEST_ROOT;
  if (tmpRoot) await rm(tmpRoot, { recursive: true, force: true });
});

test('mergeProjectProposals deduplicates linked Studio + Deck pairs and normalizes deleted projects', () => {
  const studios: StudioProjectSummary[] = [
    {
      id: 'st-1',
      title: '智慧校园售前版',
      phase: 'ready',
      slideCount: 12,
      updatedAt: '2026-11-28T10:00:00.000Z',
      wikiId: 'proj-a',
      linkedDeckId: 'dk-1',
    },
    {
      id: 'st-2',
      title: '被删项目遗留草稿',
      phase: 'outline',
      slideCount: 6,
      updatedAt: '2026-11-28T08:00:00.000Z',
      wikiId: 'proj-deleted',
    },
  ];
  const decks: DeckSummary[] = [
    {
      id: 'dk-1',
      name: '智慧校园售前版.pdf',
      sourcePath: '/tmp/slides.pdf',
      slideCount: 12,
      readyCount: 12,
      failedCount: 0,
      updatedAt: '2026-11-28T12:00:00.000Z',
      wikiId: 'proj-a',
      studioId: 'st-1',
    },
    {
      id: 'dk-2',
      name: '客户原有汇报.pptx',
      sourcePath: '/tmp/客户原有汇报.pptx',
      slideCount: 8,
      readyCount: 8,
      failedCount: 0,
      updatedAt: '2026-11-28T11:00:00.000Z',
      wikiId: 'proj-a',
    },
    {
      id: 'dk-3',
      name: '临时单页.pdf',
      sourcePath: '/tmp/临时单页.pdf',
      slideCount: 3,
      readyCount: 3,
      failedCount: 0,
      updatedAt: '2026-11-28T09:00:00.000Z',
    },
  ];

  const merged = mergeProjectProposals(studios, decks, [{ id: 'proj-a' }]);
  assert.equal(merged.length, 4);

  // Linked Studio + Deck merged into one entry with latest updatedAt
  const synced = merged.find((p) => p.key === 'studio:st-1')!;
  assert.equal(synced.projectId, 'proj-a');
  assert.equal(synced.stage, 'synced');
  assert.equal(synced.deck?.id, 'dk-1');
  assert.equal(synced.updatedAt, '2026-11-28T12:00:00.000Z');

  // Deleted project ID falls back cleanly to uncategorized (null)
  const orphan = merged.find((p) => p.key === 'studio:st-2')!;
  assert.equal(orphan.projectId, null);
  assert.equal(orphan.stage, 'outline');

  const counts = countProposalsByProject(merged);
  assert.equal(counts.byProject.get('proj-a'), 2);
  assert.equal(counts.uncategorized, 2);
});

test('WikiService pin/archive sorting and StudioService.assignProjectWiki syncs linked Deck', async () => {
  const wiki = new WikiService();
  await wiki.init();
  const p1 = await wiki.create({ name: '学校项目 A' });
  const p2 = await wiki.create({ name: '政务项目 B' });
  const p3 = await wiki.create({ name: '归档项目 C' });

  await wiki.updateMeta(p1.id, { pinned: true });
  await wiki.updateMeta(p3.id, { archived: true });
  const list = await wiki.refreshList();
  assert.equal(list[0].id, p1.id);
  assert.equal(list[0].pinned, true);
  assert.equal(list[list.length - 1].id, p3.id);
  assert.equal(list[list.length - 1].archived, true);

  // Create a Studio project + linked Deck and assign them to p2 in one call
  const studio = new StudioService();
  studio.setWikiService(wiki);
  const sp = await studio.createProject('测试方案', 'azure-white');
  const deck: Deck = {
    id: 'dk-linked-01',
    name: '测试方案.pdf',
    sourcePath: '/tmp/test.pdf',
    model: 'test',
    updatedAt: new Date().toISOString(),
    slides: [],
    studio: { studioId: sp.id, htmlPath: '/tmp/index.html', syncedAt: new Date().toISOString() },
  };
  await saveDeck(deck);
  studio.project!.linkedDeckId = deck.id;

  const ok = await studio.assignProjectWiki(sp.id, p2.id);
  assert.equal(ok, true);
  assert.equal(studio.project!.wikiId, p2.id);
  const reloadedDeck = await loadDeck(deck.id);
  assert.equal(reloadedDeck?.wikiId, p2.id);
});
