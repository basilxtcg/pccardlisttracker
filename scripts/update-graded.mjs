// Runs once a day (called at the end of update-onepiece.mjs). Gets PSA 10 prices from the
// PokeInvest Data API for the cards in data/graded-config.json and saves them, with a running
// price history, to data/graded.json.
// Needs a free API key saved as the GitHub secret POKEINVEST_KEY (1,000 calls a month). Uses one
// call per card per day (20 cards = about 620 a month), plus one history call per card, once.
// Without a key it still tries, but PokeInvest's shared no-key allowance is often used up.
import { readFile, writeFile, mkdir } from "node:fs/promises";

const BASE = "https://www.pokeinvest.io";
const OUT = new URL("../data/graded.json", import.meta.url);
const CONFIG = new URL("../data/graded-config.json", import.meta.url);
const DAY = 864e5;
const realSleep = ms => new Promise(r => setTimeout(r, ms));
const mean = a => a.reduce((s, v) => s + v, 0) / a.length;

// Turn sparse price points (written only when the price changes) into one value per day,
// carrying the last price forward, so 7- and 30-day averages are fair.
export function dailySeries(points, today, days = 120) {
  const pts = points.filter(p => p[1] > 0).sort((a, b) => a[0].localeCompare(b[0]));
  if (!pts.length) return [];
  const out = [];
  let i = 0, cur = null;
  const start = Date.parse(today) - (days - 1) * DAY;
  while (i < pts.length && Date.parse(pts[i][0]) <= start) cur = pts[i++][1];
  for (let t = start; t <= Date.parse(today); t += DAY) {
    const d = new Date(t).toISOString().slice(0, 10);
    while (i < pts.length && pts[i][0] <= d) cur = pts[i++][1];
    if (cur != null) out.push([d, cur]);
  }
  return out;
}

export async function run({ key = process.env.POKEINVEST_KEY, today = new Date().toISOString().slice(0, 10), sleep = realSleep } = {}) {
  const config = JSON.parse(await readFile(CONFIG, "utf8"));
  let prev = { cards: [] };
  try { prev = JSON.parse(await readFile(OUT, "utf8")); } catch {}
  const prevBy = new Map((prev.cards || []).map(c => [c.id, c]));

  let limited = false; // set once the daily limit is reached; everything else keeps its last saved price
  async function api(path) {
    for (let attempt = 0; ; attempt++) {
      await sleep(key ? 1200 : 6800); // stay under 10 calls a minute
      const headers = { "User-Agent": "CardBuyList/1.0 (personal price tracker)" };
      if (key) headers["X-API-Key"] = key;
      const r = await fetch(BASE + path, { headers });
      if (r.ok) return r.json();
      if (r.status !== 429) throw new Error(`${r.status} for ${path}`);
      const msg = await r.text().catch(() => "");
      if (/minute/i.test(msg) && attempt < 2) { await sleep(65000); continue; }
      limited = true;
      throw new Error("PokeInvest limit reached, will pick up on the next run");
    }
  }

  const rows = config.cards.flatMap(c => config.grades.map(g => {
    const id = `${c.pi}|${g}`, old = prevBy.get(id) || {};
    return { points: [], ...old, id, pi: c.pi, name: c.name, number: c.number, set: c.set, grade: g, url: c.url || "", img: c.img || "" };
  }));

  // 1. Today's prices for every card first (skips any already done today)
  for (const pi of new Set(rows.map(r => r.pi))) {
    const mine = rows.filter(r => r.pi === pi);
    if (limited || mine.every(r => r.checked === today)) continue;
    try {
      const d = await api(`/api/prices/${encodeURIComponent(pi)}`);
      for (const row of mine) {
        const [grader, ...rest] = row.grade.split(" ");
        const hit = (d.graded || []).find(x => x.grader === grader && String(x.grade) === rest.join(" "));
        row.median = hit?.median_usd ?? null; row.sales = hit?.sales ?? 0; row.windowDays = hit?.window_days ?? null;
        row.lastSale = hit?.newest_sale ? { usd: hit.newest_sale.usd, date: hit.newest_sale.date } : null;
        row.checked = today;
      }
    } catch (e) { console.warn(`${mine[0].name}: ${e.message}`); }
  }
  // 2. One time per card: load its price history so trends work from day one
  for (const row of rows) {
    if (limited || row.historyLoaded || !(row.median > 0)) continue;
    try {
      const h = await api(`/api/price-history/${encodeURIComponent(row.pi)}?grade=${encodeURIComponent(row.grade)}`);
      const merged = new Map(row.points);
      for (const p of h.grades?.[row.grade] || []) if (p.price_usd > 0) merged.set(p.date, p.price_usd);
      row.points = [...merged];
      row.historyLoaded = true;
    } catch (e) { console.warn(`${row.name} history: ${e.message}`); }
  }
  // 3. Averages for the buy score
  for (const row of rows) {
    row.points.sort((a, b) => a[0].localeCompare(b[0]));
    if (row.checked === today && row.median > 0) {
      const lastPt = row.points.at(-1);
      if (lastPt?.[0] === today) lastPt[1] = row.median;
      else if (lastPt?.[1] !== row.median) row.points.push([today, row.median]);
    }
    row.points = row.points.slice(-400);
    row.daily = dailySeries(row.points, today).slice(-90);
    const v = row.daily.map(x => x[1]);
    row.avg7 = v.length >= 7 ? mean(v.slice(-7)) : null;
    row.avg30 = v.length >= 30 ? mean(v.slice(-30)) : null;
  }
  const got = rows.filter(r => r.checked === today).length;
  const fresh = got > 0;
  await mkdir(new URL("../data/", import.meta.url), { recursive: true });
  await writeFile(OUT, JSON.stringify({ updated: fresh ? new Date().toISOString() : prev.updated || null, day: fresh ? today : prev.day || null, source: "PokeInvest", cards: rows }));
  console.log(`Graded: ${got} of ${rows.length} updated today${limited ? " (limit reached, the rest update next run)" : ""}.`);
}

if (import.meta.url === `file://${process.argv[1]}`) run().catch(e => { console.error(e); process.exit(1); });
