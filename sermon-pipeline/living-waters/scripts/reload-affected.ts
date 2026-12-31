// Menu to reload the sermons that lost words. Skips sermons already done.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import yaml from 'js-yaml';
import { buildChunks } from '../src/ingest';

const URL_BASE = process.env.LW_URL ?? 'https://cflw.familychurch.online';
const TRIAL = 'where-justice-and-mercy-meet-acts-13-13-52.mdx';
const TITLE = 'Living Waters reload';
const here = path.dirname(fileURLToPath(import.meta.url));
const sermons = path.resolve(here, '../../../src/content/sermons');
const listFile = path.join(here, 'affected-sermons.txt');
const doneFile = path.join(os.homedir(), '.lw-reload-done.txt');
const deployedFile = path.join(os.homedir(), '.lw-safe-deployed');

function zenity(args: string[]) {
  const r = spawnSync('zenity', [`--title=${TITLE}`, ...args], { encoding: 'utf8' });
  return { ok: r.status === 0, out: (r.stdout ?? '').trim() };
}
const info = (t: string) => { console.log(t); zenity(['--info', '--width=440', `--text=${t}`]); };
const ask = (t: string) => zenity(['--question', '--width=440', `--text=${t}`]).ok;
function stop(t: string): never { console.log(t); zenity(['--error', '--width=440', `--text=${t}`]); process.exit(1); throw new Error(t); }

const lines = (f: string) => fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean) : [];

let secret = '';
function getSecret() {
  if (secret) return secret;
  const repo = path.resolve(here, '../../..');
  const files = [
    ...['.env', '../.env', '../../.env', '.dev.vars'].map(f => path.resolve(here, '..', f)),
    ...['.env', '.env.local', '.dev.vars'].map(f => path.join(repo, f)),
    path.join(os.homedir(), '.sermon_env'),
  ];
  for (const name of ['LIVING_WATERS_INGEST_SECRET', 'INGEST_SECRET']) {
    for (const f of files) {
      for (const l of lines(f)) {
        const m = l.match(new RegExp(`^\\s*(?:export\\s+)?${name}\\s*=\\s*["']?([^"'\\s#]+)`));
        if (m) return (secret = m[1]);
      }
    }
  }
  const r = zenity(['--password']);
  if (!r.ok || !r.out) stop('No ingest secret entered. Nothing was reloaded.');
  return (secret = r.out);
}

function expectedChunks(mdx: string, file: string) {
  const end = mdx.indexOf('\n---\n', 4);
  const fm = (yaml.load(mdx.slice(4, end)) ?? {}) as any;
  if (fm.date && typeof fm.date !== 'string') fm.date = new Date(fm.date).toISOString().slice(0, 10);
  return buildChunks(file.slice(0, -4), fm, mdx.slice(end + 5)).chunks.length;
}

async function reload(file: string) {
  const mdx = fs.readFileSync(path.join(sermons, file), 'utf8');
  const expected = expectedChunks(mdx, file);
  const res = await fetch(`${URL_BASE}/ingest`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${getSecret()}` },
    body: JSON.stringify({ mdx, filename: file }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${res.status} ${text.slice(0, 300)}`);
  const got = JSON.parse(text).chunk_count;
  if (got !== expected) throw new Error(`Expected ${expected} pieces, the server stored ${got}. Is the latest code deployed?`);
  fs.appendFileSync(doneFile, file + '\n');
  return got;
}

async function main() {
  if (!fs.existsSync(deployedFile)) stop('The repaired code is not recorded as deployed. Run lw-apply-reload.sh first.');
  const all = lines(listFile);
  if (!all.length) stop('No list of affected sermons found. Run lw-apply-reload.sh first.');
  console.warn = () => {};

  for (;;) {
    const done = new Set(lines(doneFile));
    const left = all.filter(f => !done.has(f));
    const pick = zenity(['--list', '--width=460', '--height=280', '--column=Action',
      `--text=${all.length - left.length} of ${all.length} reloaded. ${left.length} to go.`,
      'Trial: reload the Acts 13 sermon', 'Reload all the rest', 'Quit']);
    if (!pick.ok || pick.out.startsWith('Quit') || !pick.out) return;

    if (pick.out.startsWith('Trial')) {
      if (done.has(TRIAL)) { info('The trial sermon is already reloaded.'); continue; }
      if (!ask('Reload "Where Justice and Mercy Meet" now? This uses a little Voyage credit.')) continue;
      try {
        const n = await reload(TRIAL);
        info(`Done: ${n} pieces stored.\n\nNow ask Claude to check it in search before reloading the rest.`);
      } catch (e) { stop(`Trial failed. Nothing else was sent.\n\n${(e as Error).message}`); }
    } else {
      if (!done.has(TRIAL)) { info('Do the trial first.'); continue; }
      if (!left.length) { info('All affected sermons are reloaded.'); continue; }
      if (!ask(`Has the trial been checked in search?\n\nYes reloads ${left.length} sermons.`)) continue;
      let n = 0;
      for (const file of left) {
        process.stdout.write(`[${++n}/${left.length}] ${file} ... `);
        try { await reload(file); console.log('ok'); }
        catch (e) { stop(`Stopped at ${file}.\n\n${(e as Error).message}\n\nSermons already done are saved. Run this again to carry on.`); }
        await new Promise(r => setTimeout(r, 1000));
      }
      info(`All ${all.length} affected sermons are reloaded.`);
    }
  }
}
main();
