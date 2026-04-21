import { Command, Option } from 'commander';
import { initDb, getDefaultDbPath, getDefaultCapturesDir } from './db.js';
import { startNativeHost } from './native-host.js';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const program = new Command();

program
  .name('secondbrain')
  .description('Personal knowledge capture daemon')
  .version('0.1.0')
  .addOption(
    new Option('--mode <mode>', 'Run mode')
      .choices(['native-host', 'mcp', 'install'])
      .default('native-host')
  )
  .addOption(
    new Option('--data-dir <dir>', 'Data directory')
      .default(undefined)
  );

program.parse();

const opts = program.opts<{ mode: string; dataDir?: string }>();

// Resolve data directory
const capturesDir = opts.dataDir
  ? (() => { const d = path.resolve(opts.dataDir, 'captures'); fs.mkdirSync(d, { recursive: true }); return d; })()
  : getDefaultCapturesDir();
const dbPath = getDefaultDbPath(capturesDir);

// Mode dispatch
switch (opts.mode) {
  case 'native-host': {
    // stdout is reserved for the native messaging protocol — use stderr only
    console.error('Starting native-host mode...');
    const { loadConfig } = await import('./config.js');
    const { createEmbeddingQueue } = await import('./embeddings.js');
    const config = loadConfig();
    const db = initDb(dbPath);
    console.error(`Database initialized at ${dbPath}`);
    const { patchConfigFromDb } = await import('./config.js');
    const patchedConfig = patchConfigFromDb(config, db);

    // TTL cleanup
    const { runTtlCleanup, shouldRebuildFts, runFtsRebuild, markFtsRebuilt } = await import('./ttl.js');
    const { ttlDays } = patchedConfig;
    const deleted = runTtlCleanup(db, capturesDir, ttlDays);
    if (deleted > 0) console.error(`[ttl] Cleaned ${deleted} expired pages`);
    if (shouldRebuildFts(db)) {
      console.error('[ttl] Running monthly FTS5 rebuild...');
      runFtsRebuild(db);
      markFtsRebuilt(db);
    }

    const queue = createEmbeddingQueue(patchedConfig);

    // Lazy migration: re-chunk pages that have vec_pages entries but no page_chunks
    if (queue) {
      const { stripFrontmatter } = await import('./search.js');
      const stale = db.prepare(`
        SELECT p.id, p.file_path FROM pages p
        WHERE EXISTS (SELECT 1 FROM vec_pages v WHERE v.page_id = p.id)
        AND NOT EXISTS (SELECT 1 FROM page_chunks pc WHERE pc.page_id = p.id)
        LIMIT 200
      `).all() as Array<{ id: number; file_path: string }>;

      let enqueued = 0;
      for (const row of stale) {
        const fullPath = path.join(capturesDir, row.file_path);
        try {
          const raw = fs.readFileSync(fullPath, 'utf-8');
          const text = stripFrontmatter(raw);
          if (text.trim().length > 0) {
            queue.enqueue({ pageId: row.id, text });
            enqueued++;
          }
        } catch {
          // File missing — skip
        }
      }
      if (enqueued > 0) {
        console.error(`[migrate] Queued ${enqueued} pages for re-chunking`);
      }
    }

    startNativeHost(db, capturesDir, queue);
    if (queue) {
      setInterval(() => queue.processNext(db).catch(e => console.error('[embed]', e)), 5000);
    }
    break;
  }
  case 'mcp': {
    // stdout is reserved for MCP protocol — use stderr only
    console.error('Starting MCP server mode...');
    const { loadConfig } = await import('./config.js');
    const config = loadConfig();
    const db = initDb(dbPath);
    console.error(`Database initialized at ${dbPath}`);
    const { patchConfigFromDb } = await import('./config.js');
    const patchedConfig = patchConfigFromDb(config, db);

    // TTL cleanup
    const { runTtlCleanup, shouldRebuildFts, runFtsRebuild, markFtsRebuilt } = await import('./ttl.js');
    const { ttlDays } = patchedConfig;
    const deleted = runTtlCleanup(db, capturesDir, ttlDays);
    if (deleted > 0) console.error(`[ttl] Cleaned ${deleted} expired pages`);
    if (shouldRebuildFts(db)) {
      console.error('[ttl] Running monthly FTS5 rebuild...');
      runFtsRebuild(db);
      markFtsRebuilt(db);
    }

    // Log stale pages count (MCP mode has no queue — re-embed via native-host)
    try {
      const staleCount = (db.prepare(`
        SELECT COUNT(*) as cnt FROM pages p
        WHERE EXISTS (SELECT 1 FROM vec_pages v WHERE v.page_id = p.id)
        AND NOT EXISTS (SELECT 1 FROM page_chunks pc WHERE pc.page_id = p.id)
      `).get() as { cnt: number }).cnt;
      if (staleCount > 0) {
        console.error(`[migrate] ${staleCount} pages need re-chunking (run native-host to process)`);
      }
    } catch {
      // vec_pages may not exist in fresh installs
    }

    const { startMcpServer } = await import('./mcp.js');
    await startMcpServer(db, capturesDir, patchedConfig);
    break;
  }
  case 'install': {
    const HOST_NAME = 'com.secondbrain.host';

    // Package root is one level up from dist/ (where compiled index.js lives)
    const packageRoot = path.resolve(__dirname, '..');
    const distIndexJs = path.resolve(packageRoot, 'dist', 'index.js');

    const platform = process.platform;

    let launcherPath: string;
    let manifestPath: string;
    let registryKey: string | undefined;

    if (platform === 'win32') {
      // Windows: .bat launcher next to dist/
      launcherPath = path.join(packageRoot, 'secondbrain-host.bat');
      const batContent = '@echo off\r\nnode "%~dp0dist\\index.js" --mode=native-host %*\r\n';
      fs.writeFileSync(launcherPath, batContent, 'utf-8');
      console.log(`Created launcher: ${launcherPath}`);

      // Manifest lives next to launcher
      manifestPath = path.join(packageRoot, `${HOST_NAME}.json`);
      registryKey = `HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\${HOST_NAME}`;
    } else if (platform === 'darwin') {
      // macOS
      launcherPath = path.join(packageRoot, 'secondbrain-host.sh');
      const shContent = '#!/bin/sh\nnode "$(dirname "$0")/dist/index.js" --mode=native-host "$@"\n';
      fs.writeFileSync(launcherPath, shContent, { mode: 0o755 });
      console.log(`Created launcher: ${launcherPath}`);

      manifestPath = path.join(
        os.homedir(),
        'Library', 'Application Support', 'Google', 'Chrome',
        'NativeMessagingHosts', `${HOST_NAME}.json`
      );
    } else {
      // Linux
      launcherPath = path.join(packageRoot, 'secondbrain-host.sh');
      const shContent = '#!/bin/sh\nnode "$(dirname "$0")/dist/index.js" --mode=native-host "$@"\n';
      fs.writeFileSync(launcherPath, shContent, { mode: 0o755 });
      console.log(`Created launcher: ${launcherPath}`);

      manifestPath = path.join(
        os.homedir(),
        '.config', 'google-chrome',
        'NativeMessagingHosts', `${HOST_NAME}.json`
      );
    }

    // Ensure manifest directory exists
    fs.mkdirSync(path.dirname(manifestPath), { recursive: true });

    // Write native messaging host manifest
    const manifest = {
      name: HOST_NAME,
      description: 'Second Brain native messaging host',
      path: launcherPath,
      type: 'stdio' as const,
      allowed_origins: [
        'chrome-extension://YOUR_EXTENSION_ID_HERE/'
      ],
    };
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf-8');
    console.log(`Wrote manifest: ${manifestPath}`);

    // Print instructions
    console.log('\n=== Installation Summary ===\n');
    console.log(`  Launcher script:  ${launcherPath}`);
    console.log(`  Host manifest:    ${manifestPath}`);
    console.log(`  Entry point:      ${distIndexJs}`);
    console.log('');
    console.log('Next steps:');
    console.log('  1. Load the extension in Chrome (chrome://extensions → Load unpacked)');
    console.log('     to get your extension ID.');
    console.log(`  2. Update "allowed_origins" in ${manifestPath}`);
    console.log('     replacing YOUR_EXTENSION_ID_HERE with your actual extension ID.');

    if (platform === 'win32' && registryKey) {
      const regCommand = `reg add "${registryKey}" /ve /t REG_SZ /d "${manifestPath}" /f`;
      console.log(`  3. Register the manifest in the Windows registry by running:`);
      console.log('');
      console.log(`     ${regCommand}`);
      console.log('');
    }

    // Claude configuration snippets
    console.log('\n=== Claude Desktop Configuration ===\n');
    console.log('Add this to your claude_desktop_config.json:');
    console.log('  (macOS: ~/Library/Application Support/Claude/claude_desktop_config.json)');
    console.log('  (Windows: %APPDATA%\\Claude\\claude_desktop_config.json)\n');
    console.log(JSON.stringify({
      mcpServers: {
        secondbrain: {
          command: 'node',
          args: [distIndexJs, '--mode', 'mcp'],
        },
      },
    }, null, 2));

    console.log('\n=== Claude Code Configuration ===\n');
    console.log('Add this to your .claude/settings.json mcpServers:\n');
    console.log(JSON.stringify({
      secondbrain: {
        command: 'node',
        args: [distIndexJs, '--mode', 'mcp'],
      },
    }, null, 2));

    console.log('\nOr if installed globally: npx secondbrain --mode mcp');

    break;
  }
}
