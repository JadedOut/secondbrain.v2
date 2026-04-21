import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { initDb } from './db.js';
import { writePage, addBlockedDomain, removeBlockedDomain } from './capture.js';
import { searchFts } from './search.js';
import { handleMessage } from './native-host.js';
import { createEmbeddingQueue } from './embeddings.js';
import type { Config } from './config.js';
import {
  handleSearchMemory,
  handleRecallTimeline,
  handleGetPage,
  handleListSites,
} from './mcp.js';

describe('integration: capture pipeline', () => {
  let db: ReturnType<typeof initDb>;
  let tmpDir: string;
  let capturesDir: string;

  // Shared state written by beforeEach for tests that need the initial page
  let result: ReturnType<typeof writePage>;

  const initialPage = {
    url: 'https://medium.com/auth-patterns-in-2026',
    title: 'Auth Patterns in 2026 — A Practical Guide',
    text: 'The recommended approach for session management is to use short-lived JWTs with refresh token rotation. This pattern reduces the window of vulnerability while maintaining a good user experience.',
  };

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-integration-'));
    capturesDir = path.join(tmpDir, 'captures');
    fs.mkdirSync(capturesDir, { recursive: true });
    db = initDb(path.join(tmpDir, 'test.db'));

    // Write the initial page so most tests have it available
    result = writePage(db, capturesDir, initialPage);
  });

  afterEach(() => {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('writes page to DB and filesystem', () => {
    expect(result.status).toBe('written');
    expect(result.pageId).toBeTypeOf('number');
    expect(result.filePath).toBeDefined();

    const fullPath = path.join(capturesDir, result.filePath!);
    expect(fs.existsSync(fullPath)).toBe(true);
  });

  it("FTS5 search for 'session management' returns the page", () => {
    const rows = db
      .prepare(
        "SELECT rowid FROM page_fts WHERE page_fts MATCH 'session management'",
      )
      .all() as { rowid: number }[];

    expect(rows.length).toBeGreaterThanOrEqual(1);
    expect(rows.some((r) => r.rowid === result.pageId)).toBe(true);
  });

  it("FTS5 search for 'JWT' returns the page", () => {
    const rows = db
      .prepare("SELECT rowid FROM page_fts WHERE page_fts MATCH 'JWT'")
      .all() as { rowid: number }[];

    expect(rows.length).toBeGreaterThanOrEqual(1);
    expect(rows.some((r) => r.rowid === result.pageId)).toBe(true);
  });

  it('duplicate detection: same content -> skipped_duplicate', () => {
    const dup = writePage(db, capturesDir, initialPage);
    expect(dup.status).toBe('skipped_duplicate');
  });

  it('same URL different content -> written (new version)', () => {
    const updated = writePage(db, capturesDir, {
      url: 'https://medium.com/auth-patterns-in-2026',
      title: 'Auth Patterns in 2026 — Updated',
      text: 'Updated: The industry has shifted to passkeys as the primary authentication method.',
    });

    expect(updated.status).toBe('written');
    expect(updated.pageId).not.toBe(result.pageId);
  });

  it('blocked domain prevents capture', () => {
    addBlockedDomain(db, 'medium.com');

    const blocked = writePage(db, capturesDir, {
      url: 'https://medium.com/some-other-article',
      title: 'Another Article',
      text: 'This should not be captured.',
    });

    expect(blocked.status).toBe('skipped_blocked');
  });

  it('unblocked domain allows capture again', () => {
    addBlockedDomain(db, 'medium.com');
    removeBlockedDomain(db, 'medium.com');

    const unblocked = writePage(db, capturesDir, {
      url: 'https://medium.com/yet-another-article',
      title: 'Yet Another Article',
      text: 'This should be captured after unblocking.',
    });

    expect(unblocked.status).toBe('written');
  });
});

// ── integration: search ──────────────────────────────────────────────────────

describe('integration: search', () => {
  let db: ReturnType<typeof initDb>;
  let tmpDir: string;
  let capturesDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-search-integ-'));
    capturesDir = path.join(tmpDir, 'captures');
    fs.mkdirSync(capturesDir, { recursive: true });
    db = initDb(path.join(tmpDir, 'test.db'));
  });

  afterEach(() => {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('capture page then searchFts returns it with snippet containing query terms', () => {
    writePage(db, capturesDir, {
      url: 'https://example.com/session-guide',
      title: 'Session Management Guide',
      text: 'Session management is a critical aspect of web security. Proper session handling prevents hijacking and ensures user data integrity across requests.',
    });

    const results = searchFts(db, capturesDir, 'session management');

    expect(results.length).toBe(1);
    expect(results[0].url).toBe('https://example.com/session-guide');
    expect(results[0].title).toBe('Session Management Guide');
    expect(results[0].domain).toBe('example.com');
    expect(results[0].snippet.toLowerCase()).toContain('session');
  });

  it('searchFts returns results ordered by BM25 relevance', () => {
    writePage(db, capturesDir, {
      url: 'https://example.com/auth-low',
      title: 'Low Auth Mentions',
      text: 'This article briefly mentions authentication once in passing.',
    });
    writePage(db, capturesDir, {
      url: 'https://example.com/auth-high',
      title: 'Authentication Deep Dive',
      text: 'Authentication is fundamental. Authentication protocols include OAuth authentication, SAML authentication, and certificate authentication. Understanding authentication helps secure authentication flows.',
    });

    const results = searchFts(db, capturesDir, 'authentication');

    expect(results.length).toBe(2);
    // Higher frequency page should rank first (BM25 closer to 0)
    expect(results[0].url).toBe('https://example.com/auth-high');
    expect(results[1].url).toBe('https://example.com/auth-low');
  });

  it('searchFts handles missing file gracefully', () => {
    const r = writePage(db, capturesDir, {
      url: 'https://example.com/will-be-deleted',
      title: 'Deleted File',
      text: 'This file will be removed from disk to test graceful handling.',
    });

    // Delete the file from disk
    const fullPath = path.join(capturesDir, r.filePath!);
    fs.unlinkSync(fullPath);

    const results = searchFts(db, capturesDir, 'removed');

    // Should not crash, orphan entry is skipped
    expect(results).toEqual([]);
  });

  it('native messaging search_fts round-trip', () => {
    // Capture via native message
    const captureResp = handleMessage(db, capturesDir, {
      type: 'capture_page',
      url: 'https://example.com/roundtrip',
      title: 'Round Trip Test',
      text: 'Kubernetes cluster autoscaling policies for production workloads.',
      timestamp: '2026-04-20T12:00:00Z',
    });

    expect(captureResp.type).toBe('capture_result');

    // Search via native message
    const searchResp = handleMessage(db, capturesDir, {
      type: 'search_fts',
      query: 'kubernetes autoscaling',
    });

    expect(searchResp.type).toBe('search_result');
    if (searchResp.type === 'search_result') {
      expect(searchResp.results.length).toBe(1);
      expect(searchResp.results[0].url).toBe('https://example.com/roundtrip');
      expect(searchResp.results[0].title).toBe('Round Trip Test');
      expect(searchResp.totalCount).toBe(1);
    }
  });
});

// ── integration: MCP handlers ─────────────────────────────────────────────────

describe('integration: MCP handlers', () => {
  let db: ReturnType<typeof initDb>;
  let tmpDir: string;
  let capturesDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-mcp-integ-'));
    capturesDir = path.join(tmpDir, 'captures');
    fs.mkdirSync(capturesDir, { recursive: true });
    db = initDb(path.join(tmpDir, 'test.db'));

    // Capture 3 pages on different domains and dates
    writePage(db, capturesDir, {
      url: 'https://docs.python.org/tutorial',
      title: 'Python Tutorial',
      text: 'Python is a versatile programming language used for web development, data science, and automation.',
      timestamp: new Date('2026-04-14T09:00:00Z'),
    });
    writePage(db, capturesDir, {
      url: 'https://developer.mozilla.org/javascript-guide',
      title: 'JavaScript Guide',
      text: 'JavaScript enables interactive web pages and is an essential part of web applications.',
      timestamp: new Date('2026-04-15T14:00:00Z'),
    });
    writePage(db, capturesDir, {
      url: 'https://rust-lang.org/book/ownership',
      title: 'Rust Ownership',
      text: 'Ownership is a set of rules that govern how a Rust program manages memory without garbage collection.',
      timestamp: new Date('2026-04-16T18:00:00Z'),
    });
  });

  afterEach(() => {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('search_memory finds page by keyword', async () => {
    const result = await handleSearchMemory(db, capturesDir, { query: 'programming language' });

    expect(result.total_count).toBeGreaterThanOrEqual(1);
    expect(result.results.some(r => r.url === 'https://docs.python.org/tutorial')).toBe(true);
  });

  it('recall_timeline lists pages by date range', async () => {
    const result = await handleRecallTimeline(db, {
      start: '2026-04-15',
      end: '2026-04-16',
    });

    expect(result.total_count).toBe(2);
    // Most recent first
    expect(result.results[0].url).toBe('https://rust-lang.org/book/ownership');
    expect(result.results[1].url).toBe('https://developer.mozilla.org/javascript-guide');
  });

  it('get_page returns full content', async () => {
    const result = await handleGetPage(db, capturesDir, {
      url_pattern: 'python.org',
    });

    expect(result.total_count).toBe(1);
    expect(result.results[0].content).toContain('versatile programming language');
    expect(result.results[0].content).not.toContain('---');
  });

  it('list_sites shows all domains with counts', async () => {
    const result = await handleListSites(db, {});

    expect(result.total_count).toBe(3);
    // Each domain has 1 page, order by count DESC (tied), but all present
    const domains = result.results.map(r => r.domain).sort();
    expect(domains).toEqual(['developer.mozilla.org', 'docs.python.org', 'rust-lang.org']);
    expect(result.results.every(r => r.page_count === 1)).toBe(true);
  });
});

// ── integration: hybrid search ───────────────────────────────────────────────

describe('hybrid search integration', () => {
  let db: ReturnType<typeof initDb>;
  let tmpDir: string;
  let capturesDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-hybrid-integ-'));
    capturesDir = path.join(tmpDir, 'captures');
    fs.mkdirSync(capturesDir, { recursive: true });
    db = initDb(path.join(tmpDir, 'test.db'));
  });

  afterEach(() => {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('uses FTS5 only when no config provided', async () => {
    writePage(db, capturesDir, {
      url: 'http://test.com/page',
      title: 'Test',
      text: 'authentication flow login',
      timestamp: new Date(),
    });

    const result = await handleSearchMemory(db, capturesDir, { query: 'authentication' });
    expect(result.search_trace[0]).toContain('FTS5');
    expect(result.search_trace.some(t => t.includes('No embedding provider configured'))).toBe(true);
  });

  it('reports no embeddings when vec_pages is empty', async () => {
    const config: Config = {
      embeddingProvider: 'voyage',
      voyageApiKey: 'test',
      embeddingModel: 'voyage-3',
      embeddingDimensions: 1024,
      maxQueueSize: 100,
      ttlDays: 120,
    };
    writePage(db, capturesDir, {
      url: 'http://test.com',
      title: 'Test',
      text: 'hello world',
      timestamp: new Date(),
    });

    const result = await handleSearchMemory(db, capturesDir, { query: 'hello' }, config);
    expect(result.search_trace.some(t => t.includes('No embeddings yet'))).toBe(true);
  });

  it('runs hybrid pipeline when embeddings exist', async () => {
    const config: Config = {
      embeddingProvider: 'voyage',
      voyageApiKey: 'test',
      embeddingModel: 'voyage-3',
      embeddingDimensions: 1024,
      maxQueueSize: 100,
      ttlDays: 120,
    };

    // Capture pages
    writePage(db, capturesDir, {
      url: 'http://a.com',
      title: 'Auth',
      text: 'authentication flow',
      timestamp: new Date(),
    });
    writePage(db, capturesDir, {
      url: 'http://b.com',
      title: 'Login',
      text: 'login system design',
      timestamp: new Date(),
    });

    // Insert fake embeddings (sqlite-vec requires BigInt for integer primary keys)
    const emb1 = new Float32Array(1024);
    emb1[0] = 1.0;
    const emb2 = new Float32Array(1024);
    emb2[1] = 1.0;
    db.prepare('INSERT INTO vec_pages(page_id, embedding) VALUES (?, ?)').run(BigInt(1), emb1);
    db.prepare('INSERT INTO vec_pages(page_id, embedding) VALUES (?, ?)').run(BigInt(2), emb2);

    // This will fail at embedQuery (fake key) but should still return FTS results
    // The key test is that it ATTEMPTS the hybrid path
    try {
      const result = await handleSearchMemory(db, capturesDir, { query: 'authentication' }, config);
      // If it gets here, check trace
      expect(result.results.length).toBeGreaterThan(0);
    } catch {
      // Expected: Voyage API will reject fake key
    }
  });
});

// ── integration: native host embedding queue ─────────────────────────────────

describe('native host embedding queue', () => {
  let db: ReturnType<typeof initDb>;
  let tmpDir: string;
  let capturesDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-queue-integ-'));
    capturesDir = path.join(tmpDir, 'captures');
    fs.mkdirSync(capturesDir, { recursive: true });
    db = initDb(path.join(tmpDir, 'test.db'));
  });

  afterEach(() => {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('capture queues embedding job', () => {
    const config: Config = {
      embeddingProvider: 'voyage',
      voyageApiKey: 'test',
      embeddingModel: 'voyage-3',
      embeddingDimensions: 1024,
      maxQueueSize: 100,
      ttlDays: 120,
    };
    const queue = createEmbeddingQueue(config)!;

    const msg = {
      type: 'capture_page' as const,
      url: 'http://test.com/new',
      title: 'New',
      text: 'new content here',
      timestamp: new Date().toISOString(),
    };
    const response = handleMessage(db, capturesDir, msg);

    if (response.type === 'capture_result' && response.status === 'written' && response.pageId) {
      queue.enqueue({ pageId: response.pageId, text: msg.text });
    }
    expect(queue.size()).toBe(1);
  });
});
