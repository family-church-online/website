// The preview page for a saved draft. Anyone with the link can read it.
import type { Env } from './types';
import { EXPIRED } from './489';
import { guideHtml } from './489-guide';

const h = (s: unknown) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const dayName = (ymd: string) => new Date(ymd + 'T12:00:00Z').toLocaleDateString('en-ZA', { weekday: 'long', timeZone: 'UTC' });

export function draftHtml(job: any, by: string): string {
  const days = job.devotions.map((d: any, i: number) => {
    const t = job.thoughts[i];
    const readings = Object.values(d.readingPlans?.connected ?? {}).flat()
      .map((l: any) => (String(l.url).startsWith('https://') ? `<a href="${h(l.url)}">${h(l.ref)}</a>` : h(l.ref))).join('; ');
    return `<h2>${h(dayName(d.date))} ${h(d.date)}: ${h(d.title)}</h2>
${d.body.split(/\n\s*\n/).map((p: string) => `<p>${h(p)}</p>`).join('')}
<p class="v">${h(d.scriptureText)} <b>${h(d.scriptureRef)} (ESV)</b></p>
<p><small>Sermon times: ${h(d.verified.map((v: any) => v.at).join(', '))}<br>Readings: ${readings}</small></p>
<div class="t"><p><b>Thought</b><br>Problem: ${h(t.problem)}<br>Answer: ${h(t.answer)}</p>
<p class="v">${h(t.scriptureText)} <b>${h(t.scriptureRef)} (ESV)</b></p><p><small>Why this verse: ${h(t.link)}</small></p></div>`;
  }).join('\n');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex"><title>489 draft: week of ${h(job.startDate)}</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:680px;margin:0 auto;padding:16px}h2{font-size:18px;border-top:2px solid #000;padding-top:12px}.v{margin-left:14px}.t{border-left:3px solid #888;padding-left:10px}</style></head><body>
<h1>DRAFT: ${h(job.sermon.title)}</h1><p>Week of ${h(job.startDate)}. Saved by ${h(by)}. Not published.</p>
${days}</body></html>`;
}

export async function handleDraft(id: string, env: Env): Promise<Response> {
  const row = await env.DB.prepare(`SELECT kind, job, created_by FROM drafts_489 WHERE id = ? AND NOT (${EXPIRED})`)
    .bind(id)
    .first<{ kind: string; job: string; created_by: string }>();
  if (!row) return new Response('Draft not found', { status: 404 });
  const page = row.kind === 'guide' ? guideHtml : draftHtml;
  return new Response(page(JSON.parse(row.job), row.created_by), {
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'",
      'Referrer-Policy': 'no-referrer',
      'Cache-Control': 'no-store',
      'X-Robots-Tag': 'noindex',
    },
  });
}
