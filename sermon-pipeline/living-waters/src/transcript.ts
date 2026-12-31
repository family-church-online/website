import type { ChunkCounts } from './types';
import { getByIdsBatched } from './vectorize';
import { makeChunkId } from './utils';

// The whole transcript of one sermon, in order, rebuilt from the search index.
// Never returns part of a transcript: a missing section is an error.
export async function getTranscript(
  env: { DB: D1Database; VECTORIZE: VectorizeIndex },
  sermon_id: string,
): Promise<{ text: string } | { error: string }> {
  const row = await env.DB.prepare('SELECT title, speaker, date, scripture, chunk_counts FROM sermons WHERE id = ?')
    .bind(sermon_id)
    .first<{ title: string; speaker: string | null; date: string; scripture: string | null; chunk_counts: string | null }>();
  if (!row) return { error: 'Sermon not found' };

  const count = (JSON.parse(row.chunk_counts || '{}') as Partial<ChunkCounts>).transcript_section ?? 0;
  if (!count) return { error: 'This sermon has no transcript in search.' };

  const ids = Array.from({ length: count }, (_, i) => makeChunkId(sermon_id, 'transcript_section', i));
  const found = new Map((await getByIdsBatched(env.VECTORIZE, ids)).map(v => [v.id, v.metadata?.content as string | undefined]));
  const sections = ids.map(id => found.get(id));
  const missing = sections.filter(s => !s).length;
  if (missing) return { error: `${missing} of ${count} transcript sections are missing from search. Reload this sermon.` };

  const heading = [row.title, row.speaker, row.date, row.scripture].filter(Boolean).join(' | ');
  return { text: `${heading}\n\n${sections.join('\n\n')}` };
}
