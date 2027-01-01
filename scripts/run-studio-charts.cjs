// npm run test:charts -- [output-directory] compiles the main process once.
// Each suite gets a fresh Electron process, settings and studio directory.
const { execFileSync } = require('node:child_process');
const path = require('node:path');
const electron = require('electron');

const [selection, ...args] = process.argv.slice(2);
const suites = {
  column: ['test-studio-charts.cjs'],
  business: ['test-studio-business.cjs'],
  finance: ['test-studio-business.cjs', '--finance'],
  edit: ['test-studio-chart-edit.cjs'],
  showcase: ['test-studio-showcase.cjs'],
  templates: ['test-template-previews.cjs'],
};
const defaultSuites = ['column', 'business', 'finance', 'edit', 'showcase'];

if (selection === 'edit' && args.includes('--desktop')) {
  // Keep the original desktop command usable while directing it to the dedicated entry point.
  execFileSync(process.execPath, [process.env.npm_execpath, 'run', 'dev:charts', '--', ...args.filter(a => a !== '--desktop')], { stdio: 'inherit' });
} else {
  execFileSync(process.execPath, [require.resolve('typescript/bin/tsc'), '-p', 'tsconfig.build.json'], { stdio: 'inherit' });
  for (const name of selection === 'all' ? defaultSuites : [selection]) {
    const [script, ...flags] = suites[name];
    console.log('Running chart suite:', name);
    execFileSync(electron, ['--use-mock-keychain', path.join(__dirname, script), ...flags, ...args], { stdio: 'inherit' });
  }
}
