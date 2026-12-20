import { randomBytes } from 'crypto';
import { shell } from 'electron';
import { existsSync } from 'fs';
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'fs/promises';
import * as path from 'path';
import { deckDir, loadDeck, serializeDeckWrite } from './deck-store';
import { isRehearsal, isRehearsalId, rehearsalId, renumbered } from './rehearsal';
import type { Rehearsal, RehearsalRecord, Renumbering } from './types';

// One JSON file per timed run, in the deck's folder: decks/<id>/rehearsals/<start time>.json.

const dirOf = (deckId: string) => path.join(deckDir(deckId), 'rehearsals');

export async function saveRehearsal(deckId: string, record: Rehearsal): Promise<string> {
  const rootDir = deckDir(deckId);
  const dir = dirOf(deckId);
  const id = rehearsalId(record.startedAt);
  return serializeDeckWrite(deckId, async () => {
    // Guard against resurrecting a deck folder that was just moved to Trash by removeDeck().
    if (!existsSync(rootDir)) {
      throw new Error(`Deck folder no longer exists: ${deckId}`);
    }
    await mkdir(dir, { recursive: true });
    // Write then rename, so quitting mid-write never leaves an empty record.
    const tmp = path.join(dir, `${id}.json.${process.pid}.${randomBytes(4).toString('hex')}.tmp`);
    try {
      await writeFile(tmp, JSON.stringify(record, null, 2));
      await rename(tmp, path.join(dir, `${id}.json`));
    } catch (err) {
      await rm(tmp, { force: true }).catch(() => {});
      throw err;
    }
    return id;
  });
}

// A record is kept as it was timed. Slides added, removed or moved since are in the deck's `renumbered`; reading goes
// through it, so every run comes back in the numbers the slides have today.
export async function loadRehearsal(deckId: string, id: string, moves?: Renumbering[]): Promise<RehearsalRecord | null> {
  if (!isRehearsalId(id)) return null;
  try {
    const record: unknown = JSON.parse(await readFile(path.join(dirOf(deckId), `${id}.json`), 'utf8'));
    return isRehearsal(record) ? renumbered({ ...record, id }, moves ?? (await loadDeck(deckId))?.renumbered) : null;
  } catch {
    return null; // gone, or an empty file from before records were written then renamed
  }
}

// Every run of a deck, newest first. Files that cannot be read are left out.
export async function listRehearsals(deckId: string): Promise<RehearsalRecord[]> {
  let names: string[] = [];
  try {
    names = await readdir(dirOf(deckId));
  } catch {
    return [];
  }
  const ids = names.filter((n) => n.endsWith('.json')).map((n) => n.slice(0, -5));
  const moves = (await loadDeck(deckId))?.renumbered ?? [];
  const records = await Promise.all(ids.map((id) => loadRehearsal(deckId, id, moves)));
  return records.filter((r): r is RehearsalRecord => r !== null).sort((a, b) => b.startedAt - a.startedAt);
}

// To the Trash, like a deleted deck: it can still be put back.
export async function removeRehearsal(deckId: string, id: string): Promise<boolean> {
  if (!isRehearsalId(id)) return false;
  try {
    await shell.trashItem(path.join(dirOf(deckId), `${id}.json`));
    return true;
  } catch {
    return false;
  }
}
