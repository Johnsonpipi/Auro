import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const KEPT_LPROJS = new Set(['en.lproj', 'en_GB.lproj', 'zh_CN.lproj', 'zh_TW.lproj']);

// Permission prompts are shown by macOS in the OS language, before the
// renderer can choose a language. Keep only supported bundle locales so
// non-Chinese OS locales with English fallback (or CFBundleDevelopmentRegion=en)
// do not match Electron's empty .lproj folders and fall back to Chinese.
export function permissionStringsUpdate(root, resourcesDir) {
  const source = readFileSync(join(root, 'resources', 'mac', 'en.lproj', 'InfoPlist.strings'));
  const changed = ['en', 'en_GB']
    .map(locale => join(resourcesDir, locale + '.lproj', 'InfoPlist.strings'))
    .filter(file => !existsSync(file) || !source.equals(readFileSync(file)));
  const extraLprojs = existsSync(resourcesDir)
    ? readdirSync(resourcesDir)
        .filter(name => name.endsWith('.lproj') && !KEPT_LPROJS.has(name))
        .map(name => join(resourcesDir, name))
    : [];
  const missingChinese = ['zh_CN.lproj', 'zh_TW.lproj']
    .map(name => join(resourcesDir, name))
    .filter(dir => !existsSync(dir));
  if (!changed.length && !extraLprojs.length && !missingChinese.length) return null;
  return () => {
    for (const dir of extraLprojs) {
      rmSync(dir, { recursive: true, force: true });
    }
    for (const dir of missingChinese) {
      mkdirSync(dir, { recursive: true });
    }
    for (const file of changed) {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, source);
    }
  };
}
