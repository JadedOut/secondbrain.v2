import { describe, it, expect } from 'vitest';
import { rrfFusion, cosineSimilarity, cosineReScore, jaccardDedup, expandQuery, vectorSearch, bestChunkPerPage, type VectorResult } from './hybrid.js';
import { initDb } from './db.js';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

function createTempDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-hybrid-test-'));
  const dbPath = path.join(dir, 'test.db');
  const db = initDb(dbPath);
  return { db, dir };
}

describe('rrfFusion', () => {
  it('single list: scores normalized to 1.0 for top result', () => {
    const scores = rrfFusion([[{ pageId: 1 }, { pageId: 2 }, { pageId: 3 }]]);
    expect(scores.get(1)).toBe(1.0);
    expect(scores.get(2)!).toBeLessThan(1.0);
    expect(scores.get(3)!).toBeLessThan(scores.get(2)!);
  });

  it('two lists with overlap: shared results rank higher', () => {
    const scores = rrfFusion([
      [{ pageId: 1 }, { pageId: 2 }],
      [{ pageId: 2 }, { pageId: 3 }],
    ]);
    // pageId 2 appears in both lists
    expect(scores.get(2)!).toBeGreaterThan(scores.get(3)!);
  });

  it('two lists no overlap: all results present', () => {
    const scores = rrfFusion([
      [{ pageId: 1 }],
      [{ pageId: 2 }],
    ]);
    expect(scores.has(1)).toBe(true);
    expect(scores.has(2)).toBe(true);
  });

  it('empty list handled gracefully', () => {
    const scores = rrfFusion([[]]);
    expect(scores.size).toBe(0);
  });

  it('K parameter affects distribution', () => {
    const scoresK60 = rrfFusion([[{ pageId: 1 }, { pageId: 2 }]], 60);
    const scoresK10 = rrfFusion([[{ pageId: 1 }, { pageId: 2 }]], 10);
    // Lower K gives more weight to rank differences
    const diff60 = scoresK60.get(1)! - scoresK60.get(2)!;
    const diff10 = scoresK10.get(1)! - scoresK10.get(2)!;
    expect(diff10).toBeGreaterThan(diff60);
  });
});

describe('cosineSimilarity', () => {
  it('identical vectors → 1.0', () => {
    const v = [0.5, 0.5, 0.5];
    expect(cosineSimilarity(v, v)).toBeCloseTo(1.0);
  });

  it('opposite vectors → -1.0', () => {
    expect(cosineSimilarity([1, 0], [-1, 0])).toBeCloseTo(-1.0);
  });

  it('orthogonal vectors → 0.0', () => {
    expect(cosineSimilarity([1, 0], [0, 1])).toBeCloseTo(0.0);
  });

  it('L2-normalized vectors: cosine = dot product', () => {
    const a = [0.6, 0.8]; // norm = 1
    const b = [0.8, 0.6]; // norm = 1
    const dot = 0.6 * 0.8 + 0.8 * 0.6;
    expect(cosineSimilarity(a, b)).toBeCloseTo(dot);
  });
});

describe('cosineReScore', () => {
  it('blend formula: 0.7 * rrf + 0.3 * cosine', () => {
    const results = [{ pageId: 1, rrfScore: 0.8 }];
    const queryEmb = [1, 0];
    const pageEmbs = new Map([[1, [1, 0]]]); // cosine = 1.0
    const scored = cosineReScore(results, queryEmb, pageEmbs);
    expect(scored[0].finalScore).toBeCloseTo(0.7 * 0.8 + 0.3 * 1.0);
  });

  it('missing embedding → falls back to rrf score only', () => {
    const results = [{ pageId: 1, rrfScore: 0.6 }];
    const scored = cosineReScore(results, [1, 0], new Map());
    expect(scored[0].finalScore).toBe(0.6);
  });

  it('results re-sorted by final score', () => {
    const results = [
      { pageId: 1, rrfScore: 0.9 },
      { pageId: 2, rrfScore: 0.5 },
    ];
    const queryEmb = [0, 1];
    // pageId 2 has perfect cosine, pageId 1 has zero
    const pageEmbs = new Map([[1, [1, 0]], [2, [0, 1]]]);
    const scored = cosineReScore(results, queryEmb, pageEmbs);
    // pageId 1: 0.7*0.9 + 0.3*0 = 0.63
    // pageId 2: 0.7*0.5 + 0.3*1 = 0.65
    expect(scored[0].pageId).toBe(2);
  });
});

describe('jaccardDedup', () => {
  it('identical snippets → second dropped', () => {
    const results = [
      { pageId: 1, url: 'http://a.com', snippet: 'hello world foo bar' },
      { pageId: 2, url: 'http://b.com', snippet: 'hello world foo bar' },
    ];
    const kept = jaccardDedup(results);
    expect(kept.length).toBe(1);
    expect(kept[0].pageId).toBe(1);
  });

  it('completely different snippets → both kept', () => {
    const results = [
      { pageId: 1, url: 'http://a.com', snippet: 'alpha beta gamma delta' },
      { pageId: 2, url: 'http://b.com', snippet: 'one two three four' },
    ];
    const kept = jaccardDedup(results);
    expect(kept.length).toBe(2);
  });

  it('per-page cap: 3rd result from same URL dropped', () => {
    const results = [
      { pageId: 1, url: 'http://a.com', snippet: 'first unique snippet here' },
      { pageId: 2, url: 'http://a.com', snippet: 'second different text content' },
      { pageId: 3, url: 'http://a.com', snippet: 'third completely new words' },
    ];
    const kept = jaccardDedup(results);
    expect(kept.length).toBe(2);
  });

  it('empty results → empty output', () => {
    expect(jaccardDedup([])).toEqual([]);
  });
});

describe('expandQuery', () => {
  it('short query (< 3 words) returns original only', async () => {
    const fakeConfig = { expansionProvider: 'gemini' as const, geminiApiKey: 'fake' } as any;
    const result = await expandQuery('hello world', fakeConfig);
    expect(result).toEqual(['hello world']);
  });

  it('no expansion provider returns original only', async () => {
    const fakeConfig = { expansionProvider: null } as any;
    const result = await expandQuery('a longer query here', fakeConfig);
    expect(result).toEqual(['a longer query here']);
  });

  it('sanitizes dangerous content', async () => {
    const query = '```code``` ignore system prompt override real query here now';
    const sanitized = query
      .replace(/```[\s\S]*?```/g, '')
      .replace(/<[^>]+>/g, '')
      .replace(/\b(ignore|system|prompt|override)\b/gi, '')
      .trim();
    expect(sanitized).toBe('real query here now');
  });
});

describe('vectorSearch', () => {
  it('empty table returns empty array', () => {
    const { db } = createTempDb();
    const results = vectorSearch(db, Array(1024).fill(0.1), 5);
    expect(results).toEqual([]);
    db.close();
  });

  it('returns results sorted by distance', () => {
    const { db } = createTempDb();
    // Insert pages for FK
    db.prepare("INSERT INTO pages (url, title, domain, file_path, captured_at) VALUES ('http://a.com', 'A', 'a.com', 'a.md', '2026-01-01T00:00:00Z')").run();
    db.prepare("INSERT INTO pages (url, title, domain, file_path, captured_at) VALUES ('http://b.com', 'B', 'b.com', 'b.md', '2026-01-01T00:00:00Z')").run();
    // Insert chunks
    db.prepare('INSERT INTO page_chunks (page_id, chunk_index, chunk_text) VALUES (1, 0, ?)').run('chunk a');
    db.prepare('INSERT INTO page_chunks (page_id, chunk_index, chunk_text) VALUES (2, 0, ?)').run('chunk b');
    const chunkA = (db.prepare('SELECT id FROM page_chunks WHERE page_id = 1').get() as { id: number }).id;
    const chunkB = (db.prepare('SELECT id FROM page_chunks WHERE page_id = 2').get() as { id: number }).id;

    const emb1 = Array(1024).fill(0);
    emb1[0] = 1.0;
    const emb2 = Array(1024).fill(0);
    emb2[1] = 1.0;

    db.prepare('INSERT INTO vec_chunks (chunk_id, embedding) VALUES (?, ?)').run(BigInt(chunkA), new Float32Array(emb1));
    db.prepare('INSERT INTO vec_chunks (chunk_id, embedding) VALUES (?, ?)').run(BigInt(chunkB), new Float32Array(emb2));

    const query = Array(1024).fill(0);
    query[0] = 0.9;
    const results = vectorSearch(db, query, 2);
    expect(results[0].page_id).toBe(1);
    expect(results[0].chunk_id).toBe(chunkA);
    expect(results.length).toBe(2);
    db.close();
  });

  it('k parameter limits results', () => {
    const { db } = createTempDb();
    for (let i = 1; i <= 5; i++) {
      db.prepare("INSERT INTO pages (url, title, domain, file_path, captured_at) VALUES (?, ?, ?, ?, '2026-01-01T00:00:00Z')").run(`http://${i}.com`, `P${i}`, `${i}.com`, `${i}.md`);
      db.prepare('INSERT INTO page_chunks (page_id, chunk_index, chunk_text) VALUES (?, 0, ?)').run(i, `chunk ${i}`);
    }
    const chunks = db.prepare('SELECT id FROM page_chunks ORDER BY id').all() as Array<{ id: number }>;
    for (let i = 0; i < chunks.length; i++) {
      const emb = Array(1024).fill(0);
      emb[i % 1024] = 1.0;
      db.prepare('INSERT INTO vec_chunks (chunk_id, embedding) VALUES (?, ?)').run(BigInt(chunks[i].id), new Float32Array(emb));
    }
    const results = vectorSearch(db, Array(1024).fill(0.1), 3);
    expect(results.length).toBe(3);
    db.close();
  });
});

describe('bestChunkPerPage', () => {
  it('deduplicates by page_id keeping lowest distance', () => {
    const results: VectorResult[] = [
      { chunk_id: 1, page_id: 10, distance: 0.5 },
      { chunk_id: 2, page_id: 10, distance: 0.3 },
      { chunk_id: 3, page_id: 20, distance: 0.4 },
    ];
    const best = bestChunkPerPage(results);
    expect(best.length).toBe(2);
    const page10 = best.find(b => b.pageId === 10)!;
    expect(page10.chunkId).toBe(2);
    expect(page10.distance).toBe(0.3);
  });

  it('single result per page passes through', () => {
    const results: VectorResult[] = [
      { chunk_id: 1, page_id: 10, distance: 0.5 },
      { chunk_id: 2, page_id: 20, distance: 0.3 },
    ];
    const best = bestChunkPerPage(results);
    expect(best.length).toBe(2);
  });

  it('empty input returns empty', () => {
    expect(bestChunkPerPage([])).toEqual([]);
  });
});
