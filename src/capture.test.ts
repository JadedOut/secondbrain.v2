import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

import {
  pageToFilename,
  urlToCapturePath,
  contentHash,
  writePage,
  addBlockedDomain,
  removeBlockedDomain,
  isBlocked,
} from './capture.js';
import { initDb } from './db.js';

// ── pageToFilename ──────────────────────────────────────────────────────────

describe('pageToFilename', () => {
  it('uses title slug not URL path', () => {
    const result = pageToFilename(
      'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      'Rick Astley - Never Gonna Give You Up (Official Video)',
    );
    expect(result).toMatch(/^rick-astley-never-gonna-give-you-up-official-video_[a-f0-9]{8}\.md$/);
  });

  it('special chars in title normalized', () => {
    const result = pageToFilename('https://example.com/', 'Hello, World! (2026)');
    expect(result).toMatch(/^hello-world-2026_[a-f0-9]{8}\.md$/);
  });

  it('falls back to URL path slug when title is empty', () => {
    const result = pageToFilename('https://github.com/facebook/react', '');
    expect(result).toMatch(/^facebook_react_[a-f0-9]{8}\.md$/);
  });

  it('falls back to index when title empty and root path', () => {
    const result = pageToFilename('https://example.com/', '');
    expect(result).toMatch(/^index_[a-f0-9]{8}\.md$/);
  });

  it('truncates long title to 80 chars', () => {
    const longTitle = 'a'.repeat(120);
    const result = pageToFilename('https://example.com/page', longTitle);
    const slug = result.replace(/_[a-f0-9]{8}\.md$/, '');
    expect(slug.length).toBeLessThanOrEqual(80);
  });

  it('different URLs produce different hashes even with same title', () => {
    const a = pageToFilename('https://example.com/page-a', 'Same Title');
    const b = pageToFilename('https://example.com/page-b', 'Same Title');
    expect(a).not.toBe(b);
  });

  it('same URL + title always produces same filename', () => {
    const url = 'https://example.com/stable';
    expect(pageToFilename(url, 'Stable Page')).toBe(pageToFilename(url, 'Stable Page'));
  });
});

// ── urlToCapturePath ────────────────────────────────────────────────────────

describe('urlToCapturePath', () => {
  it('produces YYYY-MM-DD/domain/filename structure', () => {
    const result = urlToCapturePath(
      'https://example.com/foo',
      'Foo Page',
      new Date('2026-04-18T14:00:00Z'),
    );
    const segments = result.split(path.sep);
    expect(segments).toHaveLength(3);
  });

  it('date formatting is correct', () => {
    const result = urlToCapturePath(
      'https://example.com/foo',
      'Foo Page',
      new Date('2026-04-18T14:00:00Z'),
    );
    const dateSegment = result.split(path.sep)[0];
    expect(dateSegment).toBe('2026-04-18');
  });

  it('domain extracted correctly', () => {
    const result = urlToCapturePath(
      'https://docs.example.com/foo',
      'Foo Page',
      new Date('2026-04-18T14:00:00Z'),
    );
    const domainSegment = result.split(path.sep)[1];
    expect(domainSegment).toBe('docs.example.com');
  });
});

// ── contentHash ─────────────────────────────────────────────────────────────

describe('contentHash', () => {
  it('same text same hash', () => {
    const text = 'hello world';
    expect(contentHash(text)).toBe(contentHash(text));
  });

  it('different text different hash', () => {
    expect(contentHash('alpha')).not.toBe(contentHash('beta'));
  });

  it('empty text valid hash', () => {
    const hash = contentHash('');
    expect(hash).toMatch(/^[a-f0-9]{64}$/);
  });
});

// ── writePage ───────────────────────────────────────────────────────────────

describe('writePage', () => {
  let db: ReturnType<typeof initDb>;
  let tmpDir: string;
  let capturesDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-capture-'));
    capturesDir = path.join(tmpDir, 'captures');
    fs.mkdirSync(capturesDir, { recursive: true });
    db = initDb(path.join(tmpDir, 'test.db'));
  });

  afterEach(() => {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('successful write creates file and DB row', () => {
    const result = writePage(db, capturesDir, {
      url: 'https://example.com/test',
      title: 'Test Page',
      text: 'Hello world',
      timestamp: new Date('2026-04-18T12:00:00Z'),
    });

    expect(result.status).toBe('written');
    expect(result.pageId).toBeDefined();
    expect(result.filePath).toBeDefined();

    // File exists on disk
    const fullPath = path.join(capturesDir, result.filePath!);
    expect(fs.existsSync(fullPath)).toBe(true);

    // DB row exists
    const row = db
      .prepare('SELECT * FROM pages WHERE id = ?')
      .get(result.pageId!) as Record<string, unknown>;
    expect(row).toBeDefined();
    expect(row.url).toBe('https://example.com/test');
  });

  it('FTS5 searchable after write', () => {
    const result = writePage(db, capturesDir, {
      url: 'https://example.com/fts',
      title: 'FTS Test',
      text: 'The quick brown fox jumps over the lazy dog',
      timestamp: new Date('2026-04-18T12:00:00Z'),
    });

    const ftsRow = db
      .prepare("SELECT rowid FROM page_fts WHERE page_fts MATCH 'quick'")
      .get() as { rowid: number } | undefined;

    expect(ftsRow).toBeDefined();
    expect(ftsRow!.rowid).toBe(result.pageId);
  });

  it('dedup: same URL same content -> skipped_duplicate', () => {
    const page = {
      url: 'https://example.com/dup',
      title: 'Dup Page',
      text: 'Same content here',
      timestamp: new Date('2026-04-18T12:00:00Z'),
    };

    const first = writePage(db, capturesDir, page);
    expect(first.status).toBe('written');

    const second = writePage(db, capturesDir, {
      ...page,
      timestamp: new Date('2026-04-18T13:00:00Z'),
    });
    expect(second.status).toBe('skipped_duplicate');
  });

  it('dedup allows updates: same URL different content -> written', () => {
    const first = writePage(db, capturesDir, {
      url: 'https://example.com/update',
      title: 'Version 1',
      text: 'Content version A',
      timestamp: new Date('2026-04-18T12:00:00Z'),
    });
    expect(first.status).toBe('written');

    const second = writePage(db, capturesDir, {
      url: 'https://example.com/update',
      title: 'Version 2',
      text: 'Content version B',
      timestamp: new Date('2026-04-18T13:00:00Z'),
    });
    expect(second.status).toBe('written');
  });

  it('blocked domain -> skipped_blocked', () => {
    addBlockedDomain(db, 'blocked.com');

    const result = writePage(db, capturesDir, {
      url: 'https://blocked.com/page',
      title: 'Blocked',
      text: 'Should not be saved',
      timestamp: new Date('2026-04-18T12:00:00Z'),
    });

    expect(result.status).toBe('skipped_blocked');
  });

  it('file content has YAML frontmatter and body', () => {
    const result = writePage(db, capturesDir, {
      url: 'https://example.com/fm',
      title: 'Frontmatter Test',
      text: 'Body text here',
      timestamp: new Date('2026-04-18T12:00:00Z'),
    });

    const content = fs.readFileSync(
      path.join(capturesDir, result.filePath!),
      'utf-8',
    );
    expect(content).toMatch(/^---\nurl:/);
    expect(content).toContain('Body text here');
  });

  it('word count correct', () => {
    const result = writePage(db, capturesDir, {
      url: 'https://example.com/wc',
      title: 'Word Count',
      text: 'one two three four five',
      timestamp: new Date('2026-04-18T12:00:00Z'),
    });

    const row = db
      .prepare('SELECT word_count FROM pages WHERE id = ?')
      .get(result.pageId!) as { word_count: number };
    expect(row.word_count).toBe(5);
  });

  it('directories created automatically', () => {
    const result = writePage(db, capturesDir, {
      url: 'https://example.com/nested',
      title: 'Nested Dirs',
      text: 'Nested content',
      timestamp: new Date('2026-04-18T12:00:00Z'),
    });

    const fullPath = path.join(capturesDir, result.filePath!);
    const dir = path.dirname(fullPath);
    expect(fs.existsSync(dir)).toBe(true);
    expect(fs.statSync(dir).isDirectory()).toBe(true);
  });
});

// ── blocklist ───────────────────────────────────────────────────────────────

describe('blocklist', () => {
  let db: ReturnType<typeof initDb>;
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-blocklist-'));
    db = initDb(path.join(tmpDir, 'test.db'));
  });

  afterEach(() => {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('add domain -> isBlocked returns true', () => {
    addBlockedDomain(db, 'spam.com');
    expect(isBlocked(db, 'spam.com')).toBe(true);
  });

  it('remove domain -> isBlocked returns false', () => {
    addBlockedDomain(db, 'temp.com');
    removeBlockedDomain(db, 'temp.com');
    expect(isBlocked(db, 'temp.com')).toBe(false);
  });

  it('non-blocked domain -> isBlocked returns false', () => {
    expect(isBlocked(db, 'clean.com')).toBe(false);
  });
});
