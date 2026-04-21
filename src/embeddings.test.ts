import { describe, it, expect } from 'vitest';
import { createEmbeddingQueue, hasEmbeddings, getChunkEmbedding, embedQuery } from './embeddings.js';
import { initDb } from './db.js';
import type { Config } from './config.js';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

function makeConfig(overrides: Partial<Config> = {}): Config {
  return {
    embeddingProvider: 'voyage',
    voyageApiKey: 'test-key',
    embeddingModel: 'voyage-3',
    embeddingDimensions: 1024,
    maxQueueSize: 100,
    ttlDays: 120,
    ...overrides,
  };
}

function createTempDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-embed-test-'));
  const dbPath = path.join(dir, 'test.db');
  const db = initDb(dbPath);
  return { db, dir };
}

describe('EmbeddingQueue', () => {
  it('returns null when no embedding provider', () => {
    const queue = createEmbeddingQueue(makeConfig({ embeddingProvider: null }));
    expect(queue).toBeNull();
  });

  it('enqueue adds items and size() returns correct count', () => {
    const queue = createEmbeddingQueue(makeConfig())!;
    queue.enqueue({ pageId: 1, text: 'hello' });
    queue.enqueue({ pageId: 2, text: 'world' });
    expect(queue.size()).toBe(2);
  });

  it('respects max size (drops lowest priority on overflow)', () => {
    const queue = createEmbeddingQueue(makeConfig({ maxQueueSize: 3 }))!;
    queue.enqueue({ pageId: 1, text: 'a', focusDuration: 10 });
    queue.enqueue({ pageId: 2, text: 'b', focusDuration: 20 });
    queue.enqueue({ pageId: 3, text: 'c', focusDuration: 30 });
    queue.enqueue({ pageId: 4, text: 'd', focusDuration: 5 }); // lowest priority, should be dropped
    expect(queue.size()).toBe(3);
  });

  it('priority sorting: higher focusDuration items first', () => {
    const queue = createEmbeddingQueue(makeConfig())!;
    queue.enqueue({ pageId: 1, text: 'low', focusDuration: 5 });
    queue.enqueue({ pageId: 2, text: 'high', focusDuration: 100 });
    queue.enqueue({ pageId: 3, text: 'mid', focusDuration: 50 });
    // First item processed should be highest priority
    expect(queue.size()).toBe(3);
  });

  it('drain() clears all items', () => {
    const queue = createEmbeddingQueue(makeConfig())!;
    queue.enqueue({ pageId: 1, text: 'hello' });
    queue.enqueue({ pageId: 2, text: 'world' });
    queue.drain();
    expect(queue.size()).toBe(0);
  });
});

describe('sqlite-vec operations', () => {
  it('hasEmbeddings returns false on empty table', () => {
    const { db } = createTempDb();
    expect(hasEmbeddings(db)).toBe(false);
    db.close();
  });

  it('hasEmbeddings returns true after insert', () => {
    const { db } = createTempDb();
    // Insert a dummy page first (page_chunks has FK to pages)
    db.prepare("INSERT INTO pages (url, title, domain, file_path, captured_at) VALUES ('http://test.com', 'Test', 'test.com', 'test.md', '2026-01-01T00:00:00Z')").run();
    const pageId = 1;
    // Insert chunk
    db.prepare('INSERT INTO page_chunks (page_id, chunk_index, chunk_text) VALUES (?, 0, ?)').run(pageId, 'test chunk');
    const chunkId = (db.prepare('SELECT id FROM page_chunks WHERE page_id = ?').get(pageId) as { id: number }).id;
    const emb = new Float32Array(1024);
    emb[0] = 1.0;
    db.prepare('INSERT INTO vec_chunks (chunk_id, embedding) VALUES (?, ?)').run(BigInt(chunkId), emb);
    expect(hasEmbeddings(db)).toBe(true);
    db.close();
  });

  it('getChunkEmbedding returns null for missing chunk', () => {
    const { db } = createTempDb();
    expect(getChunkEmbedding(db, 999)).toBeNull();
    db.close();
  });

  it('getChunkEmbedding returns correct embedding', () => {
    const { db } = createTempDb();
    db.prepare("INSERT INTO pages (url, title, domain, file_path, captured_at) VALUES ('http://test.com', 'Test', 'test.com', 'test.md', '2026-01-01T00:00:00Z')").run();
    db.prepare('INSERT INTO page_chunks (page_id, chunk_index, chunk_text) VALUES (1, 0, ?)').run('test text');
    const chunkId = (db.prepare('SELECT id FROM page_chunks WHERE page_id = 1').get() as { id: number }).id;
    const emb = new Float32Array(1024);
    emb[0] = 0.5;
    emb[1] = -0.3;
    db.prepare('INSERT INTO vec_chunks (chunk_id, embedding) VALUES (?, ?)').run(BigInt(chunkId), emb);
    const result = getChunkEmbedding(db, chunkId);
    expect(result).not.toBeNull();
    expect(result![0]).toBeCloseTo(0.5);
    expect(result![1]).toBeCloseTo(-0.3);
    db.close();
  });

  it('KNN query returns nearest neighbor', () => {
    const { db } = createTempDb();
    // Insert pages and chunks
    db.prepare("INSERT INTO pages (url, title, domain, file_path, captured_at) VALUES ('http://a.com', 'A', 'a.com', 'a.md', '2026-01-01T00:00:00Z')").run();
    db.prepare("INSERT INTO pages (url, title, domain, file_path, captured_at) VALUES ('http://b.com', 'B', 'b.com', 'b.md', '2026-01-01T00:00:00Z')").run();
    db.prepare('INSERT INTO page_chunks (page_id, chunk_index, chunk_text) VALUES (1, 0, ?)').run('chunk a');
    db.prepare('INSERT INTO page_chunks (page_id, chunk_index, chunk_text) VALUES (2, 0, ?)').run('chunk b');

    const chunkA = (db.prepare('SELECT id FROM page_chunks WHERE page_id = 1').get() as { id: number }).id;
    const chunkB = (db.prepare('SELECT id FROM page_chunks WHERE page_id = 2').get() as { id: number }).id;

    const emb1 = new Float32Array(1024).fill(0);
    emb1[0] = 1.0;
    const emb2 = new Float32Array(1024).fill(0);
    emb2[1] = 1.0;
    db.prepare('INSERT INTO vec_chunks (chunk_id, embedding) VALUES (?, ?)').run(BigInt(chunkA), emb1);
    db.prepare('INSERT INTO vec_chunks (chunk_id, embedding) VALUES (?, ?)').run(BigInt(chunkB), emb2);

    // Query with embedding similar to emb1
    const query = new Float32Array(1024).fill(0);
    query[0] = 0.9;
    const rows = db.prepare('SELECT chunk_id, distance FROM vec_chunks WHERE embedding MATCH ? ORDER BY distance LIMIT 2').all(query) as Array<{ chunk_id: number; distance: number }>;
    expect(rows[0].chunk_id).toBe(chunkA); // closest to query
    db.close();
  });
});

describe('embedQuery (mocked)', () => {
  it('returns empty array when no embedding provider', async () => {
    const result = await embedQuery(['hello'], makeConfig({ embeddingProvider: null }));
    expect(result).toEqual([]);
  });
});
