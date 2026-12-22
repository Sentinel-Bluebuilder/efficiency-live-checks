// ─── Journal on disk (Node) ─── one file per open transaction, written fully or not at all
import { mkdir, open, readFile, readdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { Journal, JournalEntry } from './send.ts';

export class FileJournal implements Journal {
  private readonly dir: string;
  constructor(dir: string) { this.dir = dir; }
  private file(signature: string): string { if (!/^[1-9A-HJ-NP-Za-km-z]{64,90}$/.test(signature)) throw new Error('not a signature'); return join(this.dir, `${signature}.json`); }
  async put(entry: JournalEntry): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    const to = this.file(entry.signature), tmp = `${to}.tmp`, h = await open(tmp, 'w', 0o600);
    try { await h.writeFile(JSON.stringify(entry)); await h.sync(); } finally { await h.close(); }
    await rename(tmp, to);
  }
  async remove(signature: string): Promise<void> { await rm(this.file(signature), { force: true }); }
  async list(): Promise<JournalEntry[]> {
    let names: string[];
    try { names = await readdir(this.dir); } catch (err) { if ((err as NodeJS.ErrnoException).code === 'ENOENT') return []; throw err; }
    // An unreadable entry is a payment nobody can account for: stop, never skip it.
    return Promise.all(names.filter((n) => n.endsWith('.json')).map(async (n) => JSON.parse(await readFile(join(this.dir, n), 'utf8')) as JournalEntry));
  }
}
