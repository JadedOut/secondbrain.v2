import Database from 'better-sqlite3';
import * as sqliteVec from 'sqlite-vec';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';

export type { Database } from 'better-sqlite3';

export function initDb(dbPath: string): Database.Database {
  const db = new Database(dbPath, { timeout: 5000 });

  sqliteVec.load(db);

  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');

  db.exec(`
    CREATE TABLE IF NOT EXISTS pages (
        id INTEGER PRIMARY KEY,
        url TEXT NOT NULL,
        title TEXT,
        domain TEXT NOT NULL,
        file_path TEXT NOT NULL,
        captured_at TEXT NOT NULL,
        word_count INTEGER,
        content_hash TEXT,
        UNIQUE(url, captured_at)
    );

    CREATE VIRTUAL TABLE IF NOT EXISTS page_fts USING fts5(
        title,
        content,
        domain,
        url,
        content='',
        tokenize='porter unicode61'
    );

    CREATE TABLE IF NOT EXISTS blocked_domains (
        domain TEXT PRIMARY KEY
    );

    CREATE VIRTUAL TABLE IF NOT EXISTS vec_pages USING vec0(
        page_id INTEGER PRIMARY KEY,
        embedding float[1024]
    );

    CREATE TABLE IF NOT EXISTS page_chunks (
        id INTEGER PRIMARY KEY,
        page_id INTEGER NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
        chunk_index INTEGER NOT NULL,
        chunk_text TEXT NOT NULL,
        UNIQUE(page_id, chunk_index)
    );
    CREATE INDEX IF NOT EXISTS idx_page_chunks_page_id ON page_chunks(page_id);

    CREATE VIRTUAL TABLE IF NOT EXISTS vec_chunks USING vec0(
        chunk_id INTEGER PRIMARY KEY,
        embedding float[1024]
    );

    CREATE TABLE IF NOT EXISTS _meta (key TEXT PRIMARY KEY, value TEXT);

    CREATE INDEX IF NOT EXISTS idx_pages_domain ON pages(domain);
    CREATE INDEX IF NOT EXISTS idx_pages_captured_at ON pages(captured_at);
    CREATE INDEX IF NOT EXISTS idx_pages_url ON pages(url);
  `);

  // Migration: add source column if missing
  const columns = db.pragma('table_info(pages)') as Array<{ name: string }>;
  if (!columns.some(c => c.name === 'source')) {
    db.exec("ALTER TABLE pages ADD COLUMN source TEXT NOT NULL DEFAULT 'browser'");
  }
  db.exec("CREATE INDEX IF NOT EXISTS idx_pages_source ON pages(source);");

  return db;
}

export function getDefaultDbPath(capturesDir: string): string {
  return path.join(capturesDir, '_index.db');
}

export function getDefaultCapturesDir(): string {
  const dir = path.join(os.homedir(), '.secondbrain', 'captures');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function embeddingToFloat32(embedding: number[]): Float32Array {
  return new Float32Array(embedding);
}
