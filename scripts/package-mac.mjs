// Builds a standalone macOS .app bundle and drag-to-Applications .dmg
// Electron may need to download the pinned runtime on a fresh checkout.
import { writeThirdPartyLicenses } from './third-party-licenses.mjs';
import { execFileSync } from 'node:child_process';
import {
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { builtinModules } from 'node:module';
import { basename, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { permissionStringsUpdate } from './mac-permissions.mjs';

// Main-process runtime npm dependencies (renderer deps are bundled into build/renderer by Vite).
export const MAIN_RUNTIME_DEPS = ['parse5', 'jszip', 'echarts'];
// Dependencies referenced strictly behind non-macOS platform guards (bundled by package-win.mjs).
export const NON_MAC_ONLY_RUNTIME_DEPS = ['pdfjs-dist'];

// Official Electron Fuse V1 binary wire sentinel (32 ASCII bytes) followed by [version:uint8, count:uint8, flags:ASCII].
export const ELECTRON_FUSE_SENTINEL = 'dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX';
export const ELECTRON_FUSE_WIRE_VERSION = 1;

export const FUSE_V1_INDEX = {
  RunAsNode: 0,
  EnableCookieEncryption: 1,
  EnableNodeOptionsEnvironmentVariable: 2,
  EnableNodeCliInspectArguments: 3,
  EnableEmbeddedAsarIntegrityValidation: 4,
  OnlyLoadAppFromAsar: 5,
};

// Hardened production fuse policy for unpacked app packaging (keeps ASAR-only fuses disabled until app.asar is bundled).
export const RELEASE_FUSE_OVERRIDES = {
  [FUSE_V1_INDEX.RunAsNode]: false,
  [FUSE_V1_INDEX.EnableCookieEncryption]: true,
  [FUSE_V1_INDEX.EnableNodeOptionsEnvironmentVariable]: false,
  [FUSE_V1_INDEX.EnableNodeCliInspectArguments]: false,
};

const VALID_FUSE_BYTES = new Set([0x30, 0x31, 0x72]); // '0' | '1' | 'r'
const NODE_BUILTINS = new Set(builtinModules.flatMap((m) => [m, `node:${m}`]));

/**
 * Deterministically patches Electron V1 fuse bytes in-place inside an Electron Framework binary buffer.
 * Handles universal/fat Mach-O binaries by patching every sentinel slice.
 */
export function patchElectronFuseBuffer(buf, overrides = RELEASE_FUSE_OVERRIDES) {
  if (!Buffer.isBuffer(buf)) {
    throw new TypeError('patchElectronFuseBuffer expects a Node Buffer');
  }
  const sentinel = Buffer.from(ELECTRON_FUSE_SENTINEL, 'ascii');
  const entries = Object.entries(overrides).map(([k, v]) => [Number(k), Boolean(v)]);
  let searchFrom = 0;
  let patchedSlices = 0;
  let before = '';
  let after = '';

  while (true) {
    const idx = buf.indexOf(sentinel, searchFrom);
    if (idx === -1) break;
    const headerStart = idx + sentinel.length;
    if (headerStart + 2 > buf.length) {
      throw new Error(`Truncated Electron fuse header at offset ${idx}`);
    }
    const version = buf[headerStart];
    if (version !== ELECTRON_FUSE_WIRE_VERSION) {
      throw new Error(`Unsupported Electron fuse wire version ${version} (expected ${ELECTRON_FUSE_WIRE_VERSION})`);
    }
    const count = buf[headerStart + 1];
    const flagsStart = headerStart + 2;
    if (count < 4 || flagsStart + count > buf.length) {
      throw new Error(`Invalid Electron fuse count ${count} at offset ${idx}`);
    }
    for (let i = 0; i < count; i++) {
      if (!VALID_FUSE_BYTES.has(buf[flagsStart + i])) {
        throw new Error(`Corrupt Electron fuse byte 0x${buf[flagsStart + i].toString(16)} at index ${i}`);
      }
    }
    before = buf.subarray(flagsStart, flagsStart + count).toString('ascii');
    for (const [fuseIdx, enabled] of entries) {
      if (!Number.isInteger(fuseIdx) || fuseIdx < 0 || fuseIdx >= count) {
        throw new Error(`Electron fuse index ${fuseIdx} out of range (count=${count})`);
      }
      if (buf[flagsStart + fuseIdx] === 0x72) {
        throw new Error(`Electron fuse index ${fuseIdx} is marked removed ('r') and cannot be patched`);
      }
      buf[flagsStart + fuseIdx] = enabled ? 0x31 : 0x30;
    }
    after = buf.subarray(flagsStart, flagsStart + count).toString('ascii');
    patchedSlices += 1;
    searchFrom = flagsStart + count;
  }

  if (patchedSlices === 0) {
    throw new Error(`Electron fuse sentinel (${ELECTRON_FUSE_SENTINEL}) not found in binary`);
  }
  return { patchedSlices, before, after };
}

export function patchElectronFrameworkFuses(appPath, overrides = RELEASE_FUSE_OVERRIDES) {
  const candidates = [
    join(appPath, 'Contents', 'Frameworks', 'Electron Framework.framework', 'Versions', 'A', 'Electron Framework'),
    join(appPath, 'Contents', 'Frameworks', 'Electron Framework.framework', 'Electron Framework'),
  ];
  const fwPath = candidates.find((p) => existsSync(p));
  if (!fwPath) {
    throw new Error(`Electron Framework binary not found inside ${appPath}`);
  }
  const buf = readFileSync(fwPath);
  const result = patchElectronFuseBuffer(buf, overrides);
  writeFileSync(fwPath, buf);
  return { fwPath, ...result };
}

function packageNameFromSpecifier(spec) {
  if (!spec || spec.startsWith('.') || spec.startsWith('/') || spec === 'electron' || NODE_BUILTINS.has(spec)) {
    return null;
  }
  if (spec.startsWith('@')) {
    const parts = spec.split('/');
    return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : null;
  }
  return spec.split('/')[0];
}

/**
 * Scans compiled main-process JS files in `buildDir` (excluding `renderer/` and `*.test.js`)
 * and returns a map of external npm package -> Set of referencing relative files.
 * Matches `require(...)`, `require.resolve(...)`, and dynamic `import(...)` (ignoring property calls like `ObjC.import(...)`).
 */
export function findRequiredPackagesInBuildDir(buildDir) {
  const required = new Map();
  const depPatterns = [
    /(?<![.\w$])require(?:\s*\.\s*resolve)?\s*\(\s*['"]([^'"]+)['"]\s*(?:,|\))/g,
    /(?<![.\w$])import\s*\(\s*['"]([^'"]+)['"]\s*(?:,|\))/g,
  ];

  const walk = (dir, relPrefix = '') => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const name = entry.name;
      if (relPrefix === '' && name === 'renderer') continue;
      if (name === '.DS_Store' || name.endsWith('.test.js')) continue;
      const full = join(dir, name);
      const rel = relPrefix ? `${relPrefix}/${name}` : name;
      if (entry.isDirectory()) {
        walk(full, rel);
      } else if (entry.isFile() && (name.endsWith('.js') || name.endsWith('.mjs') || name.endsWith('.cjs'))) {
        const src = readFileSync(full, 'utf8');
        for (const re of depPatterns) {
          re.lastIndex = 0;
          let match;
          while ((match = re.exec(src)) !== null) {
            const pkgName = packageNameFromSpecifier(match[1]);
            if (!pkgName) continue;
            if (!required.has(pkgName)) required.set(pkgName, new Set());
            required.get(pkgName).add(rel);
          }
        }
      }
    }
  };

  walk(buildDir);
  return required;
}

export function verifyMainRuntimeDeps(
  buildDir,
  declaredDeps = MAIN_RUNTIME_DEPS,
  { allowOptionalPlatformDeps = declaredDeps === MAIN_RUNTIME_DEPS ? NON_MAC_ONLY_RUNTIME_DEPS : [] } = {},
) {
  const required = findRequiredPackagesInBuildDir(buildDir);
  const declared = new Set([...declaredDeps, ...allowOptionalPlatformDeps]);
  const missing = [];
  for (const [pkgName, files] of required.entries()) {
    if (!declared.has(pkgName)) {
      missing.push(`${pkgName} (imported by ${[...files].sort().join(', ')})`);
    }
  }
  if (missing.length > 0) {
    throw new Error(
      `MAIN_RUNTIME_DEPS is missing main-process runtime dependencies required by build/*.js: ${missing.join('; ')}`,
    );
  }
  return [...required.keys()].sort();
}

export function shouldExcludeRuntimeNodeModulesEntry(entryName, isDirectory) {
  if (!entryName || entryName === '.DS_Store') return true;
  if (isDirectory) {
    return entryName === 'types';
  }
  const lower = entryName.toLowerCase();
  return (
    lower.endsWith('.map') ||
    lower.endsWith('.d.ts') ||
    lower.endsWith('.d.mts') ||
    lower.endsWith('.d.cts')
  );
}

export function copyRuntimeNodeModuleDir(srcDir, dstDir) {
  const rootSrc = resolve(srcDir);
  mkdirSync(resolve(dstDir, '..'), { recursive: true });
  cpSync(rootSrc, dstDir, {
    recursive: true,
    filter: (srcPath) => {
      if (resolve(srcPath) === rootSrc) return true;
      const name = basename(srcPath);
      const isDir = lstatSync(srcPath).isDirectory();
      return !shouldExcludeRuntimeNodeModulesEntry(name, isDir);
    },
  });
}

function run(cmd, args, opts = {}) {
  execFileSync(cmd, args, { stdio: 'inherit', ...opts });
}

function setPlistString(plistPath, key, value) {
  execFileSync('plutil', ['-replace', key, '-string', value, plistPath], { stdio: 'inherit' });
}

function setPlistXml(plistPath, key, xmlFragment) {
  execFileSync('plutil', ['-replace', key, '-xml', xmlFragment, plistPath], { stdio: 'inherit' });
}

function removePlistKeyIfExists(plistPath, key) {
  try {
    execFileSync('plutil', ['-remove', key, plistPath], { stdio: 'ignore' });
  } catch {
    // Key not present — ignore.
  }
}

function collectRuntimeDeps(root, entryPackages) {
  const visited = new Set();
  const stack = [...entryPackages];
  while (stack.length > 0) {
    const name = stack.pop();
    if (!name || visited.has(name)) continue;
    const pkgJsonPath = join(root, 'node_modules', name, 'package.json');
    if (!existsSync(pkgJsonPath)) continue;
    visited.add(name);
    const meta = JSON.parse(readFileSync(pkgJsonPath, 'utf8'));
    for (const dep of Object.keys(meta.dependencies || {})) {
      if (!visited.has(dep)) stack.push(dep);
    }
    for (const dep of Object.keys(meta.optionalDependencies || {})) {
      if (!visited.has(dep) && existsSync(join(root, 'node_modules', dep, 'package.json'))) {
        stack.push(dep);
      }
    }
  }
  return [...visited].sort();
}

function copyBuildDir(srcDir, dstDir) {
  mkdirSync(dstDir, { recursive: true });
  for (const entry of readdirSync(srcDir, { withFileTypes: true })) {
    const name = entry.name;
    if (name === '.DS_Store' || name === 'app.log' || name === 'launch-env.json' || name.endsWith('.test.js')) {
      continue;
    }
    const src = join(srcDir, name);
    const dst = join(dstDir, name);
    if (entry.isDirectory()) {
      copyBuildDir(src, dst);
    } else if (entry.isFile()) {
      copyFileSync(src, dst);
    }
  }
}

function main() {
  if (process.platform !== 'darwin') {
    console.error('[package:mac] This script can only run on macOS.');
    process.exit(1);
  }

  const root = resolve(import.meta.dirname, '..');
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));

  const productName = pkg.productName || 'Auro';
  const version = pkg.version || '0.0.1';
  const arch = process.arch; // arm64 | x64
  const bundleId = 'local.prompter.app';
  const iconName = 'auro.icns';

  const electronApp = join(root, 'node_modules', 'electron', 'dist', 'Electron.app');
  const sourceIcon = join(root, 'assets', 'icon', iconName);
  const releaseDir = join(root, 'release');
  const appOutDir = join(releaseDir, `mac-${arch}`);
  const appPath = join(appOutDir, `${productName}.app`);
  const dmgPath = join(releaseDir, `${productName}-${version}-${arch}.dmg`);
  const dmgStagingDir = join(releaseDir, `.dmg-staging-${arch}`);

  console.log(`[package:mac] 1/6 Building TypeScript + Vite production bundle...`);
  run('npm', ['run', 'build'], { cwd: root });

  const verifiedDeps = verifyMainRuntimeDeps(join(root, 'build'), MAIN_RUNTIME_DEPS);
  console.log(`[package:mac] Verified main-process runtime deps: ${verifiedDeps.join(', ') || '(none)'}`);

  if (!existsSync(electronApp)) {
    run(process.execPath, [join(root, 'node_modules', 'electron', 'install.js')], { cwd: root });
  }
  if (!existsSync(electronApp)) {
    console.error(`[package:mac] Electron.app not found at ${electronApp}`);
    process.exit(1);
  }

  console.log(`[package:mac] 2/6 Assembling ${productName}.app (${arch})...`);
  rmSync(appPath, { recursive: true, force: true });
  mkdirSync(appOutDir, { recursive: true });
  run('ditto', [electronApp, appPath]);

  // Rename main executable Electron -> Auro
  const mainMacOsDir = join(appPath, 'Contents', 'MacOS');
  const oldMainBin = join(mainMacOsDir, 'Electron');
  const newMainBin = join(mainMacOsDir, productName);
  if (existsSync(oldMainBin)) {
    renameSync(oldMainBin, newMainBin);
  }

  // Rename Helper apps & update their Info.plist
  const frameworksDir = join(appPath, 'Contents', 'Frameworks');
  const helpers = [
    { oldApp: 'Electron Helper.app', oldBin: 'Electron Helper', newBin: `${productName} Helper`, suffix: 'helper' },
    { oldApp: 'Electron Helper (GPU).app', oldBin: 'Electron Helper (GPU)', newBin: `${productName} Helper (GPU)`, suffix: 'helper.GPU' },
    { oldApp: 'Electron Helper (Plugin).app', oldBin: 'Electron Helper (Plugin)', newBin: `${productName} Helper (Plugin)`, suffix: 'helper.Plugin' },
    { oldApp: 'Electron Helper (Renderer).app', oldBin: 'Electron Helper (Renderer)', newBin: `${productName} Helper (Renderer)`, suffix: 'helper.Renderer' },
  ];

  for (const h of helpers) {
    const oldHelperPath = join(frameworksDir, h.oldApp);
    if (!existsSync(oldHelperPath)) continue;
    const newHelperPath = join(frameworksDir, `${h.newBin}.app`);
    renameSync(oldHelperPath, newHelperPath);
    const oldBinPath = join(newHelperPath, 'Contents', 'MacOS', h.oldBin);
    const newBinPath = join(newHelperPath, 'Contents', 'MacOS', h.newBin);
    if (existsSync(oldBinPath)) renameSync(oldBinPath, newBinPath);
    const helperPlist = join(newHelperPath, 'Contents', 'Info.plist');
    setPlistString(helperPlist, 'CFBundleName', h.newBin);
    setPlistString(helperPlist, 'CFBundleDisplayName', h.newBin);
    setPlistString(helperPlist, 'CFBundleExecutable', h.newBin);
    setPlistString(helperPlist, 'CFBundleIdentifier', `${bundleId}.${h.suffix}`);
  }

  // Update icon & main Info.plist
  const appResourcesDir = join(appPath, 'Contents', 'Resources');
  permissionStringsUpdate(root, appResourcesDir)?.();
  if (existsSync(sourceIcon)) {
    copyFileSync(sourceIcon, join(appResourcesDir, iconName));
  }
  rmSync(join(appResourcesDir, 'electron.icns'), { force: true });
  rmSync(join(appResourcesDir, 'default_app.asar'), { force: true });

  const mainPlist = join(appPath, 'Contents', 'Info.plist');
  // Unpacked Contents/Resources/app mode has no app.asar to validate; remove stale default ElectronAsarIntegrity only when unpacked.
  if (!existsSync(join(appResourcesDir, 'app.asar'))) {
    removePlistKeyIfExists(mainPlist, 'ElectronAsarIntegrity');
  }
  removePlistKeyIfExists(mainPlist, 'CFBundleIconName');
  // Strip unused Electron boilerplate hardware permissions.
  removePlistKeyIfExists(mainPlist, 'NSCameraUsageDescription');
  removePlistKeyIfExists(mainPlist, 'NSBluetoothAlwaysUsageDescription');
  removePlistKeyIfExists(mainPlist, 'NSBluetoothPeripheralUsageDescription');
  // Replace global NSAllowsArbitraryLoads=true with strict ATS allowing only local loopback (Ollama/local ASR).
  setPlistXml(
    mainPlist,
    'NSAppTransportSecurity',
    '<dict><key>NSAllowsArbitraryLoads</key><false/><key>NSAllowsLocalNetworking</key><true/></dict>',
  );

  const mainPlistStrings = {
    CFBundleIdentifier: bundleId,
    CFBundleName: productName,
    CFBundleDisplayName: productName,
    CFBundleDevelopmentRegion: 'en',
    CFBundleExecutable: productName,
    CFBundleIconFile: iconName,
    CFBundleVersion: version,
    CFBundleShortVersionString: version,
    LSApplicationCategoryType: 'public.app-category.productivity',
    NSMicrophoneUsageDescription: '听取你的讲解语音以驱动提词跟随与会议转写',
    NSAudioCaptureUsageDescription: '在你启动线上会议录音后采集系统音频，用于录音和转写',
    NSScreenCaptureUsageDescription: '用于获取线上会议的系统音频，请在录制前征得参会者同意',
    NSAppleEventsUsageDescription: '读取并控制 PowerPoint 的放映',
  };
  for (const [key, value] of Object.entries(mainPlistStrings)) {
    setPlistString(mainPlist, key, value);
  }

  console.log(`[package:mac] 3/6 Copying application code, runtime resources, and hardening Electron Fuses...`);
  const appCodeDir = join(appResourcesDir, 'app');
  mkdirSync(appCodeDir, { recursive: true });

  const prodPkg = {
    name: pkg.name,
    productName,
    version,
    private: true,
    license: pkg.license,
    description: pkg.description,
    main: pkg.main,
  };
  writeFileSync(join(appCodeDir, 'package.json'), JSON.stringify(prodPkg, null, 2) + '\n');

  copyBuildDir(join(root, 'build'), join(appCodeDir, 'build'));

  const runtimeDeps = collectRuntimeDeps(root, MAIN_RUNTIME_DEPS);
  const appNodeModulesDir = join(appCodeDir, 'node_modules');
  mkdirSync(appNodeModulesDir, { recursive: true });
  for (const dep of runtimeDeps) {
    const src = join(root, 'node_modules', dep);
    const dst = join(appNodeModulesDir, dep);
    copyRuntimeNodeModuleDir(src, dst);
  }

  // Copy bundled PPT Studio styles & runtime scripts to Contents/Resources/ppt-studio
  const pptStudioSrc = join(root, 'resources', 'ppt-studio');
  const pptStudioDst = join(appResourcesDir, 'ppt-studio');
  if (existsSync(pptStudioSrc)) {
    run('ditto', [pptStudioSrc, pptStudioDst]);
  }

  writeThirdPartyLicenses(root, join(appResourcesDir, 'licenses'));
  const fuseResult = patchElectronFrameworkFuses(appPath, RELEASE_FUSE_OVERRIDES);
  console.log(
    `[package:mac] Patched Electron Fuses (${fuseResult.patchedSlices} slice(s)): ${fuseResult.before} -> ${fuseResult.after}`,
  );

  console.log(`[package:mac] 4/6 Ad-hoc code signing ${productName}.app...`);
  try {
    execFileSync('xattr', ['-cr', appPath], { stdio: 'ignore' });
  } catch {
    // Best-effort cleanup of extended attributes.
  }
  run('codesign', ['--force', '--deep', '--sign', '-', appPath]);

  console.log(`[package:mac] 5/6 Verifying bundle signature...`);
  run('codesign', ['--verify', '--deep', '--strict', appPath]);

  console.log(`[package:mac] 6/6 Creating compressed DMG installer...`);
  rmSync(dmgStagingDir, { recursive: true, force: true });
  rmSync(dmgPath, { force: true });
  mkdirSync(dmgStagingDir, { recursive: true });
  run('ditto', [appPath, join(dmgStagingDir, `${productName}.app`)]);
  symlinkSync('/Applications', join(dmgStagingDir, 'Applications'));

  try {
    run('hdiutil', [
      'create',
      '-volname',
      productName,
      '-srcfolder',
      dmgStagingDir,
      '-ov',
      '-format',
      'UDZO',
      dmgPath,
    ]);
  } finally {
    rmSync(dmgStagingDir, { recursive: true, force: true });
  }

  console.log(`\n[package:mac] Done!`);
  console.log(`  App: ${appPath}`);
  console.log(`  DMG: ${dmgPath}`);
}

const isDirectRun = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isDirectRun) {
  main();
}
