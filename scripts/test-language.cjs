// Run inside the same isolated Electron profile as the other startup checks.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { app, BrowserWindow } = require('electron');

async function until(check, what) {
  for (let i = 0; i < 125; i++) {
    if (await check()) return;
    await delay(80);
  }
  throw new Error('Timed out waiting for ' + what);
}

// Exercise the narrowest controller with every action available. Only send
// renderer snapshots, without starting a recording or taking over a screen.
async function checkMiniLayout(mini) {
  const wc = mini.webContents;
  const live = await wc.executeJavaScript('window.api.getLiveState()');
  const now = Date.now();
  const meeting = await wc.executeJavaScript('window.api.getMeetingState()');
  const pace = await wc.executeJavaScript('window.api.getPaceState()');
  try {
    wc.send('meeting-state', { recording: {
      mode: 'online', phase: 'recording', startedAt: now - 310000, paused: true, pausedAt: now,
    } });
    wc.send('pace-state', { phase: 'running', qaSec: 300, segment: 'talk', remainingSec: 200 });
    for (const [surface, stealth] of [['hud', true], ['hud', false], ['console', false]]) {
      const snapshot = {
        ...live, prompterActive: true, stageActive: true, mode: 'guidance',
        displayTopology: 'dual-extended', sessionDualSurface: surface,
        ppt: { kind: 'show', slide: 113, total: 164, name: 'Demo' },
        hud: { ...live.hud, stealth, mirrorFused: false },
      };
      await until(async () => {
        wc.send('live-state', snapshot);
        return wc.executeJavaScript(`!!document.querySelector('.mini-stage__total') &&
          !!document.querySelector('.mini-head--dense') === ${surface === 'hud'} &&
          !!document.querySelector('.mini-exposed') === ${!stealth}`);
      }, 'mini controller ' + surface);
      const errors = await wc.executeJavaScript(`document.fonts.ready.then(() => {
        const errors = [];
        for (const row of document.querySelectorAll('.mini-row')) {
          const label = row.querySelector('.mini-row__title');
          const buttons = row.querySelector('.mini-row__right');
          if (label.getBoundingClientRect().right > buttons.getBoundingClientRect().left) errors.push(label.innerText);
        }
        for (const el of document.querySelectorAll('.mini-stage,.mini-head,.mini-row,.mini-head__actions button')) {
          if (el.scrollWidth > el.clientWidth + 1 || el.getBoundingClientRect().right > innerWidth) errors.push(el.innerText);
        }
        if (!document.body.innerText.includes('05:10') || !document.body.innerText.includes('Q&A')) errors.push('Missing controls');
        return errors;
      })`);
      assert.deepEqual(errors, [], 'Clipped or overlapping mini controls');
    }
  } finally {
    wc.send('live-state', live);
    wc.send('meeting-state', meeting);
    wc.send('pace-state', pace);
  }
}

async function run() {
  app.getPreferredSystemLanguages = () => ['en-GB'];
  const { StudioService } = require('../build/studio-service');
  const init = StudioService.prototype.init;
  StudioService.prototype.init = async function () {
    const store = require('../build/studio-store');
    const sample = require('./studio-chart-seed.cjs');
    await sample.seedReview();
    const project = await require('../build/wiki-store').createWiki({ name: 'Project 项目' });
    const deck = await store.loadStudioProject(sample.id);
    deck.wikiId = project.id;
    deck.title = 'Growth strategy';
    // English notes on an existing Chinese slide, with a three-digit word count.
    deck.slides[0].cards.verbatim.script = 'Sales grew steadily this quarter. '.repeat(25).trim();
    await store.saveStudioProject(deck);
    return init.call(this);
  };
  require('../build/main');
  const { uiLocale } = require('../build/i18n');
  const windowFor = name => BrowserWindow.getAllWindows().find(w =>
    w.webContents.getURL().endsWith('/' + name + '.html') && !w.webContents.isLoadingMainFrame());
  await until(() => windowFor('prep'), 'prep window');
  const win = windowFor('prep');
  win.setSize(1080, 680);
  const js = code => win.webContents.executeJavaScript(code);
  const wait = code => until(() => js(code), code);
  const settings = () => js('window.api.getPrepState().then(s => s.settings)');
  const row = '[data-setting-id="app-language"]';
  const click = async selector => {
    await wait(`!!document.querySelector('${selector}')`);
    await js(`document.querySelector('${selector}').click()`);
  };
  async function language(expected, required = ['prep']) {
    await until(async () => {
      if (uiLocale() !== expected) return false;
      for (const name of ['prep', 'mini', 'hud']) {
        const w = windowFor(name);
        if (!w) {
          if (required.includes(name)) return false;
          continue;
        }
        if (await w.webContents.executeJavaScript('document.documentElement?.lang') !== expected) return false;
      }
      return true;
    }, expected + ' in the main process and open windows');
  }
  async function choose(index, preference, locale) {
    await js(`document.querySelectorAll('${row} .ant-segmented-item')[${index}].click()`);
    await language(locale);
    await until(async () => (await settings()).uiLanguage === preference, 'saved language');
    const saved = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'settings.json'), 'utf8'));
    assert.equal(saved.uiLanguage, preference);
  }

  await wait("!!document.querySelector('.studio-hub-input')");
  assert.equal(windowFor('mini'), undefined, 'mini window must be created lazily');
  assert.equal(windowFor('hud'), undefined, 'hud window must be created lazily');
  await language('en');
  const initial = await settings();
  assert.equal(initial.uiLanguage, 'system');
  assert.equal(initial.coach.language, 'en');
  assert.equal(await js("document.querySelector('.sb-foot-link').getAttribute('aria-label')"), 'Settings');
  const draft = '草稿 {0} $& Auro';
  await js("document.querySelector('.studio-hub-input').focus()");
  await win.webContents.insertText(draft);
  await wait("document.querySelector('.studio-hub-input').textContent.includes('草稿')");
  await click('.sb-foot-link');
  await click('.settings-nav__item');
  await wait(`!!document.querySelector('${row}')`);
  await choose(1, 'zh-CN', 'zh-CN');
  assert.equal((await settings()).coach.language, 'en');
  await wait(`document.querySelector('${row}').innerText.includes('界面语言')`);
  await choose(2, 'en', 'en');
  await wait(`document.querySelector('${row}').innerText.includes('Language')`);
  assert.equal((await settings()).coach.language, initial.coach.language);
  // Lazily create HUD and Mini on demand and verify both adopt the active locale & layout cleanly.
  await js('window.api.setHudHidden(false)');
  await js('window.api.collapseToMini()');
  await until(() => windowFor('hud') && windowFor('mini'), 'lazy hud and mini windows');
  await language('en', ['prep', 'mini', 'hud']);
  await checkMiniLayout(windowFor('mini'));
  await js('window.api.expandFromMini()');
  await js('window.api.setHudHidden(true)');
  const count = await js("document.querySelectorAll('.settings-nav__item').length");
  assert.ok(count > 0);
  const osDisplayLabels = require('electron').screen.getAllDisplays().map(d => d.label).filter(Boolean);
  for (let i = 0; i < count; i++) {
    await js(`document.querySelectorAll('.settings-nav__item')[${i}].click()`);
    await delay(180);
    const problems = await js(`(() => {
      const root = document.querySelector('.settings-canvas');
      if (!root) return ['Settings did not render'];
      let visible = root.innerText.replaceAll('简体中文', '');
      for (const label of ${JSON.stringify(osDisplayLabels)}) visible = visible.replaceAll(label, '');
      const labels = [...document.querySelectorAll('.settings-nav__item,.settings-canvas .ant-segmented-item-label')]
        .filter(el => el.clientWidth && el.scrollWidth > el.clientWidth + 2).map(el => el.innerText);
      return [...visible.split('\\n').filter(line => /[\\u4e00-\\u9fff]/.test(line)), ...labels];
    })()`);
    assert.deepEqual(problems, [], 'Untranslated or clipped settings on tab ' + i);
  }
  await click('.settings-close-btn');
  assert.ok(await js(`document.querySelector('.studio-hub-input').textContent.includes(${JSON.stringify(draft)})`));
  assert.equal(await js("document.body.innerText.includes('？')"), false);

  // Reload persisted preferences with a different OS language. New renderer
  // processes must read the saved preference even when no event is broadcast.
  app.getPreferredSystemLanguages = () => ['zh-CN'];
  await require('../build/settings').loadSettings();
  assert.equal(uiLocale(), 'en');
  assert.equal((await settings()).coach.language, 'en');
  const loaded = new Promise(resolve => win.webContents.once('did-finish-load', resolve));
  win.reload();
  await loaded;
  await wait("!!document.querySelector('.studio-hub-input')");
  await language('en');
  await click('.sb-proj-main');
  await wait("!!document.querySelector('.wk-ed-composer')");
  const workspace = await js(`(() => {
    const composer = document.querySelector('.wk-ed-composer').getBoundingClientRect();
    const rail = document.querySelector('.wk-ed-rail').getBoundingClientRect();
    return {
      visible: composer.height > 0 && composer.bottom <= innerHeight && composer.right <= rail.left,
      clipped: [...document.querySelectorAll('.wk-ed-rail__wiki-name')].filter(el => el.scrollWidth > el.clientWidth + 1).map(el => el.innerText),
      project: document.querySelector('.wk-ed-hero__title').innerText,
    };
  })()`);
  assert.deepEqual(workspace, { visible: true, clipped: [], project: 'Project 项目' });
  const access = await js('window.api.getWikiState().then(s => window.api.wikiGetAgentAccess(s.wikis[0].id))');
  assert.ok(access.agentPrompt.includes('Project 项目') && access.agentPrompt.includes(access.indexPath));
  assert.match(access.agentPrompt, /read-only references/);
  assert.doesNotMatch(access.agentPrompt.replaceAll('Project 项目', '').replace(/`[^`]+`/g, ''), /[一-龥]/);

  // Measure the real layout rail, including the items below its scroll fold.
  const { listStyleCatalogs } = require('../build/ppt-styles');
  const { displayStyle } = require('../build/studio-locale');
  const styles = listStyleCatalogs().filter(s => s.source === 'builtin').map(s => displayStyle(s, 'en'));
  await js("[...document.querySelectorAll('.sb-nav-row')].find(el => el.innerText.trim() === 'Design Assets').click()");
  for (const style of styles) {
    const title = JSON.stringify(style.name);
    const card = `[...document.querySelectorAll('.tpl-card__title-wrap')].find(el => el.title === ${title})`;
    await wait(`!!${card}`);
    await js(`${card}.click()`);
    await wait(`document.querySelectorAll('.tpl-layout-item').length === ${style.layouts.length}`);
    const preview = () => win.webContents.mainFrame.frames.find(f => f.url.startsWith(style.layoutsUrl));
    await until(async () => {
      const frame = preview();
      return frame && await frame.executeJavaScript(
        `document.documentElement?.lang === 'en' && Number.isInteger(document.querySelector('deck-stage')?.index)
          && document.querySelectorAll('deck-stage > section').length === ${style.layouts.length}`
      );
    }, style.name + ' English preview');
    assert.equal(await preview().executeJavaScript(
      `/[一-龥]/.test(document.querySelector('deck-stage').textContent)`
    ), false, style.name);
    const issues = await js(`document.fonts.ready.then(() =>
      [...document.querySelectorAll('.tpl-layout-item__name, .tpl-layout-item__sub')]
        .filter(el => !el.clientWidth || el.scrollWidth > el.clientWidth + 1 || /[一-龥]/.test(el.textContent))
        .map(el => el.textContent)
    )`);
    assert.deepEqual(issues, [], 'Untranslated or clipped layout labels in ' + style.name);
    if (style === styles[0]) {
      // The gallery reloads a different document when its language changes.
      // A normal slide change, on the other hand, must stay in the same frame.
      const loadedAt = await preview().executeJavaScript('performance.timeOrigin');
      await js("document.querySelectorAll('.tpl-layout-item')[3].click()");
      for (const [step, locale] of ['en', 'zh-CN', 'en'].entries()) {
        if (uiLocale() !== locale) {
          await js(`window.api.updateSettings({ uiLanguage: '${locale}' })`);
          await language(locale);
        }
        const url = locale === 'en' ? style.layoutsUrl : style.layoutsUrl.split('?')[0];
        await until(async () => {
          const frame = win.webContents.mainFrame.frames.find(f => f.url.startsWith(url)
            && f.url.includes('lang=en') === (locale === 'en'));
          return frame && await frame.executeJavaScript(
            `document.documentElement?.lang === '${locale}' && document.querySelector('deck-stage')?.index === 3`
          );
        }, 'fourth slide in ' + locale);
        assert.ok(await js("document.querySelectorAll('.tpl-layout-item')[3].classList.contains('is-active')"));
        if (step === 0) assert.equal(await preview().executeJavaScript('performance.timeOrigin'), loadedAt);
      }
    }
    await js("document.querySelectorAll('.tpl-rail-nav__item')[1].click()");
    await wait("!!document.querySelector('.tpl-sheet-img')?.naturalWidth");
    assert.equal(await js("document.querySelector('.tpl-sheet-img').src"), style.previewUrl);
    await js("document.querySelectorAll('.tpl-rail-nav__item')[2].click()");
    await wait("document.querySelector('.tpl-group__body--md')?.innerText.includes('Final checks')");
    assert.equal(await js(`[...document.querySelectorAll('.tpl-group__body--md, .tpl-group__body--md *')]
      .some(el => el.clientWidth && el.scrollWidth > el.clientWidth + 1 || /[一-龥]/.test(el.innerText))`), false, style.name);
    await js("document.querySelectorAll('.tpl-rail-nav__item')[0].click()");
    await click('.tpl-close-btn');
    await wait("!document.querySelector('.tpl-close-btn')");
  }

  // Check the isolated studio:// runtime, including the very first load.
  await click('.sb-ppt-main');
  const getFrame = () => win.webContents.mainFrame.frames.find(f => f.url.startsWith('studio://project/') && f.url.includes('/deck/index.html'));
  await until(() => getFrame(), 'deck frame');
  const frame = getFrame();
  const guest = code => frame.executeJavaScript(code);
  const control = "document.querySelector('deck-stage')?.shadowRoot?.querySelector('.reset .label')?.textContent";
  await until(async () => await guest(control) === 'First', 'English slide controls');
  await guest("document.querySelector('deck-stage').shadowRoot.querySelector('.next').click()");
  await until(() => guest("document.querySelector('deck-stage')._index === 1"), 'second slide');
  const before = await guest("document.querySelector('deck-stage').innerText");
  assert.match(before, /[一-龥]/);
  await js("window.api.updateSettings({ uiLanguage: 'zh-CN' })");
  await language('zh-CN');
  await until(async () => await guest(control) === '首页', 'Chinese slide controls');
  await js("window.api.updateSettings({ uiLanguage: 'en' })");
  await language('en');
  await until(async () => await guest(control) === 'First', 'English slide controls after switch');
  assert.equal(await guest("document.querySelector('deck-stage')._index"), 1);
  assert.equal(await guest("document.querySelector('deck-stage').innerText"), before);

  // The short and long sync labels are independent messages. Keep the time
  // estimate and budget together even when editing in a narrow window.
  await js("document.querySelectorAll('.studio-step-btn')[2].click()");
  await wait("document.querySelector('.studio-sb-len')?.innerText.trim() === '125 words'");
  const checkScriptLayout = async () => {
    const errors = await js(`document.fonts.ready.then(() => {
      const bar = document.querySelector('.studio-sb-meta-bar');
      const estimate = bar.querySelectorAll('.studio-sb-len')[1].getBoundingClientRect();
      const budget = bar.querySelector('.studio-sb-budget-trigger,.studio-sb-budget-inline').getBoundingClientRect();
      const errors = [];
      if (budget.top >= estimate.bottom || budget.bottom <= estimate.top) errors.push('Budget wrapped');
      for (const el of bar.querySelectorAll('button,.studio-sb-row-actions')) {
        if (el.scrollWidth > el.clientWidth + 2 || el.getBoundingClientRect().right > bar.getBoundingClientRect().right + 1)
          errors.push(el.innerText);
      }
      const sync = document.querySelector('[aria-label="Sync to project"] .studio-action-label');
      if (!sync || (sync.getBoundingClientRect().width && !['Sync', 'Sync to project'].includes(sync.innerText))) errors.push('Sync label');
      return errors;
    })`);
    assert.deepEqual(errors, [], 'Script toolbar layout');
  };
  await checkScriptLayout();
  await click('.studio-sb-budget-trigger');
  await wait("!!document.querySelector('.studio-sb-budget-inline')");
  await checkScriptLayout();
  await click('.studio-sb-budget-inline__done');
  win.setSize(1440, 800);
  await delay(160);
  await checkScriptLayout();
  await click('.sb-foot-link');
  await click('.settings-nav__item');
  await wait(`!!document.querySelector('${row}')`);
  await choose(0, 'system', 'zh-CN');
  await wait("document.querySelector('.sb-foot-link').getAttribute('aria-label') === '设置'");
  console.log('Live language switch, defaults, settings layout, draft and persistence passed');
}

module.exports = { run };
