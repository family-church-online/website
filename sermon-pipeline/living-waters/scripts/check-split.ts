// Dry run: checks the transcript splitting on every sermon file.
// Reads files only. No Cloudflare, no Voyage, no changes.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import yaml from 'js-yaml';
import { buildChunks } from '../src/ingest';

const here = path.dirname(fileURLToPath(import.meta.url));
const dir = path.resolve(here, '../../../src/content/sermons');

// The splitting as it was before the repair, for comparison.
function oldSplit(text: string): string[] {
  if (text.split(/\s+/).length <= 600) return [text];
  const sentences = text.match(/[^.!?]+[.!?]+(\s|$)/g) ?? [text];
  const parts: string[] = [];
  let current: string[] = [], n = 0;
  for (const s of sentences) {
    const k = s.split(/\s+/).length;
    if (n + k > 600 && current.length > 0) { parts.push(current.join('').trim()); current = []; n = 0; }
    current.push(s); n += k;
  }
  if (current.length > 0) parts.push(current.join('').trim());
  return parts;
}

const words = (s: string) => s.split(/\s+/).filter(Boolean).length;
const squash = (s: string) => s.replace(/\s/g, '');
function contains(whole: string, piece: string): boolean { // piece's characters appear in order
  let i = 0;
  for (const c of whole) if (c === piece[i]) i++;
  return i === piece.length;
}

console.warn = () => {};
let sermons = 0, affected = 0, lostBefore = 0, lostAfter = 0, sections = 0;
const countChanged: string[] = [], moved: string[] = [], notExact: string[] = [], affectedNames: string[] = [];

for (const file of fs.readdirSync(dir).filter(f => f.endsWith('.mdx')).sort()) {
  const mdx = fs.readFileSync(path.join(dir, file), 'utf8');
  const end = mdx.indexOf('\n---\n', 4);
  const fm = (yaml.load(mdx.slice(4, end)) ?? {}) as any;
  if (fm.review === true) continue;
  const body = mdx.slice(end + 5);
  sermons++;

  const source = body.split(/(?=^### )/m)
    .filter(p => /^### .+$/m.test(p))
    .map(p => p.replace(/^[\s\S]*?^### .+$/m, '').trim())
    .filter(Boolean);
  const before = source.flatMap(oldSplit);
  const after = buildChunks(file.slice(0, -4), fm, body).chunks
    .filter(c => c.chunk_type === 'transcript_section')
    .map(c => c.metadata.content); // exactly what would be stored

  sections += after.length;
  const total = words(source.join(' '));
  const lost = total - words(before.join(' '));
  lostBefore += lost;
  if (squash(before.join('')) !== squash(source.join(''))) { affected++; affectedNames.push(file); }
  lostAfter += total - words(after.join(' '));
  if (squash(after.join('')) !== squash(source.join(''))) notExact.push(file);
  if (before.length !== after.length) countChanged.push(file);
  else if (before.some((p, i) => !contains(squash(after[i]), squash(p)))) moved.push(file);
}

const passed = !notExact.length && !countChanged.length && !moved.length;
const report = [
  passed ? 'PASSED' : 'FAILED',
  '',
  `Sermons checked: ${sermons}`,
  `Transcript sections: ${sections}`,
  `Sermons losing text with the old code: ${affected} (${lostBefore} words)`,
  `Words lost with the new code: ${lostAfter}`,
  `Sermons whose stored text differs from the file: ${notExact.length}`,
  `Sermons whose section count changed: ${countChanged.length}`,
  `Sermons whose cut points moved: ${moved.length}`,
  ...[...notExact, ...countChanged, ...moved].slice(0, 10),
].join('\n');

console.log(report);
fs.writeFileSync(path.join(here, 'affected-sermons.txt'), affectedNames.join('\n') + '\n');
spawnSync('zenity', ['--info', '--title=Transcript split check', '--width=460', `--text=${report}`], { stdio: 'ignore' });
