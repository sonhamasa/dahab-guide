'use strict';
const zlib = require('zlib');
const C = require('../../lib/iptv-core');
const G = require('../../lib/guide-core');

function decodeXml(s) {
  return String(s || '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n)).replace(/&amp;/g, '&');
}

function parseXmlDate(d, fallbackOffsetHours) {
  const m = String(d || '').match(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})\s*([+-]\d{4})?/);
  if (!m) return 0;
  let offMin = (+fallbackOffsetHours || 0) * 60;
  if (m[7]) {
    const sign = m[7][0] === '-' ? -1 : 1;
    offMin = sign * (parseInt(m[7].slice(1, 3), 10) * 60 + parseInt(m[7].slice(3), 10));
  }
  return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) - offMin * 60000;
}

function maybeInflate(buffer) {
  const b = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || []);
  if (b.length > 2 && b[0] === 0x1f && b[1] === 0x8b) return zlib.gunzipSync(b);
  return b;
}

// Split a decoded XMLTV buffer into strings that each end on a complete
// element. epgshare01's US locals pack is ~530 MB decoded — right at V8's
// maximum string length — so it can never be one string. Every cut lands
// directly after an ASCII '>' of a closing tag, so no UTF-8 sequence and no
// element is split.
const XML_WINDOW_BYTES = 48 * 1024 * 1024;
function xmlWindows(raw, size) {
  size = size || XML_WINDOW_BYTES;
  if (raw.length <= size) return [raw.toString('utf8')];
  const out = [];
  let start = 0;
  while (start < raw.length) {
    let end = Math.min(raw.length, start + size);
    if (end < raw.length) {
      const cut = Math.max(raw.lastIndexOf('</programme>', end), raw.lastIndexOf('</channel>', end));
      if (cut > start) end = raw.indexOf('>', cut) + 1;
      else {
        const next = raw.indexOf('>', end);
        end = next < 0 ? raw.length : next + 1;
      }
    }
    out.push({ start, end });
    start = end;
  }
  return out.map(({ start: s, end: e }) => ({ toString: () => raw.toString('utf8', s, e) }));
}

function parseXMLTV(buffer, nowMs, windowHours) {
  const raw = maybeInflate(buffer);
  const windows = xmlWindows(raw);
  const result = { chans: {}, names: {}, icons: {} };
  for (const w of windows) parseXMLTVText(typeof w === 'string' ? w : w.toString(), nowMs, windowHours, result);
  Object.keys(result.chans).forEach(id => result.chans[id].sort((a, b) => a.s - b.s));
  return result;
}

const PLACEHOLDER_TITLE_RE = /^(no data|no information|no programme|no program|no epg|no listings?|(?:tv )?guide is not available|to be announced|tba|n\/a|جدول البرامج غير متاح|لا توجد بيانات)\.?$/i;

function parseXMLTVText(xml, nowMs, windowHours, result) {
  const now = Number.isFinite(+nowMs) ? +nowMs : Date.now();
  const lo = now - 6 * G.HOUR, hi = now + (+windowHours || 72) * G.HOUR;
  const idNames = result.names, icons = result.icons, chans = result.chans;
  const attr = (s, k) => { const m = s.match(new RegExp(`(?:^|\\s)${k}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i')); return m ? decodeXml(m[1] == null ? m[2] : m[1]) : ''; };
  let m;
  const chRe = /<channel\b([^>]*)>([\s\S]*?)<\/channel>/g;
  while ((m = chRe.exec(xml))) {
    const id = attr(m[1], 'id');
    if (!id) continue;
    const names = [];
    const dn = /<display-name[^>]*>([\s\S]*?)<\/display-name>/g;
    let d;
    while ((d = dn.exec(m[2]))) {
      const n = decodeXml(d[1].replace(/<[^>]*>/g, '')).trim();
      if (n && !names.includes(n)) names.push(n);
    }
    idNames[id] = names;
    const im = m[2].match(/<icon[^>]*src="([^"]+)"/i);
    // Some scraped sites put an HTML srcset fragment in <icon src>; keep URLs only.
    if (im && /^[^\s"'<>]+$/.test(decodeXml(im[1]).trim())) icons[id] = decodeXml(im[1]).trim();
  }
  const pr = /<programme\b([^>]*)>([\s\S]*?)<\/programme>/g;
  while ((m = pr.exec(xml))) {
    const id = attr(m[1], 'channel');
    const s = parseXmlDate(attr(m[1], 'start'), 0);
    const e = parseXmlDate(attr(m[1], 'stop'), 0);
    if (!id || !s || !e || e <= s || e < lo || s > hi) continue;
    const titles = {};
    const titleRe = /<title\b([^>]*)>([\s\S]*?)<\/title>/gi;
    let tm, title = '';
    while ((tm = titleRe.exec(m[2]))) {
      const value = decodeXml(tm[2].replace(/<[^>]*>/g, '')).trim();
      const lang = (attr(tm[1], 'xml:lang') || attr(tm[1], 'lang')).replace(/_/g, '-').toLowerCase();
      if (!title && value) title = value;
      if (lang && value && !titles[lang]) titles[lang] = value;
    }
    // Feeds pad empty slots with placeholder rows. 433 of 4,663 live schedules
    // on the owner's PC read "No Data" as the programme on air (2026-12-03):
    // a placeholder is a gap, so a better source or the next slot can show.
    if (!title || PLACEHOLDER_TITLE_RE.test(title)) continue;
    const dm = m[2].match(/<desc\b[^>]*>([\s\S]*?)<\/desc>/i);
    const desc = dm ? decodeXml(dm[1].replace(/<[^>]*>/g, '')).replace(/\s+/g, ' ').trim().slice(0, 600) : '';
    const programme = { s, e, t: title };
    if (desc) programme.d = desc;
    if (Object.keys(titles).length) programme.titles = titles;
    (chans[id] = chans[id] || []).push(programme);
  }
}

function createRegistry(channels) {
  const byId = new Map(), byKey = new Map();
  (channels || []).forEach(ch => {
    if (!ch || !ch.id) return;
    byId.set(ch.id.toLowerCase(), ch);
    [ch.id, ch.name].concat(ch.alt_names || []).filter(Boolean).forEach(name => {
      const key = C.normalizeEpgKey(name);
      if (!key) return;
      const list = byKey.get(key) || [];
      if (!list.some(x => x.id === ch.id)) list.push(ch);
      byKey.set(key, list);
    });
  });
  function resolve(id, names) {
    const exact = byId.get(String(id || '').toLowerCase());
    if (exact) return exact.id;
    const noTld = String(id || '').replace(/\.[a-z]{2,3}$/i, '');
    const candidates = [id, noTld].concat(names || []).map(C.normalizeEpgKey).filter(Boolean);
    for (const key of candidates) {
      const list = byKey.get(key) || [];
      if (list.length === 1) return list[0].id;
    }
    return '';
  }
  return { byId, byKey, resolve };
}

function shardFromParsed(parsed, source, registry) {
  const map = new Map();
  Object.keys(parsed.chans || {}).forEach(sourceId => {
    const programs = parsed.chans[sourceId] || [];
    if (!programs.length) return;
    const names = (parsed.names && parsed.names[sourceId]) || [];
    const canonical = registry && registry.resolve(sourceId, names);
    const fallback = C.normalizeEpgKey(sourceId) || C.normalizeEpgKey(names[0] || '');
    const id = canonical || ('dahab.' + fallback);
    if (!fallback && !canonical) return;
    const existing = map.get(id) || { id, names: [], programs: [], icon: '', sources: [] };
    [sourceId].concat(names).filter(Boolean).forEach(n => { if (!existing.names.includes(n)) existing.names.push(n); });
    existing.programs = G.mergeProgrammes(existing.programs, programs, source.priority, source.id);
    if (!existing.icon && parsed.icons && parsed.icons[sourceId]) existing.icon = parsed.icons[sourceId];
    if (!existing.sources.includes(source.id)) existing.sources.push(source.id);
    map.set(id, existing);
  });
  return { channels: Array.from(map.values()) };
}

function mergeShards(target, incoming) {
  const map = new Map((target.channels || []).map(ch => [ch.id, ch]));
  (incoming.channels || []).forEach(ch => {
    const old = map.get(ch.id) || { id: ch.id, names: [], programs: [], icon: '', sources: [] };
    (ch.names || []).forEach(n => { if (!old.names.includes(n)) old.names.push(n); });
    old.programs = G.mergeProgrammes(old.programs, ch.programs || [], Math.max.apply(null, (ch.programs || []).map(x => +x._q || 0).concat([0])), (ch.sources || [])[0] || '');
    if (!old.icon && ch.icon) old.icon = ch.icon;
    (ch.sources || []).forEach(s => { if (!old.sources.includes(s)) old.sources.push(s); });
    map.set(ch.id, old);
  });
  target.channels = Array.from(map.values());
  return target;
}

function compactShard(shard, nowMs, token) {
  const channels = (shard.channels || []).map(ch => ({
    id: ch.id,
    n: ch.names || [],
    p: (ch.programs || []).map(p => {
      const row = [Math.round(+p.s / 1000), Math.round(+p.e / 1000), String(p.t || '')];
      if (p.d || p.w) row.push(p.d || '');
      if (p.w) row.push(p.w);
      if (p.titles) row[5] = p.titles;
      return row;
    }),
    i: ch.icon || '',
    s: ch.sources || [],
  })).filter(ch => ch.p.length);
  return { schema: 1, token, generatedAt: new Date(nowMs || Date.now()).toISOString(), channels };
}

function expandCompactShard(data) {
  const chans = {}, names = {}, icons = {};
  (data && data.channels || []).forEach(ch => {
    const id = ch.id;
    chans[id] = (ch.p || []).map(x => {
      const p = { s: +x[0] * 1000, e: +x[1] * 1000, t: x[2] || '' };
      if (x[3]) p.d = x[3];
      if (x[4]) p.w = x[4];
      if (x[5] && typeof x[5] === 'object') p.titles = x[5];
      return p;
    });
    names[id] = ch.n || [];
    if (ch.i) icons[id] = ch.i;
  });
  return { chans, names, icons };
}

/*
 * Copied schedules. Some upstream packs fill channels that have no data with
 * a NEIGHBOUR's schedule. Measured on epgshare01 AE1 (2026-12-06): 69 groups
 * of channels carried byte-identical schedules - Sharjah Quran TV, Saudi
 * Quran TV HD and Al Majd Holy Quran showed Cartoon Network's lineup, Amman TV
 * and Tunisia Nat 2 showed Al Mamlaka's, thirty channels showed Al Jazeera
 * English's. In every group the true owner is the LAST member in the feed's
 * channel order (CN Arabic, Al Mamlaka, Al Jazeera English, BBC World News,
 * Al Mayadeen...). So each group keeps its last member plus that member's own
 * family (a shared 5+ character name stem: "Fox News"/"Fox News US", HD/SD
 * twins) and its en:/ar: language twin; every other copy is dropped - no
 * guide beats another channel's guide.
 */
const PLACEHOLDER_NOISE = /\b(?:hd|sd|fhd|uhd|4k|8k|tv|channel|plus|hevc|live)\b/g;
const LANG_TWIN_RE = /^([a-z]{2}):/i;
function placeholderStem(id, names) {
  const raw = String((names && names[0]) || id || '').toLowerCase()
    .replace(/\.[a-z]{2}(?:@[^.]*)?$/, '')
    .replace(/^[a-z]{2,3}\s*[:|]\s*/, '')
    .replace(/[._-]+/g, ' ');
  return raw.replace(PLACEHOLDER_NOISE, ' ').replace(/[^a-z0-9\u0600-\u06ff]+/g, '');
}
function sameFamily(a, b) {
  if (!a || !b) return false;
  if (a === b) return true;
  let k = 0;
  while (k < a.length && a[k] === b[k]) k++;
  return k >= 5;
}
function findPlaceholderSchedules(parsed) {
  const chans = (parsed && parsed.chans) || {};
  const names = (parsed && parsed.names) || {};
  const order = new Map();
  Object.keys(names).forEach((id, i) => order.set(id, i));
  Object.keys(chans).forEach(id => { if (!order.has(id)) order.set(id, order.size); });
  const bySig = new Map();
  Object.keys(chans).forEach(id => {
    const rows = chans[id];
    if (!Array.isArray(rows) || rows.length < 4) return;
    const sig = rows.length + '\u0001' + rows.slice(0, 16).map(p => p.s + '|' + String(p.t || '').trim().toLowerCase()).join('\u0002');
    let list = bySig.get(sig);
    if (!list) bySig.set(sig, list = []);
    list.push(id);
  });
  const drop = [];
  bySig.forEach(ids => {
    if (ids.length < 2) return;
    ids.sort((x, y) => order.get(x) - order.get(y));
    const owner = ids[ids.length - 1];
    const ownerStem = placeholderStem(owner, names[owner]);
    const ownerLang = (LANG_TWIN_RE.exec(owner) || [])[1];
    ids.slice(0, -1).forEach(id => {
      if (sameFamily(placeholderStem(id, names[id]), ownerStem)) return;
      const lang = (LANG_TWIN_RE.exec(id) || [])[1];
      if (ids.length === 2 && lang && ownerLang && lang.toLowerCase() !== ownerLang.toLowerCase()) return;
      drop.push(id);
    });
  });
  return drop;
}
// Only a feed that COPIES as a habit is cleaned. Healthy national feeds also
// hold a few identical pairs (STV Central, La 2 Canarias: real regional
// simulcasts) at 0-3% of their channels; AE1 copied 58%, SA2 42%. Below
// minShare nothing is touched.
function dropPlaceholderSchedules(parsed, opts) {
  const minShare = (opts && Number.isFinite(+opts.minShare)) ? +opts.minShare : 0.1;
  const total = Object.keys((parsed && parsed.chans) || {}).length;
  const ids = findPlaceholderSchedules(parsed);
  if (!ids.length || ids.length < Math.max(3, total * minShare)) return [];
  ids.forEach(id => {
    delete parsed.chans[id];
    if (parsed.names) delete parsed.names[id];
  });
  return ids;
}

/*
 * The bein.com MENA feed (epgshare01 BEIN1) is the only correct source for the
 * Arabic beIN bouquet, but it names channels by playout code
 * ("beIN_SPORTS2_DIGITAL_Mono_AR"), so no playlist ever matched it and beIN
 * Turkey/Indonesia schedules showed instead (2026-12-07: "beIN SPORT 02 HD"
 * showed Turkish league highlights while bein.com had Black Bulls vs USM
 * Alger). Give each channel the names providers use. The _EN twins carry "-"
 * titles; the _AR feed of the same channel is kept, the _EN one dropped.
 */
function beinFeedNames(raw) {
  const n = String(raw || '').replace(/\.bein$/i, '');
  const num = re => { const m = re.exec(n); return m ? String(+m[1]) : ''; };
  if (/NEWS_DIGITAL/i.test(n)) return ['beIN Sports News', 'beIN News'];
  if (/FTA/i.test(n)) return ['beIN Sports FTA'];
  const xtra = num(/XTRA[_-]?(?:Digital[_-]?)?(\d+)/i);
  if (xtra) return ['beIN Sports Xtra ' + xtra];
  const max = num(/MAX-?(\d+)/i);
  if (max) return ['beIN Sports Max ' + max];
  const alkass = num(/^Alkass[_ ](\d+)/i);
  if (alkass) return ['Alkass ' + alkass, 'Al Kass ' + alkass];
  const sport = num(/beIN[_-]?SPORTS?[_-]?(\d{1,2})(?!\d)/i);
  if (!sport) return [];
  if (/ENGLISH/i.test(n)) return ['beIN Sports ' + sport + ' English', 'beIN Sports ' + sport + ' EN'];
  if (/FRENCH/i.test(n)) return ['beIN Sports ' + sport + ' French', 'beIN Sports ' + sport + ' FR'];
  return ['beIN Sports ' + sport, 'beIN Sport ' + sport];
}
function applyBeinFeedNames(parsed) {
  const chans = parsed.chans || {}, names = parsed.names || (parsed.names = {});
  const ids = Object.keys(chans);
  const has = new Set(ids);
  let named = 0;
  ids.forEach(id => {
    const base = (names[id] && names[id][0]) || id;
    if (/_EN(?:\.bein)?$/i.test(base)) {
      const twin = id.replace(/_EN(\.bein)?$/i, (m, b) => '_AR' + (b || ''));
      if (twin !== id && has.has(twin)) { delete chans[id]; delete names[id]; return; }
    }
    const extra = beinFeedNames(base);
    if (!extra.length) return;
    names[id] = extra.concat((names[id] || []).filter(x => !extra.includes(x)));
    named++;
  });
  return named;
}

module.exports = {
  beinFeedNames,
  applyBeinFeedNames,
  findPlaceholderSchedules,
  dropPlaceholderSchedules,
  decodeXml,
  parseXmlDate,
  maybeInflate,
  xmlWindows,
  parseXMLTV,
  createRegistry,
  shardFromParsed,
  mergeShards,
  compactShard,
  expandCompactShard,
};
