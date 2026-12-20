#!/usr/bin/env node
import './failures.mjs';
import { readFileSync } from 'node:fs';
import { parseScListing, scListingDates, parseScVenueCats, mapDiceEvents, parseSiffScreenings, mapOtbEvents, mapRepEvents, scType, mapSccEvents, mccawUrlMap, parseSctCalendar, parseMopopCalendar, parsePacsciEvents, parseKexpEvents, parseBlockPartyArtists, parseBumbershootSchedule, mapPrideFestEvents, parseFolklifeDates, parseShowboxEvents, parseMarinersIndex, parseMarinersEvent } from './sources.mjs';
import { feedFailedVenues, chromeFetch } from './feeds.mjs';
import { applySetTimes } from './settimes.mjs';
import { CITY } from './badges.mjs';
import { stampCapacity, chromeManifestFetch } from './capacity.mjs';
import { build, BROWSER_UA, WINDOW_DAYS } from './build.mjs';

function decodeEntities(s) {
  return String(s)
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&(?:#0?39|apos|rsquo|lsquo);/g, "'")
    .replace(/&(?:#8211|ndash|#45);/g, '-').replace(/&(?:#8212|mdash);/g, '—')
    .replace(/&nbsp;/g, ' ')
    .replace(/&#(\d+);/g, (_, n) => { try { return String.fromCodePoint(Number(n)); } catch { return ''; } })
    .replace(/\s+/g, ' ').trim();
}

async function mccawUrls() {
  try {
    const res = await fetch('https://www.mccawhall.com/events/rss');
    if (!res.ok) { console.error('McCaw Hall RSS HTTP', res.status); return new Map(); }
    return mccawUrlMap(await res.text());
  } catch (err) { console.error('McCaw Hall RSS failed:', err.message); return new Map(); }
}
const SC_CAL = 'https://www.seattlecenter.com/events/event-calendar';
const SC_MAX_PAGES = 200;
const SC_SHORT_DAYS = 240;
const SC_RETRY_MS = 3000;
const SC_EXCLUDE = /sculpture walk/i;

const SC_VENUE_LABEL = { 'Marion Oliver McCaw Hall': 'McCaw Hall' };
async function seattleCenterSweep(dedicated, mccawUrl) {
  const existingVenues = [...new Set(dedicated.map((e) => e.venue))];
  const covered = (label) => existingVenues.some((v) => {
    const a = v.toLowerCase(), b = label.toLowerCase();
    return a.includes(b) || b.includes(a);
  });
  const repByDate = new Map();
  for (const e of dedicated) {
    if (e.venue !== 'Seattle Rep') continue;
    const base = e.title.toLowerCase().split(':')[0].trim();
    if (!repByDate.has(e.date)) repByDate.set(e.date, new Set());
    repByDate.get(e.date).add(base);
  }
  const atRep = (c) => [...(repByDate.get(c.date) || [])].some((t) => c.title.toLowerCase().startsWith(t));
  const today = new Date().toISOString().slice(0, 10);
  const horizon = new Date(Date.now() + WINDOW_DAYS * 86400e3).toISOString().slice(0, 10);

  let venueLabels = null;
  const seenUrl = new Set();
  let cards = [];
  let pages = 0;
  let stop = `the ${SC_MAX_PAGES}-page cap`;
  const read = (page) => fetch(`${SC_CAL}?page=${page}`, { headers: { 'user-agent': BROWSER_UA } });
  for (let page = 1; page <= SC_MAX_PAGES; page++) {
    const res = await read(page);
    if (!res.ok) { console.error(`Seattle Center page ${page} HTTP ${res.status}`); stop = `HTTP ${res.status} on page ${page}`; break; }
    const html = await res.text();
    if (!venueLabels) {
      venueLabels = parseScVenueCats(html).map((c) => c.label);
      if (!venueLabels.length) console.error('Seattle Center: no venue categories found — page layout changed? (every event will read as "Seattle Center")');
    }
    let found = parseScListing(html).filter((c) => !seenUrl.has(c.url));
    if (!found.length) {
      await new Promise((r) => setTimeout(r, SC_RETRY_MS));
      const again = await read(page);
      if (again.ok) found = parseScListing(await again.text()).filter((c) => !seenUrl.has(c.url));
      if (!found.length) { stop = `no new cards on page ${page}, read twice`; break; }
      console.log(`Seattle Center page ${page}: empty, then ${found.length} cards on the second read`);
    }
    pages++;
    found.forEach((c) => seenUrl.add(c.url));
    cards = cards.concat(found);
    const dated = scListingDates(cards, today);
    if (dated[dated.length - 1].date > horizon) { stop = `the ${WINDOW_DAYS}-day horizon on page ${page}`; break; }
  }
  const lastDate = cards.length ? scListingDates(cards, today).at(-1).date : '';
  const shortOf = new Date(Date.now() + SC_SHORT_DAYS * 86400e3).toISOString().slice(0, 10);
  if (stop.startsWith('no new cards') && !(lastDate >= shortOf)) {
    console.error(`Seattle Center calendar cut short: the list ended after page ${pages} (the next one empty twice) with its last event on ${lastDate || 'no date'} (a full calendar runs past ${shortOf})`);
    globalThis[Symbol.for('here.events/recordFailure')]?.('Seattle Center calendar', 'cut short (the list ended months before a year out)');
  }

  const events = [];
  let atOwnSource = 0, standing = 0;
  for (const c of scListingDates(cards, today)) {
    if (!c.date) { console.error(`No date bar for ${c.url}`); continue; }
    if (SC_EXCLUDE.test(c.title)) { standing++; continue; }
    const venueTag = c.tags.find((t) => venueLabels.includes(t));
    if ((venueTag && covered(venueTag)) || atRep(c)) { atOwnSource++; continue; }
    const venue = SC_VENUE_LABEL[venueTag] || venueTag || 'Seattle Center';
    let url = c.url;
    if (venue === 'McCaw Hall' && mccawUrl) url = mccawUrl.get(c.title.toLowerCase()) || url;
    const ev = { venue, title: c.title, date: c.date, time: c.time, url };
    if (c.free) ev.free = true;
    const type = scType(c.tags);
    if (type) ev.type = type;
    events.push(ev);
  }
  console.log(`Seattle Center sweep: ${events.length} events from ${cards.length} cards over ${pages} pages (${atOwnSource} at venues with their own source, ${standing} standing attractions skipped); stopped by ${stop}; last event ${lastDate || 'none'}`);
  return events;
}

async function veraProjectDice() {
  const params = new URLSearchParams({ 'page[size]': '100' });
  params.append('filter[venues][]', 'The Vera Project');
  const res = await fetch(`https://events-api.dice.fm/v1/events?${params}`, {
    headers: { 'x-api-key': 'zVXg21HmAF43lbgnB79QM5CUzcHYG0Gx5M6DjHdD' },
  });
  if (!res.ok) { console.error('DICE (Vera Project) HTTP', res.status); return []; }
  return mapDiceEvents(await res.json(), 'The Vera Project');
}

async function siffUptown() {
  const DAYS = 28;
  const events = [];
  const seen = new Set();
  for (let i = 0; i < DAYS; i++) {
    const day = new Date(Date.now() + i * 86400e3).toISOString().slice(0, 10);
    try {
      const res = await fetch(`https://www.siff.net/calendar?view=list&date=${day}`, { headers: { 'user-agent': BROWSER_UA } });
      if (!res.ok) { console.error(`SIFF calendar ${day} HTTP ${res.status}`); continue; }
      for (const ev of parseSiffScreenings(await res.text())) {
        const k = `${ev.title}|${ev.date}`;
        if (!seen.has(k)) { seen.add(k); events.push({ venue: 'SIFF Cinema Uptown', ...ev }); }
      }
    } catch (err) {
      console.error(`SIFF calendar ${day} failed:`, err.message);
    }
  }
  console.log(`SIFF Uptown: ${events.length} film-days`);
  return events;
}

async function onTheBoards() {
  const res = await fetch('https://ontheboards.org/events?format=json', { headers: { 'user-agent': BROWSER_UA } });
  if (!res.ok) { console.error('On the Boards HTTP', res.status); return []; }
  return mapOtbEvents(await res.json(), 'On the Boards');
}

async function seattleRep() {
  const res = await fetch('https://www.seattlerep.org/plays/json', { headers: { 'user-agent': BROWSER_UA } });
  if (!res.ok) { console.error('Seattle Rep HTTP', res.status); return []; }
  const evs = mapRepEvents(await res.json(), 'Seattle Rep');
  console.log(`Seattle Rep: ${evs.length} performances`);
  return evs;
}

const SCC_TOKEN = '3fe87903-ad1d-49d8-b838-0ec814bf6aa1';
async function seattleConventionCenter() {
  const from = new Date().toISOString().slice(0, 10);
  const to = new Date(Date.now() + WINDOW_DAYS * 86400e3).toISOString().slice(0, 10);
  const params = new URLSearchParams({ fromDate: from, toDate: to, token: SCC_TOKEN });
  const res = await fetch(`https://calendar-us.ungerboeck.io/api/event/getCalendarEvents?${params}`, { headers: { 'user-agent': BROWSER_UA } });
  if (!res.ok) { console.error('Convention Center HTTP', res.status); return []; }
  const data = await res.json();
  const rows = data?.events?.fields || (Array.isArray(data?.events) ? data.events : []);
  const events = mapSccEvents(rows, 'Convention Center');
  console.log(`Convention Center: ${events.length} event-days from ${rows.length} bookings`);
  return events;
}

const MONTH_SLUG = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
async function pageText(url) {
  const res = await fetch(url, { headers: { 'user-agent': BROWSER_UA } });
  if (!res.ok) throw new Error(`HTTP ${res.status} ${url}`);
  return res.text();
}
async function seattleChildrensTheatre() {
  const out = []; const seen = new Set();
  const now = new Date();
  for (let i = 0; i < 12; i++) {
    const d = new Date(now.getFullYear(), now.getMonth() + i, 1);
    const y = d.getFullYear(), m = d.getMonth() + 1;
    try {
      for (const e of parseSctCalendar(await pageText(`https://www.sct.org/tickets-shows/calendar/${y}/${MONTH_SLUG[m - 1]}`), y, m)) {
        const k = `${e.title}|${e.date}|${e.time}`;
        if (!seen.has(k)) { seen.add(k); out.push({ venue: "Children's Theatre", ...e }); }
      }
    } catch (err) { console.error(`SCT ${y}-${m}:`, err.message); }
  }
  console.log(`Children's Theatre: ${out.length} performances`);
  return out;
}
async function mopop() {
  const evs = parseMopopCalendar(await pageText('https://www.mopop.org/events')).map((e) => ({ venue: 'MoPOP', ...e }));
  console.log(`MoPOP: ${evs.length} events`);
  return evs;
}
async function pacificScienceCenter() {
  const evs = parsePacsciEvents(await pageText('https://pacificsciencecenter.org/events/')).map((e) => ({ venue: 'Pacific Science Center', ...e }));
  console.log(`Pacific Science Center: ${evs.length} events`);
  return evs;
}
async function kexp() {
  const out = [];
  for (let page = 1; page <= 5; page++) {
    const html = await pageText(`https://www.kexp.org/events/kexp-events/${page > 1 ? `?page=${page}` : ''}`);
    const evs = parseKexpEvents(html);
    if (!evs.length) break;
    for (const e of evs) {
      if (!/kexp|gathering space|seattle center/i.test(e.location)) continue;
      const { location, ...ev } = e;
      out.push({ venue: 'KEXP', ...ev });
    }
    if (!/[?&]page=${page + 1}\b/.test(html)) break;
  }
  console.log(`KEXP: ${out.length} events at the station`);
  return out;
}

const CHBP_URL = 'https://www.capitolhillblockparty.com/artists';
async function capitolHillBlockParty() {
  const days = parseBlockPartyArtists(await pageText(CHBP_URL), new Date().toISOString().slice(0, 10))
    .map((e) => ({ venue: 'Capitol Hill Block Party', type: 'concert', url: CHBP_URL, ...e }));
  let table = {};
  try { table = JSON.parse(readFileSync(new URL('./data/chbp-settimes.json', import.meta.url), 'utf8')); } catch (err) { console.error('chbp-settimes.json:', err.message); }
  const evs = applySetTimes(days, table);
  console.log(`Block Party: ${evs.filter((e) => !e.set).length} days, ${evs.filter((e) => e.sets).length} with set times, ${evs.filter((e) => e.set).length} sets`);
  return evs;
}
const BUMBERSHOOT_URL = 'https://bumbershoot.com/schedule';
async function bumbershoot() {
  const lineup = await pageText('https://bumbershoot.com/music-lineup').catch((err) => { console.error('Bumbershoot lineup:', err.message); return ''; });
  const evs = parseBumbershootSchedule(await pageText(BUMBERSHOOT_URL), lineup)
    .map((e) => ({ venue: 'Bumbershoot', type: 'concert', url: BUMBERSHOOT_URL, ...e }));
  console.log(`Bumbershoot: ${evs.length} days`);
  return evs;
}
const PRIDEFEST_URL = 'https://www.seattlepridefest.org/schedule';
async function prideFest() {
  const since = `${new Date().getFullYear() - 1}-01-01`;
  const evs = mapPrideFestEvents(JSON.parse(await pageText(PRIDEFEST_URL + '?format=json')))
    .filter((e) => e.date >= since)
    .map((e) => ({ venue: 'PrideFest', type: 'community', ...e }));
  console.log(`PrideFest: ${evs.length} days`);
  return evs;
}
const FOLKLIFE_URL = 'https://www.nwfolklife.org/festival/';
async function folklife() {
  const evs = parseFolklifeDates(await pageText(FOLKLIFE_URL)).map((e) => ({ venue: 'Northwest Folklife', type: 'concert', url: FOLKLIFE_URL, ...e }));
  console.log(`Folklife: ${evs.length} days`);
  return evs;
}

const MARINERS_EVENTS = 'https://www.mlb.com/mariners/tickets/events';
async function marinersEvents() {
  const index = parseMarinersIndex(await pageText(MARINERS_EVENTS));
  const out = [];
  for (const it of index) {
    try { out.push(...parseMarinersEvent(await pageText(it.url), it)); }
    catch (err) { console.error(`T-Mobile Park ${it.url}: ${err.message}`); }
  }
  console.log(`T-Mobile Park (Mariners events page): ${out.length} rows from ${index.length} events`);
  return out;
}

const SHOWBOX_URL = 'https://www.showboxpresents.com/events/all';
async function showbox() {
  const html = (await chromeFetch([SHOWBOX_URL], 'Showbox Presents')).get(SHOWBOX_URL);
  if (html == null) { feedFailedVenues.add('Showbox at the Market').add('Showbox SoDo'); throw new Error(`Showbox Presents unreadable ${SHOWBOX_URL}`); }
  const evs = parseShowboxEvents(html);
  console.log(`Showbox: ${evs.length} shows (${evs.filter((e) => e.venue === 'Showbox SoDo').length} in SoDo)`);
  return evs;
}

const CANONICAL_VENUES = new Set(Object.keys(CITY.venues));
const ALIASES = Object.entries(CITY.venues).filter(([, v]) => v.alias).map(([label, v]) => [label, v.alias]);
const aliasVenue = (name) => { const hit = ALIASES.find(([, re]) => re.test(name || '')); return hit ? hit[0] : name; };

await build({
  feedUrl: 'https://lqa.seattle.here.events/events.json',
  feedUrlOld: 'https://lqa.here.events/events.json',
  archiveUrl: 'https://raw.githubusercontent.com/sfosdal/lqa-events/archive/events-archive.json',
  church: false,
  keepRow: (e) => e.venue !== 'The Traveling Goat' && !/travelinggoatseattle\.com/i.test(e.url || ''),
  primary: (s) => [
    ...s.tmFirst,
    ...s.feedsFirst,
    marinersEvents,
    showbox,
    veraProjectDice,
    siffUptown,
    onTheBoards,
    seattleRep,
    seattleConventionCenter,
    seattleChildrensTheatre,
    mopop,
    pacificScienceCenter,
    kexp,
    capitolHillBlockParty, bumbershoot, prideFest, folklife,
  ],
  afterPrimary: async (all) => {
    try { return all.concat(await seattleCenterSweep(all, await mccawUrls())); }
    catch (err) { console.error('Seattle Center sweep failed:', err.message); return all; }
  },
  normalizeVenue: (e) => {
    const venue = aliasVenue(e.venue);
    if (CITY.groundsVenue && !CANONICAL_VENUES.has(venue)) return { ...e, venue: CITY.groundsVenue };
    return venue === e.venue ? e : { ...e, venue };
  },
  archiveRow: (e) => {
    const r = e.venue === 'Seattle Center' && /^Seattle Seawolves vs /.test(e.title) ? { ...e, venue: 'Starfire Stadium' } : e;
    return !r.movie && r.url && r.url.includes('/cinema/in-theaters/') ? { ...r, movie: true } : r;
  },
  afterInject: async (merged, { archived, today }) => {
    let seed = {};
    try { const r = await fetch('https://raw.githubusercontent.com/sfosdal/here-core/soldout/capacity.json', { cache: 'no-store', signal: AbortSignal.timeout(30000) }); if (r.ok) seed = (await r.json()).events || {}; } catch {}
    const c = await stampCapacity(merged, archived, { today, seed, userAgent: CITY.userAgent, fallbackFetch: chromeManifestFetch });
    console.log(`capacity: ${c.carried} carried forward, ${c.fetched} read from Ticketmaster, ${c.none} with no manifest, ${c.failed} failed, ${c.waiting} left for the next build${c.switched ? ' (plain reads blocked — read through cffi-fetch.py)' : ''}${c.blocked ? ' (rate-limited — stopped)' : ''}`);
  },
  moreFeeds: (merged) => [['events-no-movies.ics', merged.filter((e) => !e.movie), `${CITY.ics.short} — no movies`]],
});
