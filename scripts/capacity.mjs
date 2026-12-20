
export const MANIFEST_URL = (id) => `https://pubapi.ticketmaster.com/sdk/static/manifest/v1/${id}`;

export function tmEventId(url) {
  const m = (url || '').match(/ticketmaster\.[a-z.]+\/(?:[^?#]*\/)?event\/([0-9A-F]{16})(?:[/?#]|$)/i);
  return m ? m[1].toUpperCase() : null;
}

export function manifestTotal(m) {
  const sections = (m && m.manifestSections) || [];
  const total = sections.reduce((n, s) => n + (Number(s.numSeats) || 0), 0);
  return total > 0 ? total : null;
}

const ADD_ON = /fan pass|court pass|\bvip\b|grounds admission|club fee|replica|upgrade|parking|package/i;

export const PACE_MS = 3000;
export const MAX_READS = 120;

export async function stampCapacity(events, previous, { today, seed = {}, fetchImpl = fetch, fallbackFetch = null, userAgent, paceMs = PACE_MS, maxReads = MAX_READS, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  const known = new Map(Object.entries(seed).filter(([, c]) => Number.isInteger(c)));
  for (const e of previous || []) { const id = tmEventId(e.url); if (id && Number.isInteger(e.capacity)) known.set(id, e.capacity); }
  const todo = new Map();
  let carried = 0;
  for (const e of [...events].sort((a, b) => (a.date || '').localeCompare(b.date || ''))) {
    const id = tmEventId(e.url);
    if (!id || (today && e.date < today) || ADD_ON.test(e.title || '')) continue;
    if (known.has(id)) { e.capacity = known.get(id); carried++; continue; }
    if (!todo.has(id)) todo.set(id, []);
    todo.get(id).push(e);
  }
  let fetched = 0, none = 0, failed = 0, reads = 0, blocked = false, switched = false;
  for (const [id, list] of todo) {
    if (reads >= maxReads) break;
    if (reads) await sleep(paceMs);
    reads++;
    let cap;
    try {
      for (;;) {
        const r = await fetchImpl(MANIFEST_URL(id), { headers: userAgent ? { 'user-agent': userAgent } : {} });
        if (r.ok) { cap = manifestTotal(await r.json()) || 0; break; }
        const body = await r.text().catch(() => '');
        if (r.status === 403 && /AccessDenied/.test(body)) { cap = 0; break; }
        if (r.status === 403 || r.status === 429) {
          if (fallbackFetch && fetchImpl !== fallbackFetch) { fetchImpl = fallbackFetch; switched = true; continue; }
          blocked = true; break;
        }
        throw new Error(`HTTP ${r.status}`);
      }
    } catch { failed++; continue; }
    if (blocked) break;
    if (cap) fetched++; else none++;
    for (const e of list) e.capacity = cap;
  }
  const waiting = [...todo.values()].filter((l) => l[0].capacity === undefined).length - failed;
  return { carried, fetched, none, failed, waiting, blocked, switched };
}

export async function chromeManifestFetch(url) {
  const { spawnSync } = await import('node:child_process');
  const r = spawnSync('uv', ['run', '--quiet', new URL('./cffi-fetch.py', import.meta.url).pathname, url], { encoding: 'utf8', maxBuffer: 64 << 20 });
  if (r.error || r.status !== 0) throw new Error(`cffi-fetch.py: ${r.error ? r.error.message : `exit ${r.status}`}`);
  const v = JSON.parse(r.stdout)[url];
  if (typeof v === 'string') return { ok: true, status: 200, json: async () => JSON.parse(v), text: async () => v };
  const status = Number((/HTTP (\d{3})/.exec(v.error) || [])[1]);
  if (!status) throw new Error(v.error);
  return { ok: false, status, text: async () => v.body || '' };
}
