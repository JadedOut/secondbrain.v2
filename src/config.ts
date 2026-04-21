export type EmbeddingProvider = 'openai' | 'gemini';
export type ExpansionProvider = 'gemini' | 'anthropic' | 'openai';

export interface Config {
  embeddingProvider: EmbeddingProvider | null;
  expansionProvider: ExpansionProvider | null;
  openaiApiKey?: string;
  geminiApiKey?: string;
  anthropicApiKey?: string;
  embeddingModel: string;
  embeddingDimensions: number;
  maxQueueSize: number;
  ttlDays: number;
}

export function loadConfig(): Config {
  const ttlRaw = process.env.TTL_DAYS;
  const ttlParsed = ttlRaw ? parseInt(ttlRaw, 10) : NaN;

  const openaiApiKey = process.env.OPENAI_API_KEY || undefined;
  const geminiApiKey = process.env.GEMINI_API_KEY || undefined;
  const anthropicApiKey = process.env.ANTHROPIC_API_KEY || undefined;

  // Embedding provider: gemini > openai
  const providerEnv = process.env.EMBEDDING_PROVIDER as EmbeddingProvider | undefined;
  let embeddingProvider: EmbeddingProvider | null = null;
  if (providerEnv && ['openai', 'gemini'].includes(providerEnv)) {
    embeddingProvider = providerEnv;
  } else if (geminiApiKey) {
    embeddingProvider = 'gemini';
  } else if (openaiApiKey) {
    embeddingProvider = 'openai';
  }

  // Expansion provider: gemini > anthropic > openai
  const expansionEnv = process.env.EXPANSION_PROVIDER as ExpansionProvider | undefined;
  let expansionProvider: ExpansionProvider | null = null;
  if (expansionEnv && ['gemini', 'anthropic', 'openai'].includes(expansionEnv)) {
    expansionProvider = expansionEnv;
  } else if (geminiApiKey) {
    expansionProvider = 'gemini';
  } else if (anthropicApiKey) {
    expansionProvider = 'anthropic';
  } else if (openaiApiKey) {
    expansionProvider = 'openai';
  }

  // Model defaults per provider
  let embeddingModel = 'text-embedding-3-small';
  if (embeddingProvider === 'gemini') embeddingModel = 'gemini-embedding-001';

  return {
    embeddingProvider,
    expansionProvider,
    openaiApiKey,
    geminiApiKey,
    anthropicApiKey,
    embeddingModel,
    embeddingDimensions: 1024,
    maxQueueSize: 100,
    ttlDays: Number.isFinite(ttlParsed) ? ttlParsed : 120,
  };
}

export function hasEmbeddingProvider(config: Config): boolean {
  return config.embeddingProvider !== null;
}

export function hasExpansionProvider(config: Config): boolean {
  return config.expansionProvider !== null;
}

import type { Database } from './db.js';

export function patchConfigFromDb(config: Config, db: Database): Config {
  const get = (key: string) =>
    (db.prepare('SELECT value FROM _meta WHERE key = ?').get(key) as { value: string } | undefined)?.value;

  const geminiKey    = get('gemini_api_key');
  const openaiKey    = get('openai_api_key');
  const anthropicKey = get('anthropic_api_key');
  const ttlRaw       = get('ttl_days');

  const patched: Config = {
    ...config,
    geminiApiKey:    config.geminiApiKey    ?? geminiKey,
    openaiApiKey:    config.openaiApiKey    ?? openaiKey,
    anthropicApiKey: config.anthropicApiKey ?? anthropicKey,
    ttlDays:         ttlRaw && !process.env.TTL_DAYS ? parseInt(ttlRaw, 10) : config.ttlDays,
  };

  if (!patched.embeddingProvider) {
    if (patched.geminiApiKey)       patched.embeddingProvider = 'gemini';
    else if (patched.openaiApiKey)  patched.embeddingProvider = 'openai';
  }
  if (!patched.expansionProvider) {
    if (patched.geminiApiKey)           patched.expansionProvider = 'gemini';
    else if (patched.anthropicApiKey)   patched.expansionProvider = 'anthropic';
    else if (patched.openaiApiKey)      patched.expansionProvider = 'openai';
  }

  return patched;
}
