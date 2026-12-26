// Wire format from the retired renderer, including undo snapshots and manually edited bodies.
module.exports = function makeLegacyProject(project, { digest, validateComposition }) {
  const slide = project.slides[0];
  const source = structuredClone(slide.composition.spec);
  const markup = '<div data-primitive-root="split-4-8"><div data-primitive-id="growth"></div><div data-primitive-id="income"></div></div>';
  const node = (key, value, children = []) => ['div', [[undefined, 'data-primitive-' + key, value]], children];
  const bodyKey = digest(node('root', 'split-4-8', [node('id', 'growth'), node('id', 'income')]));
  slide.sectionHtml = validateComposition(slide).shellHtml.replace('<!-- CONTENT_AREA -->', markup);
  slide.composition = { compilerVersion: 'split-4-8.v1', bodyKey, revision: 7, spec: source, specKey: digest(source) };
  project.revisions[slide.id] = [{ revId: 'before', layoutId: 'auto', composition: structuredClone(slide.composition),
    sectionHtml: slide.sectionHtml, primitiveMeta: { title: slide.title, chapter: slide.chapter, conclusion: slide.conclusion } }];
  const [revision] = project.revisions[slide.id];
  project.revisions[slide.id].push(
    { ...revision, revId: 'no-root', sectionHtml: '<section>历史手改</section>' },
    { ...revision, revId: 'diverged', sectionHtml: slide.sectionHtml.replace('></div>', '>手改正文</div>'),
      primitiveMeta: undefined, chartMeta: { title: '已转存标题' } },
  );
  const diagramHtml = '<section><div>入口 → 审批</div></section>';
  project.slides.push({ ...slide, id: 'diagram', sectionHtml: diagramHtml,
    composition: { compilerVersion: 'split-4-8.v1', spec: { family: 'diagram' } } });
  project.slides.push({ ...slide, id: 'edited', sectionHtml: '<section><h1>手改旧页</h1></section>' });
};
