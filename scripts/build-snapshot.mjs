// 1BM Snapshot Builder — GitHub Actions version.
// Port of the Cloudflare Worker buildSnapshot (~/workspace/1bm-worker/1bm-worker/worker.js).
// Runs twice an hour (:07/:37) via .github/workflows/snapshot.yml, writes snapshot.json at repo root.
// No dependencies (Node 18+ global fetch). Secrets come from env vars (GitHub Actions secrets).
// State files committed to the repo: open-odds.json (open odds per pick, 3-day idea),
// odds-cache.json (The Odds API response, max 6h old — free tier is only 500 credits/mo).

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = process.cwd();
const ODDS_TTL_MS = 6 * 60 * 60 * 1000; // 6h — keeps The Odds API free tier (~500/mo) alive

function readJson(name, fallback) {
  try {
    if (!existsSync(join(ROOT, name))) return fallback;
    return JSON.parse(readFileSync(join(ROOT, name), 'utf8'));
  } catch {
    return fallback;
  }
}
function writeJson(name, obj) {
  writeFileSync(join(ROOT, name), JSON.stringify(obj, null, 2) + '\n');
}

async function safeJson(url, headers = {}) {
  try {
    const res = await fetch(url, { headers });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

const openOdds = readJson('open-odds.json', {});
let openOddsChanged = false;

// League priority: UCL → Premier League → La Liga → Serie A → Bundesliga → Ligue 1 → Liga 1 → rest.
// API-Sports league names; country guard where the name is ambiguous (e.g. Egypt also has a "Premier League").
const LEAGUE_TIER = { ucl: 0, pl: 1, laliga: 2, seriea: 3, bundesliga: 4, ligue1: 5, liga1: 6, lain: 7 };
function classifyLeague(lg) {
  const name = lg.name || '';
  const country = lg.country || '';
  if (name === 'UEFA Champions League') return 'ucl';
  if (name === 'Premier League' && country === 'England') return 'pl';
  if (name === 'La Liga' && country === 'Spain') return 'laliga';
  if (name === 'Serie A' && country === 'Italy') return 'seriea';
  if (name === 'Bundesliga' && country === 'Germany') return 'bundesliga';
  if (name === 'Ligue 1' && country === 'France') return 'ligue1';
  if (country === 'Indonesia' && /^Liga 1$/i.test(name)) return 'liga1';
  return 'lain';
}
function leagueTier(fx) {
  return LEAGUE_TIER[classifyLeague(fx.league || {})];
}
function trackLineMovement(pickId, currentOdds) {
  if (!currentOdds || currentOdds <= 1) return null;
  if (openOdds[pickId] == null) {
    openOdds[pickId] = currentOdds;
    openOddsChanged = true;
    return Number(currentOdds);
  }
  return Number(openOdds[pickId]);
}

async function buildSnapshot(env) {
  const matches = [];
  const today = new Date().toISOString().slice(0, 10);
  const counts = { odds: 0, football: 0, esports: 0, dota: 0 };

  // 1. The Odds API — benchmark odds (UCL h2h, EU). Cached max 6h to protect the free tier.
  const oddsMap = {};
  if (env.THE_ODDS_API_KEY) {
    let cache = readJson('odds-cache.json', { fetchedAt: null, odds: [] });
    const fresh = cache.fetchedAt && Date.now() - new Date(cache.fetchedAt).getTime() < ODDS_TTL_MS;
    let soccerOdds = fresh ? cache.odds : null;
    if (!soccerOdds) {
      soccerOdds = await safeJson(
        `https://api.the-odds-api.com/v4/sports/soccer_uefa_champs_league/odds/?apiKey=${env.THE_ODDS_API_KEY}&regions=eu&markets=h2h`
      );
      if (Array.isArray(soccerOdds)) {
        cache = { fetchedAt: new Date().toISOString(), odds: soccerOdds };
        writeJson('odds-cache.json', cache);
      }
    }
    if (Array.isArray(soccerOdds)) {
      for (const ev of soccerOdds) {
        const key = `${ev.home_team}__${ev.away_team}`.toLowerCase();
        const outcomes = ev.bookmakers?.[0]?.markets?.[0]?.outcomes || [];
        oddsMap[key] = outcomes;
      }
      counts.odds = soccerOdds.length;
    }
  } else {
    writeJson('odds-cache.json', { fetchedAt: null, odds: [] });
  }

  // 2. API-Sports Football (100 req/day free) — today's fixtures.
  // Priority sort over the FULL day response (UCL first, then PL, La Liga, Serie A,
  // Bundesliga, Ligue 1, Liga 1, rest; kickoff order inside each tier) — never the
  // first 12 raw fixtures, or early obscure leagues crowd out UCL (17:45/20:00 UTC).
  // Cap 12 football matches; raise to 18 when a priority league would otherwise be cut.
  if (env.API_SPORTS_KEY) {
    const fb = await safeJson(
      `https://v3.football.api-sports.io/fixtures?date=${today}`,
      { 'x-apisports-key': env.API_SPORTS_KEY }
    );
    const fixtures = (fb?.response || []).slice().sort((a, b) => {
      const ta = leagueTier(a);
      const tb = leagueTier(b);
      if (ta !== tb) return ta - tb;
      return String(a.fixture?.date || '').localeCompare(String(b.fixture?.date || ''));
    });
    let cap = 12;
    if (fixtures.slice(12).some((fx) => leagueTier(fx) < 7)) cap = 18;
    for (const fx of fixtures.slice(0, cap)) {
      const id = `fb-${fx.fixture.id}`;
      const home = fx.teams.home.name;
      const away = fx.teams.away.name;
      const oKey = `${home}__${away}`.toLowerCase();
      const mk = oddsMap[oKey] || [];
      const homeOdd = mk.find((o) => o.name === home)?.price || null;
      const openHome = await trackLineMovement(`${id}-h`, homeOdd);
      const lg = fx.league || {};
      const league = classifyLeague(lg);
      const st = fx.fixture.status || {};
      const gl = fx.goals || {};
      matches.push({
        id,
        sport: 'football',
        league,
        format: '90 Menit',
        comp: fx.league.name,
        kick: fx.fixture.date,
        home,
        away,
        homeLogo: fx.teams.home.logo,
        awayLogo: fx.teams.away.logo,
        venue: fx.fixture.venue?.name || '',
        status: st.short || 'NS',
        score: { home: gl.home ?? null, away: gl.away ?? null },
        probs: [45, 25, 30],
        probSrc: 'Estimasi awal — prior 45/25/30',
        picks: homeOdd
          ? [{ id: `${id}-h`, label: `${home} Menang`, prob: Math.round((1 / homeOdd) * 100), range: `${homeOdd.toFixed(2)}`, cat: 'aman', openOdds: openHome, marketOdds: homeOdd }]
          : [],
      });
      counts.football++;
    }
  }

  // 3. PandaScore Esports (free 1.000 req/hour) — upcoming matches.
  if (env.PANDASCORE_KEY) {
    const ps = await safeJson(
      'https://api.pandascore.co/matches/upcoming?per_page=10',
      { Authorization: `Bearer ${env.PANDASCORE_KEY}` }
    );
    for (const m of ps || []) {
      if (m.scheduled_at && new Date(m.scheduled_at).getTime() < new Date(today + 'T00:00:00Z').getTime()) continue;
      const t1 = m.opponents?.[0]?.opponent;
      const t2 = m.opponents?.[1]?.opponent;
      if (!t1 || !t2) continue;
      const slug = m.videogame?.slug || 'esports';
      const league = slug === 'dota-2' ? 'dota2' : slug === 'mobile-legends' ? 'mlbb' : 'lain';
      const fmt = m.number_of_games ? `Bo${m.number_of_games}` : 'Bo3';
      matches.push({
        id: `ps-${m.id}`,
        sport: 'esports',
        league,
        format: fmt,
        comp: `${m.league?.name || 'Esports'} (${fmt})`,
        kick: m.scheduled_at || 'Jadwal menyusul',
        home: t1.name,
        away: t2.name,
        homeTag: t1.acronym || t1.name.slice(0, 3).toUpperCase(),
        awayTag: t2.acronym || t2.name.slice(0, 3).toUpperCase(),
        homeLogo: t1.image_url || '',
        awayLogo: t2.image_url || '',
        venue: m.tournament?.name || '',
        probs: [50, 0, 50],
        probSrc: 'Estimasi awal 50/50 — PandaScore',
        picks: [
          { id: `ps-${m.id}-1`, label: `${t1.name} Menang (${fmt})`, prob: 50, range: `${fmt}`, cat: 'berani', marketOdds: null },
          { id: `ps-${m.id}-2`, label: `${t2.name} Menang (${fmt})`, prob: 50, range: `${fmt}`, cat: 'berani', alt: true, marketOdds: null },
        ],
      });
      counts.esports++;
    }
  }

  // 4. OpenDota Pro Matches (free, no key).
  const od = await safeJson('https://api.opendota.com/api/proMatches');
  if (Array.isArray(od)) {
    for (const g of od.slice(0, 3)) {
      if (!g.radiant_name || !g.dire_name) continue;
      matches.push({
        id: `od-${g.match_id}`,
        sport: 'esports',
        league: 'dota2',
        format: 'Bo3',
        comp: `Dota 2 · ${g.league_name || 'Pro Match'}`,
        kick: 'Terbaru (OpenDota)',
        home: g.radiant_name,
        away: g.dire_name,
        homeTag: g.radiant_name.slice(0, 4).toUpperCase(),
        awayTag: g.dire_name.slice(0, 4).toUpperCase(),
        venue: 'OpenDota Live Feed',
        probs: [50, 0, 50],
        probSrc: 'Estimasi awal 50/50 — OpenDota',
        why: `Skor terakhir tercatat: ${g.radiant_score} - ${g.dire_score}.`,
        picks: [],
      });
      counts.dota++;
    }
  }

  return {
    updatedAt: new Date().toISOString(),
    source: '1BM GitHub Actions',
    matches,
    counts,
  };
}

const snap = await buildSnapshot(process.env);
writeJson('snapshot.json', { updatedAt: snap.updatedAt, source: snap.source, matches: snap.matches });
writeJson('open-odds.json', openOdds);
console.log(`snapshot.json: ${snap.matches.length} laga (odds:${snap.counts.odds} bola:${snap.counts.football} esports:${snap.counts.esports} dota:${snap.counts.dota}) — openOdds ${openOddsChanged ? 'diperbarui' : 'tetap'}`);
