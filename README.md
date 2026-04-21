# Second Brain

> AI that knows what you browsed.

A local-first Chrome extension + native host that passively captures web pages you read, then exposes them as searchable context to Claude (via MCP) and the extension itself. All data stays on your machine.

## What It Does

Second Brain silently captures pages you spend time reading (>=10 seconds of focus), stores them as markdown files organized by date, and builds both full-text (FTS5) and vector (Voyage embeddings) search indexes. Claude can then query your browsing history through the MCP protocol to give contextual answers.

## Architecture

```
┌─────────────────┐     Native Messaging     ┌──────────────────┐
│  Chrome Extension │ ◄──────────────────────► │  Node.js Binary  │
│  (MV3 service    │                           │                  │
│   worker + UI)   │                           │  ┌────────────┐  │
└─────────────────┘                           │  │  SQLite DB │  │
                                               │  │  + FTS5    │  │
┌─────────────────┐     MCP (stdio)           │  │  + sqlite-vec│ │
│  Claude Desktop  │ ◄──────────────────────► │  └────────────┘  │
│  / Claude Code   │                           │                  │
└─────────────────┘                           │  captures/       │
                                               │  └─ YYYY-MM-DD/  │
                                               │     └─ domain/   │
                                               │        └─ *.md   │
                                               └──────────────────┘
```

## Install

### Prerequisites
- Node.js 18+
- Chrome or Chromium-based browser
- (Optional) Voyage API key for vector embeddings
- (Optional) Anthropic API key for semantic search reranking

### Steps

1. Clone and build:
   ```bash
   git clone <repo-url>
   cd secondbrain.v2
   npm install
   npm run build
   ```

2. Run the installer:
   ```bash
   npx tsx src/index.ts --mode=install
   ```
   This creates the native messaging launcher and host manifest, and prints Claude configuration snippets.

3. Load the extension:
   - Open `chrome://extensions`
   - Enable "Developer mode"
   - Click "Load unpacked" → select the `extension/` directory
   - Copy your extension ID

4. Update the host manifest with your extension ID (path printed by the installer).

5. (Windows only) Register the manifest in the registry (command printed by the installer).

6. Copy the Claude Desktop or Claude Code config snippet printed by the installer.

## Usage

### Passive Capture
Just browse normally. Pages you focus on for >=10 seconds are automatically captured.

### Manual Capture
Press `Ctrl+Shift+S` to immediately capture the current page.

### Search Overlay
Press `Ctrl+Shift+K` to open the in-page search overlay. Results come from FTS5 full-text search.

### Ask Claude
With the MCP server configured, ask Claude naturally:
- "What was that article about authentication I read last week?"
- "Summarize what I've been reading about on GitHub recently"
- "Find the docs page that explained how to set up OAuth"

### Settings
Right-click the extension icon → Options, or go to `chrome://extensions` → Second Brain → Details → Extension options.
- **Data Retention**: Slider to set TTL (30-365 days, default 120)
- **Blocked Domains**: Prevent specific domains from being captured
- **Stats**: See page count, storage usage, and top domains

## Configuration

| Variable | Description | Default |
|----------|-------------|---------|
| `VOYAGE_API_KEY` | Voyage AI API key for vector embeddings | (none -- FTS5-only mode) |
| `ANTHROPIC_API_KEY` | Anthropic API key for semantic reranking | (none -- skip reranking) |
| `TTL_DAYS` | Days to keep captured pages | 120 |
| `DATA_DIR` | Custom data directory (via `--data-dir` flag) | `~/.secondbrain` |

## Development

```bash
# Install dependencies
npm install

# Run tests
npx vitest run

# Type check
npx tsc --noEmit

# Run in native-host mode (for extension development)
npx tsx src/index.ts --mode=native-host

# Run in MCP mode (for Claude integration)
npx tsx src/index.ts --mode=mcp
```

### Project Structure
```
src/
├── index.ts          # CLI entry point + mode dispatch
├── config.ts         # Environment config
├── db.ts             # SQLite schema + init
├── capture.ts        # Page capture (markdown + DB + FTS5)
├── search.ts         # FTS5 search
├── hybrid.ts         # Hybrid search (FTS5 + vector + RRF)
├── embeddings.ts     # Voyage embedding queue
├── native-host.ts    # Chrome native messaging protocol
├── mcp.ts            # MCP server (Claude integration)
└── ttl.ts            # TTL-based data cleanup
extension/
├── manifest.json     # Chrome MV3 manifest
├── background.js     # Service worker (capture trigger + messaging)
├── content.js        # Content script (text extraction + overlay)
├── options.html/js/css # Settings page
└── readability.js    # Mozilla Readability (vendored)
```

## How It Works

1. **Capture**: The content script extracts page text using Readability.js. After >=10s of focus, the background service worker sends it to the native host via Chrome's native messaging protocol.

2. **Storage**: The native host writes markdown files (with YAML frontmatter) to date-organized directories, inserts into SQLite (pages table), indexes in FTS5 (full-text), and queues for Voyage vector embedding.

3. **Search**: Queries hit both FTS5 (BM25 ranking) and vector similarity (cosine via sqlite-vec). Results are fused using Reciprocal Rank Fusion (RRF) for hybrid search.

4. **MCP**: Claude connects via stdio. The MCP server exposes `search` and `recent_pages` tools. Claude can search your browsing history contextually.

5. **TTL**: On startup, pages older than the configured TTL are cleaned up (files, FTS5 entries, vector embeddings).

## Privacy

- **All local**: Data never leaves your machine unless you configure API keys for Voyage/Anthropic embeddings.
- **No telemetry**: Zero analytics, no phone-home.
- **Incognito-safe**: Incognito tabs are never captured.
- **Blocklist**: Block specific domains from capture via the options page.

## License

MIT
