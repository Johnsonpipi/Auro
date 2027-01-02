// Builds a Windows x64 application bundle (`release/Auro-win32-x64/`) AND a standalone NSIS installer
// (`release/Auro-<version>-Setup-x64.exe`) with custom icon, Start Menu / Desktop shortcuts, and uninstaller.
// Works natively on Windows or cross-packaged from macOS/Linux (requires `makensis` for the Setup.exe).
import { execFileSync } from 'node:child_process';
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  copyRuntimeNodeModuleDir,
  findRequiredPackagesInBuildDir,
  MAIN_RUNTIME_DEPS,
  patchElectronFuseBuffer,
  RELEASE_FUSE_OVERRIDES,
  shouldExcludeRuntimeNodeModulesEntry,
  verifyMainRuntimeDeps,
} from './package-mac.mjs';
import { writeThirdPartyLicenses } from './third-party-licenses.mjs';

export {
  copyRuntimeNodeModuleDir,
  findRequiredPackagesInBuildDir,
  MAIN_RUNTIME_DEPS,
  patchElectronFuseBuffer,
  RELEASE_FUSE_OVERRIDES,
  shouldExcludeRuntimeNodeModulesEntry,
  verifyMainRuntimeDeps,
};

// Windows main-process runtime deps include `pdfjs-dist` (resolved dynamically via `require.resolve('pdfjs-dist/package.json')`
// in `electron/pdf-slides.ts` and `electron/pdf-image.ts` on non-macOS platforms).
export const WIN_RUNTIME_DEPS = [...new Set([...MAIN_RUNTIME_DEPS, 'pdfjs-dist'])];

// Optional native packages not required on Windows (e.g. pdfjs-dist's optional `@napi-rs/canvas`,
// since Windows PDF rendering uses Electron's offscreen BrowserWindow DOM canvas) or foreign-OS native binaries.
const FOREIGN_PLATFORM_PKG_RE = /(?:^|[-/])(darwin|linux|freebsd|openbsd|sunos|android)(?:[-/]|$)/i;

export function shouldBundleWinDep(pkgName) {
  if (!pkgName) return false;
  if (pkgName === '@napi-rs/canvas' || pkgName.startsWith('@napi-rs/canvas-')) return false;
  if (FOREIGN_PLATFORM_PKG_RE.test(pkgName)) return false;
  return true;
}

export function parseVersionTuple(version) {
  const parts = String(version || '0.0.1')
    .replace(/^v/i, '')
    .split(/[^\d]+/)
    .filter(Boolean)
    .slice(0, 4)
    .map((n) => Math.max(0, Math.min(65535, Number.parseInt(n, 10) || 0)));
  while (parts.length < 4) parts.push(0);
  return parts;
}

function runNpmBuild(root) {
  const npmExecPath = process.env.npm_execpath;
  if (npmExecPath && existsSync(npmExecPath)) {
    execFileSync(process.execPath, [npmExecPath, 'run', 'build'], { cwd: root, stdio: 'inherit' });
    return;
  }
  if (process.platform === 'win32') {
    const comSpec = process.env.ComSpec || process.env.COMSPEC || 'cmd.exe';
    execFileSync(comSpec, ['/d', '/s', '/c', 'npm run build'], { cwd: root, stdio: 'inherit' });
    return;
  }
  execFileSync('npm', ['run', 'build'], { cwd: root, stdio: 'inherit' });
}

function collectRuntimeDeps(root, entryPackages) {
  const visited = new Set();
  const stack = [...entryPackages];
  while (stack.length > 0) {
    const name = stack.pop();
    if (!name || visited.has(name) || !shouldBundleWinDep(name)) continue;
    const pkgJsonPath = join(root, 'node_modules', name, 'package.json');
    if (!existsSync(pkgJsonPath)) continue;
    visited.add(name);
    const meta = JSON.parse(readFileSync(pkgJsonPath, 'utf8'));
    for (const dep of Object.keys(meta.dependencies || {})) {
      if (!visited.has(dep) && shouldBundleWinDep(dep)) stack.push(dep);
    }
    for (const dep of Object.keys(meta.optionalDependencies || {})) {
      if (
        !visited.has(dep) &&
        shouldBundleWinDep(dep) &&
        existsSync(join(root, 'node_modules', dep, 'package.json'))
      ) {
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

function computeDirSizeBytes(dir) {
  let total = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      total += computeDirSizeBytes(full);
    } else if (entry.isFile()) {
      total += statSync(full).size;
    }
  }
  return total;
}

export function patchWindowsExeFuses(exePath, overrides = RELEASE_FUSE_OVERRIDES) {
  if (!existsSync(exePath)) {
    throw new Error(`Windows Electron executable not found at ${exePath}`);
  }
  const buf = readFileSync(exePath);
  const result = patchElectronFuseBuffer(buf, overrides);
  writeFileSync(exePath, buf);
  return { exePath, ...result };
}

export async function patchWindowsExeMetadata(
  exePath,
  { iconPath, productName = 'Auro', version = '0.1.0', description = 'Auro', chineseDescription, companyName = 'Auro' } = {},
) {
  if (!existsSync(exePath)) {
    throw new Error(`Windows Electron executable not found at ${exePath}`);
  }
  const { Data, NtExecutable, NtExecutableResource, Resource } = await import('resedit');
  const buf = readFileSync(exePath);
  const exe = NtExecutable.from(buf, { ignoreCert: true });
  const res = NtExecutableResource.from(exe);

  let iconReplaced = false;
  if (iconPath && existsSync(iconPath)) {
    const iconFile = Data.IconFile.from(readFileSync(iconPath));
    const existingGroups = Resource.IconGroupEntry.fromEntries(res.entries);
    const groupId = existingGroups[0]?.id ?? 1;
    const groupLang = existingGroups[0]?.lang ?? 1033;
    Resource.IconGroupEntry.replaceIconsForResource(
      res.entries,
      groupId,
      groupLang,
      iconFile.icons.map((item) => item.data),
    );
    iconReplaced = true;
  }

  const [major, minor, patch, build] = parseVersionTuple(version);
  const versionTupleStr = `${major}.${minor}.${patch}.${build}`;
  const viList = Resource.VersionInfo.fromEntries(res.entries);
  const vi = viList[0] ?? Resource.VersionInfo.createEmpty();
  // Explorer and Task Manager read PE version strings before Auro starts.
  const langEntry = vi.getAllLanguagesForStringValues().find(entry => entry.lang === 1033) ?? { lang: 1033, codepage: 1200 };
  vi.setFileVersion(major, minor, patch, build, langEntry.lang);
  vi.setProductVersion(major, minor, patch, build, langEntry.lang);
  const metadata = {
    CompanyName: companyName,
    FileDescription: description,
    FileVersion: versionTupleStr,
    InternalName: productName,
    LegalCopyright: `Copyright (C) ${new Date().getFullYear()} ${companyName}`,
    OriginalFilename: `${productName}.exe`,
    ProductName: productName,
    ProductVersion: version,
  };
  vi.setStringValues(langEntry, metadata);
  if (chineseDescription) {
    vi.setStringValues({ lang: 2052, codepage: 1200 }, { ...metadata, FileDescription: chineseDescription });
  }
  vi.outputToResourceEntries(res.entries);

  res.outputResource(exe);
  writeFileSync(exePath, Buffer.from(exe.generate()));
  return { exePath, iconReplaced, version: versionTupleStr };
}

export function resolveWindowsElectronDist(
  root,
  { platform = process.platform, env = process.env, arch = 'x64', homeDir = homedir() } = {},
) {
  const explicitDist = (env.ELECTRON_WIN_DIST || '').trim();
  if (explicitDist) {
    const resolved = resolve(explicitDist);
    if (existsSync(join(resolved, 'electron.exe'))) {
      return { kind: 'dir', path: resolved };
    }
    return {
      kind: 'missing',
      reason: `ELECTRON_WIN_DIST (${resolved}) does not contain electron.exe.`,
    };
  }

  const explicitZip = (env.ELECTRON_WIN_ZIP || '').trim();
  if (explicitZip) {
    const resolvedZip = resolve(explicitZip);
    if (existsSync(resolvedZip)) {
      return { kind: 'zip', path: resolvedZip };
    }
    return {
      kind: 'missing',
      reason: `ELECTRON_WIN_ZIP (${resolvedZip}) does not exist.`,
    };
  }

  const localDist = join(root, 'node_modules', 'electron', 'dist');
  if (existsSync(join(localDist, 'electron.exe'))) {
    return { kind: 'dir', path: localDist };
  }

  if (platform === 'win32') {
    return { kind: 'download-local', path: localDist };
  }

  let electronVersion = 'latest';
  try {
    const pkg = JSON.parse(readFileSync(join(root, 'node_modules', 'electron', 'package.json'), 'utf8'));
    if (pkg.version) electronVersion = pkg.version;
  } catch {
    // ignore
  }

  // Auto-discover cached Windows Electron zip in standard Electron cache directories.
  const zipFileName = `electron-v${electronVersion}-win32-${arch}.zip`;
  const cachedZipCandidates = [
    join(homeDir, 'Library', 'Caches', 'electron', zipFileName),
    join(homeDir, '.cache', 'electron', zipFileName),
  ];
  for (const candidate of cachedZipCandidates) {
    if (existsSync(candidate)) {
      return { kind: 'zip', path: candidate };
    }
  }

  return {
    kind: 'missing',
    reason: [
      `Windows Electron runtime (electron.exe) is not present on ${platform}.`,
      `Run \`npm run package:win\` natively on Windows, OR cross-package from ${platform} by downloading`,
      `\`${zipFileName}\` from https://github.com/electron/electron/releases`,
      `into \`~/Library/Caches/electron/${zipFileName}\` or setting \`ELECTRON_WIN_ZIP=/path/to/${zipFileName}\`.`,
    ].join('\n  '),
  };
}

export function findMakensis({ platform = process.platform, env = process.env } = {}) {
  const explicit = (env.MAKENSIS_BIN || '').trim();
  if (explicit && existsSync(explicit)) return explicit;

  const candidates =
    platform === 'win32'
      ? [
          'C:\\Program Files (x86)\\NSIS\\makensis.exe',
          'C:\\Program Files\\NSIS\\makensis.exe',
          'makensis.exe',
        ]
      : ['/opt/homebrew/bin/makensis', '/usr/local/bin/makensis', '/usr/bin/makensis', 'makensis'];

  for (const candidate of candidates) {
    if (candidate.includes('/') || candidate.includes('\\')) {
      if (existsSync(candidate)) return candidate;
      continue;
    }
    try {
      execFileSync(candidate, ['-VERSION'], { stdio: 'ignore' });
      return candidate;
    } catch {
      // keep searching
    }
  }
  return null;
}

export function escapeNsisStr(value) {
  return String(value).replace(/\$/g, '$$$$').replace(/"/g, '$\\"');
}

function toNsisHostPath(p) {
  return process.platform === 'win32' ? p : p.replace(/\\/g, '/');
}

export function renderNsisScript({
  productName,
  version,
  description,
  publisher = 'Auro',
  sourceDir,
  outputExe,
  iconPath,
  estimatedSizeKb = 400000,
  installedFiles = [],
  installedDirs = [],
}) {
  const [major, minor, patch, build] = parseVersionTuple(version);
  const viVersion = `${major}.${minor}.${patch}.${build}`;
  const exeName = `${productName}.exe`;
  const uninstallerName = `Uninstall ${productName}.exe`;
  const regKey = `Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${productName}`;
  const safeProduct = escapeNsisStr(productName);
  const safeDesc = escapeNsisStr(description || productName);
  const safePublisher = escapeNsisStr(publisher);
  const safeVersion = escapeNsisStr(version);

  // Explicit uninstall list prevents `RMDir /r "$INSTDIR"` from ever wiping unrelated files
  // if a user chose an existing non-empty folder as the install directory.
  const uninstallDirLines = installedDirs
    .map((dir) => `  RMDir /r "$INSTDIR\\${escapeNsisStr(dir)}"`)
    .join('\n');
  const uninstallFileLines = installedFiles
    .map((file) => `  Delete "$INSTDIR\\${escapeNsisStr(file)}"`)
    .join('\n');

  const iconDefines =
    iconPath && existsSync(iconPath)
      ? `!define MUI_ICON "${escapeNsisStr(toNsisHostPath(iconPath))}"\n!define MUI_UNICON "${escapeNsisStr(toNsisHostPath(iconPath))}"`
      : '';

  return `; Auto-generated by scripts/package-win.mjs — NSIS 3 Unicode Installer for ${safeProduct}
Unicode true
SetCompressor /SOLID lzma

!include "MUI2.nsh"

!define APP_NAME "${safeProduct}"
!define APP_VERSION "${safeVersion}"
!define APP_PUBLISHER "${safePublisher}"
!define APP_DESC "${safeDesc}"
!define APP_EXE "${escapeNsisStr(exeName)}"
!define UNINSTALLER_EXE "${escapeNsisStr(uninstallerName)}"
!define UNINSTALL_REG_KEY "${escapeNsisStr(regKey)}"

Name "\${APP_NAME} \${APP_VERSION}"
OutFile "${escapeNsisStr(toNsisHostPath(outputExe))}"
InstallDir "$LOCALAPPDATA\\Programs\\\${APP_NAME}"
InstallDirRegKey HKCU "\${UNINSTALL_REG_KEY}" "InstallLocation"
RequestExecutionLevel user
ShowInstDetails show
ShowUnInstDetails show

VIProductVersion "${viVersion}"
VIFileVersion "${viVersion}"

${iconDefines}
!define MUI_ABORTWARNING
!define MUI_FINISHPAGE_RUN "$INSTDIR\\\${APP_EXE}"

!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_COMPONENTS
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH

!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES

!insertmacro MUI_LANGUAGE "SimpChinese"
!insertmacro MUI_LANGUAGE "English"

VIAddVersionKey /LANG=\${LANG_SIMPCHINESE} "ProductName" "\${APP_NAME}"
VIAddVersionKey /LANG=\${LANG_SIMPCHINESE} "FileDescription" "\${APP_NAME} 安装程序"
VIAddVersionKey /LANG=\${LANG_SIMPCHINESE} "CompanyName" "\${APP_PUBLISHER}"
VIAddVersionKey /LANG=\${LANG_SIMPCHINESE} "FileVersion" "${viVersion}"
VIAddVersionKey /LANG=\${LANG_SIMPCHINESE} "ProductVersion" "\${APP_VERSION}"
VIAddVersionKey /LANG=\${LANG_SIMPCHINESE} "LegalCopyright" "Copyright (C) ${new Date().getFullYear()} \${APP_PUBLISHER}"

VIAddVersionKey /LANG=\${LANG_ENGLISH} "ProductName" "\${APP_NAME}"
VIAddVersionKey /LANG=\${LANG_ENGLISH} "FileDescription" "\${APP_NAME} Setup"
VIAddVersionKey /LANG=\${LANG_ENGLISH} "CompanyName" "\${APP_PUBLISHER}"
VIAddVersionKey /LANG=\${LANG_ENGLISH} "FileVersion" "${viVersion}"
VIAddVersionKey /LANG=\${LANG_ENGLISH} "ProductVersion" "\${APP_VERSION}"
VIAddVersionKey /LANG=\${LANG_ENGLISH} "LegalCopyright" "Copyright (C) ${new Date().getFullYear()} \${APP_PUBLISHER}"

LangString AuroCore \${LANG_SIMPCHINESE} "\${APP_NAME} 主程序（必需）"
LangString AuroCore \${LANG_ENGLISH} "\${APP_NAME} (required)"
LangString AuroShortcut \${LANG_SIMPCHINESE} "创建桌面快捷方式"
LangString AuroShortcut \${LANG_ENGLISH} "Create a desktop shortcut"
LangString AuroUninstall \${LANG_SIMPCHINESE} "卸载 \${APP_NAME}"
LangString AuroUninstall \${LANG_ENGLISH} "Uninstall \${APP_NAME}"

Section "$(AuroCore)" SecMain
  SectionIn RO
  SetShellVarContext current

  ; Close any running instance cleanly before upgrading/overwriting files
  nsExec::ExecToStack 'taskkill /F /IM "\${APP_EXE}" /T'
  Pop $0
  Pop $1
  Sleep 350

  ; Remove previous app bundle code and bundled PPT Studio templates before extracting new version (preserves userData in %APPDATA%)
  RMDir /r "$INSTDIR\\resources\\app"
  RMDir /r "$INSTDIR\\resources\\ppt-studio"

  SetOutPath "$INSTDIR"
  File /r "${escapeNsisStr(toNsisHostPath(sourceDir))}/*"

  ; Start Menu shortcuts (remove prior locale's uninstall shortcut on cross-language upgrade)
  CreateDirectory "$SMPROGRAMS\\\${APP_NAME}"
  Delete "$SMPROGRAMS\\\${APP_NAME}\\卸载 \${APP_NAME}.lnk"
  Delete "$SMPROGRAMS\\\${APP_NAME}\\Uninstall \${APP_NAME}.lnk"
  CreateShortCut "$SMPROGRAMS\\\${APP_NAME}\\\${APP_NAME}.lnk" "$INSTDIR\\\${APP_EXE}" "" "$INSTDIR\\\${APP_EXE}" 0
  CreateShortCut "$SMPROGRAMS\\\${APP_NAME}\\$(AuroUninstall).lnk" "$INSTDIR\\\${UNINSTALLER_EXE}" "" "$INSTDIR\\\${UNINSTALLER_EXE}" 0

  ; Write uninstaller and Windows Apps & Features metadata
  WriteUninstaller "$INSTDIR\\\${UNINSTALLER_EXE}"
  WriteRegStr HKCU "\${UNINSTALL_REG_KEY}" "DisplayName" "\${APP_NAME}"
  WriteRegStr HKCU "\${UNINSTALL_REG_KEY}" "DisplayVersion" "\${APP_VERSION}"
  WriteRegStr HKCU "\${UNINSTALL_REG_KEY}" "Publisher" "\${APP_PUBLISHER}"
  WriteRegStr HKCU "\${UNINSTALL_REG_KEY}" "DisplayIcon" "$INSTDIR\\\${APP_EXE},0"
  WriteRegStr HKCU "\${UNINSTALL_REG_KEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "\${UNINSTALL_REG_KEY}" "UninstallString" '"$INSTDIR\\\${UNINSTALLER_EXE}"'
  WriteRegStr HKCU "\${UNINSTALL_REG_KEY}" "QuietUninstallString" '"$INSTDIR\\\${UNINSTALLER_EXE}" /S'
  WriteRegDWORD HKCU "\${UNINSTALL_REG_KEY}" "NoModify" 1
  WriteRegDWORD HKCU "\${UNINSTALL_REG_KEY}" "NoRepair" 1
  WriteRegDWORD HKCU "\${UNINSTALL_REG_KEY}" "EstimatedSize" ${Math.max(1, Math.round(estimatedSizeKb))}
SectionEnd

Section "$(AuroShortcut)" SecDesktop
  SetShellVarContext current
  CreateShortCut "$DESKTOP\\\${APP_NAME}.lnk" "$INSTDIR\\\${APP_EXE}" "" "$INSTDIR\\\${APP_EXE}" 0
SectionEnd

LangString DESC_SecMain \${LANG_SIMPCHINESE} "安装 \${APP_NAME} 主程序及运行环境。"
LangString DESC_SecDesktop \${LANG_SIMPCHINESE} "在桌面创建 \${APP_NAME} 快捷方式。"
LangString DESC_SecMain \${LANG_ENGLISH} "Install \${APP_NAME} application files."
LangString DESC_SecDesktop \${LANG_ENGLISH} "Create a desktop shortcut for \${APP_NAME}."

!insertmacro MUI_FUNCTION_DESCRIPTION_BEGIN
  !insertmacro MUI_DESCRIPTION_TEXT \${SecMain} $(DESC_SecMain)
  !insertmacro MUI_DESCRIPTION_TEXT \${SecDesktop} $(DESC_SecDesktop)
!insertmacro MUI_FUNCTION_DESCRIPTION_END

Section "Uninstall"
  SetShellVarContext current

  nsExec::ExecToStack 'taskkill /F /IM "\${APP_EXE}" /T'
  Pop $0
  Pop $1
  Sleep 350

  ; Remove shortcuts
  Delete "$DESKTOP\\\${APP_NAME}.lnk"
  Delete "$SMPROGRAMS\\\${APP_NAME}\\\${APP_NAME}.lnk"
  Delete "$SMPROGRAMS\\\${APP_NAME}\\卸载 \${APP_NAME}.lnk"
  Delete "$SMPROGRAMS\\\${APP_NAME}\\Uninstall \${APP_NAME}.lnk"
  RMDir "$SMPROGRAMS\\\${APP_NAME}"

  ; Remove only installed application directories and files (keeps user data in %APPDATA% safe)
${uninstallDirLines}
${uninstallFileLines}
  Delete "$INSTDIR\\\${UNINSTALLER_EXE}"
  RMDir "$INSTDIR"

  DeleteRegKey HKCU "\${UNINSTALL_REG_KEY}"
SectionEnd
`;
}

function extractZip(zipPath, targetDir) {
  mkdirSync(targetDir, { recursive: true });
  if (process.platform === 'win32') {
    const ps = 'powershell.exe';
    execFileSync(
      ps,
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        'Expand-Archive -LiteralPath $env:AURO_ZIP_SRC -DestinationPath $env:AURO_ZIP_DST -Force',
      ],
      {
        stdio: 'inherit',
        env: { ...process.env, AURO_ZIP_SRC: zipPath, AURO_ZIP_DST: targetDir },
      },
    );
    return;
  }
  execFileSync('unzip', ['-qo', zipPath, '-d', targetDir], { stdio: 'inherit' });
}

async function main() {
  const root = resolve(import.meta.dirname, '..');
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));

  const productName = pkg.productName || 'Auro';
  const version = pkg.version || '0.0.1';
  const description = pkg.description || productName;
  const arch = (process.env.WIN_ARCH || (process.platform === 'win32' ? process.arch : 'x64')).trim() || 'x64';
  const skipInstaller =
    process.argv.includes('--no-installer') || process.env.WIN_SKIP_INSTALLER === '1';

  const electronSource = resolveWindowsElectronDist(root, { arch });
  if (electronSource.kind === 'missing') {
    console.error(`[package:win] Cannot package Windows build:\n  ${electronSource.reason}`);
    process.exit(1);
  }

  let makensisBin = null;
  if (!skipInstaller) {
    makensisBin = findMakensis();
    if (!makensisBin) {
      console.error(
        `[package:win] NSIS (makensis) is required to build the Windows Setup.exe installer.\n` +
          `  Install NSIS (macOS: \`brew install makensis\`, Windows: https://nsis.sourceforge.io/) or pass \`--no-installer\`.`,
      );
      process.exit(1);
    }
  }

  const releaseDir = join(root, 'release');
  const outDir = join(releaseDir, `${productName}-win32-${arch}`);
  const installerExe = join(releaseDir, `${productName}-${version}-Setup-${arch}.exe`);

  console.log(`[package:win] 1/6 Building TypeScript + Vite production bundle...`);
  runNpmBuild(root);

  const verifiedDeps = verifyMainRuntimeDeps(join(root, 'build'), WIN_RUNTIME_DEPS);
  console.log(`[package:win] Verified main-process runtime deps: ${verifiedDeps.join(', ') || '(none)'}`);

  let distDir = electronSource.path;
  if (electronSource.kind === 'download-local') {
    console.log(`[package:win] Downloading Windows Electron runtime...`);
    execFileSync(process.execPath, [join(root, 'node_modules', 'electron', 'cli.js'), '--version'], {
      stdio: 'inherit',
    });
    if (!existsSync(join(distDir, 'electron.exe'))) {
      console.error(`[package:win] electron.exe not found at ${distDir}`);
      process.exit(1);
    }
  }

  console.log(`[package:win] 2/6 Assembling ${productName}-win32-${arch}...`);
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });

  if (electronSource.kind === 'zip') {
    extractZip(electronSource.path, outDir);
  } else {
    cpSync(distDir, outDir, { recursive: true });
  }

  const oldExe = join(outDir, 'electron.exe');
  const newExe = join(outDir, `${productName}.exe`);
  if (!existsSync(oldExe)) {
    console.error(`[package:win] Expected electron.exe inside ${outDir} after extracting runtime.`);
    process.exit(1);
  }
  renameSync(oldExe, newExe);

  const resourcesDir = join(outDir, 'resources');
  rmSync(join(resourcesDir, 'default_app.asar'), { force: true });

  console.log(`[package:win] 3/6 Copying application code, runtime deps, and resources...`);
  const appCodeDir = join(resourcesDir, 'app');
  mkdirSync(appCodeDir, { recursive: true });

  const prodPkg = {
    name: pkg.name,
    productName,
    version,
    private: true,
    description,
    main: pkg.main,
  };
  writeFileSync(join(appCodeDir, 'package.json'), JSON.stringify(prodPkg, null, 2) + '\n');

  copyBuildDir(join(root, 'build'), join(appCodeDir, 'build'));

  const runtimeDeps = collectRuntimeDeps(root, WIN_RUNTIME_DEPS);
  const appNodeModulesDir = join(appCodeDir, 'node_modules');
  mkdirSync(appNodeModulesDir, { recursive: true });
  for (const dep of runtimeDeps) {
    const src = join(root, 'node_modules', dep);
    const dst = join(appNodeModulesDir, dep);
    copyRuntimeNodeModuleDir(src, dst);
  }

  // Copy bundled PPT Studio styles & runtime scripts to resources/ppt-studio
  const pptStudioSrc = join(root, 'resources', 'ppt-studio');
  const pptStudioDst = join(resourcesDir, 'ppt-studio');
  if (existsSync(pptStudioSrc)) {
    cpSync(pptStudioSrc, pptStudioDst, { recursive: true });
  }

  // Copy icon assets if present so packaged app has branding assets available
  const iconSrcDir = join(root, 'assets', 'icon');
  const icoSrcPath = join(iconSrcDir, 'auro.ico');
  for (const iconFile of ['auro.ico', 'auro.png']) {
    const srcIcon = join(iconSrcDir, iconFile);
    if (existsSync(srcIcon)) {
      copyFileSync(srcIcon, join(resourcesDir, iconFile));
    }
  }

  // Include runtime third-party license notices alongside the packaged Windows app
  writeThirdPartyLicenses(root, join(resourcesDir, 'licenses'));

  console.log(`[package:win] 4/6 Embedding Windows icon & version metadata into ${productName}.exe...`);
  const metaResult = await patchWindowsExeMetadata(newExe, {
    iconPath: existsSync(icoSrcPath) ? icoSrcPath : undefined,
    productName,
    version,
    description: `${productName} — Presentation assistant`,
    chineseDescription: description,
    companyName: productName,
  });
  console.log(
    `[package:win] Embedded PE metadata (version=${metaResult.version}, icon=${metaResult.iconReplaced ? 'auro.ico' : 'default'})`,
  );

  console.log(`[package:win] 5/6 Hardening Electron Fuses in ${productName}.exe...`);
  const fuseResult = patchWindowsExeFuses(newExe, RELEASE_FUSE_OVERRIDES);
  console.log(
    `[package:win] Patched Electron Fuses (${fuseResult.patchedSlices} slice(s)): ${fuseResult.before} -> ${fuseResult.after}`,
  );

  for (const required of [newExe, join(appCodeDir, 'package.json'), join(appCodeDir, 'build', 'main.js')]) {
    if (!existsSync(required)) {
      console.error(`[package:win] Verification failed: missing ${required}`);
      process.exit(1);
    }
  }

  if (!skipInstaller) {
    console.log(`[package:win] 6/6 Compiling NSIS Windows installer (${productName}-${version}-Setup-${arch}.exe)...`);
    const topEntries = readdirSync(outDir, { withFileTypes: true });
    const installedFiles = topEntries.filter((e) => e.isFile()).map((e) => e.name).sort();
    const installedDirs = topEntries.filter((e) => e.isDirectory()).map((e) => e.name).sort();
    const estimatedSizeKb = Math.ceil(computeDirSizeBytes(outDir) / 1024);

    const nsiPath = join(releaseDir, `${productName}-${version}-Setup-${arch}.nsi`);
    rmSync(installerExe, { force: true });
    writeFileSync(
      nsiPath,
      renderNsisScript({
        productName,
        version,
        description,
        publisher: productName,
        sourceDir: outDir,
        outputExe: installerExe,
        iconPath: existsSync(icoSrcPath) ? icoSrcPath : undefined,
        estimatedSizeKb,
        installedFiles,
        installedDirs,
      }),
      'utf8',
    );
    try {
      execFileSync(makensisBin, ['-V2', nsiPath], { cwd: root, stdio: 'inherit' });
    } finally {
      rmSync(nsiPath, { force: true });
    }
    if (!existsSync(installerExe)) {
      console.error(`[package:win] NSIS finished without producing ${installerExe}`);
      process.exit(1);
    }
  }

  console.log(`\n[package:win] Done! (${productName} ${version}, win32-${arch})`);
  console.log(`  App Dir:   ${outDir}`);
  console.log(`  Exe:       ${newExe}`);
  if (!skipInstaller) {
    const sizeMb = (statSync(installerExe).size / (1024 * 1024)).toFixed(1);
    console.log(`  Installer: ${installerExe} (${sizeMb} MB)`);
  }
}

const isDirectRun = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isDirectRun) {
  main().catch((err) => {
    console.error('[package:win] Failed:', err);
    process.exit(1);
  });
}
