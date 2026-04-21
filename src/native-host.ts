import fs from 'node:fs';
import path from 'node:path';
import type { Database } from './db.js';
import { writePage } from './capture.js';
import { searchFts } from './search.js';
import type { SearchResult } from './search.js';
import type { EmbeddingQueue } from './embeddings.js';

// === Types ===

/** Incoming messages from the Chrome extension. */
export type IncomingMessage =
  | { type: 'capture_page'; url: string; title: string; text: string; timestamp: string; focusDuration?: number }
  | { type: 'search_fts'; query: string; limit?: number }
  | { type: 'ping' }
  | { type: 'get_stats' }
  | { type: 'get_blocklist' }
  | { type: 'add_blocked_domain'; domain: string }
  | { type: 'remove_blocked_domain'; domain: string }
  | { type: 'get_config' }
  | { type: 'set_config'; ttlDays?: number; geminiApiKey?: string };

/** Outgoing messages to the Chrome extension. */
export type OutgoingMessage =
  | { type: 'capture_result'; status: 'written' | 'skipped_duplicate' | 'skipped_blocked'; pageId?: number; filePath?: string }
  | { type: 'capture_error'; error: string }
  | { type: 'search_result'; results: SearchResult[]; totalCount: number }
  | { type: 'search_error'; error: string }
  | { type: 'pong' }
  | { type: 'stats_result'; pageCount: number; storageMb: number; oldestCapture: string | null; newestCapture: string | null; topDomains: Array<{ domain: string; count: number }> }
  | { type: 'blocklist_result'; domains: string[] }
  | { type: 'blocklist_updated'; domains: string[] }
  | { type: 'config_result'; ttlDays: number; hasGeminiKey: boolean };

// === Protocol functions ===

/**
 * Attempt to read one length-prefixed JSON message from the buffer.
 *
 * Chrome Native Messaging protocol: 4-byte little-endian uint32 length prefix
 * followed by that many bytes of UTF-8 JSON.
 *
 * Returns the parsed message and total bytes consumed, or null if the buffer
 * does not yet contain a complete message.
 */
export function readMessage(buffer: Buffer): { message: IncomingMessage; bytesConsumed: number } | null {
  if (buffer.length < 4) {
    return null;
  }

  const length = buffer.readUInt32LE(0);

  if (buffer.length < 4 + length) {
    return null;
  }

  const jsonBytes = buffer.subarray(4, 4 + length);
  const message = JSON.parse(jsonBytes.toString('utf-8')) as IncomingMessage;

  return { message, bytesConsumed: 4 + length };
}

/**
 * Write a length-prefixed JSON message to stdout.
 *
 * Uses a single `process.stdout.write` call with the header and payload
 * concatenated to avoid interleaving with other writes.
 */
export function writeMessage(msg: OutgoingMessage): void {
  const payload = Buffer.from(JSON.stringify(msg), 'utf-8');
  const header = Buffer.alloc(4);
  header.writeUInt32LE(payload.length, 0);
  process.stdout.write(Buffer.concat([header, payload]));
}

// === Helper functions ===

/**
 * Recursively compute directory size in bytes.
 * Returns 0 if the directory does not exist or on error.
 */
function getDirSize(dirPath: string): number {
  try {
    const entries = fs.readdirSync(dirPath, { withFileTypes: true });
    let total = 0;
    for (const entry of entries) {
      const fullPath = path.join(dirPath, entry.name);
      if (entry.isDirectory()) {
        total += getDirSize(fullPath);
      } else {
        try {
          total += fs.statSync(fullPath).size;
        } catch {
          // skip files we can't stat
        }
      }
    }
    return total;
  } catch {
    return 0;
  }
}

/**
 * Gather storage stats from the database and captures directory.
 */
function getStats(db: Database, capturesDir: string): { pageCount: number; storageMb: number; oldestCapture: string | null; newestCapture: string | null; topDomains: Array<{ domain: string; count: number }> } {
  const countRow = db.prepare('SELECT COUNT(*) as count FROM pages').get() as { count: number };
  const pageCount = countRow.count;

  const sizeBytes = getDirSize(capturesDir);
  const storageMb = Math.round((sizeBytes / (1024 * 1024)) * 100) / 100;

  const oldestRow = db.prepare('SELECT captured_at FROM pages ORDER BY captured_at ASC LIMIT 1').get() as { captured_at: string } | undefined;
  const oldestCapture = oldestRow ? oldestRow.captured_at : null;

  const newestRow = db.prepare('SELECT captured_at FROM pages ORDER BY captured_at DESC LIMIT 1').get() as { captured_at: string } | undefined;
  const newestCapture = newestRow ? newestRow.captured_at : null;

  const topDomains = db.prepare('SELECT domain, COUNT(*) as count FROM pages GROUP BY domain ORDER BY count DESC LIMIT 5').all() as Array<{ domain: string; count: number }>;

  return { pageCount, storageMb, oldestCapture, newestCapture, topDomains };
}

/**
 * Get all blocked domains sorted alphabetically.
 */
function getBlocklist(db: Database): string[] {
  const rows = db.prepare('SELECT domain FROM blocked_domains ORDER BY domain').all() as Array<{ domain: string }>;
  return rows.map(r => r.domain);
}

/**
 * Dispatch an incoming message and return the appropriate response.
 */
export function handleMessage(db: Database, capturesDir: string, msg: IncomingMessage, queue?: EmbeddingQueue | null): OutgoingMessage {
  switch (msg.type) {
    case 'ping':
      return { type: 'pong' };

    case 'capture_page': {
      try {
        const result = writePage(db, capturesDir, {
          url: msg.url,
          title: msg.title,
          text: msg.text,
          timestamp: new Date(msg.timestamp),
        });

        const response: OutgoingMessage = { type: 'capture_result', status: result.status };
        if (result.pageId !== undefined) {
          response.pageId = result.pageId;
        }
        if (result.filePath !== undefined) {
          response.filePath = result.filePath;
        }

        // Queue for background embedding
        if (queue && result.status === 'written' && result.pageId) {
          queue.enqueue({
            pageId: result.pageId,
            text: msg.text,
            focusDuration: msg.focusDuration,
          });
        }

        return response;
      } catch (err: unknown) {
        const errorMessage = err instanceof Error ? err.message : String(err);
        return { type: 'capture_error', error: errorMessage };
      }
    }

    case 'search_fts': {
      try {
        const results = searchFts(db, capturesDir, msg.query, msg.limit);
        return { type: 'search_result', results, totalCount: results.length };
      } catch (err: unknown) {
        const errorMessage = err instanceof Error ? err.message : String(err);
        return { type: 'search_error', error: errorMessage };
      }
    }

    case 'get_stats': {
      const stats = getStats(db, capturesDir);
      return { type: 'stats_result', ...stats };
    }

    case 'get_blocklist': {
      return { type: 'blocklist_result', domains: getBlocklist(db) };
    }

    case 'add_blocked_domain': {
      db.prepare('INSERT OR IGNORE INTO blocked_domains (domain) VALUES (?)').run(msg.domain);
      return { type: 'blocklist_updated', domains: getBlocklist(db) };
    }

    case 'remove_blocked_domain': {
      db.prepare('DELETE FROM blocked_domains WHERE domain = ?').run(msg.domain);
      return { type: 'blocklist_updated', domains: getBlocklist(db) };
    }

    case 'get_config': {
      const row = db.prepare("SELECT value FROM _meta WHERE key = 'ttl_days'").get() as { value: string } | undefined;
      const ttlDays = row ? parseInt(row.value, 10) : 120;
      const geminiRow = db.prepare("SELECT value FROM _meta WHERE key = 'gemini_api_key'").get() as { value: string } | undefined;
      return { type: 'config_result', ttlDays, hasGeminiKey: !!geminiRow };
    }

    case 'set_config': {
      if (msg.ttlDays !== undefined && Number.isFinite(msg.ttlDays)) {
        db.prepare("INSERT OR REPLACE INTO _meta (key, value) VALUES ('ttl_days', ?)").run(String(msg.ttlDays));
      }
      if (msg.geminiApiKey) {
        db.prepare("INSERT OR REPLACE INTO _meta (key, value) VALUES ('gemini_api_key', ?)").run(msg.geminiApiKey);
      }
      const ttlRow = db.prepare("SELECT value FROM _meta WHERE key = 'ttl_days'").get() as { value: string } | undefined;
      const resolvedTtl = ttlRow ? parseInt(ttlRow.value, 10) : 120;
      const geminiRow = db.prepare("SELECT value FROM _meta WHERE key = 'gemini_api_key'").get() as { value: string } | undefined;
      return { type: 'config_result', ttlDays: resolvedTtl, hasGeminiKey: !!geminiRow };
    }
  }
}

/**
 * Start the native messaging host.
 *
 * Reads length-prefixed JSON messages from stdin, processes them,
 * and writes responses to stdout. Exits cleanly when stdin closes.
 *
 * CRITICAL: No `console.log` anywhere in this file -- Chrome reads stdout
 * as protocol data. Use `console.error` for any diagnostic logging.
 */
export function startNativeHost(db: Database, capturesDir: string, queue?: EmbeddingQueue | null): void {
  let buffer = Buffer.alloc(0);

  process.stdin.resume();
  // Do not set encoding -- we need raw Buffers for the binary length prefix.

  process.stdin.on('data', (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk]);

    // Drain all complete messages from the buffer.
    let parsed = readMessage(buffer);
    while (parsed !== null) {
      const { message, bytesConsumed } = parsed;
      buffer = buffer.subarray(bytesConsumed);

      const response = handleMessage(db, capturesDir, message, queue);
      writeMessage(response);

      parsed = readMessage(buffer);
    }
  });

  process.stdin.on('end', () => {
    process.exit(0);
  });
}
