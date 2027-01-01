// After building, run electron --use-mock-keychain scripts/test-template-previews.cjs <output-dir>.
// Render the same examples as the gallery, without opening or saving anything in the user's library.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { output, run } = require('./studio-chart-env.cjs').chartSuite('templates');
const { setUiLocale } = require('../build/i18n');
const { listStyleCatalogs } = require('../build/ppt-styles');
const { displayStyle } = require('../build/studio-locale');
const { handleStudioRequest } = require('../build/studio-protocol');
const { ensureDeckScaffold, newStudioId, studioDeckHtmlPath } = require('../build/studio-store');
const { captureDeckContactSheetJpeg, inspectStudioDeck } = require('../build/html-deck-inspector');

run(async () => {
  setUiLocale('en');
  const failures = [];
  for (const style of listStyleCatalogs().filter(s => s.source === 'builtin')) {
    const { layoutsUrl, coverUrl, layouts, id } = displayStyle(style, 'en');
    const request = async url => {
      const res = await handleStudioRequest({ url, headers: new Headers() });
      assert.equal(res.status, 200, url);
      assert.ok(res.headers.get('content-security-policy'), url);
      const html = await res.text();
      assert.match(html, /<html lang="en"/);
      return html;
    };
    const cover = await request(coverUrl);
    assert.match(cover, /data-studio-cover/);
    const html = await request(layoutsUrl);
    const project = newStudioId();
    await ensureDeckScaffold(project, id);
    // The style and project protocols expose identical runtime files at different paths.
    fs.writeFileSync(studioDeckHtmlPath(project), html.replaceAll('src="../runtime/', 'src="./'));
    const { report } = await inspectStudioDeck(project, { skipResidue: true });
    assert.equal(report.total, layouts.length, id);
    fs.writeFileSync(path.join(output, id + '.json'), JSON.stringify(report, null, 2));
    const sheet = await captureDeckContactSheetJpeg(project, layouts.length);
    assert.ok(sheet?.length, id);
    fs.writeFileSync(path.join(output, id + '.jpg'), sheet);
    console.log(id, report.total, 'slides,', report.problems.length, 'issues,', report.warnings.length, 'warnings');
    if (!report.ok) failures.push(id);
  }
  assert.deepEqual(failures, [], 'Check the layout reports in ' + output);
});
