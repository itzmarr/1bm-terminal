// 1BM Snapshot Builder — GitHub Actions version.
// Runs twice an hour (:07/:37) via .github/workflows/snapshot.yml, writes snapshot.json at repo root.
// No dependencies (Node 18+ global fetch). Secrets come from env vars (GitHub Actions secrets).
// Football fixtures: football-data.org v4 (free: 10 req/min, no card) — ONE call to
// /v4/matches?dateFrom={today}&dateTo={tomorrow} (dateTo is EXCLUSIVE on this endpoint).
// (CL, PL, PD, SA, BL1, FL1, ELC, DED, PPL, BSA, EC, WC). Liga 1 Indonesia is NOT
// covered and drops out of the snapshot for now. Free-tier scores are DELAYED,
// not real-time live — FT scores arrive, in-play scores may lag.
// State files committed to the repo: open-odds.json (open odds per pick, 3-day idea),
// odds-cache.json — PER-LEAGUE The Odds API cache, 12h TTL, v2 format:
//   { version: 2, leagues: { "<sportKey>": { fetchedAt, odds: [...], remaining } } }
// Free tier is only 500 credits/mo (1 credit per odds call: 1 region x 1 market).
// Worst case 6 leagues x 2/day x 30 = 360/mo. Odds are fetched ONLY for leagues
// present in today's selected fixtures, so a normal day costs far less.
// FAIL-LOUD: if the football-data.org fixtures feed fails, the build exits non-zero
// and nothing is committed — the last good snapshot stays live. Never commit 0 football.

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = process.cwd();
const ODDS_TTL_MS = 12 * 60 * 60 * 1000; // 12h — keeps The Odds API free tier (~500/mo) alive
const FIXTURE_RETRY_DELAY_MS = 2000;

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

// Verbose fetch for the football feed: returns { data, status } and logs HTTP status
// + a short error-body excerpt on failure. One retry on 429/5xx (short delay).
async function fetchFixturesVerbose(url, headers = {}) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(url, { headers });
      if (res.ok) return { data: await res.json(), status: res.status };
      const body = await res.text().catch(() => '');
      console.error(`football-data.org fixtures HTTP ${res.status}: ${String(body).slice(0, 200)} (percobaan ${attempt + 1}/2)`);
      if ((res.status === 429 || res.status >= 500) && attempt === 0) {
        await new Promise((r) => setTimeout(r, FIXTURE_RETRY_DELAY_MS));
        continue;
      }
      return { data: null, status: res.status };
    } catch (e) {
      console.error(`football-data.org fixtures error: ${e.message} (percobaan ${attempt + 1}/2)`);
      if (attempt === 0) {
        await new Promise((r) => setTimeout(r, FIXTURE_RETRY_DELAY_MS));
        continue;
      }
      return { data: null, status: 0 };
    }
  }
  return { data: null, status: 0 };
}

const openOdds = readJson('open-odds.json', {});
let openOddsChanged = false;

// League priority: UCL → Premier League → La Liga → Serie A → Bundesliga → Ligue 1 → Liga 1 → rest.
// football-data.org competition codes (free tier). Liga 1 Indonesia is not covered,
// so 'liga1' never occurs from this feed — the tier is kept for the sort order.
const LEAGUE_TIER = { ucl: 0, pl: 1, laliga: 2, seriea: 3, bundesliga: 4, ligue1: 5, liga1: 6, lain: 7 };
const FD_COMP_CODE = { CL: 'ucl', PL: 'pl', PD: 'laliga', SA: 'seriea', BL1: 'bundesliga', FL1: 'ligue1' };
function classifyLeague(lg) {
  return FD_COMP_CODE[lg.code] || 'lain';
}
function leagueTier(fx) {
  return LEAGUE_TIER[classifyLeague(fx.league || {})];
}

// football-data.org → internal fixture shape (the same shape the rest of the builder expects).
// Status enums: SCHEDULED, TIMED, IN_PLAY, PAUSED, FINISHED, POSTPONED, SUSPENDED, CANCELLED, AWARDED.
// AWARDED (walkover) maps to 'FT' — the match is decided with a final score.
const FD_STATUS_SHORT = {
  SCHEDULED: 'NS', TIMED: 'NS', IN_PLAY: '1H', PAUSED: 'HT', FINISHED: 'FT',
  POSTPONED: 'PST', SUSPENDED: 'PST', CANCELLED: 'PST', AWARDED: 'FT',
};
function normalizeFdMatch(m) {
  const ft = m.score?.fullTime || {};
  return {
    fixture: {
      id: m.id,
      date: m.utcDate,
      venue: { name: m.venue || '' },
      status: { short: FD_STATUS_SHORT[m.status] || 'NS' },
    },
    league: { code: m.competition?.code || '', name: m.competition?.name || '' },
    teams: {
      home: { name: m.homeTeam?.name || '', logo: m.homeTeam?.crest || '' },
      away: { name: m.awayTeam?.name || '', logo: m.awayTeam?.crest || '' },
    },
    goals: { home: ft.home ?? null, away: ft.away ?? null },
  };
}

// ---- Team-name handling (big-match filter + odds matching) ----
// Normalize: lowercase, strip accents, drop stopwords / pure-number tokens, alias variants.
const TEAM_TOKEN_ALIASES = { munchen: 'munich', lyonnais: 'lyon', internazionale: 'inter' };
const TOKEN_STOPWORDS = new Set(['fc', 'sc', 'cf', 'ac', 'as', 'cd', 'ud', 'rc', 'afc', 'de', 'la', 'le', 'di', 'van', 'der', 'den', 'het', 'ssc', 'us']);
function teamTokens(name) {
  const raw = String(name || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  return raw.split(/[^a-z0-9]+/).filter(Boolean)
    .filter((t) => !/^\d+$/.test(t) && !TOKEN_STOPWORDS.has(t))
    .map((t) => TEAM_TOKEN_ALIASES[t] || t);
}
// Two token lists match if one is a subset of the other (a token matches when equal,
// or one is a prefix of the other for tokens >= 4 chars — e.g. "lyon" vs "lyonnais").
function tokensMatch(a, b) {
  const tokEq = (x, y) => x === y || (x.length >= 4 && y.length >= 4 && (x.startsWith(y) || y.startsWith(x)));
  const setA = [...new Set(a)], setB = [...new Set(b)];
  if (!setA.length || !setB.length) return false;
  const subset = (small, big) => small.every((s) => big.some((t) => tokEq(s, t)));
  return subset(setA, setB) || subset(setB, setA);
}

// Big-match-only leagues (tiers 3-6): a fixture is included only if at least one team
// is a big club. UCL / PL / La Liga are full (every fixture). 'lain' has no big teams
// and is never selected.
const BIG_TEAMS = {
  seriea: ['inter', 'milan', 'juventus', 'napoli', 'roma', 'atalanta'],
  bundesliga: ['bayern', 'dortmund', 'leverkusen', 'leipzig', 'frankfurt'],
  ligue1: ['paris saint-germain', 'psg', 'marseille', 'monaco', 'lille', 'lyon'],
  liga1: ['persija', 'persib', 'bali united', 'psm', 'borneo', 'persebaya'],
};
function isBigMatch(fx) {
  const league = classifyLeague(fx.league || {});
  if (league === 'ucl' || league === 'pl' || league === 'laliga') return true;
  const keys = BIG_TEAMS[league];
  if (!keys) return false; // seriea/bundesliga/ligue1/liga1 only via big teams; 'lain' never
  const home = teamTokens(fx.teams?.home?.name || '');
  const away = teamTokens(fx.teams?.away?.name || '');
  return keys.some((key) => {
    const kt = teamTokens(key);
    return tokensMatch(home, kt) || tokensMatch(away, kt);
  });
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

// ---- Real probabilities from market odds ----
// The Odds API sport keys per league (Liga 1 has no coverage — no key, no fetch).
const ODDS_SPORT_KEY = {
  ucl: 'soccer_uefa_champs_league',
  pl: 'soccer_epl',
  laliga: 'soccer_spain_la_liga',
  seriea: 'soccer_italy_serie_a',
  bundesliga: 'soccer_germany_bundesliga',
  ligue1: 'soccer_france_ligue_1',
};

// Best odds per outcome (home/draw/away) across ALL bookmakers of one event.
// Outcome names are team names or "Draw"; team names go through the same normalizer
// as fixtures, so "Bayern München" matches "Bayern Munich", "Inter" matches "Inter Milan".
function bestOddsForEvent(ev) {
  let home = null, draw = null, away = null;
  const bms = ev.bookmakers || [];
  const homeT = teamTokens(ev.home_team);
  const awayT = teamTokens(ev.away_team);
  for (const bm of bms) {
    for (const mk of bm.markets || []) {
      if (mk.key !== 'h2h') continue;
      for (const o of mk.outcomes || []) {
        if (typeof o.price !== 'number' || o.price <= 1) continue;
        if (o.name === 'Draw') draw = Math.max(draw ?? 0, o.price);
        else if (tokensMatch(teamTokens(o.name), homeT)) home = Math.max(home ?? 0, o.price);
        else if (tokensMatch(teamTokens(o.name), awayT)) away = Math.max(away ?? 0, o.price);
      }
    }
  }
  if (!home || !draw || !away) return null;
  return { home, draw, away, bookmakers: bms.length };
}

// De-vig: implied = (1/odds) / sum(1/odds), rounded to whole % with largest-remainder
// so the three numbers always sum to exactly 100.
function devigProbs(home, draw, away) {
  const inv = [1 / home, 1 / draw, 1 / away];
  const tot = inv[0] + inv[1] + inv[2];
  const raw = inv.map((x) => (x / tot) * 100);
  const floors = raw.map((x) => Math.floor(x));
  let rem = 100 - floors.reduce((a, b) => a + b, 0);
  const order = [0, 1, 2].sort((a, b) => (raw[b] - floors[b]) - (raw[a] - floors[a]));
  for (let i = 0; i < rem; i++) floors[order[i % 3]]++;
  return floors;
}

async function fetchOddsApi(url) {
  try {
    const res = await fetch(url);
    const remaining = res.headers?.get?.('x-requests-remaining') ?? null;
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      console.warn(`Odds API HTTP ${res.status}: ${String(body).slice(0, 200)}`);
      return { data: null, remaining };
    }
    return { data: await res.json(), remaining };
  } catch (e) {
    console.warn(`Odds API error: ${e.message}`);
    return { data: null, remaining: null };
  }
}

// Load h2h odds for the leagues present in today's selection. Per-league 12h cache.
// Returns { [league]: [{ homeT, awayT, best, fetchedAt }] }. Odds failures are non-fatal:
// a league without odds simply falls back to the prior for its matches.
async function loadOddsForLeagues(leagues, apiKey) {
  const out = {};
  let totalEvents = 0;
  if (!apiKey) return { events: out, totalEvents };
  const cache = readJson('odds-cache.json', { version: 2, leagues: {} });
  if (!cache.leagues || typeof cache.leagues !== 'object') cache.leagues = {}; // legacy {fetchedAt, odds} format: treat as stale
  let cacheDirty = false;
  for (const lg of leagues) {
    const key = ODDS_SPORT_KEY[lg];
    if (!key) continue; // e.g. liga1: no Odds API coverage
    const entry = cache.leagues[key];
    const fresh = entry && entry.fetchedAt && Date.now() - new Date(entry.fetchedAt).getTime() < ODDS_TTL_MS && Array.isArray(entry.odds);
    if (fresh) {
      const ageH = ((Date.now() - new Date(entry.fetchedAt).getTime()) / 3600000).toFixed(1);
      console.log(`Odds ${key}: cache ${entry.odds.length} laga (umur ${ageH} jam)`);
      out[lg] = entry.odds.map((ev) => ({ homeT: teamTokens(ev.home_team), awayT: teamTokens(ev.away_team), best: bestOddsForEvent(ev), fetchedAt: entry.fetchedAt }));
      totalEvents += entry.odds.length;
      continue;
    }
    const { data, remaining } = await fetchOddsApi(
      `https://api.the-odds-api.com/v4/sports/${key}/odds/?apiKey=${apiKey}&regions=eu&markets=h2h`
    );
    if (remaining != null) console.log(`Odds ${key}: sisa kuota ${remaining} request`);
    if (!Array.isArray(data)) {
      console.warn(`Odds ${key}: gagal dimuat — laga liga ini pakai prior`);
      out[lg] = [];
      continue;
    }
    cache.leagues[key] = { fetchedAt: new Date().toISOString(), odds: data, remaining: remaining ?? null };
    cacheDirty = true;
    out[lg] = data.map((ev) => ({ homeT: teamTokens(ev.home_team), awayT: teamTokens(ev.away_team), best: bestOddsForEvent(ev), fetchedAt: cache.leagues[key].fetchedAt }));
    totalEvents += data.length;
    console.log(`Odds ${key}: ${data.length} laga dari API`);
  }
  if (cacheDirty) writeJson('odds-cache.json', { version: 2, leagues: cache.leagues });
  return { events: out, totalEvents };
}

function findOddsEvent(events, home, away) {
  const ht = teamTokens(home), at = teamTokens(away);
  return (events || []).find((ev) => tokensMatch(ev.homeT, ht) && tokensMatch(ev.awayT, at)) || null;
}

async function buildSnapshot(env) {
  const matches = [];
  const today = new Date().toISOString().slice(0, 10);
  const counts = { odds: 0, football: 0, esports: 0, dota: 0, market: 0, prior: 0 };

  // 1. football-data.org v4 (free: 10 req/min, no card) — today's matches, ONE call.
  // Free tier covers 12 competitions; Liga 1 Indonesia is NOT covered and drops out.
  // Free-tier scores are DELAYED, not real-time live — FT scores arrive, in-play may lag.
  // NOTE: on /v4/matches the dateTo bound is EXCLUSIVE — dateFrom==dateTo returns 0
  // matches (verified live 9 Dec 2026: Dec9->Dec9 = 0, Dec9->Dec10 = 14). The per-
  // competition endpoint treats dateTo as inclusive, but /v4/matches does not.
  // FAIL-LOUD: if the feed is down/empty, exit non-zero so the workflow goes red and the
  // last good snapshot stays live. Never commit a snapshot with 0 football.
  if (!env.FOOTBALL_DATA_KEY) {
    console.error('FATAL: FOOTBALL_DATA_KEY tidak ada — build dibatalkan agar snapshot lama tetap live');
    process.exit(1);
  }
  const tomorrow = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
  const { data: fd, status: fdStatus } = await fetchFixturesVerbose(
    `https://api.football-data.org/v4/matches?dateFrom=${today}&dateTo=${tomorrow}`,
    { 'X-Auth-Token': env.FOOTBALL_DATA_KEY }
  );
  if (!fd || !Array.isArray(fd.matches)) {
    if (fdStatus === 401) {
      console.error('FATAL: FOOTBALL_DATA_KEY ditolak (HTTP 401) — key salah atau tidak aktif, periksa secret FOOTBALL_DATA_KEY — build dibatalkan');
    } else {
      console.error(`FATAL: fixtures gagal dimuat (HTTP ${fdStatus}) — build dibatalkan`);
    }
    process.exit(1);
  }
  if (fd.matches.length === 0) {
    console.error('FATAL: fixtures kosong (0 laga dari football-data.org) — build dibatalkan');
    process.exit(1);
  }
  console.log(`Fixtures football-data.org: ${fd.matches.length} laga (HTTP ${fdStatus})`);
  const fixturesRaw = fd.matches.map(normalizeFdMatch);

  // Priority: UCL / PL / La Liga full; Serie A, Bundesliga, Ligue 1, Liga 1 big-match-only;
  // 'lain' never selected. Sort the FULL day response by tier then kickoff, then cap.
  // Cap 12 football matches; raise to 18 when a priority fixture would otherwise be cut.
  const fixtures = fixturesRaw.filter(isBigMatch).slice().sort((a, b) => {
    const ta = leagueTier(a);
    const tb = leagueTier(b);
    if (ta !== tb) return ta - tb;
    return String(a.fixture?.date || '').localeCompare(String(b.fixture?.date || ''));
  });
  let cap = 12;
  if (fixtures.slice(12).some((fx) => leagueTier(fx) < 7)) cap = 18;
  const selected = fixtures.slice(0, cap);
  console.log(`Seleksi: ${selected.length} laga bola (dari ${fixturesRaw.length} fixture, ${fixtures.length} lolos filter)`);

  // 2. The Odds API — real probabilities, ONLY for leagues present in the selection.
  const leaguesPresent = [...new Set(selected.map((fx) => classifyLeague(fx.league || {})))];
  const { events: oddsEvents, totalEvents } = await loadOddsForLeagues(leaguesPresent, env.THE_ODDS_API_KEY);
  counts.odds = totalEvents;

  for (const fx of selected) {
    const id = `fb-${fx.fixture.id}`;
    const home = fx.teams.home.name;
    const away = fx.teams.away.name;
    const lg = fx.league || {};
    const league = classifyLeague(lg);
    const st = fx.fixture.status || {};
    const gl = fx.goals || {};
    // Real probability: best odds across bookmakers, de-vigged. Fallback: prior (honest label).
    const evOdds = findOddsEvent(oddsEvents[league], home, away);
    const best = evOdds?.best || null;
    let probs = [45, 25, 30];
    let probSrc = 'Estimasi awal — prior 45/25/30';
    let homeOdd = null;
    if (best) {
      probs = devigProbs(best.home, best.draw, best.away);
      homeOdd = best.home;
      probSrc = `Pasar — The Odds API, de-vig (${best.bookmakers} bandar, ${String(evOdds.fetchedAt).slice(0, 10)})`;
      counts.market++;
    } else {
      counts.prior++;
    }
    const openHome = homeOdd ? trackLineMovement(`${id}-h`, homeOdd) : null;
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
      probs,
      probSrc,
      picks: homeOdd
        ? [{ id: `${id}-h`, label: `${home} Menang`, prob: probs[0], range: `${homeOdd.toFixed(2)}`, cat: 'aman', openOdds: openHome, marketOdds: homeOdd }]
        : [],
    });
    counts.football++;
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
console.log(`snapshot.json: ${snap.matches.length} laga (odds:${snap.counts.odds} bola:${snap.counts.football} esports:${snap.counts.esports} dota:${snap.counts.dota}) — probs pasar:${snap.counts.market} prior:${snap.counts.prior} — openOdds ${openOddsChanged ? 'diperbarui' : 'tetap'}`);
