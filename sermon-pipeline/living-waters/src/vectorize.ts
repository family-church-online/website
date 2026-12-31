import type { ChunkCounts, ChunkToEmbed } from './types';
import { makeChunkId } from './utils';

const EMBED_MODEL = 'voyage-context-4';
const RERANK_MODEL = 'rerank-2.5-lite';
const EMBED_GROUP_LIMIT = 128;        // item-count safety cap
const EMBED_GROUP_MAX_WORDS = 20000;  // conservative token-budget cap — tune against Voyage's documented per-call limit for voyage-context-4
const INSERT_BATCH_SIZE = 500;        // Vectorize recommended batch size
const GET_BY_IDS_LIMIT = 20;         // undocumented Vectorize limit (observed: max 20 ids per call)

// ── Voyage embedding ──────────────────────────────────────────────────────────

// Split chunks into groups that fit within the word-budget cap.
// Splitting a sermon's chunks across groups means chunks in different groups
// lose cross-chunk contextualisation — acceptable degradation for oversized
// sermons vs a hard ingest failure.
function splitByWordBudget(chunks: ChunkToEmbed[]): ChunkToEmbed[][] {
  const groups: ChunkToEmbed[][] = [];
  let current: ChunkToEmbed[] = [];
  let currentWords = 0;

  for (const chunk of chunks) {
    const words = chunk.text.split(/\s+/).length;
    if (currentWords + words > EMBED_GROUP_MAX_WORDS && current.length > 0) {
      groups.push(current);
      current = [];
      currentWords = 0;
    }
    current.push(chunk);
    currentWords += words;
  }
  if (current.length > 0) groups.push(current);
  return groups;
}

// Embed chunks using voyage-context-4 contextual embedding.
// All chunks passed here are assumed to be from a single sermon (one document),
// so they are sent as one group — Voyage contextualises each chunk against its
// siblings rather than against a synthetic metadata string.
//
// Two safety caps applied: item count (EMBED_GROUP_LIMIT) and word budget
// (EMBED_GROUP_MAX_WORDS). Item-count batching runs first; word-budget
// splitting runs within each item batch.
//
// Response shape (empirically inferred from the pair-based format — verify on
// a real grouped call if behaviour seems wrong):
//   { data: [{ index: 0, data: [{ embedding: [...], index: 0 }, ...] }] }
//   data[0].data[i].embedding = embedding for the i-th text in the group.
export async function embedChunks(chunks: ChunkToEmbed[], apiKey: string): Promise<number[][]> {
  if (!chunks.length) return [];

  const allEmbeddings: number[][] = [];

  for (let i = 0; i < chunks.length; i += EMBED_GROUP_LIMIT) {
    const itemBatch = chunks.slice(i, i + EMBED_GROUP_LIMIT);
    for (const group of splitByWordBudget(itemBatch)) {
      const res = await fetch('https://api.voyageai.com/v1/contextualizedembeddings', {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: EMBED_MODEL,
          // One outer group = one document's chunks; Voyage contextualises each
          // chunk against the others in the same group.
          inputs: [group.map((c) => c.text)],
          input_type: 'document',
        }),
      });
      if (!res.ok) throw new Error(`Voyage embed error ${res.status}: ${await res.text()}`);

      const body = await res.json() as {
        data: { index: number; data: { embedding: number[]; index: number }[] }[];
      };
      // data[0] = the single group; data[0].data = one embedding per chunk, in order.
      const groupEmbeddings = body.data[0].data
        .sort((a, b) => a.index - b.index)
        .map((d) => d.embedding);
      allEmbeddings.push(...groupEmbeddings);
    }
  }

  return allEmbeddings;
}

// Embed a single query string.
// inputs: [[query]] — nested to match the grouped document shape; a bare
// string at the outer level is the wrong shape for this endpoint.
export async function embedQuery(query: string, apiKey: string): Promise<number[]> {
  const res = await fetch('https://api.voyageai.com/v1/contextualizedembeddings', {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: EMBED_MODEL, inputs: [[query]], input_type: 'query' }),
  });
  if (!res.ok) throw new Error(`Voyage embed error ${res.status}: ${await res.text()}`);

  const body = await res.json() as {
    data: { index: number; data: { embedding: number[]; index: number }[] }[];
  };
  return body.data[0].data[0].embedding;
}

// ── Voyage reranking ──────────────────────────────────────────────────────────

export async function rerank(
  query: string,
  documents: string[],
  apiKey: string,
  topK: number,
): Promise<{ index: number; score: number }[]> {
  if (!documents.length) return [];

  const res = await fetch('https://api.voyageai.com/v1/rerank', {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: RERANK_MODEL,
      query,
      documents,
      top_k: Math.min(topK, documents.length),
      return_documents: false,
    }),
  });
  if (!res.ok) throw new Error(`Voyage rerank error ${res.status}: ${await res.text()}`);

  const data = await res.json() as { data: { relevance_score: number; index: number }[] };
  return data.data.map(d => ({ index: d.index, score: d.relevance_score }));
}

// ── Vectorize read helpers ────────────────────────────────────────────────────

// getByIds is limited to 20 ids per call — batch automatically.
export async function getByIdsBatched(
  vectorize: VectorizeIndex,
  ids: string[],
): Promise<VectorizeVector[]> {
  const results: VectorizeVector[] = [];
  for (let i = 0; i < ids.length; i += GET_BY_IDS_LIMIT) {
    const batch = await vectorize.getByIds(ids.slice(i, i + GET_BY_IDS_LIMIT));
    results.push(...batch);
  }
  return results;
}

// ── Vectorize writes ──────────────────────────────────────────────────────────

// Delete a sermon's vectors using the deterministic ID scheme.
// The stored chunk_counts lets us reconstruct every ID without scanning.
// IDs below `keep` are left alone: the caller has just overwritten them.
export async function deleteSermonVectors(
  vectorize: VectorizeIndex,
  sermon_id: string,
  counts: ChunkCounts,
  keep: Partial<ChunkCounts> = {},
): Promise<void> {
  const ids: string[] = [];
  for (const [type, count] of Object.entries(counts) as [keyof ChunkCounts, number][]) {
    for (let i = keep[type] ?? 0; i < count; i++) {
      ids.push(makeChunkId(sermon_id, type, i));
    }
  }
  if (ids.length > 0) await vectorize.deleteByIds(ids);
}

// Uses upsert, not insert: insert silently keeps the old vector if the ID exists.
export async function storeVectors(
  vectorize: VectorizeIndex,
  chunks: ChunkToEmbed[],
  embeddings: number[][],
): Promise<void> {
  const vectors = chunks.map((c, i) => ({
    id: c.id,
    values: embeddings[i],
    metadata: c.metadata as unknown as Record<string, VectorizeVectorMetadataValue>,
  }));

  for (let i = 0; i < vectors.length; i += INSERT_BATCH_SIZE) {
    await vectorize.upsert(vectors.slice(i, i + INSERT_BATCH_SIZE));
  }
}

// Upsert vectors (same IDs, same embeddings, refreshed metadata).
// Used by the metadata-only refresh path — preserves embeddings from the index.
export async function upsertVectors(
  vectorize: VectorizeIndex,
  vectors: { id: string; values: number[]; metadata: Record<string, VectorizeVectorMetadataValue> }[],
): Promise<void> {
  for (let i = 0; i < vectors.length; i += INSERT_BATCH_SIZE) {
    await vectorize.upsert(vectors.slice(i, i + INSERT_BATCH_SIZE));
  }
}
