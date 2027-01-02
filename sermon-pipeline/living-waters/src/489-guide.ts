// The 489 Sunday leaders guide, from scripts/489-content.mjs: write, check by a
// second reader, preview, publish to /leaders/<date>/ on the 489 site.
import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { Access, Env } from './types';
import * as db from './db';
import { fetchEsvText } from './489-sources';
import { EXPIRED, addDays, isDate, loadSermon, nextMonday, text } from './489';
import { gitlab } from './489-publish';

type Section = { start: number; text: string };

const DRAFT_URL = 'https://cflw.familychurch.online/489/draft';
const LEADERS = 'src/content/today/leaders';

// Fixed wording, never written by the model.
const SAFEGUARDING = 'If someone shares something serious, do not probe in the group. Speak to a session leader straight afterwards.';
const STAY_BEHIND = 'Name the leaders who will stay behind afterwards for anyone who wants to talk or pray.';
const LEADER_TIPS = 'Ask, listen, and don’t fix. Anyone may pass. If someone gives the “right” church answer, ask: “What does that look like for you this week?” If one person dominates, invite someone else to go next.';

const dayName = (d: string) => new Date(d + 'T12:00:00Z').toLocaleDateString('en-ZA', { weekday: 'long', timeZone: 'UTC' });
const longDate = (d: string) => new Date(d + 'T12:00:00Z').toLocaleDateString('en-ZA', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
const sundayOnOrAfter = (d: string) => addDays(d, (7 - new Date(d + 'T12:00:00Z').getUTCDay()) % 7);
const wc = (s: unknown) => String(s ?? '').trim().split(/\s+/).filter(Boolean).length;
const norm = (s: unknown) => String(s ?? '').replace(/\[+\d{1,2}:\d{2}(?::\d{2})?\]+/g, ' ').toLowerCase()
  .replace(/[\u2018\u2019]/g, "'").replace(/[^a-z0-9' ]+/g, ' ').replace(/\s+/g, ' ').trim();
const mmss = (sec: number) => `${Math.floor(sec / 60)}:${String(Math.round(sec) % 60).padStart(2, '0')}`;
const REF_RE = /^(?:[1-3]\s)?[A-Z][A-Za-z]+(?:\s(?:of\s)?[A-Z][A-Za-z]+)*\s\d{1,3}(?::\d{1,3}(?:[-–]\d{1,3})?)?$/;

// Time of the marker nearest before the quote
export function quoteTime(sections: Section[], quote: string): string | null {
  const nq = norm(quote);
  const p = sections.find(x => norm(x.text).includes(nq));
  if (!p) return null;
  const bits = p.text.split(/\[+(\d{1,2}:\d{2}(?::\d{2})?)\]+/);
  let joined = '', time = mmss(p.start);
  const marks: [number, string][] = [];
  for (let i = 0; i < bits.length; i++) {
    if (i % 2) { time = bits[i]; continue; }
    const n = norm(bits[i]);
    if (!n) continue;
    marks.push([joined.length ? joined.length + 1 : 0, time]);
    joined += (joined ? ' ' : '') + n;
  }
  const at = joined.indexOf(nq);
  return marks.filter(([pos]) => pos <= at).pop()?.[1] ?? mmss(p.start);
}

function parseRef(r: unknown) {
  const m = String(r || '').trim().match(/^(.+?)\s(\d+)(?::(\d+)(?:[-–](\d+))?)?$/);
  if (!m) return null;
  const v1 = m[3] ? Number(m[3]) : 1, v2 = m[4] ? Number(m[4]) : m[3] ? v1 : 999;
  return { book: m[1].toLowerCase(), ch: Number(m[2]), v1, v2 };
}
const overlap = (a: unknown, b: unknown) => { const x = parseRef(a), y = parseRef(b); return !!(x && y && x.book === y.book && x.ch === y.ch && x.v1 <= y.v2 && y.v1 <= x.v2); };
const within = (a: unknown, b: unknown) => { const x = parseRef(a), y = parseRef(b); return !!(x && y && x.book === y.book && x.ch === y.ch && x.v1 >= y.v1 && x.v2 <= y.v2); };

// ── What is already on the site ──────────────────────────────────────────────
async function siteFile(env: Env, path: string): Promise<string | null> {
  const res = await fetch(`https://gitlab.com/api/v4/projects/family-church%2F489-astro/repository/files/${encodeURIComponent(path)}/raw?ref=HEAD`,
    { headers: { 'PRIVATE-TOKEN': env.GITLAB_TOKEN ?? '' } });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`The 489 site could not be read (GitLab ${res.status}). Check the GITLAB_TOKEN secret.`);
  return res.text();
}

type Day = { date: string; sermonId: string; text: string };

// The devotions and thoughts players read in the week that ends on the session day
async function readWeek(env: Env, sunday: string): Promise<Day[]> {
  const days = await Promise.all(Array.from({ length: 7 }, async (_, i) => {
    const date = addDays(sunday, i - 6);
    const [dev, th] = await Promise.all(['devotions', 'thoughts'].map(k => siteFile(env, `src/content/today/${k}/${date}.mdx`)));
    const field = (mdx: string | null, key: string): string => {
      const m = mdx?.match(new RegExp(`^${key}:\\s*(".*")\\s*$`, 'm'));
      try { return m ? JSON.parse(m[1]) : ''; } catch { return ''; }
    };
    const parts: string[] = [];
    if (dev) parts.push(`Devotion "${field(dev, 'title')}": ${dev.replace(/^---\r?\n[\s\S]*?\r?\n---/, '').trim()}`);
    if (th) parts.push(`Thought: ${field(th, 'problem')} ${field(th, 'answer')}`);
    return { date, sermonId: field(dev, 'sermonId') || field(th, 'sermonId'), text: parts.join('\n') };
  }));
  return days.filter(d => d.text);
}

async function lastWeekActions(env: Env, sunday: string): Promise<string[]> {
  const json = await siteFile(env, `${LEADERS}/${addDays(sunday, -7)}.json`);
  if (!json) return [];
  try { return (JSON.parse(json).actions ?? []).map((a: any) => a.text).filter(Boolean); } catch { return []; }
}

// ── The guide ────────────────────────────────────────────────────────────────
const evidence = z.array(z.string()).describe('Word-for-word quotes from the transcript');
const GUIDE = z.object({
  title: z.string(), passageRef: z.string(), keyVerseRef: z.string(), bigIdea: z.string(), open: z.string(),
  problem: z.object({
    questions: z.array(z.object({ ask: z.string(), followUp: z.string() })),
    why: z.object({ text: z.string(), evidence }),
    weekLink: z.object({ date: z.string(), quote: z.string(), ask: z.string() }).nullable(),
    gather: z.string(),
  }),
  truth: z.object({
    start: z.string(),
    story: z.object({ notes: z.string(), evidence }),
    readingRef: z.string(),
    main: z.object({ heading: z.string(), points: z.array(z.string()), evidence }),
    secondary: z.object({ heading: z.string(), notes: z.string(), evidence }).nullable(),
  }),
  respond: z.object({ readingRef: z.string().nullable(), readingNote: z.string().nullable() }),
  qa: z.array(z.object({ q: z.string(), kind: z.enum(['objection', 'clarify']), a: z.string(), point: z.enum(['main', 'secondary']), scriptureRef: z.string(), evidence })),
  actions: z.array(z.object({ text: z.string(), evidence })),
  prayer: z.string(),
});

const RULES = `SESSION: 55 minutes, open air, for teenagers and whoever comes with them. Open; 1. What is the problem? (20 min, one led group discussion that looks back honestly on the past week); 2. What is true from Scripture? (15 min preaching); 3. What do we need to do? (15 min: a short reading, questions from the groups, a resolve, prayer).

BEFORE WRITING
- Show the person the main points below, say which one the message leans on most, and ask them to pick the MAIN point and, if they want, a SECONDARY point. If the secondary cannot support the main one without forcing a link, say so and ask again.
- Call get_transcript for this sermon and read all of it.

RULES
1. Follow the sermon closely. Add no teaching, story, statistic or claim that is not in the transcript. Use the preacher's own illustration and words where you can.
2. Everything serves the chosen point or points. Leave out other points unless they directly support these.
3. THE PROBLEM MUST LEAD TO THE TRUTH. Exactly 3 questions that go deeper each time: question 1 is about an everyday experience from the past week; question 2 is about what people rely on; question 3 reaches the DEEPER problem that the sermon itself names and that the main point answers. All three are about life (school, home, friends, pressure, sport), answerable by someone who has not heard the message. Do not assume anyone plays hockey. "why" tells leaders what deeper problem the sermon names.
4. WEEK LINK: copy 6–30 words EXACTLY from one day's devotion or thought below that connects with question 1, give that day's date, and say in "ask" how the leader uses it. null if there are none below.
5. EACH STORY AND EACH READING ONCE. "start" picks up what the groups said and tells no story. The illustration goes in "story" only. "truth.readingRef" is read once. Main points may refer back to the story in a few words but never retell it.
6. If part of the passage shows how people responded, put those verses in "respond.readingRef" for part 3. They must not overlap "truth.readingRef". Otherwise null.
7. Q&A: exactly 4. At least 3 are "objection": a doubt a teenager would really raise. Answer ONLY from what the preacher said; if the transcript cannot answer it, do not ask it. Never restate the big idea as a question. At most 2 on the secondary point.
8. 1 or 2 actions from the preacher's application, answering the main point first.
9. Where the preacher said something was possible or uncertain, keep it uncertain.
10. "evidence" is the preacher's own words copied WORD FOR WORD from the transcript (8–30 consecutive words, no time markers). 1 or 2 quotes each.
11. Scripture: references only; the server adds the ESV. Each Q&A verse must visibly back its answer.
12. Do not write about who stays behind, safeguarding or tips for group leaders: fixed wording is added.
13. The page is public: no personal names of people in the congregation or family, no private details. Plain text only, short sentences.

LENGTHS (maximum words): title 8; bigIdea 30; open 30; each question and follow-up 25; why 45; weekLink.ask 25; gather 30; truth.start 45; story 70; main heading 8; 4–5 main points of 45 each; secondary heading 8, notes 40–90; readingNote 25; Q&A q 20, a 55; each action 35; prayer 80.

THEN call save_489_guide_draft with main_point and secondary_point (0 for none). If it lists problems, fix only those and send the whole guide again. When it saves, give the preview link and the draft id, and tell the person it still needs the independent check: in a NEW chat they say "Check the 489 guide draft <id>".`;

// Mechanical checks. Adds verified quotes (with their time in the sermon) to each item.
function checkGuide(g: any, sections: Section[], week: Day[], hasSecondary: boolean) {
  const problems: string[] = [];
  const bad = (id: string, issue: string) => problems.push(`${id}: ${issue}`);
  const len = (id: string, v: unknown, max: number, min = 1) => { const n = wc(v); if (n < min || n > max) bad(id, `must be ${min}–${max} words (was ${n})`); };
  const quotes = (id: string, item: any) => {
    item.verified = [];
    for (const q of item.evidence ?? []) {
      const n = wc(q), at = n >= 6 && n <= 45 ? quoteTime(sections, q) : null;
      if (at) item.verified.push({ text: q.replace(/\[+\d{1,2}:\d{2}(?::\d{2})?\]+/g, '').trim(), at });
      else bad(id, `quote not found word for word in the transcript (6–45 words): "${q.slice(0, 60)}…"`);
    }
    if (!item.verified.length) bad(id, 'needs a quote found word for word in the transcript');
  };
  const ref = (id: string, v: unknown) => { if (!REF_RE.test(String(v ?? ''))) bad(id, `"${v}" is not a plain reference like "Luke 2:10-11"`); };

  len('title', g.title, 10); len('bigIdea', g.bigIdea, 36); len('open', g.open, 38);
  ref('passageRef', g.passageRef); ref('keyVerseRef', g.keyVerseRef);
  const p = g.problem;
  if (p.questions.length !== 3) bad('problem', 'needs exactly 3 questions');
  p.questions.forEach((x: any, i: number) => { len(`question${i + 1}`, x.ask, 30); len(`question${i + 1}`, x.followUp, 30); });
  len('why', p.why.text, 55); quotes('why', p.why);
  if (!week.length) p.weekLink = null;
  else {
    const day = week.find(d => d.date === p.weekLink?.date);
    if (!day) bad('weekLink', `needs a date from this week (${week.map(d => d.date).join(', ')})`);
    else {
      len('weekLink', p.weekLink.quote, 30, 6); len('weekLink', p.weekLink.ask, 30);
      if (!norm(day.text).includes(norm(p.weekLink.quote))) bad('weekLink', 'quote not found word for word in that day\'s devotion or thought');
    }
  }
  len('gather', p.gather, 36);
  const t = g.truth;
  len('truthStart', t.start, 55); len('story', t.story.notes, 85, 15); quotes('story', t.story); ref('truthReading', t.readingRef);
  if (t.main.points.length < 3 || t.main.points.length > 6) bad('main', 'needs 3–6 preaching points');
  t.main.points.forEach((x: string) => len('main', x, 55, 4));
  len('main', t.main.heading, 10); quotes('main', t.main);
  if (!hasSecondary) t.secondary = null;
  else if (!t.secondary) bad('secondary', 'missing');
  else { len('secondary', t.secondary.heading, 10); len('secondary', t.secondary.notes, 110, 30); quotes('secondary', t.secondary); }
  const r = g.respond;
  if (r.readingRef) {
    ref('respond', r.readingRef); len('respond', r.readingNote, 30);
    if (overlap(r.readingRef, t.readingRef)) bad('respond', 'overlaps the first reading; each verse is read once');
  } else r.readingNote = null;
  if (g.qa.length !== 4) bad('qa', 'needs exactly 4 items');
  if (g.qa.filter((x: any) => x.kind === 'objection').length < 3) bad('qa', 'at least 3 must be real objections');
  if (g.qa.filter((x: any) => x.point === 'secondary').length > (hasSecondary ? 2 : 0)) bad('qa', 'too many on the secondary point');
  g.qa.forEach((x: any, i: number) => { len(`qa${i + 1}`, x.q, 26); len(`qa${i + 1}`, x.a, 65); ref(`qa${i + 1}`, x.scriptureRef); quotes(`qa${i + 1}`, x); });
  if (g.actions.length < 1 || g.actions.length > 2) bad('actions', 'needs 1 or 2');
  g.actions.forEach((x: any, i: number) => { len(`action${i + 1}`, x.text, 42); quotes(`action${i + 1}`, x); });
  len('prayer', g.prayer, 95);
  return problems;
}

async function addVerses(g: any, token: string): Promise<string[]> {
  const problems: string[] = [], cache = new Map<string, string>();
  const get = async (r: string) => {
    if (!cache.has(r)) cache.set(r, await fetchEsvText(r, token));
    if (!cache.get(r)) problems.push(`The ESV has no text for "${r}"`);
    return cache.get(r)!;
  };
  g.truth.readingText = await get(g.truth.readingRef);
  g.respond.readingText = g.respond.readingRef ? await get(g.respond.readingRef) : '';
  g.keyVerseText = await get(g.keyVerseRef);
  for (const x of g.qa) x.scriptureText = await get(x.scriptureRef);
  return problems;
}

// The statements the second reader judges one by one
function guideItems(g: any) {
  const items: [string, string][] = [['bigIdea', g.bigIdea], ['open', g.open]];
  g.problem.questions.forEach((x: any, i: number) => items.push([`question${i + 1}`, `${x.ask} / ${x.followUp}`]));
  items.push(['why', g.problem.why.text]);
  if (g.problem.weekLink) items.push(['weekLink', `From ${g.problem.weekLink.date}: "${g.problem.weekLink.quote}" — ${g.problem.weekLink.ask}`]);
  items.push(['gather', g.problem.gather], ['truthStart', g.truth.start], ['story', g.truth.story.notes],
    ['main', `${g.truth.main.heading}: ${g.truth.main.points.join(' | ')}`]);
  if (g.truth.secondary) items.push(['secondary', `${g.truth.secondary.heading}: ${g.truth.secondary.notes}`]);
  if (g.respond.readingRef) items.push(['respond', `${g.respond.readingRef}: ${g.respond.readingNote}`]);
  g.qa.forEach((x: any, i: number) => items.push([`qa${i + 1}`, `(${x.kind}) Q: ${x.q} A: ${x.a} (verse: ${x.scriptureRef})`]));
  g.actions.forEach((x: any, i: number) => items.push([`action${i + 1}`, x.text]));
  items.push(['prayer', g.prayer]);
  return items.map(([id, t]) => ({ id, text: t }));
}

// What the website reads (same shape as the old script, version 2)
export function guideContentJson(job: any) {
  const g = job.guide;
  const qt = (it: any) => { const v = it?.verified?.[0]; return v ? { text: v.text, at: v.at } : null; };
  const holding = (r: string) => within(r, g.truth.readingRef) ? 'the first reading'
    : g.respond.readingRef && within(r, g.respond.readingRef) ? 'the reading in part 3' : null;
  return {
    version: 2, date: job.date, sermonId: job.sermonId, title: g.title, passageRef: g.passageRef,
    keyVerseRef: g.keyVerseRef, keyVerseText: g.keyVerseText || '', keyVerseIn: holding(g.keyVerseRef),
    bigIdea: g.bigIdea, open: g.open, stayBehind: STAY_BEHIND, followUp: job.followUp, leaderTips: LEADER_TIPS, safeguarding: SAFEGUARDING,
    problem: {
      questions: g.problem.questions.map((x: any) => ({ ask: x.ask, followUp: x.followUp })),
      weekLink: g.problem.weekLink ? { date: g.problem.weekLink.date, day: dayName(g.problem.weekLink.date), quote: g.problem.weekLink.quote, ask: g.problem.weekLink.ask } : null,
      why: g.problem.why.text, whyQuote: qt(g.problem.why), gather: g.problem.gather,
    },
    truth: {
      start: g.truth.start, story: g.truth.story.notes, storyQuote: qt(g.truth.story),
      reading: { ref: g.truth.readingRef, text: g.truth.readingText || '' },
      main: { heading: g.truth.main.heading, points: g.truth.main.points, notes: g.truth.main.points.join(' '), quote: qt(g.truth.main) },
      secondary: g.truth.secondary ? { heading: g.truth.secondary.heading, notes: g.truth.secondary.notes, quote: qt(g.truth.secondary) } : null,
    },
    respond: g.respond.readingRef ? { reading: { ref: g.respond.readingRef, text: g.respond.readingText || '' }, note: g.respond.readingNote } : null,
    qa: g.qa.map((x: any) => ({ q: x.q, a: x.a, kind: x.kind, point: x.point, scriptureRef: x.scriptureRef, scriptureText: x.scriptureText || '', scriptureIn: holding(x.scriptureRef), quote: qt(x) })),
    actions: g.actions.map((a: any) => ({ text: a.text })),
    prayer: g.prayer,
    passageText: g.truth.readingText || '',
  };
}

const h = (s: unknown) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export function guideHtml(job: any, by: string): string {
  const g = guideContentJson(job);
  const quote = (q: any) => (q ? `<p class="q">“${h(q.text)}” (${h(q.at)})</p>` : '');
  const verse = (r: string, t: string) => `<p class="v">${h(t)} <b>${h(r)} (ESV)</b></p>`;
  const status = !job.check ? 'NOT YET CHECKED by a second reader.'
    : job.check.passed ? `Checked by a second reader (${job.check.by}).`
    : `FAILED the check: ${job.check.failures.join('; ')}`;
  const wl = g.problem.weekLink;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex"><title>489 draft: leaders guide ${h(g.date)}</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:720px;margin:0 auto;padding:16px}h2{font-size:18px;border-bottom:2px solid #000;margin-top:24px}.v{margin-left:14px}.q{font-style:italic;margin-left:14px;color:#444}.s{border:2px solid #000;padding:8px}</style></head><body>
<h1>DRAFT: ${h(g.title)}</h1><p>${h(longDate(g.date))} · ${h(g.passageRef)} · Saved by ${h(by)}. Not published.</p><p class="s">${h(status)}</p>
<p><b>Big idea:</b> ${h(g.bigIdea)}</p>${verse(g.keyVerseRef, g.keyVerseText)}
<h2>Open</h2><p>Welcome and pray. Then say: “${h(g.open)}”</p><p>${h(STAY_BEHIND)}</p>
${g.followUp.length ? `<p><b>Last Sunday we chose:</b></p><ul>${g.followUp.map((a: string) => `<li>${h(a)}</li>`).join('')}</ul>` : ''}
<h2>1. What’s the problem?</h2><p>${h(LEADER_TIPS)}</p>
<ol>${g.problem.questions.map((x: any, i: number) => `<li><b>${h(x.ask)}</b><br><i>If quiet:</i> ${h(x.followUp)}${i === 0 && wl ? `<br><i>From ${h(wl.day)}:</i> “${h(wl.quote)}” ${h(wl.ask)}` : ''}</li>`).join('')}</ol>
<p><b>Gather:</b> ${h(g.problem.gather)}</p><p><i>Why question 3:</i> ${h(g.problem.why)}</p>${quote(g.problem.whyQuote)}<p><b>${h(SAFEGUARDING)}</b></p>
<h2>2. What’s true from Scripture?</h2><h3>Start with them</h3><p>${h(g.truth.start)}</p>
<h3>The story</h3><p>${h(g.truth.story)}</p>${quote(g.truth.storyQuote)}
<h3>Read ${h(g.truth.reading.ref)}</h3>${verse(g.truth.reading.ref, g.truth.reading.text)}
<h3>${h(g.truth.main.heading)}</h3><ul>${g.truth.main.points.map((x: string) => `<li>${h(x)}</li>`).join('')}</ul>${quote(g.truth.main.quote)}
${g.truth.secondary ? `<h3>${h(g.truth.secondary.heading)}</h3><p>${h(g.truth.secondary.notes)}</p>${quote(g.truth.secondary.quote)}` : ''}
<h2>3. What do we need to do?</h2>
${g.respond ? `<h3>Read ${h(g.respond.reading.ref)}</h3><p>${h(g.respond.note)}</p>${verse(g.respond.reading.ref, g.respond.reading.text)}` : ''}
<h3>Questions from the groups</h3>${g.qa.map((x: any) => `<p><b>${h(x.q)}</b><br>${h(x.a)}</p>${verse(x.scriptureRef, x.scriptureText)}${quote(x.quote)}`).join('')}
<h3>Resolve</h3><ul>${g.actions.map((x: any) => `<li>${h(x.text)}</li>`).join('')}</ul>
<h3>Pray</h3><p>${h(g.prayer)}</p></body></html>`;
}

type Row = { id: string; job: string; created_by: string; created_at: string; start_date: string };
const findDraft = (env: Env, column: 'id' | 'start_date', value: string) =>
  env.DB.prepare(`SELECT id, job, created_by, created_at, start_date FROM drafts_489 WHERE kind = 'guide' AND ${column} = ? AND NOT (${EXPIRED})`)
    .bind(value).first<Row>();

export function registerGuide(server: McpServer, env: Env, access: Access, leaderName: string) {
  const guard = async (fn: () => Promise<ReturnType<typeof text>>) => {
    try {
      if (!env.GITLAB_TOKEN) return text('The GITLAB_TOKEN secret is not set on the server.', true);
      return await fn();
    } catch (err) { return text(`${(err as Error).message}`, true); }
  };

  server.registerTool(
    'get_489_guide_instructions',
    {
      description: 'How to write the 489 Sunday leaders guide. Call this FIRST when asked for a leaders guide.',
      inputSchema: {
        session_date: z.string().optional().describe('The Sunday, YYYY-MM-DD. Leave out for the next Sunday without a guide.'),
        sermon_id: z.string().optional().describe('Only if the person wants a sermon other than the week\'s.'),
      },
    },
    async ({ session_date, sermon_id }) => guard(async () => {
      let sunday = session_date;
      if (!sunday) {
        sunday = sundayOnOrAfter(nextMonday().today);
        for (let i = 0; i < 4 && await siteFile(env, `${LEADERS}/${sunday}.json`); i++) sunday = addDays(sunday, 7);
      }
      if (!isDate(sunday)) return text(`"${sunday}" is not a date like 2027-01-10.`, true);
      const week = await readWeek(env, sunday);
      let id = sermon_id ?? week.map(d => d.sermonId).filter(Boolean).pop();
      id ??= (await env.DB.prepare('SELECT sermon_id FROM draft_history WHERE start_date BETWEEN ? AND ? ORDER BY start_date DESC')
        .bind(addDays(sunday, -6), sunday).first<{ sermon_id: string }>())?.sermon_id;
      if (!id) return text(`No devotions were found for the week ending ${sunday}. Ask which sermon the guide is for, then call again with sermon_id.`, true);
      const s = await db.getSermon(env.DB, id);
      if (!s) return text(`Sermon "${id}" not found.`, true);
      if (!s.main_points?.length) return text(`"${s.title}" has no main points in Living Waters, so a guide cannot be built on it.`, true);
      const same = week.filter(d => d.sermonId === id);
      const existing = await siteFile(env, `${LEADERS}/${sunday}.json`);
      return text(`LEADERS GUIDE for ${longDate(sunday)} (session_date ${sunday})${existing ? ' — a guide for this date is ALREADY on the site; tell the person' : ''}
Sermon: "${s.title}" (sermon_id ${id}), passage ${s.scripture}.
Other passages listed: ${(s.additional_scriptures ?? []).map((a: any) => a.ref).join('; ') || 'none'}

MAIN POINTS:
${s.main_points.map((p: any, i: number) => `${i + 1}. ${p.title} — ${p.body}`).join('\n')}

THE SERMON'S APPLICATION (the actions must come from this):
${(s.application ?? []).map((a: string) => `- ${a}`).join('\n') || 'none listed; use what the preacher asks people to do in the transcript'}

${RULES}

THIS WEEK'S DEVOTIONS AND THOUGHTS (from this sermon):
${same.map(d => `[${d.date}, ${dayName(d.date)}]\n${d.text}`).join('\n\n') || 'none — set weekLink to null'}`);
    }),
  );

  server.registerTool(
    'save_489_guide_draft',
    {
      description: 'Check a 489 leaders guide and save it as a draft with a preview link. Does not publish. Call get_489_guide_instructions first.',
      inputSchema: {
        session_date: z.string(), sermon_id: z.string(),
        main_point: z.number().int().min(1), secondary_point: z.number().int().min(0).describe('0 for none'),
        guide: GUIDE,
      },
    },
    async ({ session_date, sermon_id, main_point, secondary_point, guide }) => guard(async () => {
      if (!isDate(session_date)) return text(`"${session_date}" is not a date like 2027-01-10.`, true);
      if (!env.ESV_AUTH_TOKEN) return text('The ESV_AUTH_TOKEN secret is not set on the server.', true);
      const s = await db.getSermon(env.DB, sermon_id);
      const main = s?.main_points?.[main_point - 1];
      const second = secondary_point ? s?.main_points?.[secondary_point - 1] : null;
      if (!s || !main || (secondary_point && (!second || secondary_point === main_point))) return text('Not saved. The sermon or the point numbers are wrong.', true);
      const { sections } = await loadSermon(env, sermon_id);
      const week = (await readWeek(env, session_date)).filter(d => d.sermonId === sermon_id);
      const g: any = structuredClone(guide);
      let problems = checkGuide(g, sections, week, !!second);
      if (!problems.length) problems = await addVerses(g, env.ESV_AUTH_TOKEN);
      if (problems.length) return text(`Not saved. Fix these and send the whole guide again:\n- ${problems.join('\n- ')}`, true);

      const id = crypto.randomUUID();
      const job = { version: 1, sermonId: sermon_id, date: session_date, main: main.title, secondary: second?.title ?? null,
        followUp: await lastWeekActions(env, session_date), guide: g, check: null };
      await env.DB.batch([
        env.DB.prepare("DELETE FROM drafts_489 WHERE kind = 'guide' AND start_date = ?").bind(session_date),
        env.DB.prepare('INSERT INTO drafts_489 (id, kind, start_date, sermon_id, created_by, job) VALUES (?, ?, ?, ?, ?, ?)')
          .bind(id, 'guide', session_date, sermon_id, leaderName, JSON.stringify(job)),
      ]);
      return text(`Draft saved, not published and NOT YET CHECKED. Preview: ${DRAFT_URL}/${id}
Draft id: ${id}
Tell the person: open a NEW chat and say "Check the 489 guide draft ${id}".`);
    }),
  );

  server.registerTool(
    'get_489_guide_check',
    {
      description: 'For the independent check of a saved leaders guide. Use only in a chat that did NOT write the guide; if this chat wrote it, ask the person to start a new chat instead.',
      inputSchema: { draft_id: z.string() },
    },
    async ({ draft_id }) => guard(async () => {
      const row = await findDraft(env, 'id', draft_id);
      if (!row) return text('No such guide draft. It may have been replaced by a newer one.', true);
      const job = JSON.parse(row.job), g = job.guide;
      const { sections } = await loadSermon(env, job.sermonId);
      const s = await db.getSermon(env.DB, job.sermonId);
      return text(`You are CHECKING a leaders guide that someone else wrote. Be strict. Judge each item against the sermon transcript below, then call submit_489_guide_check with one result for EVERY item. Do not rewrite the guide.

MAIN point: ${job.main}
${job.secondary ? `SECONDARY point: ${job.secondary}` : 'No secondary point.'}
THE SERMON'S APPLICATION: ${JSON.stringify(s?.application ?? [])}

An item FAILS if: it states something the transcript does not say; it goes further than the preacher did or drops his caution; it drifts from the chosen point(s); an action is not in the preacher's application; a discussion question assumes hockey or needs the message to be heard first; or a verse does not visibly back its answer.
Also FAIL: "question3" if the three questions stop at the surface problem and do not reach the deeper problem that the main preaching answers; "main" if it retells the story or rereads the passage; "truthStart" if it tells the story; a Q&A item marked objection that only restates the big idea or is not a doubt a teenager would raise; "weekLink" if it does not connect with question 1.
Questions and prayers need not be quotations, but must stay on the point and add no teaching.

ITEMS:
${JSON.stringify(guideItems(g), null, 1)}

VERSES (ESV):
truthReading — ${g.truth.readingRef}: ${g.truth.readingText}
${g.respond.readingRef ? `respond — ${g.respond.readingRef}: ${g.respond.readingText}\n` : ''}${g.qa.map((x: any, i: number) => `qa${i + 1} — ${x.scriptureRef}: ${x.scriptureText}`).join('\n')}

TRANSCRIPT:
${sections.map(x => x.text).join('\n')}`);
    }),
  );

  server.registerTool(
    'submit_489_guide_check',
    {
      description: 'Record the result of the independent check. Use only after get_489_guide_check.',
      inputSchema: { draft_id: z.string(), results: z.array(z.object({ id: z.string(), ok: z.boolean(), reason: z.string().optional() })) },
    },
    async ({ draft_id, results }) => guard(async () => {
      const row = await findDraft(env, 'id', draft_id);
      if (!row) return text('No such guide draft. It may have been replaced by a newer one.', true);
      const job = JSON.parse(row.job);
      const failures = guideItems(job.guide).flatMap(it => {
        const all = results.filter(r => r.id === it.id);
        if (all.length && all.every(r => r.ok)) return [];
        return [`${it.id}: ${all.length ? all.find(r => !r.ok)?.reason || 'failed' : 'was not checked'}`];
      });
      job.check = { passed: !failures.length, failures, by: leaderName, at: new Date().toISOString() };
      await env.DB.prepare('UPDATE drafts_489 SET job = ? WHERE id = ?').bind(JSON.stringify(job), draft_id).run();
      return text(failures.length
        ? `The guide FAILED the check:\n- ${failures.join('\n- ')}\nGive the person this list. The guide is fixed and saved again in the chat that wrote it, then checked again.`
        : `The guide passed the check. Preview: ${DRAFT_URL}/${draft_id}\nSomeone with publish access can now publish it.`);
    }),
  );

  if (access !== 'publish') return;

  server.registerTool(
    'publish_489_guide',
    {
      description: 'Publish a checked 489 leaders guide to the live site. Use ONLY when asked. Call first without draft_id to show which draft is waiting, and again with draft_id once the person confirms.',
      inputSchema: {
        session_date: z.string().describe('The Sunday, YYYY-MM-DD'), draft_id: z.string().optional(),
        replace_existing: z.boolean().optional().describe('Set true ONLY if the person asked to overwrite the guide on the site.'),
      },
    },
    async ({ session_date, draft_id, replace_existing }) => guard(async () => {
      const row = await findDraft(env, 'start_date', session_date);
      if (!row) return text(`There is no saved guide for ${session_date}.`, true);
      const job = JSON.parse(row.job);
      if (!job.check?.passed) return text(`Not published. This guide has not passed the independent check. In a new chat: "Check the 489 guide draft ${row.id}".`, true);
      if (draft_id !== row.id) {
        return text(`Not published yet. Guide "${job.guide.title}" for ${session_date}, saved by ${row.created_by}, checked by ${job.check.by}.
Preview: ${DRAFT_URL}/${row.id}
Ask the person to confirm, then call again with draft_id "${row.id}".`);
      }
      const path = `${LEADERS}/${session_date}.json`;
      const there = (await siteFile(env, path)) !== null;
      if (there && !replace_existing) return text(`Not published. There is already a guide on the site for ${session_date}. Ask whether to replace it.`, true);
      const { default_branch: branch } = await (await gitlab(env, '')).json() as { default_branch: string };
      await gitlab(env, '/repository/commits', {
        method: 'POST',
        body: JSON.stringify({ branch, commit_message: `content: 489 leaders guide for ${session_date}`,
          actions: [{ action: there ? 'update' : 'create', file_path: path, content: JSON.stringify(guideContentJson(job), null, 2) }] }),
      });
      return text(`Published. The site rebuilds now; in a few minutes it is at https://489.info/leaders/${session_date}/`);
    }),
  );
}
