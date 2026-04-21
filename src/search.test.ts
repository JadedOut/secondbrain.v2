import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { initDb } from './db.js';
import { writePage } from './capture.js';
import { parseQueryTerms, stripFrontmatter, extractSnippet, searchFts } from './search.js';

// ── parseQueryTerms ──────────────────────────────────────────────────────────

describe('parseQueryTerms', () => {
  it('splits basic words', () => {
    expect(parseQueryTerms('auth patterns')).toEqual(['auth', 'patterns']);
  });

  it('strips FTS5 operators', () => {
    expect(parseQueryTerms('auth AND JWT OR login')).toEqual(['auth', 'JWT', 'login']);
  });

  it('removes quotes', () => {
    expect(parseQueryTerms('"exact phrase"')).toEqual(['exact', 'phrase']);
  });

  it('removes special chars', () => {
    expect(parseQueryTerms('test*')).toEqual(['test']);
  });

  it('returns empty array for whitespace-only input', () => {
    expect(parseQueryTerms('   ')).toEqual([]);
  });
});

// ── stripFrontmatter ─────────────────────────────────────────────────────────

describe('stripFrontmatter', () => {
  it('strips standard frontmatter and returns body', () => {
    const content = '---\nurl: https://example.com\ntitle: Test\n---\nHello world body text.';
    expect(stripFrontmatter(content)).toBe('Hello world body text.');
  });

  it('returns content unchanged when no frontmatter present', () => {
    const content = 'Just some regular text with no frontmatter.';
    expect(stripFrontmatter(content)).toBe(content);
  });

  it('returns empty string (trimmed) when content is frontmatter only', () => {
    const content = '---\nurl: https://example.com\ntitle: Test\n---';
    expect(stripFrontmatter(content)).toBe('');
  });

  it('returns content as-is when --- appears inside body (not at start)', () => {
    const content = 'Some text before\n---\nMore text after the dashes.';
    expect(stripFrontmatter(content)).toBe(content);
  });
});

// ── extractSnippet ───────────────────────────────────────────────────────────

describe('extractSnippet', () => {
  it('returns window centered on term in middle of text with ellipsis on both sides', () => {
    // Build text with padding so the term is well past the window edges
    const prefix = 'word '.repeat(60); // 300 chars of filler
    const suffix = ' filler'.repeat(60);
    const text = prefix + 'targetterm' + suffix;

    const snippet = extractSnippet(text, ['targetterm'], 200);

    expect(snippet).toContain('targetterm');
    expect(snippet.startsWith('...')).toBe(true);
    expect(snippet.endsWith('...')).toBe(true);
  });

  it('omits leading ellipsis when term is near start', () => {
    const text = 'targetterm ' + 'padding '.repeat(80);

    const snippet = extractSnippet(text, ['targetterm'], 200);

    expect(snippet).toContain('targetterm');
    expect(snippet.startsWith('...')).toBe(false);
    expect(snippet.endsWith('...')).toBe(true);
  });

  it('omits trailing ellipsis when term is near end', () => {
    const text = 'padding '.repeat(80) + 'targetterm end.';

    const snippet = extractSnippet(text, ['targetterm'], 200);

    expect(snippet).toContain('targetterm');
    expect(snippet.startsWith('...')).toBe(true);
    expect(snippet.endsWith('...')).toBe(false);
  });

  it('returns full text with no ellipsis when text is shorter than window', () => {
    const text = 'Short text with targetterm inside.';

    const snippet = extractSnippet(text, ['targetterm'], 200);

    expect(snippet).toBe(text);
    expect(snippet.startsWith('...')).toBe(false);
    expect(snippet.endsWith('...')).toBe(false);
  });

  it('returns first windowSize chars with trailing ellipsis when no term found', () => {
    const text = 'a]repeating content '.repeat(30); // ~600 chars

    const snippet = extractSnippet(text, ['nonexistent'], 200);

    expect(snippet.endsWith('...')).toBe(true);
    // Should be roughly windowSize chars (snapped to word boundary) plus '...'
    expect(snippet.length).toBeLessThanOrEqual(260); // generous bound for word snap
    expect(snippet.length).toBeGreaterThan(100);
  });

  it('uses earliest match position when multiple terms exist', () => {
    const text = 'padding '.repeat(40) + 'alpha ' + 'more '.repeat(20) + 'beta ' + 'end '.repeat(20);

    const snippet = extractSnippet(text, ['beta', 'alpha'], 200);

    // alpha appears first in text, so the snippet should be centered around alpha
    expect(snippet).toContain('alpha');
  });
});

// ── searchFts (DB + filesystem) ──────────────────────────────────────────────

describe('searchFts', () => {
  let db: ReturnType<typeof initDb>;
  let tmpDir: string;
  let capturesDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-search-'));
    capturesDir = path.join(tmpDir, 'captures');
    fs.mkdirSync(capturesDir, { recursive: true });
    db = initDb(path.join(tmpDir, 'test.db'));
  });

  afterEach(() => {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('returns matching page with correct metadata', () => {
    writePage(db, capturesDir, {
      url: 'https://example.com/page-a',
      title: 'Page A',
      text: 'Unrelated content about cooking recipes.',
    });
    writePage(db, capturesDir, {
      url: 'https://example.com/page-b',
      title: 'Page B',
      text: 'The benefits of functional programming in modern JavaScript.',
    });
    writePage(db, capturesDir, {
      url: 'https://example.com/page-c',
      title: 'Page C',
      text: 'Ocean biology and marine ecosystems exploration.',
    });

    const results = searchFts(db, capturesDir, 'functional programming');

    expect(results.length).toBe(1);
    expect(results[0].url).toBe('https://example.com/page-b');
    expect(results[0].title).toBe('Page B');
    expect(results[0].domain).toBe('example.com');
    expect(results[0].pageId).toBeTypeOf('number');
    expect(results[0].capturedAt).toBeDefined();
  });

  it('orders results by BM25 (highest term frequency ranks first)', () => {
    writePage(db, capturesDir, {
      url: 'https://example.com/low-freq',
      title: 'Low Frequency',
      text: 'This article mentions authentication once.',
    });
    writePage(db, capturesDir, {
      url: 'https://example.com/high-freq',
      title: 'High Frequency',
      text: 'Authentication is key. Authentication patterns include OAuth authentication, token authentication, and session authentication. Authentication matters.',
    });

    const results = searchFts(db, capturesDir, 'authentication');

    expect(results.length).toBe(2);
    expect(results[0].url).toBe('https://example.com/high-freq');
    expect(results[1].url).toBe('https://example.com/low-freq');
  });

  it('snippet contains the query term', () => {
    writePage(db, capturesDir, {
      url: 'https://example.com/snippet-test',
      title: 'Snippet Test',
      text: 'A long preamble about various topics. '.repeat(10) + 'The kubernetes orchestration layer handles pod scheduling efficiently.' + ' More trailing text.'.repeat(10),
    });

    const results = searchFts(db, capturesDir, 'kubernetes');

    expect(results.length).toBe(1);
    expect(results[0].snippet.toLowerCase()).toContain('kubernetes');
  });

  it('respects limit parameter', () => {
    for (let i = 0; i < 10; i++) {
      writePage(db, capturesDir, {
        url: `https://example.com/limit-page-${i}`,
        title: `Limit Page ${i}`,
        text: `This document covers deployment strategy number ${i} for cloud deployment infrastructure.`,
      });
    }

    const results = searchFts(db, capturesDir, 'deployment', 3);

    expect(results.length).toBe(3);
  });

  it('returns empty array for empty query', () => {
    writePage(db, capturesDir, {
      url: 'https://example.com/empty-query',
      title: 'Empty Query Test',
      text: 'Some content here.',
    });

    const results = searchFts(db, capturesDir, '');

    expect(results).toEqual([]);
  });

  it('handles invalid FTS5 syntax gracefully (falls back)', () => {
    writePage(db, capturesDir, {
      url: 'https://example.com/fts-fallback',
      title: 'Fallback Test',
      text: 'This page talks about unbalanced queries and error handling.',
    });

    // Unbalanced quote is invalid FTS5 syntax
    const results = searchFts(db, capturesDir, '"unbalanced');

    // Should not throw; returns results via fallback or empty array
    expect(Array.isArray(results)).toBe(true);
  });

  it('skips orphan DB entries with missing files on disk', () => {
    const r1 = writePage(db, capturesDir, {
      url: 'https://example.com/orphan-page',
      title: 'Orphan Page',
      text: 'This file will be deleted from disk to simulate orphan.',
    });
    writePage(db, capturesDir, {
      url: 'https://example.com/valid-page',
      title: 'Valid Page',
      text: 'This file stays on disk and should still be returned.',
    });

    // Delete the first page's file to create an orphan DB entry
    const orphanPath = path.join(capturesDir, r1.filePath!);
    fs.unlinkSync(orphanPath);

    const results = searchFts(db, capturesDir, 'file');

    // Only the valid page should appear (orphan skipped)
    expect(results.length).toBe(1);
    expect(results[0].url).toBe('https://example.com/valid-page');
  });
});
