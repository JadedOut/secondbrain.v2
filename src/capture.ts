import { createHash } from 'node:crypto';
import path from 'node:path';
import fs from 'node:fs';
import type BetterSqlite3 from 'better-sqlite3';

type Database = BetterSqlite3.Database;

export interface CaptureInput {
  url: string;
  title: string;
  text: string;
  timestamp?: Date;
}

export interface WriteResult {
  status: 'written' | 'skipped_duplicate' | 'skipped_blocked';
  pageId?: number;
  filePath?: string;
}

/**
 * Convert a page title + URL into a deterministic, filesystem-safe markdown filename.
 * Format: `{slugified-title}_{first-8-hex-of-sha256-of-url}.md`
 * Falls back to URL pathname slug when title is empty.
 */
export function pageToFilename(url: string, title: string): string {
  let slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);

  if (!slug) {
    // Fallback: slugify the URL pathname
    const pathname = new URL(url).pathname;
    slug = pathname
      .replace(/^\//, '')
      .replace(/\//g, '_')
      .replace(/[^a-zA-Z0-9_-]/g, '-')
      .replace(/-{2,}/g, '-')
      .replace(/^-+|-+$/g, '');
    if (!slug) slug = 'index';
    if (slug.length > 80) slug = slug.slice(0, 80);
  }

  const hash = createHash('sha256').update(url).digest('hex').slice(0, 8);
  return `${slug}_${hash}.md`;
}

/**
 * Build the capture path: `YYYY-MM-DD/domain/filename`
 */
export function urlToCapturePath(url: string, title: string, date: Date): string {
  const dateStr = date.toISOString().slice(0, 10);
  const domain = new URL(url).hostname;
  const filename = pageToFilename(url, title);
  return path.join(dateStr, domain, filename);
}

/**
 * SHA-256 hex digest of the given text.
 */
export function contentHash(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/**
 * Generate YAML frontmatter block for a captured page.
 */
export function generateFrontmatter(page: CaptureInput): string {
  const domain = new URL(page.url).hostname;
  const capturedAt = (page.timestamp ?? new Date()).toISOString();
  return `---
url: ${page.url}
title: ${page.title}
domain: ${domain}
captured_at: ${capturedAt}
---`;
}

/**
 * Write a captured page to the database and filesystem.
 * DB write happens first; file write follows. If the file write fails,
 * the DB rows are rolled back manually and the error is re-thrown.
 */
export function writePage(
  db: Database,
  capturesDir: string,
  page: CaptureInput,
): WriteResult {
  const domain = new URL(page.url).hostname;

  // Check blocklist
  const blocked = db
    .prepare('SELECT 1 FROM blocked_domains WHERE domain = ?')
    .get(domain);
  if (blocked) {
    return { status: 'skipped_blocked' };
  }

  // Duplicate check
  const hash = contentHash(page.text);
  const existing = db
    .prepare(
      'SELECT content_hash FROM pages WHERE url = ? ORDER BY captured_at DESC LIMIT 1',
    )
    .get(page.url) as { content_hash: string } | undefined;
  if (existing && existing.content_hash === hash) {
    return { status: 'skipped_duplicate' };
  }

  const timestamp = page.timestamp ?? new Date();
  const filePath = urlToCapturePath(page.url, page.title, timestamp);
  const wordCount = page.text
    .split(/\s+/)
    .filter((w) => w.length > 0).length;

  // DB-first write in a transaction
  const insertPage = db.prepare(`
    INSERT INTO pages (url, title, domain, file_path, captured_at, word_count, content_hash)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  const insertFts = db.prepare(`
    INSERT INTO page_fts (rowid, title, content, domain, url)
    VALUES (?, ?, ?, ?, ?)
  `);

  const txn = db.transaction(() => {
    const info = insertPage.run(
      page.url,
      page.title,
      domain,
      filePath,
      timestamp.toISOString(),
      wordCount,
      hash,
    );
    const pageId = Number(info.lastInsertRowid);
    insertFts.run(pageId, page.title, page.text, domain, page.url);
    return pageId;
  });

  const pageId = txn();

  // File write with rollback on failure
  try {
    const fullPath = path.join(capturesDir, filePath);
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    const content =
      generateFrontmatter({ ...page, timestamp }) + '\n' + page.text;
    fs.writeFileSync(fullPath, content, 'utf-8');
  } catch (error) {
    // Rollback DB rows
    db.prepare('DELETE FROM page_fts WHERE rowid = ?').run(pageId);
    db.prepare('DELETE FROM pages WHERE id = ?').run(pageId);
    throw error;
  }

  return { status: 'written', pageId, filePath };
}

/**
 * Add a domain to the blocklist (idempotent).
 */
export function addBlockedDomain(db: Database, domain: string): void {
  db.prepare('INSERT OR IGNORE INTO blocked_domains (domain) VALUES (?)').run(
    domain,
  );
}

/**
 * Remove a domain from the blocklist.
 */
export function removeBlockedDomain(db: Database, domain: string): void {
  db.prepare('DELETE FROM blocked_domains WHERE domain = ?').run(domain);
}

/**
 * Check whether a domain is on the blocklist.
 */
export function isBlocked(db: Database, domain: string): boolean {
  const row = db
    .prepare('SELECT 1 FROM blocked_domains WHERE domain = ?')
    .get(domain);
  return row !== undefined;
}
