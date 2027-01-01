const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { app } = require('electron');

function configureProfile(root) {
  for (const key of ['appData', 'userData', 'sessionData']) app.setPath(key, root);
  for (const key of Object.keys(process.env)) {
    if (/API_KEY$|_TEST_ROOT$|^PROMPTER_DEV_URL$/.test(key)) delete process.env[key];
  }
  process.env.STUDIO_TEST_ROOT = path.join(root, 'studio');
  process.env.SETTINGS_TEST_ROOT = root;
  app.commandLine.appendSwitch('host-resolver-rules', 'MAP fonts.googleapis.com ~NOTFOUND, MAP fonts.gstatic.com ~NOTFOUND');
}

// Set paths before importing any application modules that read settings or initialize a session.
function chartSuite(name) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-' + name + '-'));
  configureProfile(root);
  require('../build/studio-protocol').registerStudioSchemePrivileges();
  app.on('window-all-closed', () => {});
  const [, directory] = process.argv.slice(1).filter(arg => !arg.startsWith('--'));
  const output = path.resolve(directory || root, name);
  fs.mkdirSync(output, { recursive: true });
  return {
    output,
    run(check) {
      app.whenReady().then(check).catch(error => {
        console.error(error);
        process.exitCode = 1;
      }).finally(() => {
        if (directory || !process.exitCode) {
          fs.rmSync(root, { recursive: true, force: true });
        }
        app.exit(process.exitCode || 0);
      });
    },
  };
}

module.exports = { configureProfile, chartSuite };
