/*
 * guide-core — pure EPG/logo data-quality helpers shared by the app, tests,
 * and the scheduled Dahab guide pipeline.
 *
 * No DOM, app state, or network access. The renderer remains responsible for
 * fetching and painting; this module decides whether guide data is credible,
 * how overlapping sources are merged, and how sensitive cache identities are
 * made opaque.
 */
(function (/** @type {any} */ root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.GuideCore = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const HOUR = 3600000;
  const LANGUAGE_ALIASES = Object.freeze({
    ara: 'ar', eng: 'en', fre: 'fr', fra: 'fr', ger: 'de', deu: 'de', spa: 'es', rus: 'ru', tur: 'tr',
    urd: 'ur', hin: 'hi', ind: 'id', por: 'pt', ita: 'it', dut: 'nl', nld: 'nl', ben: 'bn', per: 'fa',
    fas: 'fa', chi: 'zh', zho: 'zh', jpn: 'ja', kor: 'ko',
  });

  function bytesToHex(bytes) {
    let out = '';
    for (let i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, '0');
    return out;
  }

  // SHA-256 keeps provider usernames/passwords out of cache filenames. The
  // deterministic fallback is used only by very old WebViews without SubtleCrypto.
  async function opaqueKey(value) {
    const text = String(value == null ? '' : value);
    try {
      const c = typeof crypto !== 'undefined' ? crypto : null;
      if (c && c.subtle && typeof TextEncoder !== 'undefined') {
        const digest = await c.subtle.digest('SHA-256', new TextEncoder().encode(text));
        return bytesToHex(new Uint8Array(digest));
      }
    } catch {}
    // FNV-1a x2 fallback: opaque enough to avoid plaintext leakage, while the
    // primary path above remains cryptographic on every supported target.
    let a = 0x811c9dc5, b = 0x9e3779b9;
    for (let i = 0; i < text.length; i++) {
      a ^= text.charCodeAt(i); a = Math.imul(a, 0x01000193);
      b ^= text.charCodeAt(i); b = Math.imul(b, 0x85ebca6b);
    }
    return (a >>> 0).toString(16).padStart(8, '0') + (b >>> 0).toString(16).padStart(8, '0');
  }

  // Fast non-sensitive content identity (logo URL/image hash lookup).
  function stableHash(value) {
    const text = String(value == null ? '' : value);
    let h = 0x811c9dc5;
    for (let i = 0; i < text.length; i++) {
      h ^= text.charCodeAt(i);
      h = Math.imul(h, 0x01000193);
    }
    return (h >>> 0).toString(16).padStart(8, '0');
  }

  function sourceLabel(url) {
    try {
      const u = new URL(String(url || ''));
      const leaf = u.pathname.split('/').filter(Boolean).pop() || '';
      return u.hostname + (leaf ? '/' + leaf.replace(/[^a-z0-9._-]/gi, '').slice(0, 48) : '');
    } catch {
      return 'guide-source';
    }
  }

  function programmeEntries(chans) {
    const out = [];
    Object.keys(chans || {}).forEach(id => {
      const arr = Array.isArray(chans[id]) ? chans[id] : [];
      arr.forEach(p => {
        if (p && Number.isFinite(+p.s) && Number.isFinite(+p.e) && +p.e > +p.s && p.t) {
          out.push({ id, p });
        }
      });
    });
    return out;
  }

  function guideStats(chans, nowMs) {
    const now = Number.isFinite(+nowMs) ? +nowMs : Date.now();
    const entries = programmeEntries(chans);
    let earliest = Infinity, latest = 0, livePrograms = 0;
    const useful = new Set(), nowNext = new Set();
    entries.forEach(({ id, p }) => {
      const s = +p.s, e = +p.e;
      if (s < earliest) earliest = s;
      if (e > latest) latest = e;
      if (e > now - 6 * HOUR && s < now + 72 * HOUR) {
        livePrograms++;
        useful.add(id);
      }
      if ((s <= now && e > now) || (s > now && s < now + 12 * HOUR)) nowNext.add(id);
    });
    return {
      channels: Object.keys(chans || {}).filter(id => Array.isArray(chans[id]) && chans[id].length).length,
      programs: entries.length,
      usefulChannels: useful.size,
      nowNextChannels: nowNext.size,
      livePrograms,
      earliest: earliest === Infinity ? 0 : earliest,
      latest,
      ageHours: latest ? Math.round(((now - latest) / HOUR) * 10) / 10 : null,
    };
  }

  function validateGuide(parsed, nowMs, opts) {
    opts = opts || {};
    const stats = guideStats(parsed && parsed.chans, nowMs);
    const now = Number.isFinite(+nowMs) ? +nowMs : Date.now();
    const minPrograms = opts.minPrograms == null ? 1 : +opts.minPrograms;
    const minChannels = opts.minChannels == null ? 1 : +opts.minChannels;
    let reason = '';
    if (stats.programs < minPrograms) reason = 'no-programmes';
    else if (stats.channels < minChannels) reason = 'no-channels';
    else if (stats.livePrograms < minPrograms) reason = 'outside-current-window';
    else if (stats.latest < now - 3 * HOUR) reason = 'stale-programmes';
    else if (stats.earliest > now + 48 * HOUR) reason = 'future-dated';
    return { ok: !reason, reason, stats };
  }

  function overlap(a, b) {
    return Math.min(+a.e, +b.e) - Math.max(+a.s, +b.s);
  }

  // The language a bare title is written in, when its script says so. Arabic
  // guides (elcinema) ship titles without a lang attribute.
  function scriptLanguage(title) {
    return /[\u0600-\u06FF]/.test(String(title || '')) ? 'ar' : '';
  }
  // Two sources describing one slot in different languages are ONE programme
  // in two languages, not a conflict. Measured 2026-12-04: Jordan TV's Arabic
  // elcinema schedule lost every slot to epgshare's English machine
  // translation ("God Bless You", "TV Program") because titles never matched.
  function translationOf(a, b) {
    const MIN = 60000, TOL = 10 * MIN;
    if (Math.abs(+a.s - +b.s) > TOL || Math.abs(+a.e - +b.e) > TOL) return false;
    // elcinema ships an English transliteration with the Arabic title beside
    // it ("Hob Omry" + titles.ar), so the Arabic may only be in titles.
    const lang = p => scriptLanguage(p.t) || (p.titles && p.titles.ar ? 'ar' : '');
    return lang(a) !== lang(b);
  }
  function sameProgramme(a, b) {
    if (translationOf(a, b)) return true;
    if (Math.abs(+a.s - +b.s) >= 60000 || Math.abs(+a.e - +b.e) >= 60000) return false;
    const key = value => String(value || '').trim().replace(/\s+/g, ' ').toLowerCase();
    const aTitle = key(a.t), bTitle = key(b.t);
    if (aTitle && aTitle === bTitle) return true;
    const aVariants = Object.values(localizedMap(a.titles)).map(key);
    const bVariants = Object.values(localizedMap(b.titles)).map(key);
    return aVariants.includes(bTitle) || bVariants.includes(aTitle)
      || aVariants.some(title => bVariants.includes(title));
  }

  function localizedMap(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
    const out = {};
    Object.keys(value).forEach(code => {
      const key = normalizeLanguageCode(code);
      const text = String(value[code] || '').trim();
      if (key && text) out[key] = text;
    });
    return out;
  }

  function normalizeLanguageCode(value) {
    const raw = String(value || '').trim().replace(/_/g, '-').toLowerCase();
    const primary = raw.split('-')[0];
    return raw ? LANGUAGE_ALIASES[primary] || raw : '';
  }

  function selectLocalizedValue(entry, field, preferred) {
    if (!entry) return '';
    const values = localizedMap(entry[field]);
    const want = normalizeLanguageCode(preferred);
    if (want && want !== 'auto') {
      if (values[want]) return values[want];
      const base = want.split('-')[0];
      const match = Object.keys(values).find(code => code === base || code.startsWith(base + '-'));
      if (match) return values[match];
    }
    return String(entry[field === 'titles' ? 't' : 'd'] || '');
  }

  function availableProgrammeLanguages(chans) {
    const found = new Set();
    const arrays = new Set();
    Object.keys(chans || {}).forEach(id => {
      const rows = chans[id];
      if (!Array.isArray(rows) || arrays.has(rows)) return;
      arrays.add(rows);
      rows.forEach(row => Object.keys(localizedMap(row && row.titles)).forEach(code => found.add(code.split('-')[0])));
    });
    return Array.from(found).sort();
  }

  function richer(a, b) {
    const score = x => (x.d ? String(x.d).length : 0) + (x.w ? 30 : 0);
    return score(a) >= score(b) ? a : b;
  }

  /*
   * Do two schedules describe DIFFERENT channels? Guide feeds share bare names
   * across countries ("MTV" is MTV France, MTV UK, MTV Germany and Lebanon's
   * MTV; "OTV" is Croatian, Czech and Indian), and merging by alias folded 35
   * of them into ONE schedule (measured 2026-12-06): a Lebanese channel showed
   * "Charmed". Same channel from two sources agrees on what is on at a given
   * time; different channels do not. Only titles in the SAME script are
   * compared - an Arabic and an English title for one slot are one programme
   * in two languages (see translationOf). Needs 4+ comparable slots and under
   * 25% agreement, so sparse or partial overlaps never split a channel.
   */
  // A device clock well BEHIND a server timestamp that is known to be in the
  // past (the guide manifest's generatedAt) is wrong, not the guide. The
  // Streamer once ran 9 h on 15 April after power-on (late NTP): every shard
  // "expired", the legacy fallback hammered ~169 XMLTV feeds + elcinema and the
  // app crawled. Two hours of slack covers ordinary skew.
  function clockBehind(nowMs, serverMs) {
    const server = +serverMs;
    return Number.isFinite(server) && server > 0 && +nowMs < server - 2 * HOUR;
  }

  function schedulesDisagree(a, b) {
    if (!Array.isArray(a) || !Array.isArray(b) || !a.length || !b.length) return false;
    const key = value => String(value || '').trim().replace(/\s+/g, ' ').toLowerCase();
    const forms = p => {
      const out = new Set([key(p.t)]);
      Object.values(localizedMap(p.titles)).forEach(t => out.add(key(t)));
      out.delete('');
      return out;
    };
    // Merged schedules are already in time order; copying and sorting every
    // candidate cost seconds per launch on the Streamer (profiled 2026-12-07).
    const inOrder = arr => { for (let k = 1; k < arr.length; k++) if (+arr[k].s < +arr[k - 1].s) return false; return true; };
    const sorted = inOrder(a) ? a : a.slice().sort((x, y) => +x.s - +y.s);
    let compared = 0, matched = 0, i = 0;
    const rows = inOrder(b) ? b : b.slice().sort((x, y) => +x.s - +y.s);
    for (const p of rows) {
      // 16 overlapping programmes settle the verdict; 4 matches already mean
      // "same channel" (4/16 = the 25% bar), so stop there.
      if (compared >= 16 || matched >= 4) break;
      if (!p || !p.t || !(+p.e > +p.s)) continue;
      const mid = (+p.s + +p.e) / 2;
      while (i < sorted.length && +sorted[i].e <= mid) i++;
      const x = sorted[i];
      if (!x || !x.t || +x.s > mid) continue;
      if (scriptLanguage(x.t) !== scriptLanguage(p.t)) continue;
      compared++;
      if (key(x.t) === key(p.t)) { matched++; continue; }
      const fa = forms(x), fb = forms(p);
      let hit = false;
      for (const t of fa) {
        if (fb.has(t)) { hit = true; break; }
        for (const u of fb) {
          if (t.length >= 4 && u.length >= 4 && (t.includes(u) || u.includes(t))) { hit = true; break; }
        }
        if (hit) break;
      }
      if (hit) matched++;
    }
    return compared >= 4 && matched / compared < 0.25;
  }

  /*
   * Merge without letting a lower-quality source replace a good schedule.
   * Higher priority wins overlapping slots; lower priority still fills gaps.
   * Source/priority metadata stays session-local and is removed by compact().
   */
  function mergeProgrammes(existing, incoming, priority, source) {
    // Programmes produced by an earlier merge already carry numeric _q and a
    // string _src, and no merge mutates a programme object in place (winners
    // and title unions are always fresh objects), so they are reused rather
    // than cloned.
    const out = [];
    for (const p of (Array.isArray(existing) ? existing : [])) {
      if (!(p && +p.e > +p.s && p.t)) continue;
      out.push(typeof p._q === 'number' && Number.isFinite(p._q) && typeof p._src === 'string'
        ? p : Object.assign({}, p, { _q: Number.isFinite(+p._q) ? +p._q : 0, _src: p._src || '' }));
    }
    const q = Number.isFinite(+priority) ? +priority : 0;
    // Hour buckets over `out` so each incoming programme is compared only with
    // programmes near it in time, not with the whole schedule. Same matches,
    // same "first in array order" choice and same splice order as the plain
    // scan; the quadratic scan churned ~1 GB per boot on the owner's PC.
    const H = 3600000, buckets = new Map();
    let maxDur = 0;
    const bAdd = p => {
      const s = +p.s, b = Math.floor(s / H);
      let list = buckets.get(b);
      if (!list) buckets.set(b, list = []);
      list.push(p);
      const d = +p.e - s;
      if (d > maxDur) maxDur = d;
    };
    const bDel = p => {
      const list = buckets.get(Math.floor(+p.s / H));
      if (!list) return;
      const i = list.indexOf(p);
      if (i >= 0) list.splice(i, 1);
    };
    out.forEach(bAdd);
    // Feeds also carry one-minute stubs (2,596 of them on 2026-12-22). A stub
    // can never overlap by MORE than a minute, so the rule below let it sit on
    // top of the real programme. A stub gives way to whatever covers it.
    const stub = x => +x.e - +x.s <= 60000;
    const near = (s, e) => {
      const found = [];
      const lo = Math.floor((s - maxDur - 60000) / H), hi = Math.floor((Math.max(e, s + 60000)) / H);
      if (hi - lo > 24 * 14) {            // pathological durations: fall back to a full scan
        for (const p of out) found.push(p);
        return found;
      }
      for (let b = lo; b <= hi; b++) {
        const list = buckets.get(b);
        if (list) for (const p of list) found.push(p);
      }
      return found;
    };
    (Array.isArray(incoming) ? incoming : []).forEach(raw => {
      if (!raw || !(+raw.e > +raw.s) || !raw.t) return;
      const item = Object.assign({}, raw, { s: +raw.s, e: +raw.e, _q: q, _src: source || '' });
      // Tag a bare title with the language its script shows, so a merge can
      // keep it beside other languages instead of overwriting it.
      if (!Object.keys(localizedMap(item.titles)).length) {
        const lang = scriptLanguage(item.t);
        if (lang) item.titles = { [lang]: String(item.t) };
      }
      const cands = near(item.s, item.e);
      let exact = -1;
      for (const x of cands) {
        if (!sameProgramme(x, item)) continue;
        const i = out.indexOf(x);
        if (i >= 0 && (exact < 0 || i < exact)) exact = i;
      }
      if (exact >= 0) {
        const old = out[exact];
        const winner = item._q > old._q ? item
          : item._q === old._q ? Object.assign({}, richer(old, item), { _q: q, _src: old._src || item._src })
            : old;
        const titles = Object.assign({}, localizedMap(old.titles));
        const incomingTitles = localizedMap(item.titles);
        const incomingWins = item._q > old._q;
        Object.keys(incomingTitles).forEach(code => {
          if (incomingWins || !titles[code]) titles[code] = incomingTitles[code];
        });
        const next = Object.assign({}, winner, Object.keys(titles).length ? { titles } : {});
        // The two versions of one programme can differ by up to ten minutes.
        // Taking the incoming times must not run it into a neighbouring slot:
        // MBC 1 drew an Arabic title on top of an English one (2026-12-22).
        if ((next.s !== old.s || next.e !== old.e)
          && near(next.s, next.e).some(x => x !== old && overlap(x, next) > 60000 && overlap(x, old) <= 60000)) {
          next.s = old.s; next.e = old.e;
        }
        bDel(old);
        out[exact] = next;
        bAdd(next);
        if (!stub(next)) for (const x of near(next.s, next.e)) {
          if (x === next || !stub(x) || !(overlap(x, next) > 0)) continue;
          bDel(x); out.splice(out.indexOf(x), 1);
        }
        return;
      }
      const conflicts = [], stubs = [];
      for (const x of cands) {
        const shared = overlap(x, item);
        if (!(shared > 0)) continue;
        if (stub(item) && x !== item) { if (out.includes(x)) return; continue; }
        if (stub(x)) stubs.push(x);
        else if (shared > 60000) { const i = out.indexOf(x); if (i >= 0) conflicts.push(i); }
      }
      const dropStubs = () => stubs.forEach(x => { const i = out.indexOf(x); if (i >= 0) { bDel(x); out.splice(i, 1); } });
      conflicts.sort((a, b) => a - b);
      if (!conflicts.length) { dropStubs(); out.push(item); bAdd(item); return; }
      const top = Math.max.apply(null, conflicts.map(i => +out[i]._q || 0));
      if (q <= top) return;
      for (let i = conflicts.length - 1; i >= 0; i--) { bDel(out[conflicts[i]]); out.splice(conflicts[i], 1); }
      dropStubs();
      out.push(item);
      bAdd(item);
    });
    out.sort((a, b) => a.s - b.s || b._q - a._q);
    return out;
  }

  function compactProgramme(p) {
    if (!p) return null;
    const out = { s: +p.s, e: +p.e, t: String(p.t || '') };
    if (p.d) out.d = String(p.d);
    if (p.w) out.w = String(p.w);
    const titles = localizedMap(p.titles);
    if (Object.keys(titles).length) out.titles = titles;
    return out;
  }

  // A channel icon must be one plain URL. Scraped guides sometimes carry an
  // HTML srcset fragment instead (spaces, quotes, "<img" ...).
  function cleanIconUrl(value) {
    const u = String(value == null ? '' : value).trim();
    return /^[^\s"'<>]+$/.test(u) && u.length < 2048 ? u : '';
  }

  function filterCompactShard(data, wanted, normalize) {
    const want = wanted instanceof Set ? wanted : new Set(Array.isArray(wanted) ? wanted : []);
    if (!want.size) return data;
    const norm = normalize || (x => String(x || '').toLowerCase().replace(/[^a-z0-9\u0600-\u06ff]/g, ''));
    const channels = (data && data.channels || []).filter(ch => {
      const id = String(ch.id || '');
      const noTld = id.replace(/\.[a-z]{2,3}$/i, '');
      return want.has(norm(id)) || (noTld !== id && want.has(norm(noTld)))
        || (ch.n || []).some(name => want.has(norm(name)));
    });
    return Object.assign({}, data, { channels });
  }

  function expandCompactShard(data, options) {
    if (options && options.wanted) {
      data = filterCompactShard(data, options.wanted, options.normalize);
    }
    const chans = {}, names = {}, icons = {};
    (data && data.channels || []).forEach(ch => {
      if (!ch || !ch.id) return;
      chans[ch.id] = (ch.p || []).map(x => {
        const p = { s: +x[0] * 1000, e: +x[1] * 1000, t: String(x[2] || '') };
        if (x[3]) p.d = String(x[3]);
        if (x[4]) p.w = String(x[4]);
        const titles = localizedMap(x[5]);
        if (Object.keys(titles).length) p.titles = titles;
        return p;
      }).filter(p => p.e > p.s && p.t);
      names[ch.id] = Array.isArray(ch.n) ? ch.n : [];
      if (ch.i && cleanIconUrl(ch.i)) icons[ch.id] = ch.i;
    });
    return { chans, names, icons };
  }

  function identityCandidates(channel, normalize) {
    const norm = typeof normalize === 'function' ? normalize : s => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    const out = [];
    const add = (kind, value) => {
      const key = norm(value || '');
      if (key && !out.some(x => x.key === key)) out.push({ kind, key, value: String(value || '') });
    };
    add('id', channel && channel.tvgId);
    add('name', channel && channel.name);
    return out;
  }

  // IPTV providers decorate otherwise valid channel names with package,
  // language and transport labels. Logo matching may safely remove those
  // known decorations, but it must never borrow a merely similar prefix (the
  // old "Roya" -> "Roya Kids" class of wrong-brand bug).
  const LOGO_PREFIX = /^(?:(?:vip)\s+)?(?:ar|en|usa|uk|us|uae|in|pk|bd|cr|pb|mala|tem|tel|kan|guj|ir|trk?|fr|de|it|es|pt|nl|be|se|no|dk|fi|ru|pl|cz|sk|hu|gr|al|ba|hr|rs|si|ro|bg|af|za|ng|ke|tn|dz|ma|ly|eg|iq|sa|ae|qa|kw|bh|om|jo|lb|sy|ps|ye|sd|gh|ph|id|my|sg|th|vn|jp|kr|cn|au|nz|ca|mx|br|co|cl|pe|ve|uy|py|bo|ec|yaf|eth|tamil|telugu|kannada|malayalam|punjabi)\s*[-:|>]+\s*/i;
  // Quality tokens (4k/hd/…) are in the list so the peel loop can reach a
  // deeper decoration behind them ("… Real 4k" → "… Real" → "…"); the
  // normalizer strips them from keys anyway, so this loses nothing.
  const LOGO_TAIL = /(?:\s+|^)(?:vip|backup|raw|feed|multi[- ]?(?:sub|audio)|low[- ]?bit|event[- ]?only|hdr|real|8k|4k|uhd|fhd|hd|sd)\s*$/i;
  const LOGO_LOCALE_TAIL = /(?:\s+|^)(?:english|hindi|bengali|bangla|arabic|urdu|tamil|telugu|malayalam|punjabi|marathi|gujarati|french|german|spanish|italian|russian|turkish|usa|uk|india|east|west|news)\s*$/i;
  const LOGO_QUALIFIERS = new Set([
    'hd', 'sd', 'fhd', 'uhd', '4k', '8k', '2160p', '1080p', '720p', '576p', '480p',
    'h264', 'h265', 'hevc', 'multi', 'sub', 'audio', 'low', 'bit', 'event', 'only',
    'vip', 'raw', 'feed', 'backup', 'english', 'hindi', 'bengali', 'bangla',
    'arabic', 'urdu', 'tamil', 'telugu', 'malayalam', 'punjabi', 'marathi',
    'gujarati', 'french', 'german', 'spanish', 'italian', 'russian', 'turkish',
    'news', 's', 'hdr', 'real',
  ]);

  function isLogoQualifier(text) {
    const words = String(text || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().split(/\s+/).filter(Boolean);
    // "3840x2160p"-style resolution stamps count as qualifiers too.
    return words.length > 0 && words.every(x => LOGO_QUALIFIERS.has(x) || /^\d{3,4}x\d{3,4}p?$/.test(x));
  }

  function stripLogoBrackets(text) {
    return String(text || '').replace(/\s*[\[(]([^\])]{1,40})[\])]\s*/g, (whole, inner) =>
      isLogoQualifier(inner) ? ' ' : whole);
  }

  function logoNameVariants(value) {
    const out = [];
    const add = text => {
      text = String(text || '').replace(/\s+/g, ' ').trim();
      if (text && !out.includes(text)) out.push(text);
    };
    const raw = String(value || '').trim();
    add(raw);
    if (!raw) return out;

    // Al Arabiya's linear services share the broadcaster mark even when the
    // service suffix is not one of the generic locale/quality decorations
    // below (for example "Programs" or "Business"). Keep this as an
    // explicit family alias: it asks the curated logo bundle for the base
    // Al Arabiya artwork without inventing a URL or borrowing a prefix-match
    // from another broadcaster.
    if (/^al\s*arabiya\b/i.test(raw) || /^alarabiya\b/i.test(raw)) add('Al Arabiya');

    // Preserve PINK as the network family while dropping the EX-YU package.
    // Passing "PINK: RED" straight through the general EPG normalizer would
    // incorrectly treat PINK as another provider prefix.
    let decorated = raw.replace(/^\s*ex[- ]yu\s+pink\s*:\s*/i, 'PINK ');
    if (decorated === raw) decorated = raw.replace(/^\s*ex[- ]yu\s+/i, '');
    add(decorated);

    const prefixless = decorated.replace(LOGO_PREFIX, '');
    add(prefixless);
    if (/^\s*osn[-:]\s*/i.test(prefixless)) add(prefixless.replace(/^\s*osn[-:]\s*/i, ''));

    // A colon left after the real package prefix is part of the channel family
    // ("PINK: RED"), not another prefix. Keep both exact deterministic forms.
    const bases = out.slice();
    bases.forEach(base => {
      add(base.replace(/:/g, ' '));
      let clean = stripLogoBrackets(base);
      add(clean);
      for (let i = 0; i < 3; i++) {
        const next = clean.replace(LOGO_TAIL, '').trim();
        if (next === clean) break;
        clean = next;
        add(clean);
      }
      const localeLess = clean.replace(LOGO_LOCALE_TAIL, '').trim();
      if (localeLess !== clean) add(localeLess);
      [clean, localeLess].forEach(value => {
        add(value.replace(/\bgeo\b/ig, 'geographic'));
        add(value.replace(/\bsaudia\b/ig, 'saudi'));
        add(value.replace(/\bplius\b/ig, 'plus'));
        add(value.replace(/\btv\s+tv\b/ig, 'tv'));
      });
    });
    return out;
  }

  // Some abbreviations name a DIFFERENT channel in the Arab world than they do
  // globally. After decoration-stripping, "AR: MTV" collapses to the bare key
  // "mtv" and borrows global Music Television — but in Lebanon MTV is Murr
  // Television, a completely unrelated channel. So in an Arabic/MENA context we
  // rewrite the ambiguous bare key to the real regional identity, whose own
  // logo already ships in the pack ("mtvlebanon"). This is a deterministic,
  // curated correction (never a fuzzy prefix guess) and is trivial to extend
  // as more homonyms surface. Keys are post-normalization (lowercase, stripped).
  const MENA_LOGO_HOMONYMS = { mtv: 'mtvlebanon' };
  // A channel reads as Arab-world when its name carries Arabic script or a
  // leading region tag — the same package prefixes normalizeEpgKey strips.
  const MENA_LOGO_PREFIX = /^[|\s]*(?:vip\s+)?(?:ar|arb|arab|arabic|arabia|mena|lb|lbn|leb|lebanon|eg|egy|egypt|sa|ksa|saudi|saudia|ae|uae|jo|jor|jordan|sy|syr|syria|iq|irq|iraq|kw|kuw|kuwait|qa|qat|qatar|om|oman|bh|ye|yem|ps|pal|sd|sudan|ly|libya|dz|tn|tun|ma)\s*[-:|>.]/i;
  function menaContext(name) {
    const s = String(name || '');
    return /[\u0600-\u06FF]/.test(s) || MENA_LOGO_PREFIX.test(s);
  }

  function logoIdentityCandidates(channel, normalize) {
    const norm = typeof normalize === 'function' ? normalize : s => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    const out = [];
    // The fold is computed HERE, with the same normalizer that produced the
    // key, and carried on the candidate. The whole premise is that both sides
    // fold identically; letting the resolver re-derive it with whatever
    // normalizer it happens to default to is how that silently stops being
    // true (the pipeline passes normalizeEpgKey, which keeps Arabic and strips
    // package prefixes — a bare default does neither).
    const add = (kind, value) => {
      const key = norm(value || '');
      if (key && !out.some(x => x.key === key)) {
        out.push({ kind, key, value: String(value || ''), fold: foldUsable(value, norm) });
      }
    };
    const id = channel && channel.tvgId;
    add('id', id);
    if (id) add('id-alias', String(id).replace(/\.[a-z]{2,3}$/i, ''));
    // The English service's exact community artwork can be a dead remote
    // image. Prefer the verified family mark through its stable base identity.
    if (/^al\s*arabiya\s+english$/i.test(String(channel && channel.name || ''))) {
      add('name-alias', 'Al Arabiya');
    }
    logoNameVariants(channel && channel.name).forEach((value, i) => add(i ? 'name-alias' : 'name', value));
    // Arab-world homonym correction: swap an ambiguous bare key for its real
    // regional identity so the wrong global logo can never win. Order preserved
    // (the corrected key is tried exactly where the generic one would have been)
    // and a match against the correct pack entry stays a clean, sourced logo.
    if (channel && menaContext(channel.name)) {
      const seen = {};
      const fixed = [];
      out.forEach(c => {
        const key = MENA_LOGO_HOMONYMS[c.key] || c.key;
        if (seen[key]) return;
        seen[key] = 1;
        fixed.push(key === c.key ? c : { kind: c.kind, key, value: c.value });
      });
      return fixed;
    }
    return out;
  }

  // ── Country-keyed logo resolution ─────────────────────────────────────────
  // One global winner per normalized name was the root of the recurring
  // wrong/junk-logo class: "mtv" or "jordan" resolve differently per country,
  // and the 6-hourly rebuild could silently re-pick a different global winner.
  // The pipeline now publishes per-country alias variants (`cc` map) and the
  // client resolves country → region → global, so a channel tagged "JO |" can
  // never borrow another country's brand and a junk pick in one country no
  // longer leaks worldwide.
  const MENA_CCS = ['jo', 'lb', 'eg', 'sa', 'ae', 'kw', 'qa', 'bh', 'om', 'ye', 'iq', 'sy', 'ps', 'sd', 'ly', 'tn', 'dz', 'ma'];
  // Deterministic preference when only the REGION is known ("AR:" tags): the
  // countries whose channels dominate Arabic packages come first.
  const MENA_CC_ORDER = ['lb', 'eg', 'jo', 'sa', 'ae', 'qa', 'kw', 'iq', 'sy', 'ps', 'ma', 'tn', 'dz', 'ly', 'sd', 'ye', 'om', 'bh'];
  // Provider tag tokens → ISO country. Tags appear as a LEADING decoration
  // ("JO | x", "LBN: x", "ES> x"), so short codes are safe to honor here.
  // "AR"/"ARAB"/"MENA" mean the Arabic REGION in IPTV packages, never Argentina.
  const CC_TAGS = {
    jo: 'jo', jor: 'jo', jordan: 'jo', lb: 'lb', lbn: 'lb', leb: 'lb', lebanon: 'lb',
    eg: 'eg', egy: 'eg', egypt: 'eg', sa: 'sa', ksa: 'sa', saudi: 'sa', saudia: 'sa',
    ae: 'ae', uae: 'ae', kw: 'kw', kuw: 'kw', kuwait: 'kw', qa: 'qa', qat: 'qa', qatar: 'qa',
    bh: 'bh', bahrain: 'bh', om: 'om', oman: 'om', ye: 'ye', yem: 'ye', yemen: 'ye',
    iq: 'iq', irq: 'iq', iraq: 'iq', sy: 'sy', syr: 'sy', syria: 'sy',
    ps: 'ps', pal: 'ps', palestine: 'ps', sd: 'sd', sudan: 'sd', ly: 'ly', libya: 'ly',
    tn: 'tn', tun: 'tn', tunisia: 'tn', dz: 'dz', algeria: 'dz', ma: 'ma', mar: 'ma', morocco: 'ma',
    us: 'us', usa: 'us', uk: 'uk', gb: 'uk', es: 'es', esp: 'es', spain: 'es',
    fr: 'fr', fra: 'fr', france: 'fr', de: 'de', ger: 'de', germany: 'de',
    it: 'it', ita: 'it', italy: 'it', tr: 'tr', trk: 'tr', turkey: 'tr',
    in: 'in', ind: 'in', india: 'in', pk: 'pk', pakistan: 'pk',
    nl: 'nl', pt: 'pt', br: 'br', mx: 'mx',
    // Whole regions of the catalogue carried NO country at all, so the cc pass
    // below was skipped for them and a logo the pack already had went unused
    // (Bangladesh, the Indian-language packages, Nepal, Indonesia, Iran,
    // Poland…). Naming the country is the safe half of logo resolution: it can
    // only ever pick that country's own variant, never borrow another brand.
    // The Indian-language package tags (TEM-/mala-/GUJ-…) are a LANGUAGE, but
    // the channels behind them are Indian, which is what the pack is keyed on.
    bd: 'bd', bang: 'bd', bangla: 'bd', bangladesh: 'bd',
    afg: 'af', afghan: 'af', afghanistan: 'af',
    np: 'np', nep: 'np', nepal: 'np', nepali: 'np',
    lk: 'lk', srilanka: 'lk', ir: 'ir', irn: 'ir', iran: 'ir',
    tem: 'in', tam: 'in', tamil: 'in', tel: 'in', telugu: 'in',
    kan: 'in', kannada: 'in', mala: 'in', malayalam: 'in',
    guj: 'in', gujarati: 'in', pb: 'in', punjabi: 'in', hindi: 'in',
    id: 'id', idn: 'id', indonesia: 'id', indonisia: 'id',
    th: 'th', thai: 'th', thailand: 'th', vn: 'vn', vietnam: 'vn', ph: 'ph', philippines: 'ph',
    gr: 'gr', gre: 'gr', greece: 'gr', se: 'se', swe: 'se', sweden: 'se',
    dk: 'dk', denmark: 'dk', fi: 'fi', finland: 'fi', norway: 'no',
    ru: 'ru', rus: 'ru', russia: 'ru', pl: 'pl', poland: 'pl',
    cz: 'cz', sk: 'sk', hu: 'hu', ro: 'ro', romania: 'ro', bg: 'bg', bulgaria: 'bg',
    rs: 'rs', serbia: 'rs', hr: 'hr', croatia: 'hr', si: 'si', albania: 'al',
    za: 'za', ng: 'ng', ke: 'ke', kr: 'kr', korea: 'kr', jp: 'jp', japan: 'jp',
    cn: 'cn', china: 'cn', ca: 'ca', canada: 'ca', au: 'au', australia: 'au',
    nz: 'nz', ie: 'ie', malaysia: 'my', portugal: 'pt', netherlands: 'nl',
  };
  const REGION_TAGS = { ar: 1, arb: 1, arab: 1, arabic: 1, arabia: 1, mena: 1 };
  // Free-text country words for GROUP names ("JORDAN TV| الاردن", "Lebanon 4k").
  // Latin words must be >= 4 chars (2–3 letter codes collide with ordinary
  // words outside the tag position); Arabic words are unambiguous enough.
  const CC_GROUP_WORDS = {
    jordan: 'jo', 'الاردن': 'jo', 'الأردن': 'jo', lebanon: 'lb', 'لبنان': 'lb',
    egypt: 'eg', 'مصر': 'eg', saudi: 'sa', saudia: 'sa', 'السعودية': 'sa',
    emirates: 'ae', 'الامارات': 'ae', 'الإمارات': 'ae', kuwait: 'kw', 'الكويت': 'kw',
    qatar: 'qa', 'قطر': 'qa', bahrain: 'bh', 'البحرين': 'bh', oman: 'om',
    yemen: 'ye', 'اليمن': 'ye', iraq: 'iq', 'العراق': 'iq', syria: 'sy', 'سوريا': 'sy',
    palestine: 'ps', 'فلسطين': 'ps', sudan: 'sd', 'السودان': 'sd', libya: 'ly', 'ليبيا': 'ly',
    tunisia: 'tn', 'تونس': 'tn', algeria: 'dz', 'الجزائر': 'dz', morocco: 'ma', 'المغرب': 'ma',
    spain: 'es', france: 'fr', germany: 'de', italy: 'it', turkey: 'tr', india: 'in',
    pakistan: 'pk', brazil: 'br', mexico: 'mx',
  };

  // What country/region does this channel belong to? Sources in confidence
  // order: leading name tag ("JO |") > group words > tvg-id TLD (".jo").
  function channelLogoContext(channel) {
    const name = String(channel && channel.name || '');
    const group = String(channel && (channel.group || channel.category) || '');
    const tvgId = String(channel && channel.tvgId || '');
    let cc = '', region = '';
    const tag = name.match(/^\s*\|?\s*([a-z]{2,12})\s*[|:>\-–]/i);
    if (tag) {
      const tok = tag[1].toLowerCase();
      if (CC_TAGS[tok]) cc = CC_TAGS[tok];
      else if (REGION_TAGS[tok]) region = 'mena';
    }
    if (!cc) {
      const words = group.toLowerCase().match(/[\p{L}]{2,}/gu) || [];
      for (const w of words) {
        const hit = CC_GROUP_WORDS[w] || ((/^(usa|uae|ksa)$/.test(w) || w.length >= 4) && CC_TAGS[w]) || '';
        if (hit) { cc = hit; break; }
      }
    }
    if (!cc) {
      const tld = tvgId.match(/\.([a-z]{2})$/i);
      if (tld && MENA_CCS.concat(['us', 'uk', 'es', 'fr', 'de', 'it', 'tr', 'in', 'pk', 'nl', 'pt', 'br', 'mx']).includes(tld[1].toLowerCase())) {
        cc = tld[1].toLowerCase();
      }
    }
    if (!region && (MENA_CCS.includes(cc) || /[\u0600-\u06FF]/.test(name + ' ' + group))) region = 'mena';
    return cc || region ? { cc, region } : null;
  }

  // ── Transliteration fold ──────────────────────────────────────────────────
  // The remaining logo misses are not "no logo exists", they are the SAME name
  // spelled differently on the two sides: the provider writes "AR: ALMASRYIA",
  // the database says "Al Masriyah"; "ALFALLOUJAH" vs "Al Fallujah"; "LIBYA
  // ALWATANYA" vs "Libya Al Wataniya". There is no single right way to write an
  // Arabic (or Urdu, or Tamil) name in Latin letters, so exact keys can never
  // meet and every future playlist re-imports the same problem.
  //
  // This canonicalises the SPELLING and nothing else — it is still exact
  // matching, just on a fold applied identically to both sides. It is NOT
  // similarity/prefix matching, which was measured and rejected twice: that
  // borrows a DIFFERENT channel's brand ("Roya Stories" -> "Roya Kids
  // Stories"), which is worse than no logo at all.
  //
  // Only transliteration equivalences belong here. Anything that rewrites a
  // word into a different word does not: z->s turned "Zee" into "Si", and
  // c->k turned India's "Color" into Hungary's "Kolor". Both were measured
  // producing wrong brands and are deliberately absent.
  function foldLogoKey(value, normalize) {
    const norm = typeof normalize === 'function' ? normalize : s => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    let s = norm(value || '');
    if (!s) return '';
    s = s.replace(/^(?:al|el)(?=[a-z]{3})/, '');  // the Arabic article, written attached or not
    s = s.replace(/ph/g, 'f');
    s = s.replace(/(?:kh|gh|q)/g, 'k');
    s = s.replace(/(?:dh|th)/g, 'd');
    s = s.replace(/ou|oo/g, 'u');
    s = s.replace(/ee/g, 'i');
    s = s.replace(/y/g, 'i');
    s = s.replace(/w/g, 'v');
    s = s.replace(/(.)\1+/g, '$1');               // doubled consonants are a spelling choice
    s = s.replace(/(?:tv|channel|kanal)$/, '');
    s = s.replace(/(.)\1+/g, '$1');
    // Too short to be a name; 2-3 folded letters collide with everything.
    return s.length >= 4 ? s : '';
  }

  // A CATEGORY is not an identity. Decoration-stripping leaves fragments like
  // "Documentary" or "Kids" behind ("Al Majd| KIDS"), and the fold tier — the
  // one with the loosest gate — would happily hand that channel some other
  // broadcaster's generic "Kids" logo. Measured live: of the first 18 fold
  // matches, every wrong one was a bare category word. Exact matching is
  // unaffected; this only refuses to open the FOLD path for them.
  const FOLD_GENERIC = new Set([
    'kids', 'kid', 'children', 'documentary', 'documentaries', 'docu', 'movies',
    'movie', 'cinema', 'film', 'films', 'series', 'drama', 'comedy', 'action',
    'news', 'sport', 'sports', 'music', 'family', 'life', 'living', 'home',
    'food', 'travel', 'history', 'nature', 'science', 'health', 'fashion',
    'entertainment', 'variety', 'religious', 'quran', 'sunnah', 'islam',
    'general', 'premium', 'extra', 'plus', 'max', 'gold', 'one', 'two', 'three',
    'live', 'events', 'event', 'radio', 'tv', 'channel', 'network', 'info',
  ]);
  // Is this candidate worth trying through the fold at all?
  function foldUsable(value, normalize) {
    const norm = typeof normalize === 'function' ? normalize : s => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    const key = foldLogoKey(value, norm);
    if (!key || key.length < 5) return '';
    const exact = norm(value || '');
    // The fold DID no work — whatever it would match, the exact tier already
    // had the same chance with a stricter ambiguity gate. Nothing to bridge.
    if (key === exact) return '';
    if (FOLD_GENERIC.has(exact) || FOLD_GENERIC.has(key)) return '';
    return key;
  }

  // Resolve identity candidates against the country-keyed alias tables.
  // Pass 1: the channel's own country. Pass 2: its region (deterministic
  // order). Pass 3: the global winner. Values are whatever the maps hold
  // (records on the client, asset ids in pipeline tests).
  function resolveLogoAlias(candidates, ctx, aliases, cc, fold) {
    const list = Array.isArray(candidates) ? candidates : [];
    if (ctx && ctx.cc && cc) {
      for (const cand of list) {
        const m = cc[cand.key];
        if (m && m[ctx.cc] !== undefined) return { candidate: cand, value: m[ctx.cc], via: 'cc' };
      }
    }
    // Region pool applies ONLY when the country is unknown (a bare "AR:" tag).
    // A channel with a KNOWN country that lacks its own variant must fall to
    // the global winner — never borrow a neighbour's brand ("LBN | ONE" must
    // not wear Egypt's ON logo).
    if (ctx && !ctx.cc && ctx.region === 'mena' && cc) {
      for (const cand of list) {
        const m = cc[cand.key];
        if (!m) continue;
        for (const country of MENA_CC_ORDER) {
          if (m[country] !== undefined) return { candidate: cand, value: m[country], via: 'region' };
        }
      }
    }
    if (aliases) {
      for (const cand of list) {
        if (aliases[cand.key] !== undefined) return { candidate: cand, value: aliases[cand.key], via: 'global' };
      }
    }
    // Last resort: the same name, spelled differently. Deliberately the ONLY
    // tier with no global fallback — measured, every wrong fold match was a
    // cross-country homonym (India's "Color" -> Hungary's "Kolor", Pakistan's
    // "Express" -> Austria's "eXXpress", "Al Khabar" -> Kazakhstan's "Khabar").
    // Confining it to the channel's own country removed all of them and kept
    // the real ones. A folded key claimed by two channels in one country is
    // dropped at build time, exactly like an ambiguous exact alias.
    if (fold && ctx) {
      const tryFold = country => {
        for (const cand of list) {
          // Prefer the fold the candidate was built with (same normalizer as
          // its key); only hand-built candidates in tests lack one.
          const fk = cand.fold !== undefined ? cand.fold : foldUsable(cand.value);
          const m = fk && fold[fk];
          if (m && m[country] !== undefined) return { candidate: cand, value: m[country], via: 'fold' };
        }
        return null;
      };
      if (ctx.cc) { const h = tryFold(ctx.cc); if (h) return h; }
      else if (ctx.region === 'mena') {
        for (const country of MENA_CC_ORDER) { const h = tryFold(country); if (h) return h; }
      }
    }
    return null;
  }

  // Use the official API's quality metadata instead of whichever record happens
  // to appear first. Feed-specific, current, transparent, and larger logos win.
  function pickLogoRecord(records, feed) {
    const list = (Array.isArray(records) ? records : []).filter(x => x && x.url && x.in_use !== false);
    const fmt = { SVG: 8, PNG: 7, WebP: 6, AVIF: 5, APNG: 4, JPEG: 2, GIF: 1 };
    const score = x => {
      let s = x.in_use === true ? 1000 : 0;
      if (feed && x.feed === feed) s += 500;
      else if (!x.feed) s += 150;
      const tags = Array.isArray(x.tags) ? x.tags : [];
      if (tags.includes('horizontal')) s += 80;
      if (tags.includes('transparent')) s += 100;
      if (tags.includes('white')) s += 15;
      s += fmt[String(x.format || '').toUpperCase()] || 0;
      s += Math.min(100, Math.log2(Math.max(1, (+x.width || 0) * (+x.height || 0))));
      return s;
    };
    return list.sort((a, b) => score(b) - score(a))[0] || null;
  }

  return {
    HOUR,
    opaqueKey,
    stableHash,
    cleanIconUrl,
    sourceLabel,
    guideStats,
    validateGuide,
    mergeProgrammes,
    schedulesDisagree,
    clockBehind,
    selectLocalizedValue,
    availableProgrammeLanguages,
    scriptLanguage,
    compactProgramme,
    filterCompactShard,
    expandCompactShard,
    identityCandidates,
    logoNameVariants,
    logoIdentityCandidates,
    foldLogoKey,
    foldUsable,
    menaContext,
    channelLogoContext,
    resolveLogoAlias,
    MENA_CC_ORDER,
    pickLogoRecord,
  };
});
