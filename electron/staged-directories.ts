import { tr } from './i18n';
import { existsSync, renameSync } from 'node:fs';
import { rm } from 'node:fs/promises';

export interface StagedDirectory {
  stageDir: string;
  targetDir: string;
}

// Each stage is a unique sibling of its target. Keep the short rename/verify
// sequence synchronous so other main-process tasks cannot see half a bundle.
export async function commitStagedDirectories<T>(entries: StagedDirectory[], verify: () => T): Promise<T> {
  const backups: string[] = [];
  const undo: Array<() => void> = [];
  let result: T;
  try {
    for (const { stageDir, targetDir } of entries) {
      if (existsSync(targetDir)) {
        const backup = stageDir + '-previous';
        renameSync(targetDir, backup);
        backups.push(backup);
        undo.push(() => renameSync(backup, targetDir));
      }
      renameSync(stageDir, targetDir);
      undo.push(() => renameSync(targetDir, stageDir));
    }
    result = verify();
  } catch (error) {
    const failures: unknown[] = [];
    for (const restore of undo.reverse()) {
      try {
        restore();
      } catch (failure) {
        failures.push(failure);
      }
    }
    // Never delete a backup that failed to restore.
    if (failures.length) throw new AggregateError([error, ...failures], tr('目录回滚失败，已保留未恢复的备份'), { cause: error });
    throw error;
  }
  await Promise.all(backups.map(dir => rm(dir, { recursive: true, force: true }).catch(() => {})));
  return result;
}
