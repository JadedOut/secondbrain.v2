import type { Database } from './db.js';
import fs from 'node:fs';
import path from 'node:path';

export interface SearchResult {
  pageId: number;
  url: string;
  title: string;
  domain: string;
  capturedAt: string;
  snippet: string;
  score: number;       // BM25 rank (negative, closer to 0 = better)
  filePath: string;    // relative path in captures/
}

/**
 * Parse a raw query string into individual search terms,
 * stripping FTS5 operators and special characters.
 */
export function parseQueryTerms(query: string): string[] {
  // Remove FTS5 operators (case-insensitive, whole words only)
  let cleaned = query.replace(/\b(AND|OR|NOT|NEAR)\b/gi, '');

  // Remove special chars
  cleaned = cleaned.replace(/["'(){}*^]/g, '');

  // Split on whitespace and filter empties
  return cleaned.split(/\s+/).filter((t) => t.length > 0);
}

/**
 * Strip YAML frontmatter from a markdown file's content.
 * Frontmatter starts with `---\n` at the very beginning and ends with `---\n` or `---` at EOF.
 */
export function stripFrontmatter(content: string): string {
  if (!content.startsWith('---\n')) {
    return content;
  }

  // Find closing --- (after the opening ---)
  const closeIdx = content.indexOf('\n---\n', 4);
  if (closeIdx !== -1) {
    return content.slice(closeIdx + 5).trim();
  }

  // Check if content ends with \n--- (no trailing newline)
  const closeAtEof = content.indexOf('\n---', 4);
  if (closeAtEof !== -1 && closeAtEof + 4 === content.length) {
    return content.slice(closeAtEof + 4).trim();
  }

  // No closing frontmatter delimiter found
  return content;
}

/**
 * Extract a snippet from text centered around the earliest query term match.
 */
export function extractSnippet(text: string, queryTerms: string[], windowSize = 200): string {
  const lowerText = text.toLowerCase();
  const lowerTerms = queryTerms.map((t) => t.toLowerCase());

  // Find the earliest-occurring query term match
  let earliestPos = -1;
  for (const term of lowerTerms) {
    const pos = lowerText.indexOf(term);
    if (pos !== -1 && (earliestPos === -1 || pos < earliestPos)) {
      earliestPos = pos;
    }
  }

  if (earliestPos === -1) {
    // No term found: return first windowSize chars
    if (text.length <= windowSize) {
      return text;
    }
    // Snap to word boundary
    let end = windowSize;
    while (end < text.length && !/\s/.test(text[end])) {
      end++;
    }
    return text.slice(0, end) + '...';
  }

  // Center window around the match
  let start = Math.max(0, earliestPos - Math.floor(windowSize / 2));
  let end = Math.min(text.length, start + windowSize);

  // Adjust start if end hit the text boundary
  if (end === text.length) {
    start = Math.max(0, end - windowSize);
  }

  // Snap start outward to word boundary (find nearest whitespace)
  if (start > 0) {
    while (start > 0 && !/\s/.test(text[start])) {
      start--;
    }
    // Skip past the whitespace char
    if (/\s/.test(text[start]) && start > 0) {
      start++;
    }
  }

  // Snap end outward to word boundary
  if (end < text.length) {
    while (end < text.length && !/\s/.test(text[end])) {
      end++;
    }
  }

  let snippet = text.slice(start, end);

  // Add ellipsis indicators
  if (start > 0) {
    snippet = '...' + snippet;
  }
  if (end < text.length) {
    snippet = snippet + '...';
  }

  return snippet;
}

interface FtsRow {
  id: number;
  url: string;
  title: string;
  domain: string;
  captured_at: string;
  file_path: string;
  rank: number;
}

/**
 * Search the FTS5 index and return results with snippets extracted from disk files.
 *
 * BM25 rank values are negative; closer to 0 = better match.
 * The page_fts table is contentless (content=''), so snippets must be read from files.
 */
export function searchFts(db: Database, capturesDir: string, query: string, limit = 5): SearchResult[] {
  const sql = `
    SELECT p.id, p.url, p.title, p.domain, p.captured_at, p.file_path, page_fts.rank
    FROM page_fts
    JOIN pages p ON p.id = page_fts.rowid
    WHERE page_fts MATCH ?
    ORDER BY page_fts.rank
    LIMIT ?
  `;

  let rows: FtsRow[];
  try {
    rows = db.prepare(sql).all(query, limit) as FtsRow[];
  } catch {
    // FTS5 MATCH threw (bad syntax) -- retry with sanitized query
    const sanitized = parseQueryTerms(query).join(' ');
    if (sanitized.length === 0) {
      return [];
    }
    try {
      rows = db.prepare(sql).all(sanitized, limit) as FtsRow[];
    } catch {
      return [];
    }
  }

  const queryTerms = parseQueryTerms(query);
  const results: SearchResult[] = [];

  for (const row of rows) {
    const fullPath = path.join(capturesDir, row.file_path);
    if (!fs.existsSync(fullPath)) {
      continue;
    }

    const rawContent = fs.readFileSync(fullPath, 'utf-8');
    const body = stripFrontmatter(rawContent);
    const snippet = extractSnippet(body, queryTerms);

    results.push({
      pageId: row.id,
      url: row.url,
      title: row.title,
      domain: row.domain,
      capturedAt: row.captured_at,
      snippet,
      score: row.rank,
      filePath: row.file_path,
    });
  }

  return results;
}
