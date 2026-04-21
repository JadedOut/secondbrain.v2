import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import type { Database } from './db.js';
import type { Config } from './config.js';
import { hasEmbeddingProvider, hasExpansionProvider } from './config.js';
import { embedQuery, hasEmbeddings, getChunkEmbedding } from './embeddings.js';
import { rrfFusion, cosineReScore, jaccardDedup, expandQuery, vectorSearch, bestChunkPerPage } from './hybrid.js';
import { searchFts, stripFrontmatter } from './search.js';
import fs from 'node:fs';
import path from 'node:path';

// ── Date normalization helper ─────────────────────────────────────────────────

/**
 * Normalize a date string for range queries.
 * - If already contains 'T', return as-is.
 * - If isEnd: return next day at T00:00:00.000Z (so the given date is fully included).
 * - Else: return dateStr at T00:00:00.000Z.
 */
export function normalizeDate(dateStr: string, isEnd: boolean): string {
  if (dateStr.includes('T')) {
    return dateStr;
  }
  if (isEnd) {
    const d = new Date(dateStr + 'T00:00:00.000Z');
    d.setUTCDate(d.getUTCDate() + 1);
    const nextDay = d.toISOString().slice(0, 10);
    return `${nextDay}T00:00:00.000Z`;
  }
  return `${dateStr}T00:00:00.000Z`;
}

// ── Handler: search_memory ────────────────────────────────────────────────────

export interface SearchMemoryParams {
  query: string;
  time_range?: { start: string; end: string };
  site?: string;
}

export interface SearchMemoryResult {
  results: Array<{
    url: string;
    title: string;
    domain: string;
    captured_at: string;
    snippet: string;
    file_path: string;
    score: number;
  }>;
  total_count: number;
  search_trace: string[];
  suggestion?: string;
}

export async function handleSearchMemory(
  db: Database,
  capturesDir: string,
  params: SearchMemoryParams,
  config?: Config,
): Promise<SearchMemoryResult> {
  const { query, time_range, site } = params;
  const searchTrace: string[] = [];

  // Step 1: FTS5 search (always runs)
  const limit = time_range || site ? 20 : 10;
  const ftsResults = searchFts(db, capturesDir, query, limit);
  searchTrace.push(`FTS5 MATCH '${query}' → ${ftsResults.length} results`);

  let finalResults: typeof ftsResults;

  // Step 2-7: Hybrid path (only if config + embeddings available)
  if (config && hasEmbeddingProvider(config) && hasEmbeddings(db)) {
    // Step 2: Query expansion (optional — uses Gemini Flash / Haiku / GPT-4o-mini)
    let queryVariants = [query];
    if (hasExpansionProvider(config) && query.split(/\s+/).length >= 3) {
      try {
        queryVariants = await expandQuery(query, config);
        searchTrace.push(`Expanded: [${queryVariants.join(', ')}]`);
      } catch {
        searchTrace.push('Expansion failed, using original query');
      }
    }

    // Step 3: Batch embed all query variants
    const queryEmbeddings = await embedQuery(queryVariants, config);
    searchTrace.push(`Embedded ${queryVariants.length} query variants`);

    // Step 4: Vector search for each embedding
    const vectorResultLists = queryEmbeddings.map(emb => vectorSearch(db, emb, 50));
    const totalVectorResults = vectorResultLists.reduce((sum, l) => sum + l.length, 0);
    searchTrace.push(`Vector search → ${totalVectorResults} results`);

    // Step 5: RRF fusion
    const ftsAsList = ftsResults.map(r => ({ pageId: r.pageId }));
    const vectorAsLists = vectorResultLists.map(vr => bestChunkPerPage(vr));
    const allLists = [ftsAsList, ...vectorAsLists];
    const rrfScores = rrfFusion(allLists);
    searchTrace.push(`RRF fusion → ${rrfScores.size} unique results`);

    // Build merged result set — need metadata for all pageIds
    const allPageIds = [...rrfScores.keys()];
    const ftsPageMap = new Map(ftsResults.map(r => [r.pageId, r]));

    // Fetch metadata for pages not in FTS results
    const pageMetadata = new Map<number, { url: string; title: string; domain: string; capturedAt: string; snippet: string; filePath: string }>();

    for (const r of ftsResults) {
      pageMetadata.set(r.pageId, {
        url: r.url,
        title: r.title,
        domain: r.domain,
        capturedAt: r.capturedAt,
        snippet: r.snippet,
        filePath: r.filePath,
      });
    }

    const missingIds = allPageIds.filter(id => !ftsPageMap.has(id));
    if (missingIds.length > 0) {
      const placeholders = missingIds.map(() => '?').join(',');
      const rows = db.prepare(
        `SELECT id, url, title, domain, captured_at, file_path FROM pages WHERE id IN (${placeholders})`
      ).all(...missingIds) as Array<{ id: number; url: string; title: string; domain: string; captured_at: string; file_path: string }>;
      for (const row of rows) {
        pageMetadata.set(row.id, {
          url: row.url,
          title: row.title,
          domain: row.domain,
          capturedAt: row.captured_at,
          snippet: '', // No snippet for vector-only results
          filePath: row.file_path,
        });
      }
    }

    // Step 6: Cosine re-score (top 20)
    const sortedByRrf = allPageIds
      .map(id => ({ pageId: id, rrfScore: rrfScores.get(id)! }))
      .sort((a, b) => b.rrfScore - a.rrfScore)
      .slice(0, 20);

    // Build a map of pageId → best chunkId from vector results
    const bestChunkMap = new Map<number, number>();
    for (const vrList of vectorResultLists) {
      for (const { pageId, chunkId } of bestChunkPerPage(vrList)) {
        if (!bestChunkMap.has(pageId)) {
          bestChunkMap.set(pageId, chunkId);
        }
      }
    }

    const pageEmbeddings = new Map<number, number[]>();
    for (const item of sortedByRrf) {
      const chunkId = bestChunkMap.get(item.pageId);
      if (chunkId !== undefined) {
        const emb = getChunkEmbedding(db, chunkId);
        if (emb) pageEmbeddings.set(item.pageId, emb);
      }
    }

    const reScored = cosineReScore(sortedByRrf, queryEmbeddings[0], pageEmbeddings);
    searchTrace.push(`Cosine re-score → top ${reScored.length}`);

    // Step 7: Build final results with metadata
    const mergedResults = reScored
      .map(r => {
        const meta = pageMetadata.get(r.pageId);
        if (!meta) return null;
        return {
          pageId: r.pageId,
          url: meta.url,
          title: meta.title,
          domain: meta.domain,
          capturedAt: meta.capturedAt,
          snippet: meta.snippet,
          filePath: meta.filePath,
          score: r.finalScore,
        };
      })
      .filter((r): r is NonNullable<typeof r> => r !== null);

    // Step 8: Jaccard dedup
    const deduped = jaccardDedup(mergedResults);
    searchTrace.push(`Jaccard dedup → ${deduped.length} results`);

    finalResults = deduped;
  } else {
    finalResults = ftsResults;
    if (!config || !hasEmbeddingProvider(config)) searchTrace.push('No embedding provider configured — FTS5 only');
    else searchTrace.push('No embeddings yet — FTS5 only');
  }

  // Post-filter by time_range
  let filtered = finalResults.map(r => ({
    url: r.url,
    title: r.title,
    domain: r.domain,
    captured_at: r.capturedAt,
    snippet: r.snippet,
    file_path: r.filePath,
    score: r.score,
  }));

  if (time_range) {
    const start = normalizeDate(time_range.start, false);
    const end = normalizeDate(time_range.end, true);
    filtered = filtered.filter(r => r.captured_at >= start && r.captured_at < end);
  }

  if (site) {
    filtered = filtered.filter(r => r.domain === site);
  }

  const result: SearchMemoryResult = {
    results: filtered,
    total_count: filtered.length,
    search_trace: searchTrace,
  };

  if (filtered.length === 0) {
    result.suggestion = 'No results found. Try different keywords or broader terms.';
  }

  return result;
}

// ── Handler: recall_timeline ──────────────────────────────────────────────────

export interface RecallTimelineParams {
  start: string;
  end: string;
  site?: string;
}

export interface RecallTimelineResult {
  results: Array<{
    url: string;
    title: string;
    domain: string;
    captured_at: string;
    word_count: number;
    file_path: string;
  }>;
  total_count: number;
  search_trace: string[];
}

export async function handleRecallTimeline(
  db: Database,
  params: RecallTimelineParams,
): Promise<RecallTimelineResult> {
  const start = normalizeDate(params.start, false);
  const end = normalizeDate(params.end, true);

  let sql = `SELECT id, url, title, domain, file_path, captured_at, word_count FROM pages WHERE captured_at >= ? AND captured_at < ?`;
  const sqlParams: string[] = [start, end];

  if (params.site) {
    sql += ` AND domain = ?`;
    sqlParams.push(params.site);
  }

  sql += ` ORDER BY captured_at DESC`;

  interface TimelineRow {
    id: number;
    url: string;
    title: string;
    domain: string;
    file_path: string;
    captured_at: string;
    word_count: number;
  }

  const rows = db.prepare(sql).all(...sqlParams) as TimelineRow[];

  const results = rows.map((r) => ({
    url: r.url,
    title: r.title,
    domain: r.domain,
    captured_at: r.captured_at,
    word_count: r.word_count,
    file_path: r.file_path,
  }));

  const traceDescription = params.site
    ? `pages WHERE captured_at >= '${start}' AND captured_at < '${end}' AND domain = '${params.site}'`
    : `pages WHERE captured_at >= '${start}' AND captured_at < '${end}'`;

  return {
    results,
    total_count: results.length,
    search_trace: [traceDescription],
  };
}

// ── Handler: get_page ─────────────────────────────────────────────────────────

export interface GetPageParams {
  url_pattern: string;
}

export interface GetPageResult {
  results: Array<{
    url: string;
    title: string;
    domain: string;
    captured_at: string;
    file_path: string;
    content: string;
  }>;
  total_count: number;
  search_trace: string[];
}

export async function handleGetPage(
  db: Database,
  capturesDir: string,
  params: GetPageParams,
): Promise<GetPageResult> {
  const sql = `SELECT * FROM pages WHERE url LIKE ? ORDER BY captured_at DESC LIMIT 5`;
  const pattern = `%${params.url_pattern}%`;

  interface PageRow {
    id: number;
    url: string;
    title: string;
    domain: string;
    file_path: string;
    captured_at: string;
    word_count: number;
    content_hash: string;
  }

  const rows = db.prepare(sql).all(pattern) as PageRow[];

  const results: GetPageResult['results'] = [];
  for (const row of rows) {
    const fullPath = path.join(capturesDir, row.file_path);
    if (!fs.existsSync(fullPath)) {
      continue;
    }
    const rawContent = fs.readFileSync(fullPath, 'utf-8');
    const content = stripFrontmatter(rawContent);
    results.push({
      url: row.url,
      title: row.title,
      domain: row.domain,
      captured_at: row.captured_at,
      file_path: row.file_path,
      content,
    });
  }

  return {
    results,
    total_count: results.length,
    search_trace: [`pages WHERE url LIKE '%${params.url_pattern}%'`],
  };
}

// ── Handler: list_sites ───────────────────────────────────────────────────────

export interface ListSitesParams {
  time_range?: { start: string; end: string };
}

export interface ListSitesResult {
  results: Array<{
    domain: string;
    page_count: number;
    last_visited: string;
  }>;
  total_count: number;
  search_trace: string[];
}

export async function handleListSites(
  db: Database,
  params: ListSitesParams,
): Promise<ListSitesResult> {
  let sql = `SELECT domain, COUNT(*) as page_count, MAX(captured_at) as last_visited FROM pages`;
  const sqlParams: string[] = [];

  if (params.time_range) {
    const start = normalizeDate(params.time_range.start, false);
    const end = normalizeDate(params.time_range.end, true);
    sql += ` WHERE captured_at >= ? AND captured_at < ?`;
    sqlParams.push(start, end);
  }

  sql += ` GROUP BY domain ORDER BY page_count DESC`;

  interface SiteRow {
    domain: string;
    page_count: number;
    last_visited: string;
  }

  const rows = db.prepare(sql).all(...sqlParams) as SiteRow[];

  const results = rows.map((r) => ({
    domain: r.domain,
    page_count: r.page_count,
    last_visited: r.last_visited,
  }));

  return {
    results,
    total_count: results.length,
    search_trace: [params.time_range
      ? `pages GROUP BY domain (filtered by time_range)`
      : `pages GROUP BY domain`],
  };
}

// ── MCP Server setup ──────────────────────────────────────────────────────────

export async function startMcpServer(
  db: Database,
  capturesDir: string,
  config?: Config,
): Promise<void> {
  const server = new McpServer({
    name: 'secondbrain',
    version: '0.1.0',
  });

  // Tool: search_memory
  server.tool(
    'search_memory',
    'Search your browsing history using full-text search. Returns matching pages with snippets.',
    {
      query: z.string().describe('Search query (supports FTS5 syntax)'),
      time_range: z.object({
        start: z.string().describe('Start date/datetime (ISO 8601)'),
        end: z.string().describe('End date/datetime (ISO 8601)'),
      }).optional().describe('Filter results to a date range'),
      site: z.string().optional().describe('Filter to a specific domain'),
    },
    async (params) => {
      try {
        const result = await handleSearchMemory(db, capturesDir, params, config);
        return {
          content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }],
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          content: [{ type: 'text' as const, text: JSON.stringify({ error: message }) }],
          isError: true,
        };
      }
    },
  );

  // Tool: recall_timeline
  server.tool(
    'recall_timeline',
    'List all pages captured within a date range, sorted by capture time (most recent first).',
    {
      start: z.string().describe('Start date/datetime (ISO 8601)'),
      end: z.string().describe('End date/datetime (ISO 8601)'),
      site: z.string().optional().describe('Filter to a specific domain'),
    },
    async (params) => {
      try {
        const result = await handleRecallTimeline(db, params);
        return {
          content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }],
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          content: [{ type: 'text' as const, text: JSON.stringify({ error: message }) }],
          isError: true,
        };
      }
    },
  );

  // Tool: get_page
  server.tool(
    'get_page',
    'Retrieve full page content by URL pattern match. Returns the most recent captures.',
    {
      url_pattern: z.string().describe('URL substring to match (uses SQL LIKE with wildcards)'),
    },
    async (params) => {
      try {
        const result = await handleGetPage(db, capturesDir, params);
        return {
          content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }],
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          content: [{ type: 'text' as const, text: JSON.stringify({ error: message }) }],
          isError: true,
        };
      }
    },
  );

  // Tool: list_sites
  server.tool(
    'list_sites',
    'List all captured domains with page counts, sorted by frequency.',
    {
      time_range: z.object({
        start: z.string().describe('Start date/datetime (ISO 8601)'),
        end: z.string().describe('End date/datetime (ISO 8601)'),
      }).optional().describe('Filter to a date range'),
    },
    async (params) => {
      try {
        const result = await handleListSites(db, params);
        return {
          content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }],
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          content: [{ type: 'text' as const, text: JSON.stringify({ error: message }) }],
          isError: true,
        };
      }
    },
  );

  // Connect via stdio
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error('[mcp] server connected');
}
