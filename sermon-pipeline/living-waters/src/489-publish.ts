// Publishes a saved 489 week to the 489 site (gitlab.com/family-church/489-astro)
// as one commit, in the same file format as scripts/489-content.mjs.
// Only tokens with publish access get this tool.
import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { Env } from './types';
import { EXPIRED, nextMonday } from './489';

const API = 'https://gitlab.com/api/v4/projects/family-church%2F489-astro';
const CONTENT = 'src/content/today';
const DRAFT_URL = 'https://cflw.familychurch.online/489/draft';

const q = (s: unknown) => JSON.stringify(String(s ?? ''));
const times = (i: any) => JSON.stringify(i.verified.map((v: any) => v.at));

function readingYaml(d: any): string[] {
  const groups = Object.entries<any[]>(d.readingPlans?.connected ?? {});
  if (!groups.length) return [];
  return ['readingPlans:', '  connected:', ...groups.flatMap(([name, links]) =>
    [`    ${name}:`, ...links.flatMap(l => [`      - ref: ${q(l.ref)}`, `        url: ${q(l.url)}`])])];
}

export const devotionMdx = (job: any, d: any) => [
  '---', `date: ${q(d.date)}`, `title: ${q(d.title)}`, `scriptureRef: ${q(d.scriptureRef)}`,
  `scriptureText: ${q(d.scriptureText)}`, 'translation: "ESV"', `sermonId: ${q(job.sermon.id)}`,
  `sermonTimes: ${times(d)}`, ...readingYaml(d), '---', '', d.body, '',
].join('\n');

export const thoughtMdx = (job: any, t: any) => [
  '---', `date: ${q(t.date)}`, `problem: ${q(t.problem)}`, `answer: ${q(t.answer)}`,
  `scriptureRef: ${q(t.scriptureRef)}`, `scriptureText: ${q(t.scriptureText)}`, 'translation: "ESV"',
  `sermonId: ${q(job.sermon.id)}`, `sermonTimes: ${times(t)}`, '---', '',
].join('\n');

export async function gitlab(env: Env, path: string, init: RequestInit = {}) {
  const res = await fetch(API + path, {
    ...init,
    headers: { 'PRIVATE-TOKEN': env.GITLAB_TOKEN!, 'Content-Type': 'application/json' },
  });
  if (res.ok || (res.status === 404 && init.method === 'HEAD')) return res;
  const why = (await res.text()).slice(0, 300);
  throw new Error(`GitLab said ${res.status}. ${res.status === 401 || res.status === 403 ? 'Check the GITLAB_TOKEN secret: it may have expired or lack a permission. ' : ''}${why}`);
}

const text = (t: string, isError = false) => ({ content: [{ type: 'text' as const, text: t }], ...(isError && { isError: true }) });

export function registerPublish(server: McpServer, env: Env) {
  server.registerTool(
    'publish_489_week',
    {
      description:
        'Publish a saved 489 week to the live 489 site. Use ONLY when the person asks to publish or approves a draft. ' +
        'First call it without draft_id: it shows which draft is waiting. Give the person that summary and preview link, ' +
        'and call again with draft_id only after they confirm it is the one they want.',
      inputSchema: {
        start_date: z.string().optional().describe('First day of the week, YYYY-MM-DD. Leave out for next Monday.'),
        draft_id: z.string().optional().describe('The draft the person has confirmed.'),
        replace_existing: z.boolean().optional().describe('Set true ONLY if the person asked to overwrite days already on the site.'),
      },
    },
    async ({ start_date, draft_id, replace_existing }) => {
      try {
        if (!env.GITLAB_TOKEN) return text('The GITLAB_TOKEN secret is not set on the server.', true);
        const week = start_date ?? nextMonday().monday;
        const row = await env.DB.prepare(
          `SELECT id, job, created_by, created_at FROM drafts_489 WHERE kind = 'week' AND start_date = ? AND NOT (${EXPIRED})`,
        ).bind(week).first<{ id: string; job: string; created_by: string; created_at: string }>();
        if (!row) return text(`There is no saved draft for the week of ${week}.`, true);
        const job = JSON.parse(row.job);

        if (draft_id !== row.id) {
          return text(`${draft_id ? 'That draft has since been replaced. ' : ''}Not published yet. Draft for the week of ${week}: "${job.sermon.title}", saved by ${row.created_by} at ${row.created_at} UTC.
Preview: ${DRAFT_URL}/${row.id}
Ask the person to confirm, then call again with draft_id "${row.id}".`);
        }

        const files = [
          ...job.devotions.map((d: any) => ({ file_path: `${CONTENT}/devotions/${d.date}.mdx`, content: devotionMdx(job, d) })),
          ...job.thoughts.map((t: any) => ({ file_path: `${CONTENT}/thoughts/${t.date}.mdx`, content: thoughtMdx(job, t) })),
        ];
        const { default_branch: branch } = await (await gitlab(env, '')).json() as { default_branch: string };
        const there = await Promise.all(files.map(async f =>
          (await gitlab(env, `/repository/files/${encodeURIComponent(f.file_path)}?ref=${encodeURIComponent(branch)}`, { method: 'HEAD' })).ok));
        const existing = files.filter((_, i) => there[i]).map(f => f.file_path.slice(CONTENT.length + 1));
        if (existing.length && !replace_existing) {
          return text(`Not published. Already on the site: ${existing.join(', ')}. Ask the person whether to replace them.`, true);
        }

        await gitlab(env, '/repository/commits', {
          method: 'POST',
          body: JSON.stringify({
            branch,
            commit_message: `content: 489 Today week of ${week} (${String(job.sermon.title).replace(/[\r\n"]+/g, ' ').trim()})`,
            actions: files.map((f, i) => ({ action: there[i] ? 'update' : 'create', ...f })),
          }),
        });
        return text(`Published ${files.length} files for the week of ${week} to the 489 site's ${branch} branch. The site rebuilds now; check it in a few minutes.`);
      } catch (err) {
        return text(`Not published. ${(err as Error).message}`, true);
      }
    },
  );
}
