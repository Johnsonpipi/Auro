// Run against the production renderer with npm run test:startup on a desktop.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');

if (!process.versions.electron) {
  for (const scenario of ['empty', 'existing']) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'auro-startup-'));
    try {
      const result = spawnSync(
        require('electron'),
        ['--use-mock-keychain', `--user-data-dir=${root}`, __filename, root, scenario],
        {
          stdio: 'inherit', timeout: 45000,
        },
      );
      if (result.error) throw result.error;
      assert.equal(result.status, 0, scenario);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
} else {
  const { app, BrowserWindow, globalShortcut } = require('electron');
  const [root, scenario] = process.argv.slice(-2);
  async function run() {
    for (const key of ['appData', 'userData', 'sessionData']) app.setPath(key, root);
    for (const key of Object.keys(process.env)) {
      if (/API_KEY$|_TEST_ROOT$|^PROMPTER_DEV_URL$/.test(key)) delete process.env[key];
    }
    assert.ok(!fs.existsSync(path.join(__dirname, '../build/launch-env.json')), 'Pending desktop launch');
    globalShortcut.register = () => true;
    require('../build/ppt-export').listPresentations = async () => [];
    require('../build/ppt-bridge').PowerPointBridge.prototype.start = () => {};
    const settings = require('../build/settings');
    const loadSettings = settings.loadSettings;
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    settings.loadSettings = async () => {
      entered.resolve();
      await release.promise;
      return loadSettings();
    };
    require('../build/main');
    await entered.promise;
    if (scenario === 'existing') await require('../build/wiki-store').createWiki({ name: 'Startup fixture' });
    app.emit('activate');
    app.emit('activate');
    assert.equal(BrowserWindow.getAllWindows().length, 0, 'Dock activation opened a window during initialization');
    release.resolve();

    const prepWindows = () => BrowserWindow.getAllWindows().filter(w => w.webContents.getURL().endsWith('/prep.html'));
    for (let i = 0; i < 150; i++) {
      const [win] = prepWindows();
      if (win && !win.webContents.isLoadingMainFrame() &&
          await win.webContents.executeJavaScript("!!document.querySelector('.studio-hub-proj-pill__btn')")) {
        const names = await win.webContents.executeJavaScript('window.api.getWikiState().then(s => s.wikis.map(w => w.name))');
        assert.deepEqual(names, scenario === 'existing' ? ['Startup fixture'] : []);
        win.hide();
        app.emit('activate');
        assert.ok(win.isVisible());
        assert.deepEqual(prepWindows().map(w => w.id), [win.id]);
        console.log(`Cold startup passed (${scenario})`);
        return;
      }
      await delay(100);
    }
    throw new Error('Project picker did not render on first load');
  }
  run().then(() => app.quit()).catch(error => { console.error(error); app.exit(1); });
}
