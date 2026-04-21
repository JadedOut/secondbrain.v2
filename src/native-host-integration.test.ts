import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { initDb } from './db.js';
import { readMessage, handleMessage, type IncomingMessage } from './native-host.js';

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

// ── Integration: full encode → decode → dispatch → response ──────────────

describe('native-host integration', () => {
  let db: ReturnType<typeof initDb>;
  let tmpDir: string;
  let capturesDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-nh-integration-'));
    capturesDir = path.join(tmpDir, 'captures');
    fs.mkdirSync(capturesDir, { recursive: true });
    db = initDb(path.join(tmpDir, 'test.db'));
  });

  afterEach(() => {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // ── 1. Full capture cycle ────────────────────────────────────────────

  it('full capture cycle: encode → readMessage → handleMessage → file on disk', () => {
    const incoming = {
      type: 'capture_page',
      url: 'https://example.com/integration-test',
      title: 'Integration Test Page',
      text: 'This is the body content for the integration test.',
      timestamp: '2026-04-20T10:30:00Z',
    };

    // Encode to wire format
    const buffer = encodeMessage(incoming);

    // Decode
    const parsed = readMessage(buffer);
    expect(parsed).not.toBeNull();
    expect(parsed!.message).toEqual(incoming);
    expect(parsed!.bytesConsumed).toBe(buffer.length);

    // Dispatch
    const response = handleMessage(db, capturesDir, parsed!.message);

    // Verify response
    expect(response.type).toBe('capture_result');
    if (response.type === 'capture_result') {
      expect(response.status).toBe('written');
      expect(response.pageId).toBeTypeOf('number');
      expect(response.filePath).toBeDefined();

      // Verify the .md file exists on disk
      const fullPath = path.join(capturesDir, response.filePath!);
      expect(fs.existsSync(fullPath)).toBe(true);

      // Verify file content has correct frontmatter and body
      const fileContent = fs.readFileSync(fullPath, 'utf-8');
      expect(fileContent).toContain('url: https://example.com/integration-test');
      expect(fileContent).toContain('title: Integration Test Page');
      expect(fileContent).toContain('domain: example.com');
      expect(fileContent).toContain('captured_at: 2026-04-20T10:30:00.000Z');
      expect(fileContent).toContain('This is the body content for the integration test.');
    }
  });

  // ── 2. Error path: invalid JSON payload ──────────────────────────────

  it('error path: valid length prefix but garbage JSON data throws', () => {
    const garbage = Buffer.from('{{not valid json at all!!!', 'utf-8');
    const header = Buffer.alloc(4);
    header.writeUInt32LE(garbage.length, 0);
    const buffer = Buffer.concat([header, garbage]);

    let caughtError: Error | null = null;
    try {
      readMessage(buffer);
    } catch (err) {
      caughtError = err as Error;
    }

    expect(caughtError).not.toBeNull();
    expect(caughtError).toBeInstanceOf(SyntaxError);
  });

  // ── 3. Dedup path ───────────────────────────────────────────────────

  it('dedup path: same page sent twice, first written, second skipped_duplicate', () => {
    const incoming = {
      type: 'capture_page' as const,
      url: 'https://example.com/dedup-test',
      title: 'Dedup Test',
      text: 'Identical content for dedup integration test.',
      timestamp: '2026-04-20T11:00:00Z',
    };

    // First message: encode → decode → dispatch
    const buf1 = encodeMessage(incoming);
    const parsed1 = readMessage(buf1);
    expect(parsed1).not.toBeNull();
    const response1 = handleMessage(db, capturesDir, parsed1!.message);

    expect(response1.type).toBe('capture_result');
    if (response1.type === 'capture_result') {
      expect(response1.status).toBe('written');
    }

    // Second message: same content, different timestamp
    const incoming2 = { ...incoming, timestamp: '2026-04-20T12:00:00Z' };
    const buf2 = encodeMessage(incoming2);
    const parsed2 = readMessage(buf2);
    expect(parsed2).not.toBeNull();
    const response2 = handleMessage(db, capturesDir, parsed2!.message);

    expect(response2.type).toBe('capture_result');
    if (response2.type === 'capture_result') {
      expect(response2.status).toBe('skipped_duplicate');
    }
  });

  // ── 4. Multiple messages in one buffer ──────────────────────────────

  it('multiple messages in one buffer: loop readMessage until exhausted', () => {
    const msg1 = {
      type: 'ping' as const,
    };
    const msg2 = {
      type: 'capture_page' as const,
      url: 'https://example.com/multi-msg-1',
      title: 'Multi Message 1',
      text: 'First page in multi-message buffer.',
      timestamp: '2026-04-20T13:00:00Z',
    };

    // Concatenate two messages into a single buffer
    const combinedBuffer = Buffer.concat([encodeMessage(msg1), encodeMessage(msg2)]);

    // Loop readMessage until null, collecting parsed messages
    const messages: IncomingMessage[] = [];
    let remaining = combinedBuffer;

    let parsed = readMessage(remaining);
    while (parsed !== null) {
      messages.push(parsed.message);
      remaining = remaining.subarray(parsed.bytesConsumed);
      parsed = readMessage(remaining);
    }

    // Verify both messages were parsed
    expect(messages).toHaveLength(2);
    expect(messages[0]).toEqual(msg1);
    expect(messages[1]).toEqual(msg2);

    // Dispatch both through handleMessage and verify responses
    const response1 = handleMessage(db, capturesDir, messages[0]);
    expect(response1).toEqual({ type: 'pong' });

    const response2 = handleMessage(db, capturesDir, messages[1]);
    expect(response2.type).toBe('capture_result');
    if (response2.type === 'capture_result') {
      expect(response2.status).toBe('written');
      expect(response2.pageId).toBeTypeOf('number');
      expect(response2.filePath).toBeDefined();

      // Verify file exists on disk
      const fullPath = path.join(capturesDir, response2.filePath!);
      expect(fs.existsSync(fullPath)).toBe(true);
    }
  });

  // ── 5. Ping/pong cycle ──────────────────────────────────────────────

  it('ping/pong cycle: encode ping → readMessage → handleMessage → pong', () => {
    const pingMsg = { type: 'ping' };

    // Encode
    const buffer = encodeMessage(pingMsg);

    // Decode
    const parsed = readMessage(buffer);
    expect(parsed).not.toBeNull();
    expect(parsed!.message).toEqual({ type: 'ping' });

    // Dispatch
    const response = handleMessage(db, capturesDir, parsed!.message);

    // Verify pong
    expect(response).toEqual({ type: 'pong' });
  });
});
