import { describe, it, expect } from 'vitest';
import { chunkText } from './chunker.js';

/** Generate a string with exactly N words. */
function generateWords(n: number, prefix = 'word'): string {
  return Array.from({ length: n }, (_, i) => `${prefix}${i}`).join(' ');
}

/** Count words in a string. */
function countWords(text: string): number {
  return (text.match(/\S+/g) || []).length;
}

describe('chunkText', () => {
  // ---- Edge cases ----

  it('returns empty array for empty string', () => {
    expect(chunkText('')).toEqual([]);
  });

  it('returns empty array for whitespace-only input', () => {
    expect(chunkText('   \n\n\t  ')).toEqual([]);
  });

  // ---- Short text ----

  it('returns single chunk for text with <= 300 words', () => {
    const text = generateWords(100);
    const chunks = chunkText(text);
    expect(chunks).toHaveLength(1);
    expect(chunks[0].index).toBe(0);
    expect(chunks[0].text).toBe(text.trim());
  });

  it('returns single chunk for exactly 300 words', () => {
    const text = generateWords(300);
    const chunks = chunkText(text);
    expect(chunks).toHaveLength(1);
    expect(chunks[0].index).toBe(0);
  });

  // ---- Multi-paragraph splitting ----

  it('splits on paragraph boundaries (\\n\\n)', () => {
    // Create 3 paragraphs, each ~200 words — total 600 words
    const para1 = generateWords(200, 'alpha');
    const para2 = generateWords(200, 'beta');
    const para3 = generateWords(200, 'gamma');
    const text = `${para1}\n\n${para2}\n\n${para3}`;

    const chunks = chunkText(text);
    expect(chunks.length).toBeGreaterThanOrEqual(2);

    // Each chunk should have sequential indices
    chunks.forEach((chunk, i) => {
      expect(chunk.index).toBe(i);
    });
  });

  // ---- Merge cap enforcement: no chunk > 450 words (1.5 x 300) ----

  it('does not produce chunks exceeding 1.5x target size', () => {
    // 1500 words of continuous text with paragraph breaks
    const paragraphs = Array.from({ length: 10 }, (_, i) =>
      generateWords(150, `p${i}_`)
    ).join('\n\n');

    const chunks = chunkText(paragraphs);
    const maxAllowed = Math.ceil(300 * 1.5); // 450

    for (const chunk of chunks) {
      // Overlap can add words beyond the merge cap, but the base merge
      // should keep things reasonable. Allow some slack for overlap.
      // The non-overlap merged chunks are capped at 450; overlap adds up to 50.
      expect(countWords(chunk.text)).toBeLessThanOrEqual(maxAllowed + 50);
    }
  });

  // ---- Overlap ----

  it('second chunk starts with trailing context from first chunk', () => {
    // Two distinct paragraphs, each well over the chunk boundary
    const para1 = generateWords(350, 'first');
    const para2 = generateWords(350, 'second');
    const text = `${para1}\n\n${para2}`;

    const chunks = chunkText(text);
    expect(chunks.length).toBeGreaterThanOrEqual(2);

    // The second chunk should contain some words from the first chunk
    // (overlap pulls trailing words from the previous chunk)
    if (chunks.length >= 2) {
      // Get last few words of chunk 0
      const firstChunkWords = chunks[0].text.match(/\S+/g) || [];
      const lastWordsOfFirst = firstChunkWords.slice(-10);

      // At least some of those trailing words should appear at the start of chunk 1
      const secondChunkStart = chunks[1].text.slice(0, 500);
      const overlapFound = lastWordsOfFirst.some(w => secondChunkStart.includes(w));
      expect(overlapFound).toBe(true);
    }
  });

  // ---- Sentence-only boundaries ----

  it('splits on sentence boundaries when no paragraph breaks exist', () => {
    // Build a long text with sentence delimiters but no paragraph breaks
    const sentences = Array.from({ length: 100 }, (_, i) =>
      `This is sentence number ${i} with some filler content here`
    ).join('. ');

    const chunks = chunkText(sentences);
    expect(chunks.length).toBeGreaterThan(1);

    // All chunks should have valid indices
    chunks.forEach((chunk, i) => {
      expect(chunk.index).toBe(i);
      expect(chunk.text.trim().length).toBeGreaterThan(0);
    });
  });

  // ---- Deep recursion / whitespace fallback ----

  it('falls back to whitespace splitting for text with no natural delimiters', () => {
    // 600 words with no delimiters at all (no periods, commas, newlines)
    const text = generateWords(600, 'tok');

    const chunks = chunkText(text);
    expect(chunks.length).toBeGreaterThan(1);

    // Every word from the original should appear in at least one chunk
    const allChunkText = chunks.map(c => c.text).join(' ');
    expect(allChunkText).toContain('tok0');
    expect(allChunkText).toContain('tok599');
  });

  // ---- Custom options ----

  it('respects custom chunkSize option', () => {
    const text = generateWords(200, 'w');
    // With chunkSize=50, 200 words should produce multiple chunks
    const chunks = chunkText(text, { chunkSize: 50, chunkOverlap: 0 });
    expect(chunks.length).toBeGreaterThan(1);

    // Each chunk should be around 50-75 words (up to 1.5x target from merge)
    for (const chunk of chunks) {
      expect(countWords(chunk.text)).toBeLessThanOrEqual(Math.ceil(50 * 1.5) + 5);
    }
  });

  it('respects custom chunkOverlap option', () => {
    // Generate a long text with no overlap (chunkOverlap=0) and with overlap (chunkOverlap=20).
    // Use a large word count so chunks are large enough for overlap extraction to work
    // (extractTrailingContext returns '' when chunk has <= targetWords words).
    const text = generateWords(600, 'ov');

    const chunksNoOverlap = chunkText(text, { chunkSize: 100, chunkOverlap: 0 });
    const chunksWithOverlap = chunkText(text, { chunkSize: 100, chunkOverlap: 20 });

    expect(chunksNoOverlap.length).toBeGreaterThan(1);
    expect(chunksWithOverlap.length).toBeGreaterThan(1);

    // With overlap=0, consecutive chunks should not share words at boundaries
    // With overlap>0, the second chunk should contain words from the tail of the first chunk
    if (chunksWithOverlap.length >= 2) {
      const firstWords = chunksWithOverlap[0].text.match(/\S+/g) || [];
      const tailWord = firstWords[firstWords.length - 1]; // last word of chunk 0
      // The second chunk should start with content from the first chunk's tail
      expect(chunksWithOverlap[1].text).toContain(tailWord);
    }

    // With overlap=0, second chunk should NOT start with the last word of first chunk
    if (chunksNoOverlap.length >= 2) {
      const firstWords = chunksNoOverlap[0].text.match(/\S+/g) || [];
      const tailWord = firstWords[firstWords.length - 1];
      const secondWords = chunksNoOverlap[1].text.match(/\S+/g) || [];
      // First word of chunk 1 should not be the last word of chunk 0
      expect(secondWords[0]).not.toBe(tailWord);
    }
  });

  // ---- Index continuity ----

  it('chunk indices are sequential starting from 0', () => {
    const text = generateWords(900, 'idx');
    const chunks = chunkText(text);
    chunks.forEach((chunk, i) => {
      expect(chunk.index).toBe(i);
    });
  });

  // ---- No empty chunks ----

  it('never produces empty or whitespace-only chunks', () => {
    const text = generateWords(600, 'val') + '\n\n\n\n' + generateWords(600, 'end');
    const chunks = chunkText(text);
    for (const chunk of chunks) {
      expect(chunk.text.trim().length).toBeGreaterThan(0);
    }
  });
});
