import type { Database } from 'better-sqlite3';
import { embeddingToFloat32 } from './db.js';
import type { Config, EmbeddingProvider } from './config.js';
import { chunkText } from './chunker.js';

export interface EmbedJob {
  pageId: number;
  text: string;
  focusDuration?: number;
  retries?: number;
}

export interface EmbeddingQueue {
  enqueue(job: EmbedJob): void;
  size(): number;
  processNext(db: Database): Promise<number>;
  drain(): void;
}

// === Provider dispatch ===

async function embedTexts(texts: string[], config: Config, inputType: 'document' | 'query'): Promise<number[][]> {
  switch (config.embeddingProvider) {
    case 'openai':
      return embedOpenai(texts, config);
    case 'gemini':
      return embedGemini(texts, config, inputType);
    default:
      return [];
  }
}

async function embedOpenai(texts: string[], config: Config): Promise<number[][]> {
  const { default: OpenAI } = await import('openai');
  const client = new OpenAI({ apiKey: config.openaiApiKey });
  const response = await client.embeddings.create({
    model: config.embeddingModel,
    input: texts,
    dimensions: config.embeddingDimensions,
  });
  return response.data.map(d => d.embedding);
}

async function embedGemini(texts: string[], config: Config, inputType: 'document' | 'query'): Promise<number[][]> {
  const { GoogleGenAI } = await import('@google/genai');
  const ai = new GoogleGenAI({ apiKey: config.geminiApiKey });
  const taskType = inputType === 'document' ? 'RETRIEVAL_DOCUMENT' : 'RETRIEVAL_QUERY';
  const response = await ai.models.embedContent({
    model: config.embeddingModel,
    contents: texts,
    config: {
      taskType,
      outputDimensionality: config.embeddingDimensions,
    },
  });
  return response.embeddings!.map(e => e.values!);
}

// === Queue ===

export function createEmbeddingQueue(config: Config): EmbeddingQueue | null {
  if (!config.embeddingProvider) return null;

  const queue: EmbedJob[] = [];

  return {
    enqueue(job: EmbedJob): void {
      queue.push(job);
      queue.sort((a, b) => (b.focusDuration ?? 0) - (a.focusDuration ?? 0));
      if (queue.length > config.maxQueueSize) {
        queue.pop();
      }
    },

    size(): number {
      return queue.length;
    },

    async processNext(db: Database): Promise<number> {
      if (queue.length === 0) return 0;

      const batch = queue.splice(0, Math.min(10, queue.length));

      try {
        // Chunk all pages
        const pageChunks: Array<{ pageId: number; chunks: Array<{ text: string; index: number }> }> = [];
        const allChunkTexts: string[] = [];

        for (const job of batch) {
          const chunks = chunkText(job.text);
          // If chunkText returns empty (e.g. whitespace-only), use the full text as a single chunk
          const finalChunks = chunks.length > 0 ? chunks : [{ text: job.text.trim(), index: 0 }];
          pageChunks.push({ pageId: job.pageId, chunks: finalChunks });
          for (const c of finalChunks) {
            allChunkTexts.push(c.text);
          }
        }

        // Sub-batch embedding calls (max 50 texts per API call for Gemini safety)
        const allEmbeddings: number[][] = [];
        for (let i = 0; i < allChunkTexts.length; i += 50) {
          const subBatch = allChunkTexts.slice(i, i + 50);
          const subEmbeddings = await embedTexts(subBatch, config, 'document');
          allEmbeddings.push(...subEmbeddings);
        }

        // Store chunks and embeddings in a transaction per page
        const deleteChunks = db.prepare('DELETE FROM page_chunks WHERE page_id = ?');
        const selectChunkIds = db.prepare('SELECT id FROM page_chunks WHERE page_id = ?');
        const deleteVecChunk = db.prepare('DELETE FROM vec_chunks WHERE chunk_id = ?');
        const insertChunk = db.prepare('INSERT INTO page_chunks (page_id, chunk_index, chunk_text) VALUES (?, ?, ?)');
        const insertVecChunk = db.prepare('INSERT INTO vec_chunks (chunk_id, embedding) VALUES (?, ?)');

        let embIdx = 0;
        const txn = db.transaction(() => {
          for (const { pageId, chunks } of pageChunks) {
            // Delete old chunk embeddings first
            const oldChunks = selectChunkIds.all(pageId) as Array<{ id: number }>;
            for (const old of oldChunks) {
              deleteVecChunk.run(BigInt(old.id));
            }
            // Delete old chunks
            deleteChunks.run(pageId);

            // Insert new chunks and their embeddings
            for (const chunk of chunks) {
              const info = insertChunk.run(pageId, chunk.index, chunk.text);
              const chunkId = info.lastInsertRowid;
              insertVecChunk.run(BigInt(chunkId as number), embeddingToFloat32(allEmbeddings[embIdx]));
              embIdx++;
            }
          }
        });

        txn();
        return batch.length;
      } catch (err) {
        for (const job of batch) {
          const retries = (job.retries ?? 0) + 1;
          if (retries <= 2) {
            queue.unshift({ ...job, retries });
          }
        }
        console.error('[embed] API error:', err instanceof Error ? err.message : err);
        return 0;
      }
    },

    drain(): void {
      queue.length = 0;
    },
  };
}

/**
 * Embed query texts (for search-time).
 */
export async function embedQuery(texts: string[], config: Config): Promise<number[][]> {
  if (!config.embeddingProvider) return [];
  return embedTexts(texts, config, 'query');
}

/**
 * Check if vec_chunks has any rows.
 */
export function hasEmbeddings(db: Database): boolean {
  const row = db.prepare('SELECT COUNT(*) as cnt FROM vec_chunks').get() as { cnt: number };
  return row.cnt > 0;
}

/**
 * Fetch stored embedding for a specific chunk (for cosine re-score).
 */
export function getChunkEmbedding(db: Database, chunkId: number): number[] | null {
  const row = db.prepare('SELECT embedding FROM vec_chunks WHERE chunk_id = ?').get(chunkId) as { embedding: Buffer } | undefined;
  if (!row) return null;
  const buf = row.embedding;
  const float32 = new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4);
  return Array.from(float32);
}
