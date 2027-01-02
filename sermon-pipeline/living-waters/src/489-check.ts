// The checks from scripts/489-content.mjs: word counts, plain references, and
// quotes that must be found word for word in the sermon transcript.

const DEVOTION_MIN = 125, DEVOTION_MAX = 180;
const THOUGHT_PROBLEM_MAX = 18, THOUGHT_ANSWER_MAX = 32;

export type Section = { start: number; text: string };
export type Quote = { text: string; at: string };
export type Devotion = { day: number; title: string; body: string; scriptureRef: string; evidence: string[] };
export type Thought = { day: number; problem: string; answer: string; scriptureRef: string; link: string; evidence: string[] };

const REF_RE = /^(?:[1-3]\s)?[A-Z][A-Za-z]+(?:\s(?:of\s)?[A-Z][A-Za-z]+)*\s\d{1,3}(?::\d{1,3}(?:[-–]\d{1,3})?(?:,\s?\d{1,3}(?:[-–]\d{1,3})?)*)?$/;
const wc = (s: string) => s.trim().split(/\s+/).filter(Boolean).length;
const clean = (s: string) => s.replace(/[{}<>*`]/g, '').replace(/[ \t]+\n/g, '\n').trim();

function norm(s: string): string {
  return s.replace(/\[+\d{1,2}:\d{2}(?::\d{2})?\]+/g, ' ')
    .toLowerCase()
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[^a-z0-9' ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}
const mmss = (sec: number) => {
  const s = Math.max(0, Math.round(sec));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

function checkEvidence(evidence: string[], sections: Section[], need: number, issues: string[]): Quote[] {
  const good: Quote[] = [];
  for (const quote of evidence) {
    const q = norm(quote);
    const words = q ? q.split(' ').length : 0;
    if (words < 6 || words > 45) { issues.push(`evidence must be 6–45 words (was ${words})`); continue; }
    const hit = sections.find(s => norm(s.text).includes(q));
    if (hit) good.push({ text: quote.trim(), at: mmss(hit.start) });
    else issues.push(`evidence not found word for word in the transcript: "${quote.slice(0, 70)}…"`);
  }
  if (good.length < need) issues.push(`needs at least ${need} verified evidence quote(s), has ${good.length}`);
  return good;
}

function checkRef(ref: string, issues: string[]) {
  if (!REF_RE.test(ref)) issues.push(`scriptureRef "${ref}" is not a plain reference like "Ephesians 2:8-9"`);
}

function checkDevotion(d: Devotion, sections: Section[]) {
  const issues: string[] = [];
  const item = { ...d, title: clean(d.title), body: clean(d.body), scriptureRef: d.scriptureRef.trim() };
  const t = wc(item.title);
  if (!t || t > 8) issues.push(`title must be 1–8 words (was ${t})`);
  const w = wc(item.body);
  if (w < DEVOTION_MIN || w > DEVOTION_MAX) issues.push(`body must be about 150 words (${DEVOTION_MIN}–${DEVOTION_MAX}), was ${w}`);
  checkRef(item.scriptureRef, issues);
  const verified = checkEvidence(item.evidence, sections, 2, issues);
  return { item: { ...item, verified }, issues };
}

function checkThought(th: Thought, sections: Section[]) {
  const issues: string[] = [];
  const item = { ...th, problem: clean(th.problem), answer: clean(th.answer), link: clean(th.link), scriptureRef: th.scriptureRef.trim() };
  const l = wc(item.link);
  if (l < 5 || l > 32) issues.push('link must be one plain sentence (5–25 words) saying how the verse backs the answer');
  if (!item.problem || wc(item.problem) > THOUGHT_PROBLEM_MAX) issues.push(`problem must be 1–${THOUGHT_PROBLEM_MAX} words (was ${wc(item.problem)})`);
  if (!item.answer || wc(item.answer) > THOUGHT_ANSWER_MAX) issues.push(`answer must be 1–${THOUGHT_ANSWER_MAX} words (was ${wc(item.answer)})`);
  checkRef(item.scriptureRef, issues);
  const verified = checkEvidence(item.evidence, sections, 1, issues);
  return { item: { ...item, verified }, issues };
}

export function checkWeek(devotions: Devotion[], thoughts: Thought[], sections: Section[]) {
  const problems: string[] = [];
  const pick = <T extends { day: number }, R>(kind: string, list: T[], check: (i: T, s: Section[]) => { item: R; issues: string[] }) => {
    const items: R[] = [];
    if (list.length !== 7) problems.push(`${kind}: needs exactly 7 (has ${list.length})`);
    for (let day = 1; day <= 7; day++) {
      const found = list.find(i => i.day === day);
      if (!found) { problems.push(`${kind} day ${day}: missing`); continue; }
      const { item, issues } = check(found, sections);
      if (issues.length) problems.push(`${kind} day ${day}: ${issues.join('; ')}`);
      items.push(item);
    }
    return items;
  };
  return {
    devotions: pick('devotion', devotions, checkDevotion),
    thoughts: pick('thought', thoughts, checkThought),
    problems,
  };
}
