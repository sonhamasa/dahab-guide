#!/usr/bin/env node
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const sharp = require('sharp');
const C = require('../../lib/iptv-core');
const G = require('../../lib/guide-core');
const P = require('./pipeline-core');
const O = require('./iptv-org-osn');
const X = require('./iptv-org-scraper');
const config = require('./sources.json');

const ROOT = path.join(__dirname, '..', '..');
const OUT = path.resolve(process.env.DAHAB_GUIDE_OUT || path.join(__dirname, 'out'));
const CORE_ONLY = process.argv.includes('--core-only') || process.env.DAHAB_GUIDE_CORE_ONLY === '1';
const SKIP_ELCINEMA = process.argv.includes('--skip-elcinema') || process.env.DAHAB_SKIP_ELCINEMA === '1';
const NOW = Date.now();
const GUIDE_MANIFEST_URL = process.env.DAHAB_GUIDE_MANIFEST_URL
  || 'https://sonhamasa.github.io/dahab-guide/guide/v1/manifest.json';
const CORE_TOKENS = new Set(['AE1', 'SA2', 'ALJAZEERA1', 'BEIN1', 'UK1', 'ID1', 'IN1', 'TR1']);

function log(s) { console.log('[guide] ' + s); }
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
function sha(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }
function cleanOut() {
  fs.mkdirSync(OUT, { recursive: true });
  for (const name of fs.readdirSync(OUT)) {
    const p = path.join(OUT, name);
    const st = fs.statSync(p);
    if (st.isDirectory()) fs.rmSync(p, { recursive: true, force: true });
    else fs.unlinkSync(p);
  }
  fs.mkdirSync(path.join(OUT, 'shards'), { recursive: true });
  fs.mkdirSync(path.join(OUT, 'assets', 'logos'), { recursive: true });
}

async function fetchBuffer(url, opts) {
  opts = opts || {};
  let last;
  for (let attempt = 0; attempt <= (opts.retries == null ? 2 : opts.retries); attempt++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), opts.timeout || 90000);
    try {
      const r = await fetch(url, {
        redirect: 'follow',
        signal: ctrl.signal,
        headers: { 'User-Agent': 'Dahab-Guide-Pipeline/1.0', Accept: '*/*' },
      });
      clearTimeout(timer);
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return { buffer: Buffer.from(await r.arrayBuffer()), status: r.status, finalUrl: r.url, type: r.headers.get('content-type') || '' };
    } catch (e) {
      clearTimeout(timer);
      last = e;
      if (attempt < (opts.retries == null ? 2 : opts.retries)) await sleep((attempt + 1) * 1200);
    }
  }
  throw last;
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let at = 0;
  async function worker() {
    while (at < items.length) {
      const i = at++;
      try { out[i] = await fn(items[i], i); }
      catch (e) { out[i] = { error: e }; }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

// An individual upstream may briefly return an empty or stale guide while all
// the other feeds are healthy. Keep the previous immutable generation handy so
// a partial build can fill that source's gaps instead of publishing a hole.
// Previous data is only eligible for one day and is filtered to the current
// programme window; a dead source can never keep old listings alive forever.
async function loadPreviousGeneration() {
  try {
    const r = await fetchBuffer(GUIDE_MANIFEST_URL, { timeout: 12000, retries: 1 });
    const manifest = JSON.parse(r.buffer.toString('utf8'));
    const generatedAt = Date.parse(manifest.generatedAt || '');
    const ageMs = NOW - generatedAt;
    if (manifest.schema !== 1 || !manifest.shards || !Number.isFinite(ageMs) || ageMs < 0 || ageMs > 24 * G.HOUR) {
      log('previous guide generation unavailable or older than 24h; source fallback disabled');
      return null;
    }
    return { manifest, base: new URL('.', GUIDE_MANIFEST_URL).href };
  } catch (e) {
    log('previous guide generation could not be read; continuing without source fallback (' + e.message + ')');
    return null;
  }
}

async function loadPreviousShard(previous, token) {
  const ref = previous && previous.manifest.shards && previous.manifest.shards[token];
  if (!ref || !ref.path) return null;
  const r = await fetchBuffer(new URL(ref.path, previous.base).href, { timeout: 30000, retries: 1 });
  if (ref.sha256 && sha(r.buffer) !== ref.sha256) throw new Error('previous shard checksum mismatch');
  const raw = ref.encoding === 'gzip' ? zlib.gunzipSync(r.buffer) : r.buffer;
  const compact = JSON.parse(raw.toString('utf8'));
  if (compact.schema !== 1 || compact.token !== token) throw new Error('previous shard identity mismatch');
  const parsed = P.expandCompactShard(compact);
  const lo = NOW - 6 * G.HOUR, hi = NOW + config.windowHours * G.HOUR;
  Object.keys(parsed.chans).forEach(id => {
    parsed.chans[id] = parsed.chans[id].filter(p => p.e > lo && p.s < hi);
    if (!parsed.chans[id].length) delete parsed.chans[id];
  });
  Object.keys(parsed.names).forEach(id => { if (!parsed.chans[id]) delete parsed.names[id]; });
  Object.keys(parsed.icons).forEach(id => { if (!parsed.chans[id]) delete parsed.icons[id]; });
  return { channels: Object.keys(parsed.chans).map(id => ({
    id,
    names: parsed.names[id] || [],
    programs: parsed.chans[id],
    icon: parsed.icons[id] || '',
    sources: ['last-good/' + token],
  })) };
}

// Source ids a dropCopies feed discarded THIS run as copied placeholder
// schedules. The previous generation (built before the drop, or itself carried
// forward) still holds them, so retaining it re-published Saudi Quran's
// cartoons on 2026-12-07 even though AE1 had just dropped that copy.
const droppedCopyIds = new Set();

async function retainLastGoodShard(previous, target, token) {
  if (!previous) return false;
  try {
    const old = await loadPreviousShard(previous, token);
    if (old) old.channels = old.channels.filter(ch => !ch.names.some(n => droppedCopyIds.has(n)));
    if (!old || !old.channels.length) return false;
    P.mergeShards(target, old);
    log(`${token}: retained current-window programmes from the previous good generation`);
    return true;
  } catch (e) {
    log(`${token}: previous good shard unavailable (${e.message})`);
    return false;
  }
}

function elcCairoOffset(y, mo, d) {
  const lastDow = (yy, m, dow) => {
    const dt = new Date(Date.UTC(yy, m + 1, 0));
    return dt.getUTCDate() - ((dt.getUTCDay() - dow + 7) % 7);
  };
  const on = Date.UTC(y, 3, lastDow(y, 3, 5));
  const off = Date.UTC(y, 9, lastDow(y, 9, 4));
  const t = Date.UTC(y, mo, d);
  return t >= on && t < off ? 3 : 2;
}
const ELC_MONTHS = { january: 0, february: 1, march: 2, april: 3, may: 4, june: 5, july: 6, august: 7, september: 8, october: 9, november: 10, december: 11 };
function elcDate(dayTxt, timeTxt) {
  const dm = String(dayTxt).match(/(\d{1,2})\s+([A-Za-z]+)/);
  const tm = String(timeTxt).match(/(\d{1,2}):(\d{2})\s*(AM|PM)/i);
  if (!dm || !tm) return 0;
  const mo = ELC_MONTHS[dm[2].toLowerCase()];
  if (mo === undefined) return 0;
  let y = new Date(NOW).getUTCFullYear();
  let hh = +tm[1] % 12;
  if (/pm/i.test(tm[3])) hh += 12;
  let t = Date.UTC(y, mo, +dm[1], hh, +tm[2]) - elcCairoOffset(y, mo, +dm[1]) * G.HOUR;
  if (t - NOW > 180 * 86400000) t -= 365 * 86400000;
  else if (NOW - t > 180 * 86400000) t += 365 * 86400000;
  return t;
}
function elcParseChannel(html) {
  const raw = [];
  const lo = NOW - 6 * G.HOUR, hi = NOW + config.windowHours * G.HOUR;
  const days = String(html).split(/class="\s*dates"\s*>/).slice(1);
  for (const seg of days) {
    const day = (seg.match(/^([^<]+)/) || [, ''])[1].trim();
    for (const block of seg.split('boxed-category-').slice(1)) {
      const time = block.match(/<li>\s*(\d{1,2}:\d{2}\s*(?:AM|PM))\s*<\/li>/i);
      const dur = block.match(/\[(\d+)\s*minutes?\]/i);
      const title = block.match(/<a href="(\/(?:en|ar)\/work\/\d+\/)">([^<][^<]*)<\/a>/);
      if (!time || !title) continue;
      const s = elcDate(day, time[1]);
      const t = P.decodeXml(title[2].replace(/<[^>]*>/g, '')).trim();
      if (!s || !t) continue;
      const kind = block.match(/<li>\s*(Movie|Series|Program|Play|Documentary)\s*(?:<[^>]*>)?\s*\(\s*(\d{4})\s*\)/i);
      raw.push({ s, dur: dur ? +dur[1] : 0, t, d: kind ? kind[1] + ' (' + kind[2] + ')' : '', w: title[1] });
    }
  }
  raw.sort((a, b) => a.s - b.s);
  return raw.map((x, i) => {
    let e = x.s + (x.dur ? x.dur * 60000 : G.HOUR);
    if (raw[i + 1] && raw[i + 1].s > x.s && raw[i + 1].s < e) e = raw[i + 1].s;
    const p = { s: x.s, e, t: x.t };
    if (x.d) p.d = x.d;
    if (x.w) p.w = x.w;
    return p;
  }).filter(x => x.e > x.s && x.e >= lo && x.s <= hi);
}

function elcArabicTitles(html) {
  const map = new Map();
  const re = /<a href="\/(?:ar\/)?work\/(\d+)\/">([^<]+)<\/a>/g;
  let m;
  while ((m = re.exec(String(html)))) {
    const t = P.decodeXml(m[2]).trim();
    if (t && /[\u0600-\u06FF]/.test(t) && !map.has(m[1])) map.set(m[1], t);
  }
  return map;
}

async function buildElcinema(registry) {
  const base = 'https://elcinema.com';
  const dirBuf = await fetchBuffer(base + '/en/tvguide/', { timeout: 45000, retries: 3 });
  const html = dirBuf.buffer.toString('utf8');
  const seen = new Map();
  const re = /<a[^>]*title="([^"]+)"[^>]*href="\/en\/tvguide\/(\d+)\/"/g;
  let m;
  while ((m = re.exec(html))) if (!seen.has(m[2])) seen.set(m[2], P.decodeXml(m[1]).trim());
  const list = Array.from(seen, ([id, name]) => ({ id, name }));
  log('elcinema directory: ' + list.length + ' channels');
  let nextStart = 0;
  async function politeFetch(ch, arabic) {
    const wait = Math.max(0, nextStart - Date.now());
    if (wait) await sleep(wait);
    nextStart = Date.now() + 750;
    const r = await fetchBuffer(base + (arabic ? '' : '/en') + '/tvguide/' + ch.id + '/', { timeout: 45000, retries: 3 });
    return r.buffer.toString('utf8');
  }
  const results = await mapLimit(list, 2, async (ch, i) => {
    const entries = elcParseChannel(await politeFetch(ch));
    // The English page only transliterates ("Hob Omry"); the Arabic page has
    // the real title for the same work id. Best effort: a failure keeps English.
    try {
      const arabic = elcArabicTitles(await politeFetch(ch, true));
      for (const p of entries) {
        const work = (String(p.w || '').match(/work\/(\d+)/) || [])[1];
        const ar = work && arabic.get(work);
        if (ar && ar !== p.t) p.titles = { en: p.t, ar };
      }
    } catch (_) {}
    if ((i + 1) % 20 === 0) log(`elcinema ${i + 1}/${list.length}`);
    return { ch, entries };
  });
  const parsed = { chans: {}, names: {}, icons: {} };
  results.forEach(x => {
    if (!x || x.error || !x.entries || !x.entries.length) return;
    const id = 'elcinema.' + x.ch.id;
    parsed.chans[id] = x.entries;
    parsed.names[id] = [x.ch.name, x.ch.name.replace(/\s+channel\s*$/i, '').trim()].filter((n, i, a) => n && a.indexOf(n) === i);
  });
  const source = { id: 'ELCINEMA', priority: 45 };
  return { parsed, source, shard: P.shardFromParsed(parsed, source, registry) };
}

function writeHashedJson(prefix, value, dir) {
  const raw = Buffer.from(JSON.stringify(value));
  const body = zlib.gzipSync(raw, { level: 9 });
  const digest = sha(body);
  const rel = path.posix.join(dir || '', prefix + '.' + digest.slice(0, 16) + '.json.gz');
  const abs = path.join(OUT, ...rel.split('/'));
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, body);
  return { path: rel, sha256: digest, bytes: body.length, decodedBytes: raw.length, encoding: 'gzip' };
}

async function processLogo(buffer) {
  const image = sharp(buffer, { limitInputPixels: 20_000_000, failOn: 'warning' });
  let trimmed = image.trim({ threshold: 10 });
  const meta = await trimmed.metadata();
  if (!meta.width || !meta.height || meta.width < 24 || meta.height < 16) throw new Error('image too small');
  trimmed = trimmed.resize(512, 512, { fit: 'inside', withoutEnlargement: true });
  const resized = await trimmed.toBuffer();
  const rm = await sharp(resized).metadata();
  const pad = Math.max(4, Math.round(Math.max(rm.width, rm.height) * 0.08));
  const out = await sharp(resized)
    .extend({ top: pad, bottom: pad, left: pad, right: pad, background: { r: 0, g: 0, b: 0, alpha: 0 } })
    .webp({ lossless: true, effort: 5 })
    .toBuffer();
  const om = await sharp(out).metadata();
  return { buffer: out, width: om.width, height: om.height };
}

async function buildLogos(channels, logos, usedIds) {
  const registry = P.createRegistry(channels);
  const logosByChannel = new Map();
  (logos || []).forEach(l => {
    if (!l || !l.channel) return;
    const arr = logosByChannel.get(l.channel) || [];
    arr.push(l); logosByChannel.set(l.channel, arr);
  });
  const idx = await fetchBuffer('https://cdn.jsdelivr.net/gh/sonhamasa/dahab-logos@master/index.json', { timeout: 45000 });
  const files = JSON.parse(idx.buffer.toString('utf8'));
  // tv-logo tree up-front: the community repo is a third candidate in the
  // curated quality race (it often has a high-res mark where both the official
  // record and our curated file are tiny), and the alias section below reuses
  // the same fetch.
  let treeData = null;
  const tvLogoByKey = new Map();
  try {
    const treeR = await fetchBuffer('https://api.github.com/repos/tv-logo/tv-logos/git/trees/main?recursive=1', { timeout: 60000, retries: 2 });
    const parsedTree = JSON.parse(treeR.buffer.toString('utf8'));
    if (!parsedTree.truncated && Array.isArray(parsedTree.tree)) {
      treeData = parsedTree;
      treeData.tree.forEach(entry => {
        const p = entry.path || '';
        if (!p.endsWith('.png') || p.includes('obsolete')) return;
        const slug = p.slice(p.lastIndexOf('/') + 1, -4)
          .replace(/-[a-z]{2}$/i, '').replace(/(-(hd|sd|fhd|uhd|4k|hz|vt|alt|v2|raw))+$/ig, '');
        const key = C.normalizeEpgKey(slug);
        if (key && !tvLogoByKey.has(key)) tvLogoByKey.set(key, p);
      });
    }
  } catch (e) { log('tv-logo tree prefetch failed: ' + e.message); }
  const assets = {};
  const aliases = {};
  const aliasMeta = new Map();
  const channelAsset = new Map();
  // Per-country alias variants: key -> country -> asset. Lets "mtv"/"jordan"
  // stay resolvable per country even when the GLOBAL slot is ambiguous or a
  // different country's brand won it. Client resolves cc -> region -> global.
  const ccMeta = new Map();
  let officialUpgrades = 0, failed = 0;

  const addCc = (raw, country, assetId, rank) => {
    const key = C.normalizeEpgKey(raw);
    const cc = String(country || '').toLowerCase();
    if (!key || !/^[a-z]{2}$/.test(cc) || !assets[assetId]) return;
    let m = ccMeta.get(key);
    if (!m) ccMeta.set(key, m = new Map());
    const old = m.get(cc);
    if (!old || rank > old.rank) m.set(cc, { assetId, rank });
  };
  // Transliteration-folded variants, per country. Same shape as ccMeta, but
  // keyed on G.foldLogoKey so "Al Masriyah" and the provider's "ALMASRYIA"
  // land on one key. Country-scoped ONLY and never promoted to a global slot:
  // measured, every wrong fold match was a cross-country homonym (India's
  // "Color" vs Hungary's "Kolor"). A folded key claimed by two DIFFERENT
  // assets inside one country is poisoned and dropped, exactly like an
  // ambiguous exact alias — a wrong logo is worse than none.
  const foldMeta = new Map();
  const addFold = (raw, country, assetId, rank) => {
    const key = G.foldLogoKey(raw, C.normalizeEpgKey);
    const cc = String(country || '').toLowerCase();
    if (!key || !/^[a-z]{2}$/.test(cc) || !assets[assetId]) return;
    let m = foldMeta.get(key);
    if (!m) foldMeta.set(key, m = new Map());
    const old = m.get(cc);
    if (!old) { m.set(cc, { assetId, rank, ambiguous: false }); return; }
    if (old.assetId === assetId || signature(old.assetId) === signature(assetId)) {
      if (rank > old.rank) old.rank = rank;
      return;
    }
    // Two different channels in the same country fold together — neither can
    // claim the key.
    if (rank > old.rank) m.set(cc, { assetId, rank, ambiguous: false });
    else if (rank === old.rank) m.set(cc, { assetId: '', rank, ambiguous: true });
  };
  // Uniqueness within one country: "MTV" is globally ambiguous but Lebanon has
  // exactly one, so the per-country alias is safe where the global one is not.
  const uniqueInCountry = (key, country) => {
    const list = registry.byKey.get(C.normalizeEpgKey(key)) || [];
    return list.filter(x => String(x.country || '').toLowerCase() === String(country || '').toLowerCase()).length === 1;
  };
  // Best two official records worth trying (metadata claims can lie or the URL
  // can serve an undecodable file — Jordan TV's gov.jo record did both).
  const officialCandidates = records => {
    const pool = (Array.isArray(records) ? records : []).filter(x => x && x.url && x.in_use !== false);
    const ranked = [];
    let rest = pool.slice();
    for (let i = 0; i < 2 && rest.length; i++) {
      const p = G.pickLogoRecord(rest);
      if (!p) break;
      ranked.push(p);
      rest = rest.filter(x => x !== p);
    }
    return ranked.filter(r => (+r.width || 0) >= 128 || String(r.format || '').toUpperCase() === 'SVG');
  };

  const signature = id => {
    const rec = assets[id] || {};
    return rec.path || rec.url || id;
  };
  const addAlias = (raw, assetId, rank) => {
    const key = C.normalizeEpgKey(raw);
    if (!key || !assets[assetId]) return false;
    const old = aliasMeta.get(key);
    if (!old) {
      aliases[key] = assetId;
      aliasMeta.set(key, { assetId, rank, ambiguous: false });
      return true;
    }
    if (old.assetId === assetId || signature(old.assetId) === signature(assetId)) {
      if (rank > old.rank) old.rank = rank;
      return true;
    }
    if (rank > old.rank) {
      aliases[key] = assetId;
      aliasMeta.set(key, { assetId, rank, ambiguous: false });
      return true;
    }
    if (rank === old.rank) {
      delete aliases[key];
      aliasMeta.set(key, { assetId: '', rank, ambiguous: true });
    }
    return false;
  };

  await mapLimit(files, 4, async fn => {
    const key = C.normalizeEpgKey(String(fn).replace(/\.[a-z0-9]+$/i, ''));
    if (!key) return;
    const matches = registry.byKey.get(key) || [];
    // Candidate race, judged on DECODED pixels rather than metadata claims.
    // Jordan TV regression class: iptv-org's top record claimed 1419x436 but
    // served an undecodable file, and our own curated jordan.png is 28x43 junk
    // — so the published logo was junk either way. Now every candidate is
    // decoded and the first one with a healthy min-dimension (>=100px) wins;
    // if none is healthy, the least-bad decodable one still publishes.
    const tries = [];
    if (matches.length === 1) {
      officialCandidates(logosByChannel.get(matches[0].id) || []).forEach(r =>
        tries.push({ url: r.url, provenance: 'iptv-org-current' }));
    }
    tries.push({ url: 'https://cdn.jsdelivr.net/gh/sonhamasa/dahab-logos@master/' + fn, provenance: 'dahab-curated' });
    if (tvLogoByKey.has(key)) {
      tries.push({ url: 'https://raw.githubusercontent.com/tv-logo/tv-logos/main/' + tvLogoByKey.get(key), provenance: 'tv-logo' });
    }
    let best = null;
    for (const t of tries) {
      let raw;
      try { raw = (await fetchBuffer(t.url, { timeout: 30000, retries: 1 })).buffer; }
      catch { continue; }
      let img;
      try { img = await processLogo(raw); }
      catch { continue; }
      if (!best || Math.min(img.width, img.height) > Math.min(best.img.width, best.img.height)) {
        best = { img, provenance: t.provenance };
      }
      if (Math.min(img.width, img.height) >= 100) break; // healthy — stop paying network
    }
    if (!best) { failed++; return; }
    const digest = sha(best.img.buffer);
    const rel = 'assets/logos/' + digest.slice(0, 24) + '.webp';
    const abs = path.join(OUT, ...rel.split('/'));
    if (!fs.existsSync(abs)) fs.writeFileSync(abs, best.img.buffer);
    const assetId = 'curated.' + digest.slice(0, 24);
    assets[assetId] = { id: matches.length === 1 ? matches[0].id : 'dahab.' + key, path: rel, hash: digest, w: best.img.width, h: best.img.height, curated: true, provenance: best.provenance };
    addAlias(key, assetId, 100);
    if (matches.length === 1) {
      channelAsset.set(matches[0].id, assetId);
      addCc(key, matches[0].country, assetId, 100);
    }
    if (best.provenance === 'iptv-org-current') officialUpgrades++;
  });

  // Publish the complete canonical database once. Devices can then use one
  // compact bundle instead of independently fetching channels.json,
  // logos.json, and a multi-megabyte GitHub tree. Ambiguous aliases are
  // deliberately omitted; only canonical ids and unique names survive.
  let official = 0, guideOfficial = 0;
  (channels || []).forEach(ch => {
    if (!ch || !ch.id) return;
    const picked = G.pickLogoRecord(logosByChannel.get(ch.id) || []);
    if (!picked) return;
    official++;
    if (usedIds.has(ch.id)) guideOfficial++;
    let assetId = channelAsset.get(ch.id);
    if (!assetId) {
      assetId = 'iptv.' + ch.id;
      assets[assetId] = { id: ch.id, url: picked.url, hash: G.stableHash(picked.url), curated: false, provenance: 'iptv-org-current' };
      channelAsset.set(ch.id, assetId);
    }
    addAlias(ch.id, assetId, 95);
    addCc(ch.id, ch.country, assetId, 95);
    const noTld = ch.id.replace(/\.[a-z]{2,3}$/i, '');
    if (noTld !== ch.id) {
      const list = registry.byKey.get(C.normalizeEpgKey(noTld)) || [];
      if (list.length === 1) addAlias(noTld, assetId, 85);
      // Globally ambiguous but unique within this channel's own country →
      // publish the per-country variant the global slot can't hold.
      if (uniqueInCountry(noTld, ch.country)) addCc(noTld, ch.country, assetId, 85);
    }
    [ch.name].concat(ch.alt_names || []).filter(Boolean).forEach(alias => {
      const key = C.normalizeEpgKey(alias);
      const list = registry.byKey.get(key) || [];
      if (list.length === 1) addAlias(alias, assetId, 80);
      if (uniqueInCountry(alias, ch.country)) addCc(alias, ch.country, assetId, 80);
      // Unconditional: addFold does its own same-country ambiguity check, and
      // it must see EVERY spelling to know a fold is contested.
      addFold(alias, ch.country, assetId, 80);
    });
  });

  // upload.wikimedia.org files move constantly; a dead official URL renders as
  // a text badge on every device (the DreamWorks case). HEAD-verify just that
  // rot-prone class: re-point to the channel's next non-wikimedia record, or
  // release the alias so the tv-logo section below can claim it.
  const wikiIds = new Set();
  Object.values(aliases).forEach(id => {
    const rec = assets[id];
    if (rec && !rec.path && /upload\.wikimedia\.org/.test(rec.url || '')) wikiIds.add(id);
  });
  let wikiDead = 0;
  await mapLimit(Array.from(wikiIds), 8, async id => {
    const rec = assets[id];
    // Wikimedia 403s requests without a browser-ish User-Agent — send one, and
    // count ONLY a definitive 404/410 as dead (403/429/5xx/network = benefit
    // of the doubt, keep the alias). A false "dead" here releases a good logo.
    let dead = false;
    try {
      const r = await fetch(rec.url, {
        method: 'HEAD',
        redirect: 'follow',
        headers: { 'User-Agent': 'Mozilla/5.0 (compatible; DahabGuidePipeline/1.0; +https://github.com/sonhamasa)' },
      });
      dead = r.status === 404 || r.status === 410;
    } catch {}
    if (!dead) return;
    wikiDead++;
    const alt = G.pickLogoRecord((logosByChannel.get(rec.id) || [])
      .filter(x => x && x.url && x.url !== rec.url && !/upload\.wikimedia\.org/.test(x.url)));
    if (alt) { rec.url = alt.url; rec.hash = G.stableHash(alt.url); return; }
    Object.keys(aliases).forEach(k => {
      if (aliases[k] === id) { delete aliases[k]; aliasMeta.delete(k); }
    });
  });
  if (wikiIds.size) log(`wikimedia verify: ${wikiIds.size} checked, ${wikiDead} dead (re-pointed or released)`);

  // tv-logo/tv-logos fills many regional channels absent from the canonical
  // API. Keep remote paths (the client cache makes them resilient) and publish
  // only keys not already claimed by a higher-confidence source.
  let tvLogos = 0, tvLogoOk = false;
  try {
    if (!treeData) throw new Error('tv-logo tree unavailable (prefetch failed)');
    const seen = new Set();
    const seenCc = new Set();
    treeData.tree.forEach(entry => {
      const p = entry.path || '';
      if (!p.endsWith('.png') || p.includes('obsolete')) return;
      let slug = p.slice(p.lastIndexOf('/') + 1, -4);
      // Filenames end in the country code ("mtv-lb.png") — capture it before
      // stripping so the per-country table can carry EVERY variant, not just
      // whichever country's file was seen first.
      const ccM = slug.match(/-([a-z]{2})$/i);
      const cc = ccM ? ccM[1].toLowerCase() : '';
      slug = slug.replace(/-[a-z]{2}$/i, '').replace(/(-(hd|sd|fhd|uhd|4k|hz|vt|alt|v2|raw))+$/ig, '');
      const key = C.normalizeEpgKey(slug);
      if (!key) return;
      const globalFree = !seen.has(key) && !aliasMeta.has(key);
      const ccWanted = cc && !seenCc.has(key + ':' + cc);
      if (!globalFree && !ccWanted) return;
      seen.add(key);
      if (cc) seenCc.add(key + ':' + cc);
      const url = 'https://raw.githubusercontent.com/tv-logo/tv-logos/main/' + p;
      const assetId = 'tvlogo.' + G.stableHash(p);
      assets[assetId] = {
        id: 'tvlogo.' + key,
        url,
        hash: G.stableHash(url + '\u0001' + (treeData.sha || 'main')),
        curated: false,
        provenance: 'tv-logo',
      };
      if (globalFree && addAlias(key, assetId, 50)) tvLogos++;
      if (cc) addCc(key, cc, assetId, 50);
    });
    tvLogoOk = true;
  } catch (e) {
    log('tv-logo index fallback: ' + e.message);
  }

  // Per-country map: publish only variants that DIFFER from the global winner
  // (equal entries would add bytes, not information). Old clients ignore the
  // extra field entirely — schema stays 2 so nothing falls back to legacy.
  const cc = {};
  let ccEntries = 0;
  ccMeta.forEach((byCountry, key) => {
    const globalSig = aliases[key] !== undefined ? signature(aliases[key]) : '';
    const out = {};
    byCountry.forEach((v, country) => {
      if (globalSig && signature(v.assetId) === globalSig) return;
      out[country] = v.assetId;
      ccEntries++;
    });
    if (Object.keys(out).length) cc[key] = out;
  });
  // Folded map: same "only what adds information" rule — a fold that already
  // resolves through the exact global or per-country slot is dead weight, and
  // poisoned (contested) folds are dropped outright.
  const fold = {};
  let foldEntries = 0, foldPoisoned = 0;
  foldMeta.forEach((byCountry, key) => {
    const out = {};
    byCountry.forEach((v, country) => {
      if (v.ambiguous || !v.assetId) { foldPoisoned++; return; }
      const exactCc = ccMeta.get(key);
      const exactCcSig = exactCc && exactCc.get(country) ? signature(exactCc.get(country).assetId) : '';
      const globalSig = aliases[key] !== undefined ? signature(aliases[key]) : '';
      const sig = signature(v.assetId);
      if (sig === globalSig || sig === exactCcSig) return;
      out[country] = v.assetId;
      foldEntries++;
    });
    if (Object.keys(out).length) fold[key] = out;
  });
  // Exclude unreferenced assets created before a collision was discovered.
  const usedAssets = new Set(Object.values(aliases));
  Object.keys(cc).forEach(key => Object.keys(cc[key]).forEach(country => usedAssets.add(cc[key][country])));
  Object.keys(fold).forEach(key => Object.keys(fold[key]).forEach(country => usedAssets.add(fold[key][country])));
  Object.keys(assets).forEach(id => { if (!usedAssets.has(id)) delete assets[id]; });
  const curatedPublished = Object.values(assets).filter(x => x.curated).length;
  return {
    schema: 2,
    complete: tvLogoOk,
    assets,
    aliases,
    cc,
    fold,
    stats: {
      curated: files.length,
      published: curatedPublished,
      assets: Object.keys(assets).length,
      aliases: Object.keys(aliases).length,
      ccKeys: Object.keys(cc).length,
      ccEntries,
      foldKeys: Object.keys(fold).length,
      foldEntries,
      foldPoisoned,
      official,
      guideOfficial,
      tvLogos,
      ambiguous: Array.from(aliasMeta.values()).filter(x => x.ambiguous).length,
      officialUpgrades,
      failed,
    },
  };
}

async function main() {
  cleanOut();
  log('loading canonical channel/logo metadata');
  const [channelsR, logosR] = await Promise.all([
    fetchBuffer('https://iptv-org.github.io/api/channels.json', { timeout: 60000 }),
    fetchBuffer('https://iptv-org.github.io/api/logos.json', { timeout: 60000 }),
  ]);
  const channels = JSON.parse(channelsR.buffer.toString('utf8'));
  const logos = JSON.parse(logosR.buffer.toString('utf8'));
  const registry = P.createRegistry(channels);
  const previous = await loadPreviousGeneration();
  const selected = config.sources.filter(s => !CORE_ONLY || !s.token || CORE_TOKENS.has(s.token));
  const health = [];
  const groups = new Map();
  const tokenShardIds = new Set();
  const failedTokens = new Set();
  const failedGroups = new Set();
  const retainedShards = new Set();
  const shardRefs = {};
  const usedIds = new Set();
  const storeShard = (token, shard) => {
    const compact = P.compactShard(shard, NOW, token);
    const prior = shardRefs[token];
    const file = writeHashedJson(token.toLowerCase(), compact, 'shards');
    file.channels = compact.channels.length;
    file.programs = compact.channels.reduce((n, ch) => n + ch.p.length, 0);
    shardRefs[token] = file;
    if (prior && prior.path !== file.path) {
      const stale = path.join(OUT, ...prior.path.split('/'));
      if (fs.existsSync(stale)) fs.unlinkSync(stale);
    }
  };
  const failedSplits = new Set();
  const splitTokens = new Map(); // source token -> bucket shard tokens
  const callsignBucket = ch => {
    for (const name of [ch.id].concat(ch.names || [])) {
      const m = /^([KW][A-Z])[A-Z]{1,2}(?:-[A-Z]{2})?(?:\.|$)/.exec(String(name || '').toUpperCase());
      if (m) return m[1];
    }
    return 'X';
  };
  const storeCallsignBuckets = (token, shard) => {
    const buckets = new Map();
    (shard.channels || []).forEach(ch => {
      const b = token + '_' + callsignBucket(ch);
      if (!buckets.has(b)) buckets.set(b, { channels: [] });
      buckets.get(b).channels.push(ch);
    });
    buckets.forEach((bucket, b) => storeShard(b, bucket));
    splitTokens.set(token, Array.from(buckets.keys()).sort());
    log(`${token}: ${shard.channels.length} channels in ${buckets.size} call-sign shards`);
  };
  const loadLocalShard = token => {
    const ref = shardRefs[token];
    if (!ref) return { channels: [] };
    const body = fs.readFileSync(path.join(OUT, ...ref.path.split('/')));
    const raw = ref.encoding === 'gzip' ? zlib.gunzipSync(body) : body;
    const compact = JSON.parse(raw.toString('utf8'));
    const expanded = P.expandCompactShard(compact);
    const sourceById = new Map((compact.channels || []).map(ch => [ch.id, ch.s || []]));
    return { channels: Object.keys(expanded.chans).map(id => ({
      id, names: expanded.names[id] || [], programs: expanded.chans[id],
      icon: expanded.icons[id] || '', sources: sourceById.get(id) || [],
    })) };
  };
  log(`fetching ${selected.length} XMLTV sources${CORE_ONLY ? ' (core)' : ''}`);
  await mapLimit(selected, 3, async source => {
    const started = Date.now();
    try {
      const r = await fetchBuffer(source.url, { timeout: +source.timeoutMs || 120000, retries: 2 });
      const parsed = P.parseXMLTV(r.buffer, NOW, config.windowHours);
      if (source.nameRule === 'bein') log(`${source.id}: named ${P.applyBeinFeedNames(parsed)} bein.com channels`);
      // Only feeds MEASURED to copy neighbours (sources.json dropCopies). On
      // 2026-12-07 the generic rule also hit legitimate simulcasts: 2,656 US
      // locals translators, 78 Canadian affiliates, DR1 and its audio-described
      // twin. Elsewhere identical schedules are real, so nothing is dropped.
      const filler = source.dropCopies ? P.dropPlaceholderSchedules(parsed) : [];
      filler.forEach(id => droppedCopyIds.add(id));
      if (filler.length) log(`${source.id}: dropped ${filler.length} channels sharing a placeholder schedule (${filler.slice(0, 6).join(', ')}${filler.length > 6 ? ', ...' : ''})`);
      const validation = G.validateGuide(parsed, NOW);
      const row = { id: source.id, token: source.token || '', groups: source.groups || [], ok: validation.ok, reason: validation.reason, ms: Date.now() - started, bytes: r.buffer.length, finalHost: G.sourceLabel(r.finalUrl), stats: validation.stats };
      health.push(row);
      if (!validation.ok && source.split === 'callsign') failedSplits.add(source.token);
      log(`${source.id}: ${validation.ok ? 'OK' : 'REJECT ' + validation.reason} — ${validation.stats.channels} channels / ${validation.stats.programs} programmes`);
      if (!validation.ok) {
        if (source.split === 'callsign') return null;
        if (source.token) failedTokens.add(source.token);
        (source.groups || []).forEach(group => failedGroups.add(group));
        return null;
      }
      const shard = P.shardFromParsed(parsed, source, registry);
      if (source.split === 'callsign') {
        // US locals: ~4,500 stations. One shard per call-sign prefix so a
        // device downloads only the prefixes its own channels use. Kept out
        // of tokenShardIds: the iptv-org gap filler must not scrape them.
        storeCallsignBuckets(source.token, shard);
        return null;
      }
      // Keep WORLD token schedules on disk and reload one token at a time
      // during cross-source gap filling to bound runner memory.
      if (source.token) {
        storeShard(source.token, shard);
        tokenShardIds.add(source.token);
      }
      (source.groups || []).forEach(group => {
        if (group === 'WORLD') return; // WORLD is an alias, not one giant download.
        groups.set(group, P.mergeShards(groups.get(group) || { channels: [] }, shard));
      });
      return null;
    } catch (e) {
      health.push({ id: source.id, token: source.token || '', groups: source.groups || [], ok: false, reason: e.message, ms: Date.now() - started, stats: {} });
      if (source.split === 'callsign') { failedSplits.add(source.token); log(source.id + ': ERROR ' + e.message); return null; }
      if (source.token) failedTokens.add(source.token);
      (source.groups || []).forEach(group => failedGroups.add(group));
      log(source.id + ': ERROR ' + e.message);
      return null;
    }
  });
  if (!SKIP_ELCINEMA) {
    try {
      const started = Date.now();
      const elc = await buildElcinema(registry);
      const validation = G.validateGuide(elc.parsed, NOW);
      health.push({ id: 'ELCINEMA', token: '', groups: ['MENA'], ok: validation.ok, reason: validation.reason, ms: Date.now() - started, stats: validation.stats });
      if (validation.ok) groups.set('MENA', P.mergeShards(groups.get('MENA') || { channels: [] }, elc.shard));
      else failedGroups.add('MENA');
      log(`ELCINEMA: ${validation.ok ? 'OK' : 'REJECT'} — ${validation.stats.channels} channels / ${validation.stats.programs} programmes`);
    } catch (e) {
      health.push({ id: 'ELCINEMA', groups: ['MENA'], ok: false, reason: e.message, stats: {} });
      failedGroups.add('MENA');
      log('ELCINEMA: ERROR ' + e.message);
    }
  }

  // IPTV-Org's guide index is a site/channel/feed crosswalk rather than a
  // hosted XMLTV URL. Use its official OSN mapping only to fill channels that
  // lack a current-and-next schedule in the MENA shard. The upstream guide
  // scraper's live endpoint is queried through the OSN adapter and validated
  // before it can contribute anything.
  let feedRows = [];
  let guideRows = [];
  try {
    const [feedsR, guidesR] = await Promise.all([
      fetchBuffer('https://iptv-org.github.io/api/feeds.json', { timeout: 60000, retries: 1 }),
      fetchBuffer('https://iptv-org.github.io/api/guides.json', { timeout: 60000, retries: 1 }),
    ]);
    const started = Date.now();
    feedRows = JSON.parse(feedsR.buffer.toString('utf8'));
    guideRows = JSON.parse(guidesR.buffer.toString('utf8'));
    const result = await O.grabOsn(guideRows, feedRows, channels, groups.get('MENA') || { channels: [] }, registry, {
      nowMs: NOW,
      windowHours: config.windowHours,
      delayMs: 250,
    });
    const filtered = { chans: {}, names: {}, icons: {} };
    Object.keys(result.parsed.chans).forEach(id => {
      if (!O.hasCurrentAndNext(result.parsed.chans[id], NOW)) return;
      filtered.chans[id] = result.parsed.chans[id];
      filtered.names[id] = result.parsed.names[id] || [];
      if (result.parsed.icons[id]) filtered.icons[id] = result.parsed.icons[id];
    });
    const validation = G.validateGuide(filtered, NOW);
    const stats = Object.assign({}, validation.stats, {
      eligible: result.stats.eligible,
      skippedAdequate: result.stats.skippedAdequate,
      requested: result.stats.requested,
      requestFailures: (result.stats.requestFailures || []).length,
      timeZones: result.stats.timeZones,
    });
    const useful = validation.ok && validation.stats.nowNextChannels > 0;
    health.push({ id: 'IPTVORG_OSN', token: '', groups: ['MENA'], ok: useful, reason: useful ? '' : (validation.reason || 'no-current-and-next'), ms: Date.now() - started, stats });
    if (useful) {
      const source = { id: 'IPTVORG_OSN', priority: 88 };
      const shard = P.shardFromParsed(filtered, source, registry);
      groups.set('MENA', P.mergeShards(groups.get('MENA') || { channels: [] }, shard));
    }
    if (result.stats.eligible > 0 && (stats.requestFailures > 0 || result.stats.nowNextChannels < result.stats.eligible)) {
      failedGroups.add('MENA');
    }
    log(`IPTVORG_OSN: ${useful ? 'OK' : 'NO DATA'} — ${stats.channels} channels / ${stats.programs} programmes; ${stats.eligible} gaps checked`);
  } catch (e) {
    health.push({ id: 'IPTVORG_OSN', token: '', groups: ['MENA'], ok: false, reason: String(e && e.message || e).slice(0, 240), stats: {} });
    // A transient metadata/API failure must not publish a thinner MENA shard.
    // The existing retention path is time-bounded and preserves the previous
    // generation's current-window programmes while healthy feeds still win.
    failedGroups.add('MENA');
    log('IPTVORG_OSN: ERROR ' + String(e && e.message || e).slice(0, 180));
  }

  // Use IPTV-Org's maintained site scrapers across every region shard. The
  // channel/feed index is only a mapping: each selected site is fetched and
  // its XMLTV output is accepted only when it contains real current-and-next
  // programmes. Even upstream-green sites are validated at runtime.
  const guideTargetIds = Array.from(new Set([...tokenShardIds, ...groups.keys()]));
  const loadGuideTarget = id => groups.has(id) ? groups.get(id) : loadLocalShard(id);
  const markScrapeGapsFailed = gaps => (gaps || []).forEach(gap => gap.targets.forEach(targetId => {
    if (tokenShardIds.has(targetId)) failedTokens.add(targetId);
    else failedGroups.add(targetId);
  }));
  const epgRepoDir = path.resolve(process.env.DAHAB_IPTVORG_EPG_DIR
    || path.join(ROOT, 'tools', 'guide-pipeline', 'vendor', 'iptv-org-epg'));
  let scrapeSelection = { eligibleChannels: 0, mappings: [], gaps: [] };
  try {
    const sitesFile = path.join(epgRepoDir, 'SITES.md');
    const siteStatuses = fs.existsSync(sitesFile)
      ? X.parseSiteStatuses(fs.readFileSync(sitesFile, 'utf8'))
      : new Map();
    const mappingByKey = new Map();
    const gapByChannel = new Map();
    for (const targetId of guideTargetIds) {
      const one = X.selectScrapeMappings([{ id: targetId, shard: loadGuideTarget(targetId) }],
        guideRows, feedRows, channels, siteStatuses, registry, NOW, 2);
      one.mappings.forEach(mapping => {
        const key = [mapping.channelId, mapping.site, mapping.siteId, mapping.feedId].join('\u0000');
        const old = mappingByKey.get(key) || Object.assign({}, mapping, { targets: [] });
        old.targets = Array.from(new Set(old.targets.concat(mapping.targets)));
        mappingByKey.set(key, old);
      });
      one.gaps.forEach(gap => {
        const old = gapByChannel.get(gap.channelId) || { channelId: gap.channelId, targets: [] };
        old.targets = Array.from(new Set(old.targets.concat(gap.targets)));
        gapByChannel.set(gap.channelId, old);
      });
    }
    scrapeSelection = {
      eligibleChannels: gapByChannel.size,
      mappings: Array.from(mappingByKey.values()),
      gaps: Array.from(gapByChannel.values()),
    };
    if (!fs.existsSync(path.join(epgRepoDir, 'package.json'))) {
      health.push({ id: 'IPTVORG_EPG', token: '', groups: [], ok: false, reason: 'upstream-scraper-unavailable',
        stats: { eligible: scrapeSelection.eligibleChannels, mapped: scrapeSelection.mappings.length } });
      markScrapeGapsFailed(scrapeSelection.gaps);
      log(`IPTVORG_EPG: SKIP — upstream scraper checkout missing; ${scrapeSelection.eligibleChannels} gaps identified`);
    } else if (!scrapeSelection.mappings.length) {
      health.push({ id: 'IPTVORG_EPG', token: '', groups: [], ok: false,
        reason: scrapeSelection.eligibleChannels ? 'no-healthy-site-mappings' : 'no-current-and-next-gaps',
        stats: { eligible: scrapeSelection.eligibleChannels, mapped: 0 } });
      markScrapeGapsFailed(scrapeSelection.gaps);
      log(`IPTVORG_EPG: NO MAPPINGS — ${scrapeSelection.eligibleChannels} gaps checked`);
    } else {
      const started = Date.now();
      const scraped = X.runScraper({ repoDir: epgRepoDir, mappings: scrapeSelection.mappings,
        nowMs: NOW, windowHours: config.windowHours });
      const usableSiteShards = new Map();
      scraped.sites.forEach(siteResult => {
        const sourceId = 'IPTVORG_EPG_' + siteResult.id.toUpperCase().replace(/[^A-Z0-9]+/g, '_');
        const validation = G.validateGuide(siteResult.parsed, NOW);
        const useful = validation.ok && siteResult.stats.nowNextChannels > 0;
        const targetIds = new Set(scrapeSelection.mappings.filter(m => m.site === siteResult.id).flatMap(m => m.targets));
        health.push({ id: sourceId, token: '', groups: Array.from(targetIds), ok: useful,
          reason: useful ? '' : (siteResult.reason || validation.reason || 'no-current-and-next'),
          ms: Date.now() - started, stats: Object.assign({}, validation.stats, siteResult.stats) });
        if (!useful) return;
        usableSiteShards.set(siteResult.id, P.shardFromParsed(siteResult.parsed, { id: sourceId, priority: 80 }, registry));
      });
      // Apply the fetched site rows one token at a time so the build does not
      // retain every region's schedules in memory while processing the batch.
      for (const targetId of guideTargetIds) {
        const target = loadGuideTarget(targetId);
        let changed = false;
        for (const [site, siteShard] of usableSiteShards) {
          const allowed = new Set(scrapeSelection.mappings
            .filter(mapping => mapping.site === site && mapping.targets.includes(targetId))
            .map(mapping => mapping.channelId));
          if (!allowed.size) continue;
          const covered = new Set((target.channels || []).filter(ch => O.hasCurrentAndNext(ch.programs, NOW))
            .map(ch => registry.resolve(ch.id, ch.names || []) || ch.id));
          const filtered = { channels: siteShard.channels.filter(ch => allowed.has(ch.id) && !covered.has(ch.id)) };
          if (filtered.channels.length) {
            P.mergeShards(target, filtered);
            changed = true;
          }
        }
        if (changed) {
          if (groups.has(targetId)) groups.set(targetId, target);
          else storeShard(targetId, target);
        }
      }
      const unresolvedByTarget = new Map();
      scrapeSelection.gaps.forEach(gap => gap.targets.forEach(targetId => {
        const pending = unresolvedByTarget.get(targetId) || new Set();
        pending.add(gap.channelId);
        unresolvedByTarget.set(targetId, pending);
      }));
      for (const [targetId, pending] of unresolvedByTarget) {
        const target = loadGuideTarget(targetId);
        const missing = new Set((target.channels || []).filter(ch => !O.hasCurrentAndNext(ch.programs, NOW))
          .map(ch => registry.resolve(ch.id, ch.names || [])).filter(Boolean));
        pending.forEach(channelId => { if (!missing.has(channelId)) pending.delete(channelId); });
        if (pending.size) {
          if (tokenShardIds.has(targetId)) failedTokens.add(targetId);
          else failedGroups.add(targetId);
        }
      }
      const stats = Object.assign({}, scraped.stats, {
        eligible: scrapeSelection.eligibleChannels,
        mapped: scrapeSelection.mappings.length,
        unresolved: Array.from(unresolvedByTarget.values()).reduce((sum, rows) => sum + rows.size, 0),
        sites: scraped.sites.length,
      });
      const scrapeReason = scraped.stats.nowNextChannels ? ''
        : (scraped.stats.error || scraped.stats.stderr || (scraped.stats.exitCode ? 'scraper-exit-' + scraped.stats.exitCode : 'no-current-and-next'));
      health.push({ id: 'IPTVORG_EPG', token: '', groups: [], ok: scraped.stats.nowNextChannels > 0,
        reason: scrapeReason, ms: Date.now() - started, stats });
      log(`IPTVORG_EPG: ${scraped.stats.nowNextChannels ? 'OK' : 'NO DATA'} — ${scraped.stats.nowNextChannels} channels / ${scraped.stats.programmes} programmes; ${scrapeSelection.eligibleChannels} gaps checked across ${scraped.sites.length} sites`);
    }
  } catch (e) {
    health.push({ id: 'IPTVORG_EPG', token: '', groups: [], ok: false,
      reason: String(e && e.message || e).slice(0, 240),
      stats: { eligible: scrapeSelection.eligibleChannels, mapped: scrapeSelection.mappings.length } });
    log('IPTVORG_EPG: ERROR ' + String(e && e.message || e).slice(0, 180));
    markScrapeGapsFailed(scrapeSelection.gaps);
  }

  // Keep the previous shard as the lowest-priority schedule input when one of
  // its contributing feeds failed. Fresh sources still replace conflicting
  // slots; the prior generation only fills holes and only for its live window.
  for (const token of failedSplits) {
    const prior = Object.keys((previous && previous.manifest.shards) || {}).filter(t => t.startsWith(token + '_'));
    const kept = [];
    for (const bucket of prior) {
      const target = { channels: [] };
      if (await retainLastGoodShard(previous, target, bucket)) { storeShard(bucket, target); kept.push(bucket); retainedShards.add(bucket); }
    }
    if (kept.length) splitTokens.set(token, kept.sort());
  }
  for (const token of failedTokens) {
    const target = loadLocalShard(token);
    const kept = await retainLastGoodShard(previous, target, token);
    if (kept) {
      storeShard(token, target);
      tokenShardIds.add(token);
      retainedShards.add(token);
    }
  }
  for (const group of failedGroups) {
    const target = groups.get(group) || { channels: [] };
    if (await retainLastGoodShard(previous, target, group)) {
      groups.set(group, target);
      retainedShards.add(group);
    }
  }

  groups.forEach((shard, token) => storeShard(token, shard));
  usedIds.clear();
  Object.values(shardRefs).forEach(ref => {
    const body = fs.readFileSync(path.join(OUT, ...ref.path.split('/')));
    const raw = ref.encoding === 'gzip' ? zlib.gunzipSync(body) : body;
    const compact = JSON.parse(raw.toString('utf8'));
    compact.channels.forEach(ch => usedIds.add(ch.id));
  });
  const manifest = {
    schema: 1,
    generatedAt: new Date(NOW).toISOString(),
    // Scheduled runs get delayed or dropped, and the self-hosted runner can
    // die mid-build (2026-12-06: one crash + one skipped slot = a 16h-old
    // guide). The data spans windowHours (72h), so let devices keep the last
    // good guide for two days rather than fall back after one bad day.
    expiresAt: new Date(NOW + 48 * G.HOUR).toISOString(),
    windowHours: config.windowHours,
    shards: shardRefs,
    aliases: { ARABIC: ['MENA'] },
    health: {},
  };
  Object.keys(manifest.shards).forEach(token => {
    manifest.aliases[token] = [token];
  });
  const world = config.sources.filter(s => (s.groups || []).includes('WORLD') && s.token && manifest.shards[s.token]).map(s => s.token);
  manifest.aliases.WORLD = Array.from(new Set(world));
  // Call-sign split sources publish their buckets under their group alias
  // (USLOCALS). Clients older than this alias simply never request them.
  config.sources.filter(s => s.split === 'callsign' && splitTokens.has(s.token)).forEach(s => {
    (s.groups || []).forEach(g => {
      manifest.aliases[g] = Array.from(new Set((manifest.aliases[g] || []).concat(splitTokens.get(s.token)))).sort();
    });
  });
  if (manifest.shards.MENA) manifest.aliases.MENA = ['MENA'];
  if (manifest.shards.BEIN) manifest.aliases.BEIN = ['BEIN'];
  else if (manifest.shards.BEIN1) manifest.aliases.BEIN = ['BEIN1'];

  log('processing curated and official logos');
  const logoData = await buildLogos(channels, logos, usedIds);
  manifest.logos = writeHashedJson('logos', logoData, '');
  manifest.logoStats = logoData.stats;
  const healthData = {
    schema: 1,
    generatedAt: manifest.generatedAt,
    sources: health.sort((a, b) => a.id.localeCompare(b.id)),
    summary: {
      total: health.length,
      healthy: health.filter(x => x.ok).length,
      rejected: health.filter(x => !x.ok).length,
      stale: health.filter(x => /stale|outside-current-window/.test(x.reason || '')).length,
      retainedShards: Array.from(retainedShards).sort(),
    },
  };
  manifest.health = writeHashedJson('health', healthData, '');
  fs.writeFileSync(path.join(OUT, 'manifest.json'), JSON.stringify(manifest, null, 2));
  fs.writeFileSync(path.join(OUT, 'build-summary.json'), JSON.stringify({
    generatedAt: manifest.generatedAt,
    coreOnly: CORE_ONLY,
    shards: Object.fromEntries(Object.entries(manifest.shards).map(([k, v]) => [k, { channels: v.channels, programs: v.programs, bytes: v.bytes }])),
    health: healthData.summary,
    logos: logoData.stats,
  }, null, 2));
  log(`DONE — ${Object.keys(manifest.shards).length} shards, ${logoData.stats.published} curated logos, ${healthData.summary.rejected} rejected sources`);
}

main().catch(e => { console.error('[guide] FAILED: ' + (e.stack || e.message)); process.exit(1); });
