// Outside sources for 489 content: exact ESV text, and the daily readings from
// the public "Reading Plans" Google calendar.

const CALENDAR_ID = '9e339a64af832e22e2845990e12e5734996425604454b26ff45a86230c00d463@group.calendar.google.com';
const CALENDAR_URL = `https://calendar.google.com/calendar/ical/${encodeURIComponent(CALENDAR_ID)}/public/basic.ics`;

export type ReadingLink = { ref: string; url: string };
export type ConnectedPlan = Record<string, ReadingLink[]>; // ot, nt, wisdom

// ── ESV ───────────────────────────────────────────────────────────────────────

// Returns '' when the ESV has no text for the reference. Throws on other errors.
export async function fetchEsvText(reference: string, token: string): Promise<string> {
  const url = 'https://api.esv.org/v3/passage/text/?' + new URLSearchParams({
    q: reference,
    'include-headings': 'false',
    'include-footnotes': 'false',
    'include-verse-numbers': 'true',
    'include-short-copyright': 'false',
    'include-copyright': 'false',
  });
  const res = await fetch(url, { headers: { Authorization: `Token ${token}` } });
  if (res.status === 400 || res.status === 404) return '';
  if (!res.ok) throw new Error(`ESV error ${res.status}. Check the ESV_AUTH_TOKEN secret.`);
  const data = await res.json() as { passages?: string[] };
  // Drop the heading line ("Ephesians 2:8–9") and collapse spaces
  return (data.passages?.[0] ?? '').trim().replace(/^[^\n]+\n+/, '').replace(/\s+/g, ' ').trim();
}

// ── Calendar feed ─────────────────────────────────────────────────────────────

type CalEvent = { start: string; replaces: string | null; yearly: boolean; modified: string; description: string };

function parseFeed(ics: string): CalEvent[] {
  const unfolded = ics.replace(/\r?\n[ \t]/g, '');
  const events: CalEvent[] = [];
  for (const [, block] of unfolded.matchAll(/BEGIN:VEVENT([\s\S]*?)END:VEVENT/g)) {
    const get = (key: string) => block.match(new RegExp(`^${key}(?:;[^:\\r\\n]*)?:(.*?)\\r?$`, 'm'))?.[1] ?? '';
    if (get('STATUS') === 'CANCELLED') continue;
    events.push({
      start: get('DTSTART').slice(0, 8),
      replaces: get('RECURRENCE-ID').slice(0, 8) || null,
      yearly: /FREQ=YEARLY/.test(get('RRULE')),
      modified: get('LAST-MODIFIED'),
      description: get('DESCRIPTION').replace(/\\([\\;,nN])/g, (_, c: string) => (c === 'n' || c === 'N' ? '\n' : c)),
    });
  }
  return events;
}

// The event for one day: a one-off or changed day wins over the yearly repeat.
function eventFor(events: CalEvent[], ymd: string): CalEvent | undefined {
  const day = ymd.replace(/-/g, '');
  const newest = (list: CalEvent[]) => list.sort((a, b) => b.modified.localeCompare(a.modified))[0];
  const single = events.filter(e => !e.yearly && e.start === day);
  if (single.length) return newest(single);
  const changed = new Set(events.map(e => e.replaces).filter(Boolean));
  if (changed.has(day)) return undefined; // that day's repeat was moved elsewhere
  return newest(events.filter(e => e.yearly && e.start <= day && e.start.slice(4) === day.slice(4)));
}

// Same reading of the event description as scripts/489-content.mjs (Connected plan only)
function connectedPlan(description: string): ConnectedPlan {
  const labels: Record<string, string> = { 'old testament': 'ot', 'new testament': 'nt', 'wisdom': 'wisdom', 'wisdom literature': 'wisdom' };
  const part = description.split(/(?=<h3>)/).find(p => /^<h3>Connected Reading<\/h3>/.test(p));
  const plan: ConnectedPlan = {};
  for (const [, label, after] of (part ?? '').matchAll(/<b>(.*?)<\/b>([\s\S]*?)(?=<b>|$)/g)) {
    const key = labels[label.toLowerCase().trim()];
    const list = after.match(/<ul>([\s\S]*?)<\/ul>/)?.[1];
    if (!key || !list) continue;
    const links = [...list.matchAll(/<a href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/g)]
      .map(m => ({ ref: m[2].replace(/<[^>]+>/g, '').trim(), url: m[1] }))
      .filter(l => l.ref);
    if (links.length) plan[key] = links;
  }
  return plan;
}

export function readingsFromFeed(ics: string, dates: string[]): Record<string, ConnectedPlan> {
  const events = parseFeed(ics);
  const plans: Record<string, ConnectedPlan> = {};
  for (const date of dates) {
    const plan = connectedPlan(eventFor(events, date)?.description ?? '');
    if (Object.keys(plan).length) plans[date] = plan;
  }
  const missing = dates.filter(d => !plans[d]);
  if (missing.length) throw new Error(`No Connected reading found in the calendar for: ${missing.join(', ')}`);
  return plans;
}

export async function fetchReadings(dates: string[]): Promise<Record<string, ConnectedPlan>> {
  const res = await fetch(CALENDAR_URL);
  if (!res.ok) throw new Error(`The reading plan calendar could not be read (${res.status}). Is it still public?`);
  return readingsFromFeed(await res.text(), dates);
}
