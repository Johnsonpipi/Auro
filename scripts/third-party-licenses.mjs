// Prepare the actual license texts from the lockfile and installed packages.
// This step does not contact a registry or run package scripts.
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

function readText(path) {
  return readFileSync(path, 'utf8').trim();
}

function noticesFor(root, dir, name) {
  const path = join(root, dir);
  if (name === '@remixicon/react') return readText(join(root, 'licenses/RemixIcon.txt'));
  if (name === '@ant-design/icons-svg') return readText(join(root, 'node_modules/@ant-design/icons/LICENSE'));
  if (name.startsWith('@napi-rs/canvas-')) return readText(join(root, 'node_modules/@napi-rs/canvas/LICENSE'));
  const files = readdirSync(path).filter(file => /^(licen[cs]e|copying|notice|copyright)([._-]|$)/i.test(file));
  const texts = new Set(files.sort().map(file => readText(join(path, file))));
  if (name === 'is-mobile' || name === 'isarray') {
    const text = readText(join(path, 'README.md')).split(/^## License\s*$/im)[1];
    if (text) texts.add(text.replaceAll('&lt;', '<').replaceAll('&gt;', '>').trim());
  }
  if (name === 'pako') {
    // Its bundled port of zlib has a separate notice in the source header.
    const header = readText(join(path, 'lib/zlib/deflate.js')).match(/^\/\/ \(C\) 1995[\s\S]*?source distribution\./m);
    if (!header) throw Error('Check the pako zlib notice before packaging');
    texts.add(header[0]);
  }
  if (!texts.size) throw Error('Missing license text for ' + name);
  return Array.from(texts).join('\n\n');
}

export function writeThirdPartyLicenses(root, destination) {
  const lock = JSON.parse(readText(join(root, 'package-lock.json')));
  const entries = [];
  for (const [dir, pkg] of Object.entries(lock.packages)) {
    if (!dir || pkg.dev) continue;
    const manifest = join(root, dir, 'package.json');
    if (pkg.optional && !existsSync(manifest)) continue;
    const { name, version } = JSON.parse(readText(manifest));
    if (version !== pkg.version) throw Error('Run npm ci before packaging ' + name);
    entries.push([name + ' ' + version + ' (' + pkg.license + ')', noticesFor(root, dir, name)]);
  }
  mkdirSync(destination, { recursive: true });
  copyFileSync(join(root, 'LICENSE'), join(destination, 'LICENSE'));
  const notices = readText(join(root, 'THIRD_PARTY_NOTICES.md'))
    .replaceAll('](licenses/', '](')
    .replace(/\[([^\]]+)\]\(((?:scripts|resources|electron)\/[^)]+|package-lock\.json|vite\.config\.mts)\)/g, '$1 (source: $2)');
  writeFileSync(join(destination, 'THIRD_PARTY_NOTICES.md'), notices + '\n');
  const runtime = resolve(root, 'node_modules/electron/dist');
  copyFileSync(join(runtime, 'LICENSE'), join(destination, 'LICENSE.electron.txt'));
  copyFileSync(join(runtime, 'LICENSES.chromium.html'), join(destination, 'LICENSES.chromium.html'));
  for (const name of ['RemixIcon.txt', 'lieflat-less-ai-tone.txt']) {
    copyFileSync(join(root, 'licenses', name), join(destination, name));
  }
  writeFileSync(join(destination, 'LICENSES.npm.txt'),
    entries.map(([name, text]) => name + '\n' + '='.repeat(name.length) + '\n\n' + text + '\n').join('\n\n'));
}
