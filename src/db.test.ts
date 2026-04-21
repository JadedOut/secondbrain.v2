import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import type { Database } from 'better-sqlite3';
import { initDb, getDefaultDbPath, getDefaultCapturesDir } from './db.js';

describe('db', () => {
  let tmpDir: string;
  let db: Database;
  let dbPath: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-test-'));
    dbPath = path.join(tmpDir, 'test.db');
    db = initDb(dbPath);
  });

  afterEach(() => {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('creates database file', () => {
    expect(fs.existsSync(dbPath)).toBe(true);
  });

  it('sets WAL mode', () => {
    const result = db.pragma('journal_mode');
    expect(result).toEqual([{ journal_mode: 'wal' }]);
  });

  it('creates pages table', () => {
    const row = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='pages'")
      .get() as { name: string } | undefined;
    expect(row?.name).toBe('pages');
  });

  it('creates page_fts virtual table', () => {
    const row = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='page_fts'")
      .get() as { name: string } | undefined;
    expect(row?.name).toBe('page_fts');
  });

  it('creates blocked_domains table', () => {
    const row = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='blocked_domains'")
      .get() as { name: string } | undefined;
    expect(row?.name).toBe('blocked_domains');
  });

  it('creates page_chunks table', () => {
    const row = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='page_chunks'")
      .get() as { name: string } | undefined;
    expect(row?.name).toBe('page_chunks');
  });

  it('creates vec_chunks virtual table', () => {
    const row = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='vec_chunks'")
      .get() as { name: string } | undefined;
    expect(row?.name).toBe('vec_chunks');
  });

  it('creates indexes', () => {
    const indexes = db
      .prepare("SELECT name FROM sqlite_master WHERE type='index'")
      .all() as { name: string }[];
    const indexNames = indexes.map((r) => r.name);
    expect(indexNames).toContain('idx_pages_domain');
    expect(indexNames).toContain('idx_pages_captured_at');
    expect(indexNames).toContain('idx_pages_url');
    expect(indexNames).toContain('idx_page_chunks_page_id');
  });

  it('page_fts is contentless FTS5', () => {
    db.prepare(
      "INSERT INTO page_fts(rowid, title, content, domain, url) VALUES (1, 'test', 'hello world', 'example.com', 'https://example.com')"
    ).run();

    const results = db
      .prepare("SELECT rowid FROM page_fts WHERE page_fts MATCH 'hello'")
      .all() as { rowid: number }[];
    expect(results).toEqual([{ rowid: 1 }]);
  });

  it('getDefaultDbPath returns correct path', () => {
    const result = getDefaultDbPath('/some/captures');
    expect(result).toBe(path.join('/some/captures', '_index.db'));
  });

  it('getDefaultCapturesDir creates directory', () => {
    const dir = getDefaultCapturesDir();
    expect(fs.existsSync(dir)).toBe(true);
  });
});
