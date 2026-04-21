import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { initDb } from './db.js';
import { readMessage, handleMessage } from './native-host.js';
import { addBlockedDomain } from './capture.js';

// ── Helper ─────────────────────────────────────────────────────────────────

/**
 * Encode an object as a Chrome Native Messaging length-prefixed buffer:
 * 4-byte little-endian uint32 length prefix + UTF-8 JSON payload.
 */
function encodeMessage(obj: unknown): Buffer {
  const payload = Buffer.from(JSON.stringify(obj), 'utf-8');
  const header = Buffer.alloc(4);
  header.writeUInt32LE(payload.length, 0);
  return Buffer.concat([header, payload]);
}

// ── readMessage: encoding / decoding ───────────────────────────────────────

describe('readMessage', () => {
  it('parses a valid length-prefixed JSON buffer', () => {
    const msg = { type: 'ping' };
    const buf = encodeMessage(msg);

    const result = readMessage(buf);

    expect(result).not.toBeNull();
    expect(result!.message).toEqual(msg);
    expect(result!.bytesConsumed).toBe(buf.length);
  });

  it('returns null when buffer has fewer than 4 bytes', () => {
    const buf = Buffer.alloc(3, 0);

    expect(readMessage(buf)).toBeNull();
  });

  it('returns null when header is complete but payload is incomplete', () => {
    const msg = { type: 'ping' };
    const full = encodeMessage(msg);
    // Chop off the last byte so the payload is incomplete
    const partial = full.subarray(0, full.length - 1);

    expect(readMessage(partial)).toBeNull();
  });

  it('reads first message from two concatenated messages', () => {
    const msg1 = { type: 'ping' };
    const msg2 = { type: 'capture_page', url: 'https://example.com', title: 'T', text: 'B', timestamp: '2026-04-20T00:00:00Z' };
    const buf = Buffer.concat([encodeMessage(msg1), encodeMessage(msg2)]);

    // First call returns first message
    const first = readMessage(buf);
    expect(first).not.toBeNull();
    expect(first!.message).toEqual(msg1);

    // Second call on remaining buffer returns second message
    const remaining = buf.subarray(first!.bytesConsumed);
    const second = readMessage(remaining);
    expect(second).not.toBeNull();
    expect(second!.message).toEqual(msg2);
  });

  it('throws on invalid JSON payload', () => {
    const garbage = Buffer.from('not valid json', 'utf-8');
    const header = Buffer.alloc(4);
    header.writeUInt32LE(garbage.length, 0);
    const buf = Buffer.concat([header, garbage]);

    expect(() => readMessage(buf)).toThrow();
  });
});

// ── handleMessage: dispatch ────────────────────────────────────────────────

describe('handleMessage', () => {
  let db: ReturnType<typeof initDb>;
  let tmpDir: string;
  let capturesDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-nativehost-'));
    capturesDir = path.join(tmpDir, 'captures');
    fs.mkdirSync(capturesDir, { recursive: true });
    db = initDb(path.join(tmpDir, 'test.db'));
  });

  afterEach(() => {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('ping returns pong', () => {
    const response = handleMessage(db, capturesDir, { type: 'ping' });

    expect(response).toEqual({ type: 'pong' });
  });

  it('capture_page with valid input returns capture_result with status written', () => {
    const response = handleMessage(db, capturesDir, {
      type: 'capture_page',
      url: 'https://example.com/article',
      title: 'Test Article',
      text: 'Some page content here',
      timestamp: '2026-04-20T12:00:00Z',
    });

    expect(response.type).toBe('capture_result');
    if (response.type === 'capture_result') {
      expect(response.status).toBe('written');
      expect(response.pageId).toBeTypeOf('number');
      expect(response.filePath).toBeDefined();
    }
  });

  it('capture_page for blocked domain returns skipped_blocked', () => {
    addBlockedDomain(db, 'blocked.example.com');

    const response = handleMessage(db, capturesDir, {
      type: 'capture_page',
      url: 'https://blocked.example.com/page',
      title: 'Blocked Page',
      text: 'Should not be saved',
      timestamp: '2026-04-20T12:00:00Z',
    });

    expect(response.type).toBe('capture_result');
    if (response.type === 'capture_result') {
      expect(response.status).toBe('skipped_blocked');
      expect(response.pageId).toBeUndefined();
      expect(response.filePath).toBeUndefined();
    }
  });

  it('capture_page for duplicate content returns skipped_duplicate', () => {
    const msg = {
      type: 'capture_page' as const,
      url: 'https://example.com/dup-test',
      title: 'Dup Test',
      text: 'Identical content for dedup',
      timestamp: '2026-04-20T12:00:00Z',
    };

    // First capture succeeds
    const first = handleMessage(db, capturesDir, msg);
    expect(first.type).toBe('capture_result');
    if (first.type === 'capture_result') {
      expect(first.status).toBe('written');
    }

    // Second capture with same URL + same content is a duplicate
    const second = handleMessage(db, capturesDir, {
      ...msg,
      timestamp: '2026-04-20T13:00:00Z',
    });
    expect(second.type).toBe('capture_result');
    if (second.type === 'capture_result') {
      expect(second.status).toBe('skipped_duplicate');
    }
  });

  it('capture_page with invalid URL returns capture_error', () => {
    const response = handleMessage(db, capturesDir, {
      type: 'capture_page',
      url: 'not-a-valid-url',
      title: 'Bad URL',
      text: 'Some text',
      timestamp: '2026-04-20T12:00:00Z',
    });

    expect(response.type).toBe('capture_error');
    if (response.type === 'capture_error') {
      expect(response.error).toBeTypeOf('string');
      expect(response.error.length).toBeGreaterThan(0);
    }
  });

  it('search_fts with matching query returns search_result with results', () => {
    // Capture a page first
    handleMessage(db, capturesDir, {
      type: 'capture_page',
      url: 'https://example.com/search-hit',
      title: 'Search Hit Page',
      text: 'Distributed systems require careful consensus protocol design.',
      timestamp: '2026-04-20T12:00:00Z',
    });

    const response = handleMessage(db, capturesDir, {
      type: 'search_fts',
      query: 'consensus protocol',
    });

    expect(response.type).toBe('search_result');
    if (response.type === 'search_result') {
      expect(response.results.length).toBeGreaterThan(0);
      expect(response.totalCount).toBeGreaterThan(0);
    }
  });

  it('search_fts with no matches returns empty results', () => {
    const response = handleMessage(db, capturesDir, {
      type: 'search_fts',
      query: 'xyznonexistentterm',
    });

    expect(response.type).toBe('search_result');
    if (response.type === 'search_result') {
      expect(response.results).toEqual([]);
      expect(response.totalCount).toBe(0);
    }
  });

  it('search_fts with invalid query returns search_result (graceful fallback)', () => {
    // Capture a page so there is data in the FTS index
    handleMessage(db, capturesDir, {
      type: 'capture_page',
      url: 'https://example.com/fallback-test',
      title: 'Fallback Test',
      text: 'Content for testing unbalanced query fallback.',
      timestamp: '2026-04-20T12:00:00Z',
    });

    // Unbalanced quote is invalid FTS5 syntax
    const response = handleMessage(db, capturesDir, {
      type: 'search_fts',
      query: '"unbalanced',
    });

    // Should return search_result (not search_error) thanks to fallback in searchFts
    expect(response.type).toBe('search_result');
  });
});
