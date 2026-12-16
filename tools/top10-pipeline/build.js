#!/usr/bin/env node
'use strict';
// Weekly "Top 10" feed builder — powered by TMDB Trending.
//
// Fetches the official TMDB Trending endpoint (/3/trending/movie/week and
// /3/trending/tv/week), which returns titles ranked by real-time weekly
// popularity — exactly what "Top 10 this week" should show. No bulk dataset
// downloads, no weighted-rating hacks; TMDB already sorts by what people are
// actually watching right now.
//
// Requires TMDB_API_KEY env var (free key from themoviedb.org).

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const OUT = path.resolve(process.env.DAHAB_TOP10_OUT || path.join(__dirname, 'out'));
const TMDB_BASE = 'https://api.themoviedb.org/3';
const TMDB_KEY = process.env.TMDB_API_KEY;

async function tmdbFetch(endpoint, params = {}) {
  if (!TMDB_KEY) throw new Error('TMDB_API_KEY env var required');
  const q = new URLSearchParams({ api_key: TMDB_KEY, language: 'en-US' });
  Object.entries(params).forEach(([k, v]) => q.set(k, String(v)));
  const url = `${TMDB_BASE}${endpoint}?${q.toString()}`;
  const r = await fetch(url);
  if (!r.ok) throw new Error(`TMDB ${endpoint} HTTP ${r.status}: ${await r.text()}`);
  return r.json();
}

function extractYear(item) {
  const date = item.release_date || item.first_air_date || '';
  const y = parseInt(date.slice(0, 4), 10);
  return y > 1900 ? y : null;
}

const TRENDING_PAGES = 5; // 5 × ~20 results = up to 100 ranked candidates.

async function fetchTrending(mediaType) {
  const pages = await Promise.all(
    Array.from({ length: TRENDING_PAGES }, (_, i) =>
      tmdbFetch(`/trending/${mediaType}/week`, { page: i + 1 })
    )
  );
  const out = [];
  const seen = new Set();
  for (const data of pages) {
    for (const item of (data.results || [])) {
      const title = item.title || item.name || 'Untitled';
      const year = extractYear(item);
      const key = item.id ? 'id:' + item.id : title.toLowerCase() + '\u0001' + (year || '');
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        title,
        year,
        rating: Math.round((item.vote_average || 0) * 10) / 10,
        votes: item.vote_count || 0,
        rank: out.length,
      });
    }
  }
  return out;
}

async function main() {
  console.log('[top10] fetching TMDB weekly trending…');
  const [movies, series] = await Promise.all([
    fetchTrending('movie'),
    fetchTrending('tv'),
  ]);

  for (const [name, list] of [['movies', movies], ['series', series]]) {
    if (list.length < 10) throw new Error('TMDB returned fewer than 10 ' + name);
    console.log('[top10] ' + name + ': ' + list.length + ' ranked candidates; first 10: ' +
      list.slice(0, 10).map(e => e.title + ' (' + (e.year || '?') + ') ' + e.rating).join(' · '));
  }

  const generatedAt = new Date().toISOString();
  const weekLabel = new Date().toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
  const feed = {
    schema: 1,
    generatedAt,
    weekLabel: 'week of ' + weekLabel,
    source: 'tmdb trending (api.themoviedb.org), weekly chart',
    movies,
    series,
  };
  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(path.join(OUT, 'manifest.json'), JSON.stringify(feed, null, 2));
  console.log('[top10] wrote ' + path.join(OUT, 'manifest.json'));
}

main().catch(e => { console.error('[top10] build FAILED: ' + e.message); process.exit(1); });
