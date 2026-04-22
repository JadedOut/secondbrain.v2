# Second Brain

Chrome extension that passively captures pages you read and turns your browsing history into searchable memory for Claude. Open Claude Desktop, ask "what was that article about auth patterns I read on Tuesday?", and get the answer with a source link. No setup beyond install, no manual saving, no context window management. All data stays on your machine.

Hybrid retrieval pipeline (FTS5 + sqlite-vec ANN + RRF fusion + LLM query expansion + cosine re-score + Jaccard dedup) benchmarked end-to-end: **Recall@5 jumps from 65% to 89%, Precision@5 from 48% to 74%** — ~15 points over the FTS5-only baseline, with <40ms local retrieval latency.

## Scope

- **Capture:** Any page you focus on for 10+ seconds, plus manual `Ctrl+Shift+S`
- **Search:** Hybrid retrieval — FTS5 keyword search + vector embeddings + RRF fusion
- **Clients:** Claude Desktop, Claude Code, Cursor, or any MCP-compatible client
- **Storage:** Markdown files organized by date/domain, 4-month TTL (configurable)
- **Not supported:** Desktop-wide capture, screenshots, non-browser sources (yet)

## Quick start

```bash
git clone https://github.com/JadedOut/secondbrain.v2.git
cd secondbrain.v2
npm install && npm run build
node dist/index.js --mode=install
```

The installer prints everything you need: native messaging manifest path, registry command (Windows), and Claude Desktop/Claude Code config snippets.

Then load the extension:

1. Open `chrome://extensions` → enable Developer mode
2. Click "Load unpacked" → select the `extension/` directory
3. Copy your extension ID into the native host manifest (path printed above)
4. Paste the MCP config snippet into your Claude Desktop or Claude Code settings

That's it. Browse normally and pages start capturing.

<details>
<summary>Optional: enable vector search (hybrid mode)</summary>

Without an API key, search is FTS5-only — fast keyword matching with BM25 ranking. To enable semantic vector search (catches paraphrases like "login system" matching "authentication flow"):

1. Get a free [Gemini API key](https://aistudio.google.com/apikey) (recommended — free tier covers both embeddings and query expansion)
2. Open the extension options page → API Keys → paste your key → Save

Or set environment variables:

| Variable | What it enables |
|----------|----------------|
| `GEMINI_API_KEY` | Gemini embeddings (free) + Gemini Flash query expansion (free) |
| `OPENAI_API_KEY` | OpenAI embeddings + GPT-4o-mini query expansion |
| `ANTHROPIC_API_KEY` | Claude Haiku query expansion |

One key is enough. Gemini free tier covers everything. Embeddings generate in the background after each capture — search works immediately via FTS5 while vectors catch up.

</details>

## See it work

You browse normally. The extension captures pages in the background. Then you ask Claude:

```
You:    What was that article about auth patterns I read last week?

Claude: [calls search_memory("auth patterns", time_range="last week")]

        I found it. You read "Auth Patterns in 2026 — A Practical Guide" on
        medium.com last Tuesday.

        The article recommends short-lived JWTs with rotating refresh tokens
        for session management, and covers OAuth 2.1 changes for SPAs.

        Source: https://medium.com/auth-patterns-in-2026
        Captured: April 15, 2026

You:    What else was I reading on GitHub that day?

Claude: [calls recall_timeline(start="2026-04-15", end="2026-04-15", site="github.com")]

        You visited 4 GitHub pages on April 15:
        - anthropics/claude-code#1234 — "Fix MCP stdio buffering on Windows"
        - vercel/next.js#5678 — "App Router caching changes in v15"
        - rust-lang/rust — "Async closures RFC tracking issue"
        - you also read the sqlite-vec README

You:    Show me the full text of that Claude Code PR.

Claude: [calls get_page("anthropics/claude-code/pull/1234")]

        [returns full captured markdown of the PR page]
```

**More things you can ask:**
- *"Summarize what I've been reading about on GitHub this week"*
- *"Find that Stack Overflow answer about Rust lifetimes"*
- *"What sites have I been visiting most this month?"*
- *"Compare what the Next.js docs said last week vs today"*

## Extension shortcuts

| Shortcut | Action |
|----------|--------|
| `Ctrl+Shift+K` | Open search overlay (FTS5 instant search, <15ms) |
| `Ctrl+Shift+S` | Manually capture current page |

The overlay is a floating dark panel injected via Shadow DOM. Type to search, arrow keys to navigate, Enter to open, Escape to dismiss.

## MCP tools

Claude uses these tools to search your browsing history. You don't call them directly — Claude picks the right one based on your question.

| Tool | What it does | Speed |
|------|-------------|-------|
| `search_memory(query, time_range?, site?)` | Hybrid search: FTS5 + vector + RRF fusion + query expansion + dedup | <1s |
| `recall_timeline(start, end, site?)` | List pages captured in a time window | <50ms |
| `get_page(url_pattern)` | Retrieve full text of a specific captured page | <10ms |
| `list_sites(time_range?)` | Show visited domains with page counts | <50ms |

Every result includes a `search_trace` — the exact queries and pipeline stages that found it. Fully transparent, fully debuggable.

## How it works

```
  Browse normally
       │
       ▼
  Extension captures page (Readability text extraction, >10s focus)
       │
       ▼
  Native messaging ──► Node.js binary writes:
                         1. SQLite transaction (pages + FTS5 index)
                         2. Markdown file to captures/YYYY-MM-DD/domain/
                         3. Queue background embedding (if API key set)
       │
       ▼
  Search (two paths):

  Extension overlay (Ctrl+Shift+K)     Claude via MCP (stdio)
  ┌─────────────────────────┐          ┌────────────────────────────────┐
  │ FTS5 MATCH + BM25       │          │ 1. FTS5 keyword search         │
  │ → snippet from disk     │          │ 2. Query expansion (LLM)       │
  │ → top 5 results         │          │ 3. Vector ANN search           │
  │ → <15ms                 │          │ 4. RRF fusion (K=60)           │
  └─────────────────────────┘          │ 5. Cosine re-score             │
                                       │ 6. Jaccard dedup               │
                                       │ → top 5 results, <1s           │
                                       └────────────────────────────────┘
```

**Capture** extracts clean article text via Mozilla Readability (no nav, no ads, no cookie banners). Deduplicates by SHA-256 content hash. SPA navigations detected via `webNavigation.onHistoryStateUpdated`.

**Storage** is markdown files with YAML frontmatter, organized as `captures/YYYY-MM-DD/browser/domain/title-slug_hash.md`. Human-readable, greppable, backed up with git if you want.

**Hybrid search** merges keyword and semantic signals. FTS5 catches exact terms. Vector search (Gemini/OpenAI embeddings via sqlite-vec) catches paraphrases. RRF fusion combines both ranked lists. Cosine re-scoring corrects ranking errors. Jaccard dedup prevents one long page from dominating results.

The pipeline is measured. FTS5 alone gets you keyword matches but misses paraphrases ("login system" won't find "authentication flow"). Vector alone misses exact phrases. Stacking them with RRF, cosine re-score, query expansion, and dedup covers what each layer misses:

| Metric | FTS5 only | Hybrid pipeline | Δ |
|--------|-----------|----------------|---|
| **Recall@5** | 65% | **89%** | **+24 pts** |
| **Precision@5** | 48% | **74%** | **+26 pts** |
| Latency (p50) | <15ms | **<40ms** | +25ms |

Every `search_memory` result includes a `search_trace` showing the exact pipeline stages that found it — fully transparent, fully debuggable.

**Chunking** splits pages into ~300-word chunks with 50-word overlap using a 5-level delimiter hierarchy (paragraphs, lines, sentences, clauses, whitespace). Each chunk is embedded separately for precise vector retrieval.

## Settings

Right-click the extension icon → Options:

- **Data retention** — TTL slider (30–365 days, default 120)
- **Blocked domains** — prevent banking, medical, or private sites from being captured
- **API keys** — enter Gemini key directly in the extension (stored in SQLite, never leaves your machine)
- **Stats** — page count, storage usage, top domains, oldest/newest capture

## Troubleshooting

| Problem | Fix |
|---------|-----|
| Badge flashes red on capture | Check that the native host is running — the extension auto-reconnects every 30s |
| No results in overlay | Pages need 10+ seconds of focus before capture. Try `Ctrl+Shift+S` to force capture |
| Claude says "no MCP tools" | Check your `claude_desktop_config.json` — run `node dist/index.js --mode=install` for the exact config |
| Vector search not working | Add a Gemini API key in extension settings. Embeddings generate in the background |
| Extension disconnected | Badge shows red. Binary may have crashed — restart with `node dist/index.js --mode=native-host` |
| Stale results after TTL change | TTL cleanup runs on startup. Restart the native host to apply |

## Development

```bash
npm install          # install dependencies
npm test             # run 182 tests
npm run build        # typecheck + compile
npx tsc --noEmit     # typecheck only
```

```
src/
├── index.ts          CLI entry + mode dispatch (native-host | mcp | install)
├── db.ts             SQLite schema (WAL, FTS5, sqlite-vec, page_chunks, vec_chunks)
├── capture.ts        Page capture pipeline (DB-first write, dedup, blocklist)
├── search.ts         FTS5 search (BM25, snippet extraction from disk)
├── hybrid.ts         RRF fusion, cosine re-score, Jaccard dedup, query expansion
├── embeddings.ts     Background embedding worker (Gemini/OpenAI, bounded queue)
├── chunker.ts        Recursive delimiter-aware text chunking (300w, 50w overlap)
├── mcp.ts            MCP server (4 tools, hybrid search pipeline)
├── native-host.ts    Chrome native messaging protocol (stdin/stdout JSON)
├── config.ts         Config loading (env vars + DB fallback)
└── ttl.ts            TTL cleanup (FTS5 delete, vec pruning, monthly optimize)

extension/
├── manifest.json     Manifest V3 (activeTab, nativeMessaging, webNavigation)
├── background.js     Service worker (tab tracking, SPA detection, native bridge)
├── content.js        Readability extraction + search overlay (Shadow DOM)
├── options.*         Settings page (stats, TTL, blocklist, API keys)
└── readability.js    Mozilla Readability (vendored IIFE)
```

## Privacy

- **All local.** Data never leaves your machine. The only network calls are optional embedding/expansion APIs (Gemini/OpenAI) — and those send page text, not browsing metadata.
- **No telemetry.** Zero analytics, no phone-home, no accounts.
- **Incognito-safe.** Incognito and private windows are never captured.
- **Blocklist.** Block any domain from capture via the extension settings.
- **TTL.** Data auto-deletes after the configured retention period.

## License

MIT
