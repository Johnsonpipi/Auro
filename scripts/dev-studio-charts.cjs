// npm run dev:charts -- [--review | --generate | --business | --finance | --resume=<profile>]
// --review seeds offline samples. The three outline modes use Codex CLI when generation is requested.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { globalShortcut } = require('electron');
const { configureProfile } = require('./studio-chart-env.cjs');

const dataFixture = process.argv.includes('--finance') ? require('./studio-finance-fixture.cjs') :
  process.argv.includes('--business') ? require('./studio-business-fixture.cjs') : undefined;
const generate = !!dataFixture || process.argv.includes('--generate');
const resume = process.argv.find(s => s.startsWith('--resume='))?.slice(9);
const root = resume || fs.mkdtempSync(path.join(os.tmpdir(), 'studio-chart-desktop-'));
const marker = path.join(root, '.chart-desktop-fixture');
if (resume) {
  assert.ok(fs.existsSync(marker) && path.basename(root).startsWith('studio-chart-desktop-'));
} else fs.writeFileSync(marker, '');
configureProfile(root);
const { StudioService } = require('../build/studio-service');
const { id, seed, seedOutline, seedReview } = require('./studio-chart-seed.cjs');

console.log('Isolated desktop profile:', root);
globalShortcut.register = () => true;
require('../build/ppt-export').listPresentations = async () => [];
require('../build/ppt-bridge').PowerPointBridge.prototype.start = () => {};
if (!resume) {
  if (generate) fs.writeFileSync(path.join(root, 'settings.json'), JSON.stringify({
    studioAgent: { engine: 'codex-cli', codexEffort: 'low' },
  }));
  const init = StudioService.prototype.init;
  StudioService.prototype.init = async function () {
    if (dataFixture) await require('../build/studio-store').saveStudioProject(dataFixture(id));
    else if (process.argv.includes('--review')) await seedReview();
    else await (generate ? seedOutline() : seed());
    return init.call(this);
  };
}
require('../build/main');
