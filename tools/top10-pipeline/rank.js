#!/usr/bin/env node
'use strict';
// Pure IMDb Top-10 computation for the weekly top10 feed.
//
// Input: the official IMDb daily datasets (datasets.imdbws.com) —
// title.basics.tsv.gz and title.ratings.tsv.gz. The ranking replicates IMDb's
// published weighted formula for its chart:
//
//   WR = (v / (v + m)) * R + (m / (v + m)) * C
//
//   v = number of votes, R = average rating, m = minimum votes required to be
//   listed (25,000), C = the mean rating across the whole qualified pool.
//
// Only the top 10 per type ever leave this file; the datasets stay on the
// runner. A title only enters the pool when the type is exactly movie /
// tvSeries, isAdult is 0, and the start year is plausible (1930..next year).

const MIN_VOTES = 25000;
const MIN_YEAR = 1930;

// Parse a single line from title.basics.tsv. Returns null for rows that can
// never chart (wrong type, adult, bad year), else { tconst, title, year }.
function basicsRow(line) {
  const cols = String(line || '').split('\t');
  if (cols.length < 6) return null;
  const [, type, primary, , isAdult, startYear] = cols;
  if (type !== 'movie' && type !== 'tvSeries') return null;
  if (isAdult === '1') return null;
  const year = parseInt(startYear, 10);
  if (!(year >= MIN_YEAR && year <= new Date().getFullYear() + 1)) return null;
  const title = String(primary || '').trim();
  if (!title) return null;
  return { tconst: cols[0], type, title, year };
}

// Parse a single line from title.ratings.tsv. Returns null for rows below the
// vote floor (they can never chart), else { tconst, avg, votes }.
function ratingsRow(line) {
  const cols = String(line || '').split('\t');
  if (cols.length < 3) return null;
  const avg = parseFloat(cols[1]);
  const votes = parseInt(cols[2], 10);
  if (!(avg > 0 && avg <= 10) || !(votes >= MIN_VOTES)) return null;
  return { tconst: cols[0], avg, votes };
}

function weightedRank(r, v, m, C) {
  return (v / (v + m)) * r + (m / (v + m)) * C;
}

// Build the top-10 for one type from parsed basics lines + a ratings map
// (tconst -> { avg, votes }). Pure and deterministic; returns an array of
// exactly 10 (or fewer when the pool is empty, which callers treat as a
// broken build) of { title, year, rating, votes } in chart order.
function computeTop10(basicsLines, ratings, type) {
  const pool = [];
  for (const line of basicsLines) {
    const b = basicsRow(line);
    if (!b || b.type !== type) continue;
    const r = ratings.get(b.tconst);
    if (!r) continue;
    pool.push({ title: b.title, year: b.year, avg: r.avg, votes: r.votes });
  }
  if (!pool.length) return [];
  const C = pool.reduce((acc, x) => acc + x.avg, 0) / pool.length;
  pool.sort((a, b) => weightedRank(b.avg, b.votes, MIN_VOTES, C) - weightedRank(a.avg, a.votes, MIN_VOTES, C));
  return pool.slice(0, 10).map(x => ({ title: x.title, year: x.year, rating: x.avg, votes: x.votes }));
}

module.exports = { basicsRow, ratingsRow, weightedRank, computeTop10, MIN_VOTES, MIN_YEAR };