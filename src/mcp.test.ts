import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { initDb } from './db.js';
import { writePage } from './capture.js';
import {
  handleSearchMemory,
  handleRecallTimeline,
  handleGetPage,
  handleListSites,
  normalizeDate,
} from './mcp.js';

let db: ReturnType<typeof initDb>;
let tmpDir: string;
let capturesDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-mcp-'));
  capturesDir = path.join(tmpDir, 'captures');
  fs.mkdirSync(capturesDir, { recursive: true });
  db = initDb(path.join(tmpDir, 'test.db'));
});

afterEach(() => {
  db.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

// ── normalizeDate ─────────────────────────────────────────────────────────────

describe('normalizeDate', () => {
  it('returns ISO string with T as-is', () => {
    expect(normalizeDate('2026-04-15T10:00:00Z', false)).toBe('2026-04-15T10:00:00Z');
    expect(normalizeDate('2026-04-15T10:00:00Z', true)).toBe('2026-04-15T10:00:00Z');
  });

  it('converts bare date (start) to T00:00:00.000Z', () => {
    expect(normalizeDate('2026-04-15', false)).toBe('2026-04-15T00:00:00.000Z');
  });

  it('converts bare date (end) to next day T00:00:00.000Z', () => {
    expect(normalizeDate('2026-04-15', true)).toBe('2026-04-16T00:00:00.000Z');
  });

  it('handles month boundary for end date', () => {
    expect(normalizeDate('2026-04-30', true)).toBe('2026-05-01T00:00:00.000Z');
  });
});

// ── handleSearchMemory ────────────────────────────────────────────────────────

describe('handleSearchMemory', () => {
  it('returns FTS5 results with correct format', async () => {
    writePage(db, capturesDir, {
      url: 'https://example.com/react-hooks',
      title: 'React Hooks Guide',
      text: 'React hooks enable stateful logic in functional components. useState and useEffect are the most common hooks.',
      timestamp: new Date('2026-04-15T10:00:00Z'),
    });

    const result = await handleSearchMemory(db, capturesDir, { query: 'react hooks' });

    expect(result.total_count).toBe(1);
    expect(result.results[0].url).toBe('https://example.com/react-hooks');
    expect(result.results[0].title).toBe('React Hooks Guide');
    expect(result.results[0].domain).toBe('example.com');
    expect(result.results[0].captured_at).toBeDefined();
    expect(result.results[0].snippet).toBeDefined();
    expect(result.results[0].file_path).toBeDefined();
    expect(result.results[0].score).toBeTypeOf('number');
    expect(result.search_trace[0]).toContain("FTS5 MATCH 'react hooks'");
  });

  it('returns empty results with suggestion for non-matching query', async () => {
    writePage(db, capturesDir, {
      url: 'https://example.com/page',
      title: 'Some Page',
      text: 'This page is about cooking recipes.',
      timestamp: new Date('2026-04-15T10:00:00Z'),
    });

    const result = await handleSearchMemory(db, capturesDir, { query: 'quantum computing' });

    expect(result.total_count).toBe(0);
    expect(result.results).toEqual([]);
    expect(result.suggestion).toBe('No results found. Try different keywords or broader terms.');
  });

  it('filters by time_range', async () => {
    writePage(db, capturesDir, {
      url: 'https://example.com/old',
      title: 'Old Article',
      text: 'Kubernetes cluster management for production systems.',
      timestamp: new Date('2026-04-10T10:00:00Z'),
    });
    writePage(db, capturesDir, {
      url: 'https://example.com/new',
      title: 'New Article',
      text: 'Kubernetes deployment strategies in modern infrastructure.',
      timestamp: new Date('2026-04-16T10:00:00Z'),
    });

    const result = await handleSearchMemory(db, capturesDir, {
      query: 'kubernetes',
      time_range: { start: '2026-04-15', end: '2026-04-17' },
    });

    expect(result.total_count).toBe(1);
    expect(result.results[0].url).toBe('https://example.com/new');
  });

  it('filters by site', async () => {
    writePage(db, capturesDir, {
      url: 'https://docs.example.com/api',
      title: 'API Docs',
      text: 'REST API documentation for the service.',
      timestamp: new Date('2026-04-15T10:00:00Z'),
    });
    writePage(db, capturesDir, {
      url: 'https://blog.example.com/rest',
      title: 'REST Blog',
      text: 'A blog post about REST API design patterns.',
      timestamp: new Date('2026-04-15T11:00:00Z'),
    });

    const result = await handleSearchMemory(db, capturesDir, {
      query: 'REST API',
      site: 'docs.example.com',
    });

    expect(result.total_count).toBe(1);
    expect(result.results[0].domain).toBe('docs.example.com');
  });

  it('combined time_range + site filter', async () => {
    writePage(db, capturesDir, {
      url: 'https://docs.example.com/old-api',
      title: 'Old API Docs',
      text: 'Legacy API documentation version 1.',
      timestamp: new Date('2026-04-10T10:00:00Z'),
    });
    writePage(db, capturesDir, {
      url: 'https://docs.example.com/new-api',
      title: 'New API Docs',
      text: 'Updated API documentation version 2.',
      timestamp: new Date('2026-04-16T10:00:00Z'),
    });
    writePage(db, capturesDir, {
      url: 'https://other.com/api',
      title: 'Other API',
      text: 'Different site API documentation.',
      timestamp: new Date('2026-04-16T11:00:00Z'),
    });

    const result = await handleSearchMemory(db, capturesDir, {
      query: 'API documentation',
      time_range: { start: '2026-04-15', end: '2026-04-17' },
      site: 'docs.example.com',
    });

    expect(result.total_count).toBe(1);
    expect(result.results[0].url).toBe('https://docs.example.com/new-api');
  });

  it('search_trace includes query description', async () => {
    const result = await handleSearchMemory(db, capturesDir, { query: 'test query' });
    expect(result.search_trace[0]).toContain("FTS5 MATCH 'test query'");
  });
});

// ── handleRecallTimeline ──────────────────────────────────────────────────────

describe('handleRecallTimeline', () => {
  it('lists pages in date range sorted by captured_at DESC', async () => {
    writePage(db, capturesDir, {
      url: 'https://example.com/first',
      title: 'First',
      text: 'First page content here.',
      timestamp: new Date('2026-04-15T08:00:00Z'),
    });
    writePage(db, capturesDir, {
      url: 'https://example.com/second',
      title: 'Second',
      text: 'Second page content here.',
      timestamp: new Date('2026-04-15T12:00:00Z'),
    });

    const result = await handleRecallTimeline(db, {
      start: '2026-04-15',
      end: '2026-04-15',
    });

    expect(result.total_count).toBe(2);
    expect(result.results[0].title).toBe('Second'); // most recent first
    expect(result.results[1].title).toBe('First');
    expect(result.results[0].url).toBeDefined();
    expect(result.results[0].domain).toBeDefined();
    expect(result.results[0].word_count).toBeTypeOf('number');
    expect(result.results[0].file_path).toBeDefined();
  });

  it('excludes pages outside date range', async () => {
    writePage(db, capturesDir, {
      url: 'https://example.com/in-range',
      title: 'In Range',
      text: 'This is within the date range.',
      timestamp: new Date('2026-04-15T10:00:00Z'),
    });
    writePage(db, capturesDir, {
      url: 'https://example.com/out-range',
      title: 'Out of Range',
      text: 'This is outside the date range.',
      timestamp: new Date('2026-04-20T10:00:00Z'),
    });

    const result = await handleRecallTimeline(db, {
      start: '2026-04-14',
      end: '2026-04-16',
    });

    expect(result.total_count).toBe(1);
    expect(result.results[0].title).toBe('In Range');
  });

  it('filters by domain (site param)', async () => {
    writePage(db, capturesDir, {
      url: 'https://alpha.com/page',
      title: 'Alpha Page',
      text: 'Content from alpha site.',
      timestamp: new Date('2026-04-15T10:00:00Z'),
    });
    writePage(db, capturesDir, {
      url: 'https://beta.com/page',
      title: 'Beta Page',
      text: 'Content from beta site.',
      timestamp: new Date('2026-04-15T11:00:00Z'),
    });

    const result = await handleRecallTimeline(db, {
      start: '2026-04-15',
      end: '2026-04-15',
      site: 'alpha.com',
    });

    expect(result.total_count).toBe(1);
    expect(result.results[0].domain).toBe('alpha.com');
  });

  it('empty results for date range with no captures', async () => {
    writePage(db, capturesDir, {
      url: 'https://example.com/page',
      title: 'Some Page',
      text: 'Content here.',
      timestamp: new Date('2026-04-15T10:00:00Z'),
    });

    const result = await handleRecallTimeline(db, {
      start: '2026-05-01',
      end: '2026-05-02',
    });

    expect(result.total_count).toBe(0);
    expect(result.results).toEqual([]);
  });

  it('bare date normalization (end date inclusive of full day)', async () => {
    // Page at end of day on April 15
    writePage(db, capturesDir, {
      url: 'https://example.com/late',
      title: 'Late Night',
      text: 'Captured at end of day.',
      timestamp: new Date('2026-04-15T23:59:59Z'),
    });

    // end: '2026-04-15' should normalize to '2026-04-16T00:00:00.000Z', including the whole day
    const result = await handleRecallTimeline(db, {
      start: '2026-04-15',
      end: '2026-04-15',
    });

    expect(result.total_count).toBe(1);
    expect(result.results[0].title).toBe('Late Night');
  });
});

// ── handleGetPage ─────────────────────────────────────────────────────────────

describe('handleGetPage', () => {
  it('finds page by exact URL', async () => {
    writePage(db, capturesDir, {
      url: 'https://example.com/exact-match',
      title: 'Exact Match',
      text: 'The content of this page.',
      timestamp: new Date('2026-04-15T10:00:00Z'),
    });

    const result = await handleGetPage(db, capturesDir, {
      url_pattern: 'https://example.com/exact-match',
    });

    expect(result.total_count).toBe(1);
    expect(result.results[0].url).toBe('https://example.com/exact-match');
    expect(result.results[0].title).toBe('Exact Match');
  });

  it('finds page by URL substring', async () => {
    writePage(db, capturesDir, {
      url: 'https://example.com/deep/nested/path',
      title: 'Nested Page',
      text: 'Deep nested content.',
      timestamp: new Date('2026-04-15T10:00:00Z'),
    });

    const result = await handleGetPage(db, capturesDir, {
      url_pattern: 'deep/nested',
    });

    expect(result.total_count).toBe(1);
    expect(result.results[0].url).toBe('https://example.com/deep/nested/path');
  });

  it('returns full content (frontmatter stripped)', async () => {
    const originalText = 'This is the body of the article without frontmatter.';
    writePage(db, capturesDir, {
      url: 'https://example.com/full-content',
      title: 'Full Content',
      text: originalText,
      timestamp: new Date('2026-04-15T10:00:00Z'),
    });

    const result = await handleGetPage(db, capturesDir, {
      url_pattern: 'full-content',
    });

    expect(result.total_count).toBe(1);
    expect(result.results[0].content).toBe(originalText);
    // Should NOT contain frontmatter markers
    expect(result.results[0].content).not.toContain('---');
  });

  it('returns most recent when multiple captures exist', async () => {
    writePage(db, capturesDir, {
      url: 'https://example.com/versioned',
      title: 'Version 1',
      text: 'First version of the content.',
      timestamp: new Date('2026-04-10T10:00:00Z'),
    });
    writePage(db, capturesDir, {
      url: 'https://example.com/versioned',
      title: 'Version 2',
      text: 'Second version with updates.',
      timestamp: new Date('2026-04-15T10:00:00Z'),
    });

    const result = await handleGetPage(db, capturesDir, {
      url_pattern: 'versioned',
    });

    expect(result.total_count).toBe(2);
    // Most recent first (ORDER BY captured_at DESC)
    expect(result.results[0].title).toBe('Version 2');
    expect(result.results[1].title).toBe('Version 1');
  });

  it('empty results for non-matching pattern', async () => {
    writePage(db, capturesDir, {
      url: 'https://example.com/page',
      title: 'Some Page',
      text: 'Content here.',
      timestamp: new Date('2026-04-15T10:00:00Z'),
    });

    const result = await handleGetPage(db, capturesDir, {
      url_pattern: 'nonexistent-url-xyz',
    });

    expect(result.total_count).toBe(0);
    expect(result.results).toEqual([]);
  });

  it('handles missing file on disk gracefully', async () => {
    const writeResult = writePage(db, capturesDir, {
      url: 'https://example.com/will-delete',
      title: 'Will Delete',
      text: 'This file will be deleted.',
      timestamp: new Date('2026-04-15T10:00:00Z'),
    });

    // Delete the file from disk
    const fullPath = path.join(capturesDir, writeResult.filePath!);
    fs.unlinkSync(fullPath);

    const result = await handleGetPage(db, capturesDir, {
      url_pattern: 'will-delete',
    });

    // Should not crash, just skip the missing file
    expect(result.total_count).toBe(0);
    expect(result.results).toEqual([]);
  });
});

// ── handleListSites ───────────────────────────────────────────────────────────

describe('handleListSites', () => {
  it('lists all domains with page counts sorted by count DESC', async () => {
    writePage(db, capturesDir, {
      url: 'https://alpha.com/page1',
      title: 'Alpha 1',
      text: 'Alpha content one.',
      timestamp: new Date('2026-04-15T10:00:00Z'),
    });
    writePage(db, capturesDir, {
      url: 'https://alpha.com/page2',
      title: 'Alpha 2',
      text: 'Alpha content two.',
      timestamp: new Date('2026-04-15T11:00:00Z'),
    });
    writePage(db, capturesDir, {
      url: 'https://beta.com/page1',
      title: 'Beta 1',
      text: 'Beta content one.',
      timestamp: new Date('2026-04-15T12:00:00Z'),
    });

    const result = await handleListSites(db, {});

    expect(result.total_count).toBe(2);
    expect(result.results[0].domain).toBe('alpha.com');
    expect(result.results[0].page_count).toBe(2);
    expect(result.results[1].domain).toBe('beta.com');
    expect(result.results[1].page_count).toBe(1);
  });

  it('includes last_visited timestamp', async () => {
    writePage(db, capturesDir, {
      url: 'https://example.com/page1',
      title: 'Page 1',
      text: 'Content one.',
      timestamp: new Date('2026-04-15T08:00:00Z'),
    });
    writePage(db, capturesDir, {
      url: 'https://example.com/page2',
      title: 'Page 2',
      text: 'Content two.',
      timestamp: new Date('2026-04-15T16:00:00Z'),
    });

    const result = await handleListSites(db, {});

    expect(result.results[0].last_visited).toBe('2026-04-15T16:00:00.000Z');
  });

  it('filters by date range', async () => {
    writePage(db, capturesDir, {
      url: 'https://old.com/page',
      title: 'Old Page',
      text: 'Old content.',
      timestamp: new Date('2026-04-10T10:00:00Z'),
    });
    writePage(db, capturesDir, {
      url: 'https://new.com/page',
      title: 'New Page',
      text: 'New content.',
      timestamp: new Date('2026-04-16T10:00:00Z'),
    });

    const result = await handleListSites(db, {
      time_range: { start: '2026-04-15', end: '2026-04-17' },
    });

    expect(result.total_count).toBe(1);
    expect(result.results[0].domain).toBe('new.com');
  });

  it('empty results when no captures', async () => {
    const result = await handleListSites(db, {});

    expect(result.total_count).toBe(0);
    expect(result.results).toEqual([]);
  });
});
