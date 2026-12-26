import type { SlideRevision, StudioProject, StudioSlide } from '../types';
import { stampSlideCardsAligned } from '../studio-store';
import { renderChanges } from './edit';
import { legacyShell } from './snapshot';
import type { ChartPage } from './model';

// Migrate the editable deck and its undo history once, when opened in the editor.
// Old diagrams keep their complete static HTML/SVG and use ordinary HTML editing.
export async function migrateChartPages(project: StudioProject) {
  const { outline } = project;
  if (!outline) return false;
  const pages: ChartPage[] = [];
  const targets: (StudioSlide | SlideRevision)[] = [];
  let changed = false;
  for (const [index, slide] of project.slides.entries()) {
    for (const entry of [slide, ...(project.revisions[slide.id] ?? [])]) {
      const c = entry.composition;
      if (!c || !('compilerVersion' in c) || c.compilerVersion !== 'split-4-8.v1') continue;
      if ('revId' in entry) {
        const old = entry as SlideRevision & { primitiveMeta?: SlideRevision['chartMeta'] };
        entry.chartMeta ??= old.primitiveMeta;
        delete old.primitiveMeta;
      }
      // A hand-edited legacy body is authoritative. Retire its stale binding once.
      const shellHtml = 'family' in c.spec && c.spec.family === 'diagram' ? undefined : legacyShell(entry);
      if (!shellHtml) {
        delete entry.composition;
        changed = true;
        continue;
      }
      const meta = 'revId' in entry ? entry.chartMeta ?? slide : entry;
      pages.push({ styleId: outline.styleId, themeOverrides: outline.themeOverrides, brandName: outline.brandName,
        projectName: outline.projectName, slideIndex: index, totalSlides: project.slides.length, chapter: meta.chapter,
        title: meta.title, conclusion: meta.conclusion, spec: c.spec, revision: c.revision + 1, shellHtml });
      targets.push(entry);
    }
  }
  const results = await renderChanges(project, pages);
  results.forEach((result, i) => {
    const target = targets[i];
    Object.assign(target, result);
    if ('id' in target && target.cards && !target.cardsStale) stampSlideCardsAligned(target);
  });
  return changed || results.length > 0;
}
