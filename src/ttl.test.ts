import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import type { Database } from 'better-sqlite3';
import { initDb } from './db.js';
import { runTtlCleanup, runFtsRebuild, shouldRebuildFts, markFtsRebuilt } from './ttl.js';
import { writePage } from './capture.js';

function dateStr(daysAgo: number): string {
  const d = new Date();
  d.setDate(d.getDate() - daysAgo);
  return d.toISOString().slice(0, 10);
}

function createMdFile(capturesDir: string, dateFolder: string, domain: string, filename: string, content: string): string {
  const dir = path.join(capturesDir, dateFolder, domain);
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, filename);
  fs.writeFileSync(filePath, content, 'utf-8');
  return path.join(dateFolder, domain, filename);
}

function insertPageRow(db: Database, filePath: string, opts?: { url?: string; title?: string; domain?: string }) {
  const url = opts?.url || `https://${opts?.domain || 'example.com'}/page`;
  const title = opts?.title || 'Test Page';
  const domain = opts?.domain || 'example.com';
  const info = db.prepare(`
    INSERT INTO pages (url, title, domain, file_path, captured_at, word_count, content_hash)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(url, title, domain, filePath, new Date().toISOString(), 100, 'hash123');
  return Number(info.lastInsertRowid);
}

function insertFtsRow(db: Database, rowid: number, title: string, content: string, domain: string, url: string) {
  db.prepare(
    "INSERT INTO page_fts(rowid, title, content, domain, url) VALUES (?, ?, ?, ?, ?)"
  ).run(rowid, title, content, domain, url);
}

describe('ttl', () => {
  let tmpDir: string;
  let capturesDir: string;
  let db: Database;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-ttl-test-'));
    capturesDir = path.join(tmpDir, 'captures');
    fs.mkdirSync(capturesDir, { recursive: true });
    const dbPath = path.join(capturesDir, '_index.db');
    db = initDb(dbPath);
  });

  afterEach(() => {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('runTtlCleanup', () => {
    it('returns 0 with no expired directories', () => {
      // Create a recent directory (10 days old, TTL is 120)
      const recent = dateStr(10);
      const relPath = createMdFile(capturesDir, recent, 'example.com', 'page.md', '---\nurl: https://example.com\n---\nHello');
      const pageId = insertPageRow(db, relPath, { domain: 'example.com' });
      insertFtsRow(db, pageId, 'Test Page', 'Hello', 'example.com', 'https://example.com');

      const deleted = runTtlCleanup(db, capturesDir, 120);
      expect(deleted).toBe(0);

      // Directory still exists
      expect(fs.existsSync(path.join(capturesDir, recent))).toBe(true);

      // DB row still exists
      const row = db.prepare('SELECT id FROM pages WHERE id = ?').get(pageId);
      expect(row).toBeDefined();
    });

    it('deletes expired directory and removes DB rows', () => {
      const expired = dateStr(150);
      const content = '---\nurl: https://example.com/old\ntitle: Old Page\n---\nOld content here';
      const relPath = createMdFile(capturesDir, expired, 'example.com', 'old_page.md', content);
      const pageId = insertPageRow(db, relPath, { url: 'https://example.com/old', title: 'Old Page', domain: 'example.com' });
      insertFtsRow(db, pageId, 'Old Page', 'Old content here', 'example.com', 'https://example.com/old');

      const deleted = runTtlCleanup(db, capturesDir, 120);
      expect(deleted).toBe(1);

      // Directory removed
      expect(fs.existsSync(path.join(capturesDir, expired))).toBe(false);

      // DB rows gone
      const row = db.prepare('SELECT id FROM pages WHERE id = ?').get(pageId);
      expect(row).toBeUndefined();

      // FTS row gone (verify by searching)
      const ftsRows = db.prepare("SELECT rowid FROM page_fts WHERE page_fts MATCH 'old'").all();
      expect(ftsRows).toHaveLength(0);
    });

    it('preserves non-expired directories', () => {
      const recent = dateStr(30);
      const expired = dateStr(200);

      // Recent page
      const recentContent = '---\nurl: https://example.com/new\n---\nNew content';
      const recentRelPath = createMdFile(capturesDir, recent, 'example.com', 'new.md', recentContent);
      const recentId = insertPageRow(db, recentRelPath, { url: 'https://example.com/new', domain: 'example.com' });
      insertFtsRow(db, recentId, 'New Page', 'New content', 'example.com', 'https://example.com/new');

      // Expired page
      const expiredContent = '---\nurl: https://example.com/old\n---\nExpired content';
      const expiredRelPath = createMdFile(capturesDir, expired, 'example.com', 'old.md', expiredContent);
      const expiredId = insertPageRow(db, expiredRelPath, { url: 'https://example.com/old', domain: 'example.com' });
      insertFtsRow(db, expiredId, 'Old Page', 'Expired content', 'example.com', 'https://example.com/old');

      const deleted = runTtlCleanup(db, capturesDir, 120);
      expect(deleted).toBe(1);

      // Recent still exists
      expect(fs.existsSync(path.join(capturesDir, recent))).toBe(true);
      const row = db.prepare('SELECT id FROM pages WHERE id = ?').get(recentId);
      expect(row).toBeDefined();

      // Expired gone
      expect(fs.existsSync(path.join(capturesDir, expired))).toBe(false);
      const expiredRow = db.prepare('SELECT id FROM pages WHERE id = ?').get(expiredId);
      expect(expiredRow).toBeUndefined();
    });

    it('handles missing files gracefully (orphan DB rows)', () => {
      const expired = dateStr(200);

      // Create directory but no file
      fs.mkdirSync(path.join(capturesDir, expired, 'example.com'), { recursive: true });
      const relPath = path.join(expired, 'example.com', 'missing.md');

      // Insert DB row pointing to non-existent file
      const pageId = insertPageRow(db, relPath, { url: 'https://example.com/missing', domain: 'example.com', title: 'Missing' });
      insertFtsRow(db, pageId, 'Missing', 'some content', 'example.com', 'https://example.com/missing');

      // Should not throw — orphan DB rows still get cleaned up (skip FTS5 delete)
      const deleted = runTtlCleanup(db, capturesDir, 120);

      // The file wasn't found on disk during collection, so no pages are processed from dir scan
      // But the directory is still removed
      expect(fs.existsSync(path.join(capturesDir, expired))).toBe(false);
      expect(deleted).toBe(0);
    });

    it('handles orphan DB rows when file exists in dir but was deleted between collection and read', () => {
      const expired = dateStr(200);
      const content = '---\nurl: https://example.com/orphan\ntitle: Orphan\n---\nOrphan body';
      const relPath = createMdFile(capturesDir, expired, 'example.com', 'orphan.md', content);
      const pageId = insertPageRow(db, relPath, { url: 'https://example.com/orphan', domain: 'example.com', title: 'Orphan' });
      // Don't insert FTS row — simulates a state where FTS was not in sync

      const deleted = runTtlCleanup(db, capturesDir, 120);
      expect(deleted).toBe(1);

      const row = db.prepare('SELECT id FROM pages WHERE id = ?').get(pageId);
      expect(row).toBeUndefined();
    });

    it('handles nested domain subdirectories', () => {
      const expired = dateStr(150);

      // Two domains under the same date
      const content1 = '---\nurl: https://foo.com/a\ntitle: Foo A\n---\nFoo content';
      const relPath1 = createMdFile(capturesDir, expired, 'foo.com', 'a.md', content1);
      const id1 = insertPageRow(db, relPath1, { url: 'https://foo.com/a', domain: 'foo.com', title: 'Foo A' });
      insertFtsRow(db, id1, 'Foo A', 'Foo content', 'foo.com', 'https://foo.com/a');

      const content2 = '---\nurl: https://bar.org/b\ntitle: Bar B\n---\nBar content';
      const relPath2 = createMdFile(capturesDir, expired, 'bar.org', 'b.md', content2);
      const id2 = insertPageRow(db, relPath2, { url: 'https://bar.org/b', domain: 'bar.org', title: 'Bar B' });
      insertFtsRow(db, id2, 'Bar B', 'Bar content', 'bar.org', 'https://bar.org/b');

      const deleted = runTtlCleanup(db, capturesDir, 120);
      expect(deleted).toBe(2);

      expect(fs.existsSync(path.join(capturesDir, expired))).toBe(false);

      const rows = db.prepare('SELECT id FROM pages WHERE id IN (?, ?)').all(id1, id2);
      expect(rows).toHaveLength(0);
    });

    it('ignores non-date directories', () => {
      // Create a directory that doesn't match YYYY-MM-DD
      fs.mkdirSync(path.join(capturesDir, '_index'), { recursive: true });
      fs.mkdirSync(path.join(capturesDir, 'random-folder'), { recursive: true });

      const deleted = runTtlCleanup(db, capturesDir, 120);
      expect(deleted).toBe(0);

      // These directories are untouched
      expect(fs.existsSync(path.join(capturesDir, '_index'))).toBe(true);
      expect(fs.existsSync(path.join(capturesDir, 'random-folder'))).toBe(true);
    });
  });

  describe('shouldRebuildFts', () => {
    it('returns true when never rebuilt', () => {
      expect(shouldRebuildFts(db)).toBe(true);
    });

    it('returns false when rebuilt recently', () => {
      markFtsRebuilt(db);
      expect(shouldRebuildFts(db)).toBe(false);
    });

    it('returns true when rebuilt more than 30 days ago', () => {
      const oldDate = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000).toISOString();
      db.prepare("INSERT OR REPLACE INTO _meta (key, value) VALUES ('last_fts_rebuild', ?)").run(oldDate);
      expect(shouldRebuildFts(db)).toBe(true);
    });
  });

  describe('markFtsRebuilt', () => {
    it('writes timestamp to _meta', () => {
      markFtsRebuilt(db);
      const row = db.prepare("SELECT value FROM _meta WHERE key = 'last_fts_rebuild'").get() as { value: string };
      expect(row).toBeDefined();
      // Should be a valid ISO date within the last few seconds
      const ts = new Date(row.value);
      expect(ts.getTime()).toBeGreaterThan(Date.now() - 5000);
    });

    it('upserts on second call', () => {
      markFtsRebuilt(db);
      const first = (db.prepare("SELECT value FROM _meta WHERE key = 'last_fts_rebuild'").get() as { value: string }).value;
      // Small delay not needed — just call again
      markFtsRebuilt(db);
      const second = (db.prepare("SELECT value FROM _meta WHERE key = 'last_fts_rebuild'").get() as { value: string }).value;
      // Should not throw (upsert works)
      expect(second).toBeDefined();
    });
  });

  describe('runFtsRebuild', () => {
    it('executes without error', () => {
      // Insert some data first so rebuild has something to work with
      db.prepare(
        "INSERT INTO page_fts(rowid, title, content, domain, url) VALUES (999, 'Rebuild Test', 'content for rebuild', 'test.com', 'https://test.com')"
      ).run();
      expect(() => runFtsRebuild(db)).not.toThrow();
    });
  });

  describe('integration', () => {
    it('capture pages, age directory, run TTL, verify gone', () => {
      // Use writePage to create a real page capture
      const timestamp = new Date();
      timestamp.setDate(timestamp.getDate() - 150); // 150 days ago

      const result = writePage(db, capturesDir, {
        url: 'https://docs.example.com/api/v1/guide',
        title: 'API Guide',
        text: 'This is the API guide for version one of the platform.',
        timestamp,
      });

      expect(result.status).toBe('written');
      expect(result.filePath).toBeDefined();

      // Verify file exists
      const fullPath = path.join(capturesDir, result.filePath!);
      expect(fs.existsSync(fullPath)).toBe(true);

      // Verify FTS works
      const ftsResults = db.prepare("SELECT rowid FROM page_fts WHERE page_fts MATCH 'guide'").all();
      expect(ftsResults.length).toBeGreaterThan(0);

      // Run TTL with 120 day cutoff (page is 150 days old)
      const deleted = runTtlCleanup(db, capturesDir, 120);
      expect(deleted).toBe(1);

      // File gone
      expect(fs.existsSync(fullPath)).toBe(false);

      // DB row gone
      const pageRow = db.prepare('SELECT id FROM pages WHERE id = ?').get(result.pageId);
      expect(pageRow).toBeUndefined();

      // FTS gone
      const ftsAfter = db.prepare("SELECT rowid FROM page_fts WHERE page_fts MATCH 'guide'").all();
      expect(ftsAfter).toHaveLength(0);
    });
  });
});
