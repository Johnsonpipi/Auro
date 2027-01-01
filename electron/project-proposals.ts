import { tr } from './i18n';
import { deckTitle, isPdfPath } from './deck-match';
import type { DeckSummary, StudioProjectSummary, WikiSummary } from './types';

export interface ProjectProposal {
  key: string;
  title: string;
  projectId: string | null;
  sourceKind: 'studio' | 'ppt' | 'pdf';
  stage: 'draft' | 'outline' | 'slides' | 'synced';
  slideCount: number;
  readyCount: number;
  updatedAt: string;
  studio?: StudioProjectSummary;
  deck?: DeckSummary;
}

function normalizeProjectId(
  rawId: string | undefined,
  validProjectIds?: ReadonlySet<string>,
): string | null {
  const id = rawId?.trim();
  if (!id) return null;
  if (validProjectIds && !validProjectIds.has(id)) return null;
  return id;
}

/**
 * Merges Studio projects and Prep decks into one unified proposal list per Project.
 * Any Studio project that has been synced to a Prep deck appears once (carrying both handles)
 * rather than duplicating across two lists.
 */
export function mergeProjectProposals(
  studioProjects: ReadonlyArray<StudioProjectSummary>,
  decks: ReadonlyArray<DeckSummary>,
  projects?: ReadonlyArray<Pick<WikiSummary, 'id'>>,
): ProjectProposal[] {
  const validProjectIds = projects ? new Set(projects.map((p) => p.id)) : undefined;
  const deckById = new Map<string, DeckSummary>();
  const deckByStudioId = new Map<string, DeckSummary>();
  for (const d of decks) {
    deckById.set(d.id, d);
    if (d.studioId && !deckByStudioId.has(d.studioId)) {
      deckByStudioId.set(d.studioId, d);
    }
  }

  const consumedDeckIds = new Set<string>();
  const out: ProjectProposal[] = [];

  for (const sp of studioProjects) {
    const byId = sp.linkedDeckId ? deckById.get(sp.linkedDeckId) : undefined;
    const byStudio = deckByStudioId.get(sp.id);
    const linked =
      (byId && !consumedDeckIds.has(byId.id) ? byId : undefined) ??
      (byStudio && !consumedDeckIds.has(byStudio.id) ? byStudio : undefined);
    if (linked) consumedDeckIds.add(linked.id);

    const projectId =
      normalizeProjectId(sp.wikiId, validProjectIds) ??
      normalizeProjectId(linked?.wikiId, validProjectIds);
    const stage: ProjectProposal['stage'] =
      linked && linked.readyCount > 0
        ? 'synced'
        : sp.phase === 'ready' && sp.slideCount > 0
          ? 'slides'
          : sp.phase === 'outline' || sp.slideCount > 0
            ? 'outline'
            : 'draft';

    const updatedAt =
      linked && linked.updatedAt > sp.updatedAt ? linked.updatedAt : sp.updatedAt;

    out.push({
      key: `studio:${sp.id}`,
      title: sp.title.trim() || (linked ? deckTitle(linked.name) : tr('未命名演示方案')),
      projectId,
      sourceKind: 'studio',
      stage,
      slideCount: sp.slideCount || linked?.slideCount || 0,
      readyCount: linked?.readyCount ?? 0,
      updatedAt,
      studio: sp,
      deck: linked,
    });
  }

  for (const d of decks) {
    if (consumedDeckIds.has(d.id)) continue;
    const projectId = normalizeProjectId(d.wikiId, validProjectIds);
    out.push({
      key: `deck:${d.id}`,
      title: deckTitle(d.name),
      projectId,
      sourceKind: isPdfPath(d.sourcePath) ? 'pdf' : 'ppt',
      stage: d.readyCount > 0 ? 'synced' : 'draft',
      slideCount: d.slideCount,
      readyCount: d.readyCount,
      updatedAt: d.updatedAt,
      deck: d,
    });
  }

  return out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export function countProposalsByProject(
  proposals: ReadonlyArray<ProjectProposal>,
): { byProject: Map<string, number>; uncategorized: number } {
  const byProject = new Map<string, number>();
  let uncategorized = 0;
  for (const p of proposals) {
    if (p.projectId) {
      byProject.set(p.projectId, (byProject.get(p.projectId) ?? 0) + 1);
    } else {
      uncategorized += 1;
    }
  }
  return { byProject, uncategorized };
}
