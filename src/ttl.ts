import type { Database } from './db.js';
import fs from 'node:fs';
import path from 'node:path';
import { stripFrontmatter } from './search.js';

/**
 * Run TTL cleanup: delete pages older than ttlDays.
 * Returns count of deleted pages.
 */
export function runTtlCleanup(db: Database, capturesDir: string, ttlDays: number): number {
  const now = new Date();
  const cutoff = new Date(now.getTime() - ttlDays * 24 * 60 * 60 * 1000);
  let totalDeleted = 0;

  // Date directory pattern: YYYY-MM-DD
  const datePattern = /^\d{4}-\d{2}-\d{2}$/;

  let entries: string[];
  try {
    entries = fs.readdirSync(capturesDir);
  } catch {
    return 0;
  }

  for (const entry of entries) {
    if (!datePattern.test(entry)) continue;

    const dirDate = new Date(entry + 'T00:00:00.000Z');
    if (isNaN(dirDate.getTime())) continue;
    if (dirDate >= cutoff) continue;

    // This directory is expired
    const dirPath = path.join(capturesDir, entry);
    const stat = fs.statSync(dirPath, { throwIfNoEntry: false });
    if (!stat || !stat.isDirectory()) continue;

    // Process all .md files in this date directory (recursively through domain subdirs)
    const mdFiles = collectMdFiles(dirPath, entry);

    // Wrap all deletions for this date directory in a transaction
    const deleteTxn = db.transaction(() => {
      let deleted = 0;
      for (const { fullPath, relativePath } of mdFiles) {
        const row = db.prepare('SELECT id, url, title, domain FROM pages WHERE file_path = ?')
          .get(relativePath) as { id: number; url: string; title: string; domain: string } | undefined;

        if (row) {
          // Read file content for FTS5 delete (if file still exists on disk)
          let content: string | null = null;
          try {
            const raw = fs.readFileSync(fullPath, 'utf-8');
            content = stripFrontmatter(raw);
          } catch {
            // File missing on disk (orphan) — skip FTS5 delete
          }

          if (content !== null) {
            // FTS5 contentless delete — may fail if content doesn't match original index
            try {
              db.prepare(
                "INSERT INTO page_fts(page_fts, rowid, title, content, domain, url) VALUES('delete', ?, ?, ?, ?, ?)"
              ).run(row.id, row.title, content, row.domain, row.url);
            } catch {
              // FTS5 delete can fail if content drifted or was never indexed — proceed with row cleanup
            }
          }

          // Delete chunk embeddings and chunks
          const chunkIds = db.prepare('SELECT id FROM page_chunks WHERE page_id = ?').all(row.id) as Array<{ id: number }>;
          for (const chunk of chunkIds) {
            db.prepare('DELETE FROM vec_chunks WHERE chunk_id = ?').run(chunk.id);
          }
          db.prepare('DELETE FROM page_chunks WHERE page_id = ?').run(row.id);

          // Delete vector embedding
          db.prepare('DELETE FROM vec_pages WHERE page_id = ?').run(row.id);

          // Delete page row
          db.prepare('DELETE FROM pages WHERE id = ?').run(row.id);
          deleted++;
        }
      }
      return deleted;
    });

    const deleted = deleteTxn();
    totalDeleted += deleted;

    // Remove the date directory from disk
    try {
      fs.rmSync(dirPath, { recursive: true });
    } catch (e) {
      console.error(`[ttl] Failed to remove directory ${dirPath}:`, e);
    }
  }

  return totalDeleted;
}

/**
 * Collect all .md files recursively under a date directory.
 * Returns objects with fullPath and relativePath (relative to capturesDir).
 */
function collectMdFiles(dirPath: string, dateStr: string): Array<{ fullPath: string; relativePath: string }> {
  const results: Array<{ fullPath: string; relativePath: string }> = [];

  function walk(currentDir: string, relativePrefix: string): void {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(currentDir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      const fullEntryPath = path.join(currentDir, entry.name);
      const relEntryPath = path.join(relativePrefix, entry.name);
      if (entry.isDirectory()) {
        walk(fullEntryPath, relEntryPath);
      } else if (entry.isFile() && entry.name.endsWith('.md')) {
        results.push({ fullPath: fullEntryPath, relativePath: relEntryPath });
      }
    }
  }

  walk(dirPath, dateStr);
  return results;
}

export function runFtsRebuild(db: Database): void {
  db.exec("INSERT INTO page_fts(page_fts) VALUES('optimize')");
}

export function shouldRebuildFts(db: Database): boolean {
  const row = db.prepare("SELECT value FROM _meta WHERE key = 'last_fts_rebuild'")
    .get() as { value: string } | undefined;

  if (!row) return true;

  const lastRebuilt = new Date(row.value);
  if (isNaN(lastRebuilt.getTime())) return true;

  const thirtyDaysMs = 30 * 24 * 60 * 60 * 1000;
  return (Date.now() - lastRebuilt.getTime()) > thirtyDaysMs;
}

export function markFtsRebuilt(db: Database): void {
  db.prepare("INSERT OR REPLACE INTO _meta (key, value) VALUES ('last_fts_rebuild', ?)")
    .run(new Date().toISOString());
}
