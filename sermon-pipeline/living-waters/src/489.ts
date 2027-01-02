// 489 tools: the writing rules, and "check and save a draft". Saving never changes
// the 489 website; only 489-publish.ts does.
import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { Access, Env } from './types';
import { getByIdsBatched } from './vectorize';
import { makeChunkId } from './utils';
import { checkWeek, type Section } from './489-check';
import { fetchEsvText, fetchReadings } from './489-sources';
import { registerPublish } from './489-publish';
import { registerGuide } from './489-guide';

const DRAFT_BASE_URL = 'https://cflw.familychurch.online/489/draft';

const AUDIENCE = 'teenage field hockey players (13–18) in South Africa who attend 489, a hockey discipleship programme';

const WEEK_RULES = `You are preparing one week of content for ${AUDIENCE}, taken as closely as possible from ONE sermon.

BEFORE WRITING
- Check SERMONS ALREADY USED (listed above). When suggesting sermons, leave those out, or say when each was used. A repeat needs the person's clear yes.
- Ask which sermon (list_sermons, search or find_for_situation), what the week should help with, and any angle wanted. The start date is given above.
- Call get_transcript once and get_sermon once. Work only from this sermon.

PLAN
Seven days. Day 1 opens the big idea, days 2–6 take one idea each from the sermon (in the order it helps a teenager), day 7 pulls the week together with one thing to do. Each day's devotion and thought share that day's idea.

WRITE, for each of the 7 days
- DEVOTION: 140–160 words, 2–3 short paragraphs separated by a blank line. Speak to "you". Short sentences, simple words, warm and direct. Put the idea in a hockey setting (a penalty corner you missed, the bench, selection and trials, an umpire's call, a bad game, training in the heat, team-mates, a coach's feedback) without inventing stories about real people. End with one small thing to do today. Title: max 6 words.
- THOUGHT: "problem" (first person, max 15 words, a struggle a teen athlete would admit to), "answer" (max 30 words, what the sermon says the answer is, in plain teen language), the scripture that backs it, and "link" (rule 4).

RULES
1. Reword the speaker's ideas into teen-friendly language and a sports setting, but add NO teaching, doctrine, stories, statistics or claims that are not in the transcript. If the sermon does not say it, leave it out.
2. Every devotion and thought needs "evidence": the speaker's own sentences copied WORD FOR WORD from the transcript (8–30 consecutive words each, without the [mm:ss] markers, not running across two sections). Devotions need 2 quotes, thoughts need 1. The server checks every quote.
3. Scripture: ONLY the reference, one passage per item (like "Ephesians 2:8-9"), from the sermon's main scripture, its additional scriptures, or a verse the speaker quotes. Never type verse text; the server adds the ESV.
4. THE VERSE MUST VISIBLY BACK THE POINT. A teenager reads the problem, the answer and then the verse, and must see at once why that verse is there. So: (a) choose a verse that states the principle itself; (b) a story verse (a person being sent, a journey, a list of names) is allowed ONLY if the speaker draws this very lesson from it, and then the "answer" must name the person or use the verse's own key words; (c) never pick a verse just because it is in the sermon. "link" is ONE plain sentence (max 25 words) saying how the verse backs the answer, quoting or naming what in the verse does it. If you cannot write an honest link, choose a different verse.
5. No references to "the sermon", "the pastor" or church services. Plain text only: no markdown, bullets, emoji, curly or angle brackets.
6. The seven days must be clearly different from each other.

THEN
Call save_489_week_draft. If it lists problems, fix only those items and send all seven devotions and thoughts again. When it saves, give the preview link and say it is a draft that has NOT been published.`;

export const text = (t: string, isError = false) => ({ content: [{ type: 'text' as const, text: t }], ...(isError && { isError: true }) });

export const addDays = (ymd: string, n: number) => {
  const d = new Date(ymd + 'T12:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
// The Monday after today in South Africa (run on a Sunday, that is tomorrow)
export function nextMonday(now = new Date()) {
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Johannesburg', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
  const dow = new Date(today + 'T12:00:00Z').getUTCDay(); // 0 = Sunday
  return { today, monday: addDays(today, dow === 0 ? 1 : 8 - dow) };
}

export const isDate = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s) && !isNaN(Date.parse(s + 'T12:00:00Z')) && addDays(s, 0) === s;

// Full drafts are temporary: gone 60 days after the week ends (and never sooner than
// 60 days after saving). draft_history keeps which sermon was used when, for good.
export const EXPIRED = "date(start_date, '+66 days') < date('now') AND created_at < datetime('now', '-60 days')";

const clearExpired = (env: Env) => env.DB.prepare(`DELETE FROM drafts_489 WHERE ${EXPIRED}`).run();

async function usedSermons(env: Env) {
  const { results } = await env.DB.prepare('SELECT sermon_title, sermon_id, start_date, created_by FROM draft_history ORDER BY start_date')
    .all<{ sermon_title: string; sermon_id: string; start_date: string; created_by: string }>();
  return results.length
    ? results.map(r => `- ${r.sermon_title} (${r.sermon_id}): week of ${r.start_date}, saved by ${r.created_by}`).join('\n')
    : '- none yet';
}

// The weeks this sermon was used, if the week being saved is not already one of them
async function repeatOf(env: Env, sermonId: string, startDate: string) {
  const { results } = await env.DB.prepare('SELECT start_date FROM draft_history WHERE sermon_id = ? ORDER BY start_date')
    .bind(sermonId)
    .all<{ start_date: string }>();
  const weeks = results.map(r => r.start_date);
  return weeks.includes(startDate) ? [] : weeks;
}

export async function loadSermon(env: Env, id: string) {
  const row = await env.DB.prepare('SELECT title, speaker, date, chunk_counts FROM sermons WHERE id = ? AND review = 0')
    .bind(id)
    .first<{ title: string; speaker: string | null; date: string; chunk_counts: string | null }>();
  if (!row) throw new Error('Sermon not found.');
  const count: number = JSON.parse(row.chunk_counts || '{}').transcript_section ?? 0;
  const ids = Array.from({ length: count }, (_, i) => makeChunkId(id, 'transcript_section', i));
  const found = new Map((await getByIdsBatched(env.VECTORIZE, ids)).map(v => [v.id, v.metadata]));
  const sections: Section[] = ids.flatMap(i => {
    const m = found.get(i);
    return m?.content ? [{ text: String(m.content), start: Number(m.time_range_start) || 0 }] : [];
  });
  if (!count || sections.length !== count) throw new Error('The transcript of this sermon is not complete in search. Reload the sermon.');
  return { sermon: { id, title: row.title, speaker: row.speaker, date: row.date }, sections };
}

export function register489(server: McpServer, env: Env, access: Access, leaderName: string) {
  if (access === 'read') return;
  if (access === 'publish') registerPublish(server, env);
  registerGuide(server, env, access, leaderName);

  server.registerTool(
    'get_489_instructions',
    {
      description: 'How to write a week of 489 devotions and thoughts. Call this FIRST whenever someone asks for 489 content.',
      inputSchema: {},
    },
    async () => {
      const { today, monday } = nextMonday();
      await clearExpired(env);
      return text(`Today in South Africa is ${today}.
START DATE: Monday ${monday}, and the week ends the following Sunday. If the person asks for a different start date, use theirs: any date is allowed, and the seven days run from it.

SERMONS ALREADY USED:
${await usedSermons(env)}

${WEEK_RULES}`);
    },
  );

  const evidence = z.array(z.string()).describe('Word-for-word quotes from the transcript');
  const day = z.number().int().min(1).max(7);

  server.registerTool(
    'save_489_week_draft',
    {
      description:
        'Check a week of 489 devotions and thoughts and save it as a draft with a preview link. ' +
        'Adds the ESV text and daily readings. Does not publish. Refuses a sermon already used for another week. ' +
        'Call get_489_instructions first.',
      inputSchema: {
        sermon_id: z.string(),
        start_date: z.string().optional().describe('First day, YYYY-MM-DD. Leave out for next Monday; give it if the person asked for another date.'),
        allow_repeat: z.boolean().optional().describe('Set true ONLY when the person has been told when this sermon was used and asked to use it again.'),
        devotions: z.array(z.object({ day, title: z.string(), body: z.string(), scriptureRef: z.string(), evidence })),
        thoughts: z.array(z.object({ day, problem: z.string(), answer: z.string(), scriptureRef: z.string(), link: z.string(), evidence })),
      },
    },
    async ({ sermon_id, start_date: asked, allow_repeat, devotions, thoughts }) => {
      try {
        const start_date = asked ?? nextMonday().monday;
        if (!isDate(start_date)) return text(`"${start_date}" is not a date like 2027-01-25.`, true);
        if (!env.ESV_AUTH_TOKEN) return text('The ESV_AUTH_TOKEN secret is not set on the server.', true);

        if (!allow_repeat) {
          const weeks = await repeatOf(env, sermon_id, start_date);
          if (weeks.length) return text(`Not saved. This sermon was already used for the week of ${weeks.join(' and ')}. Tell the person. Save with allow_repeat only if they ask to use it again; otherwise choose another sermon.`, true);
        }

        const { sermon, sections } = await loadSermon(env, sermon_id);
        const week = checkWeek(devotions, thoughts, sections);
        if (week.problems.length) return text(`Not saved. Fix these and send the whole week again:\n- ${week.problems.join('\n- ')}`, true);

        const verses = new Map<string, string>();
        for (const ref of new Set([...week.devotions, ...week.thoughts].map(i => i.scriptureRef))) {
          const verse = await fetchEsvText(ref, env.ESV_AUTH_TOKEN);
          if (!verse) return text(`Not saved. The ESV has no text for "${ref}". Choose a correct reference.`, true);
          verses.set(ref, verse);
        }

        const dated = <T extends { day: number; scriptureRef: string }>(i: T) =>
          ({ ...i, date: addDays(start_date, i.day - 1), scriptureText: verses.get(i.scriptureRef)! });
        const dates = Array.from({ length: 7 }, (_, i) => addDays(start_date, i));
        const plans = await fetchReadings(dates);

        const id = crypto.randomUUID();
        const job = {
          version: 1,
          createdAt: new Date().toISOString(),
          sermon,
          startDate: start_date,
          devotions: week.devotions.map(d => ({ ...dated(d), readingPlans: { connected: plans[addDays(start_date, d.day - 1)] } })),
          thoughts: week.thoughts.map(dated),
        };
        // One full draft per week (the latest), and one history row per sermon and week.
        await env.DB.batch([
          env.DB.prepare("DELETE FROM drafts_489 WHERE kind = 'week' AND start_date = ?").bind(start_date),
          env.DB.prepare('INSERT INTO drafts_489 (id, kind, start_date, sermon_id, created_by, job) VALUES (?, ?, ?, ?, ?, ?)')
            .bind(id, 'week', start_date, sermon_id, leaderName, JSON.stringify(job)),
          env.DB.prepare(
            'INSERT INTO draft_history (sermon_id, start_date, sermon_title, created_by) VALUES (?, ?, ?, ?) ' +
              "ON CONFLICT (sermon_id, start_date) DO UPDATE SET created_by = excluded.created_by, created_at = datetime('now')",
          ).bind(sermon_id, start_date, sermon.title, leaderName),
        ]);
        await clearExpired(env);

        return text(`Draft saved, not published. Days: ${dates[0]} to ${dates[6]}. Preview: ${DRAFT_BASE_URL}/${id}`);
      } catch (err) {
        return text(`Not saved. ${(err as Error).message}`, true);
      }
    },
  );
}
