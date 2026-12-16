/*
 * iptv-core — pure, framework-free helpers shared by every target.
 *
 * No DOM, no app state, no network: just parsing and string normalization.
 * Loaded as a <script> before app.js in the browser/WebView (exposes
 * window.IPTVCore) and require()'d directly by the Node test suite. Keeping
 * this logic here — instead of inline in the 2,600-line renderer — is what
 * makes it unit-testable and identical across desktop and Android.
 *
 * The regexes below encode real, hard-won fixes (M3U comma-outside-quotes,
 * EPG provider-prefix stripping, year-vs-junk title cleanup). Change them
 * only with a matching test.
 */
(function (/** @type {any} */ root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api; // Node
  if (root) root.IPTVCore = api;                                          // browser/WebView
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  function esc(s) {
    if (s == null) return '';
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  // For strings embedded in single-quoted JS inside onclick attributes:
  // apostrophes in channel/group names would otherwise break the handler.
  function jsq(s) {
    return String(s == null ? '' : s).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
  }

  // Providers put junk in logo fields ("1", "null", ...). Only keep values a
  // browser can actually load; everything else falls back to the placeholder.
  function cleanLogo(u) {
    return /^(https?:\/\/|data:image)/i.test(u || '') ? u : '';
  }

  function timeAgo(ts, now) {
    const d = (now == null ? Date.now() : now) - ts;
    if (d < 60000) return 'just now';
    if (d < 3600000) return Math.floor(d / 60000) + 'm ago';
    if (d < 86400000) return Math.floor(d / 3600000) + 'h ago';
    return Math.floor(d / 86400000) + 'd ago';
  }

  // Resolve the playlists included in the merged catalogue. New builds store
  // an explicit id array so any non-empty subset can be combined; activePl is
  // retained as the backwards-compatible one/all value for older builds.
  function resolvePlaylistSelection(playlistIds, activePl, activePlIds) {
    const ids = [...new Set((Array.isArray(playlistIds) ? playlistIds : []).filter(Boolean))];
    if (!ids.length) return [];
    if (Array.isArray(activePlIds)) {
      const selected = activePlIds.filter((id, i, arr) => ids.includes(id) && arr.indexOf(id) === i);
      if (selected.length) return selected;
    }
    if (activePl && activePl !== 'all' && ids.includes(activePl)) return [activePl];
    return ids;
  }

  // Decide whether a provider catalogue should be downloaded. Cached rows are
  // always enough for an ordinary boot: a provider refresh is deliberately
  // reserved for an empty first run, the user's explicit startup setting, or
  // the manual "Update now" action. Age alone must never make boot wait on a
  // multi-megabyte provider response.
  /** @param {{forceRefresh?:boolean, refreshOnStartup?:boolean, hasContent?:boolean}} [opts] */
  function shouldRefreshPlaylist({ forceRefresh, refreshOnStartup, hasContent } = {}) {
    return !!forceRefresh || !!refreshOnStartup || !hasContent;
  }

  function parseM3U(text, plId) {
    const lines = String(text || '').split('\n'), ch = [], vod = [], ser = [];
    let meta = {};
    let tvgUrl = '';
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i].trim();
      if (l.startsWith('#EXTM3U')) {
        const tm = l.match(/(?:url-tvg|x-tvg-url)="([^"]+)"/i);
        if (tm) tvgUrl = tm[1].split(',')[0].trim();
      } else if (l.startsWith('#EXTINF')) {
        const get = k => { const m = l.match(new RegExp(k + '="([^"]*)"')); return m ? m[1].trim() : ''; };
        // Display name = text after the last comma outside quotes; a plain
        // /,(.+)$/ breaks on attributes like group-title="News, Weather".
        const nm = l.match(/,(?=[^"]*$)(.+)$/);
        meta = {
          name: nm ? nm[1].trim() : 'Channel',
          logo: cleanLogo(get('tvg-logo')),
          group: get('group-title') || 'General',
          providerGroup: get('group-title'),
          tvgId: get('tvg-id') || get('tvg-name'),
          tvgName: get('tvg-name'),
          country: get('tvg-country'),
          language: get('tvg-language'),
          chno: get('tvg-chno'),
          // Optional provider dimensions are evidence, not canonical truth.
          // Preserve them so the catalogue resolver can compare all sources
          // instead of discarding fields that are absent from most M3U files.
          providerNetwork: get('tvg-network'),
          providerTheme: get('tvg-theme'),
          providerGenre: get('tvg-genre'),
          providerCategory: get('tvg-category'),
          providerRegion: get('tvg-region'),
          providerAdult: get('tvg-adult'),
          ...playbackMetadata({ videoCodec: get('video-codec') || get('codec'), protocol: get('stream-type') }),
        };
      } else if (l && !l.startsWith('#') && meta.name) {
        const item = Object.assign({}, meta, { url: l, playlistId: plId });
        const gl = meta.group.toLowerCase();
        const ul = l.toLowerCase().split('?')[0];
        if (gl.includes('series') || gl.includes('episode') || /\/series\//.test(ul)) ser.push(item);
        else if (gl.includes('vod') || gl.includes('movie') || gl.includes('film') || /\/movie\//.test(ul) || /\.(mp4|mkv|avi|mov|webm|m4v)$/.test(ul)) vod.push(item);
        else ch.push(item);
        meta = {};
      }
    }
    return { ch, vod, ser, tvgUrl };
  }

  // Pure string -> key; memoized because startup logo/EPG matching calls it
  // for the same ~40k channel names several times over (measured 0.6 s self
  // time per boot on the owner's PC).
  const _ekCache = new Map();
  function normalizeEpgKey(s) {
    const key = String(s || '');
    let hit = _ekCache.get(key);
    if (hit === undefined) {
      if (_ekCache.size >= 300000) _ekCache.clear();
      hit = normalizeEpgKeyRaw(key);
      _ekCache.set(key, hit);
    }
    return hit;
  }
  function normalizeEpgKeyRaw(s) {
    let t = String(s || '').toLowerCase();
    // Strip provider prefixes: "USA:", "EN|", "||UK||", "DE>", and two-word
    // forms like "VIP PH:". Dash tags ("IN- ") must end in whitespace so
    // hyphenated names ("Spider-Man TV") survive.
    t = t.replace(/^[|\s]*([a-z0-9]{2,6}\s+)?[a-z0-9]{2,6}\s*[:|>]+\s*/i, '');
    t = t.replace(/^[|\s]*[a-z]{2,6}\s*-+\s+/i, '');
    t = t.replace(/^[|\s]*([a-z]{2,3})\.\s+/i, ''); // country-dot tags: "TR. ", "|FR. "
    // Drop short bracketed tags — provider package/quality flags like "(G)"
    // (General package), "(S)", "(HD)", "(4K)" — that otherwise wedge a stray
    // letter into the key ("Bein Sport 1 (G) 4k" -> "beinsport1g", which misses
    // the guide's "beinsport1"). Longer parentheticals ("(Egypt)") are kept.
    t = t.replace(/[([{][a-z0-9]{1,3}[)\]}]/gi, '');
    t = t.replace(/[()[\]{}+]/g, '');
    t = t.replace(/[\s.\-_|]/g, '');
    t = t.replace(/(hd|sd|fhd|uhd|4k|8k|hevc|h26[45]|\d+h|\d+fps)+$/g, '');
    // Providers spell sports channels both ways ("beIN SPORT 1" vs the guide's
    // "beIN SPORTS 1") and zero-pad numbers ("beIN SPORT 01" vs "1"). Fold both
    // so name-only matching (empty tvg-id feeds) lands the guide + logo.
    t = t.replace(/sports/g, 'sport');
    // Guides append "TV" that provider feeds drop ("Roya TV HD" vs "ROYA").
    // Only when ≥4 letters precede it, so MTV/ITV/CCTV/NTV keep their "tv".
    t = t.replace(/([a-z]{4,})tv$/, '$1');
    t = t.replace(/(^|\D)0+(\d)/g, '$1$2');
    return t;
  }

  // Second-chance guide names, tried ONLY after the exact normalized name and
  // every catalogue alias missed. normalizeEpgKey itself stays untouched: the
  // logo resolver shares it, and widening it would change logo identity too.
  // Measured 2026-12-03 on the owner's 14.9k visible channels: ~440 channels
  // missed a guide we had already downloaded because of tags the normalizer
  // keeps ("FHD HDR (∞)", "(4K) VIP", "[MULTI-SUB]", "ᴴᴰ"), unrecognised
  // prefixes ("EX-YU:", "INDI-:", "Ca | Fr:", "AR.:"), or BT Sport's 2023
  // rename to TNT Sports; and ~600 US local affiliates carry their call sign
  // ("FOX: TX DALLAS KDFW") while the US locals guide is keyed "KDFW-DT".
  const EPG_TAG_WORDS = new Set(['4k', '8k', 'uhd', 'fhd', 'hd', 'sd', 'hdr', 'hdr10', 'dv', 'hevc', 'h265',
    'h264', 'vip', 'raw', 'backup', 'bkp', 'alt', 'multisub', 'multiaudio', 'multi', 'sub', 'subs', 'geoblocked',
    'geo', 'blocked', '50fps', '60fps', 'fps', 'm', 'g', 's', 'live', 'only', 'hq', 'lq']);
  const EPG_TRAIL_WORDS = new Set(['4k', '8k', 'uhd', 'fhd', 'hd', 'sd', 'hdr', 'hdr10', 'hevc', 'h265', 'h264',
    'vip', 'raw', 'backup', 'bkp', 'multisub', '50fps', '60fps', 'hq']);
  const EPG_SUPERSCRIPT = { 'ᴴ': 'H', 'ᴰ': 'D', '⁴': '4', 'ᴷ': 'K', 'ᵁ': 'U', 'ˢ': 'S', 'ᶠ': 'F', '⁸': '8' };
  // A US affiliate is recognised by its network word; the call sign alone
  // ("KING", "WISH") is too close to ordinary English to trust by itself.
  const US_NETWORK_RE = /\b(FOX|ABC|NBC|CBS|PBS|CW|MY\s?TV|MNT|ION|TELEMUNDO|UNIVISION|UNIMAS|INDEPENDENT|IND)\b/i;
  const CALLSIGN_RE = /\b([KW][A-Z]{2,3})(?:-(DT|TV|LD|CD|CA|LP))?\b/g;
  const CALLSIGN_STOP = new Set(['WEST', 'WILD', 'WIDE', 'WISE', 'WOW', 'WWE', 'WAR', 'WAY', 'WEB', 'WIN', 'WINE',
    'WORK', 'KIDS', 'KIND', 'KNOW', 'KISS', 'KICK', 'KEY', 'KILL', 'WEEK', 'WELL', 'WITH', 'WHO', 'WHY', 'WOMAN',
    'WEAR', 'WAVE', 'WALK', 'WALL', 'WANT', 'WARM', 'WASH', 'WOOD', 'WOLF', 'WORD', 'KEEP']);
  function epgTagOnly(text) {
    const words = String(text || '').toLowerCase().replace(/[∞★☆✦•●◉⚡✪♦◆]/g, ' ')
      .split(/[\s\-_/,.+]+/).filter(Boolean);
    return !words.length || words.every(w => EPG_TAG_WORDS.has(w));
  }
  function epgCleanDecorations(name) {
    let t = String(name || '').replace(/[ᴴᴰ⁴ᴷᵁˢᶠ⁸]+/g, run => ' ' + Array.from(run).map(c => EPG_SUPERSCRIPT[c] || '').join(''));
    t = t.replace(/[∞★☆✦•●◉⚡✪♦◆®™]/g, ' ');
    t = t.replace(/[(\[{]([^)\]}]*)[)\]}]/g, (whole, inner) => epgTagOnly(inner) ? ' ' : whole);
    t = t.replace(/\s+/g, ' ').trim();
    for (let i = 0; i < 6; i++) {
      const next = t.replace(/\s*\|\s*[A-Z]{2}\s*$/i, '')
        .replace(/[\s\-|]+([A-Za-z0-9]+)\s*$/, (whole, word) => EPG_TRAIL_WORDS.has(word.toLowerCase()) ? '' : whole)
        .trim();
      if (next === t || next.length < 2) break;
      t = next;
    }
    return t;
  }
  function epgStripPrefixes(name) {
    let t = String(name || '').trim();
    for (let i = 0; i < 3; i++) {
      const next = t.replace(/^\|?\s*[A-Za-z][A-Za-z0-9.\- ]{0,12}\s*[:|]+\s*/, '').trim();
      if (next === t || next.length < 3) break;
      t = next;
    }
    return t;
  }
  function epgCallSigns(name) {
    const raw = String(name || '');
    if (!US_NETWORK_RE.test(raw)) return [];
    const out = [];
    let m;
    CALLSIGN_RE.lastIndex = 0;
    while ((m = CALLSIGN_RE.exec(raw.toUpperCase()))) {
      const call = m[1];
      if (CALLSIGN_STOP.has(call) || /^(FOX|ABC|NBC|CBS|PBS)$/.test(call)) continue;
      [m[2] ? call + '-' + m[2] : '', call + '-DT', call + '-LD', call + '-CD', call].forEach(x => { if (x && !out.includes(x)) out.push(x); });
    }
    return out;
  }
  // Memoised: the guide asks this for every channel without a schedule on
  // every repaint, and the answer depends on the name alone.
  const _efCache = new Map();
  function epgFallbackNames(name) {
    const key = String(name || '');
    let hit = _efCache.get(key);
    if (hit === undefined) {
      if (_efCache.size >= 100000) _efCache.clear();
      hit = Object.freeze(epgFallbackNamesRaw(key));
      _efCache.set(key, hit);
    }
    return hit;
  }
  function epgFallbackNamesRaw(name) {
    const raw = String(name || '').trim();
    if (!raw) return [];
    const out = [], keys = new Set();
    const add = value => {
      const v = String(value || '').trim();
      if (!v || v === raw || out.includes(v)) return;
      // Too short or digit-only keys ("CH: CH: 3+" -> "3") match the wrong channel.
      const key = normalizeEpgKey(v);
      if (!key || key.length < 4 || !/[a-z؀-ۿ]/.test(key) || key === normalizeEpgKey(raw)) return;
      if (keys.has(key)) return;
      keys.add(key);
      out.push(v);
    };
    const clean = epgCleanDecorations(raw);
    const renamed = s => s.replace(/\bBT\s*SPORTS?\b/gi, 'TNT Sports');
    add(clean);
    add(renamed(clean));
    const bare = epgCleanDecorations(epgStripPrefixes(clean));
    add(bare);
    add(renamed(bare));
    epgCallSigns(raw).forEach(add);
    // Arabic names reach us in several Latin spellings: the guide files Al
    // Jazeera's live channel as "Al Jazeera Mobasher HD" while providers and
    // the catalogue say "Mubasher"/"Mubashar"/"Mubacher", and Oman's is
    // "Mubashir" on one side and "Mubasher" on the other. Guides also put a
    // "TV" inside the name ("Almasirah TV Mubasher") that providers drop.
    const spellings = epgTranslitVariants(bare);
    if (spellings.length) for (const spelled of [bare].concat(spellings)) {
      add(spelled);
      epgTvInsertions(spelled).forEach(add);
    }
    return out;
  }
  // Each family lists Latin spellings of ONE Arabic word. Whole words only.
  const EPG_TRANSLIT = [
    ['mubasher', 'mobasher', 'mubashar', 'mubashir', 'mobashir', 'mubacher', 'mubachir'],
    ['oula', 'aoula', 'ula', 'oola'],
  ];
  function epgTranslitVariants(name) {
    const t = String(name || '');
    const out = [];
    for (const family of EPG_TRANSLIT) {
      const re = new RegExp('\\b(' + family.join('|') + ')\\b', 'i');
      const m = re.exec(t);
      if (!m) continue;
      for (const form of family) if (form !== m[1].toLowerCase()) out.push(t.replace(re, form));
    }
    return out;
  }
  // "Almasirah Mubasher" -> "Almasirah TV Mubasher": only directly before
  // the transliterated word, never anywhere else in the name.
  const EPG_TRANSLIT_WORD = new RegExp('(^|[ ])([^ ]+[ ]+)(' + EPG_TRANSLIT.flat().join('|') + ')(?![a-z])', 'i');
  function epgTvInsertions(name) {
    const t = String(name || '');
    if (/(^|[^a-z])tv([^a-z]|$)/i.test(t) || !EPG_TRANSLIT_WORD.test(t)) return [];
    return [t.replace(EPG_TRANSLIT_WORD, '$1$2TV $3')];
  }

  /** Alternate live sources that represent the same named channel. Provider
   * packages frequently contain regional/quality duplicates; normalized EPG
   * identity deliberately strips those prefixes and suffixes. */
  function equivalentLiveChannels(channels, current, triedUrls) {
    const key = normalizeEpgKey(current && current.name);
    if (!key) return [];
    const tried = triedUrls instanceof Set ? triedUrls : new Set(triedUrls || []);
    if (current && current.url) tried.add(current.url);
    return (Array.isArray(channels) ? channels : []).filter(ch =>
      ch && ch.url && !tried.has(ch.url) && normalizeEpgKey(ch.name) === key
    );
  }

  // Provider playlists occasionally prefix a title with its own language or
  // region code ("EN - The Matrix", "AR| فيلم"). Matching ANY 2-4 uppercase
  // letters before a dash/pipe/colon also ate a real title's own leading
  // acronym — measured on the live catalogue: "CSI: Vegas", "FBI: Most
  // Wanted", "HIT: The 2nd Case", "AVP: Alien vs. Predator", "BTS: The
  // Return" and 40+ others all lost their real prefix, corrupting the merge
  // identity (a mangled "The Return" collided with the unrelated 2006/2024
  // films of that name), the MDB search query, and the displayed title. Only
  // a prefix that is actually a language/region code is stripped now.
  const TITLE_LANG_PREFIX = /^(en|us|uk|gb|ar|fr|de|es|it|tr|ru|pt|hi|ur|ko|ja|zh|cn|nl|pl|sv|no|da|fi|el|he|th|vi|id|ms|ro|hu|cs|sk|bg|ua|eg|ksa|uae|mena|gcc)$/i;
  // Memoized: this is called for every catalogue title (~210k on the owner's
  // PC) by shelves, hero picks, merge keys and poster rescue, many times per
  // screen. Uncached it was the single largest freeze source (measured
  // 2026-12-01: 0.3 s per full scan, repeated per failed poster). The result
  // depends only on the string and the current year, so the cache is dropped
  // when the year changes and when it grows past a bound.
  const _ctCache = new Map(), _dtCache = new Map(), CT_CACHE_MAX = 400000;
  let _ctYear = 0, _ctYearAt = 0;
  function _ctCheckYear() {
    const now = Date.now();
    if (now - _ctYearAt < 60000) return;
    _ctYearAt = now;
    const y = new Date(now).getFullYear();
    if (y !== _ctYear) { _ctYear = y; _ctCache.clear(); _dtCache.clear(); }
  }
  function cleanTitle(name) {
    const key = String(name || '');
    _ctCheckYear();
    let hit = _ctCache.get(key);
    if (!hit) {
      if (_ctCache.size >= CT_CACHE_MAX) _ctCache.clear();
      hit = cleanTitleRaw(key);
      _ctCache.set(key, hit);
    }
    return { title: hit.title, year: hit.year };
  }
  function cleanTitleRaw(name) {
    let t = String(name || '');
    let year = 0;
    // Scene-release naming: "The.Menu.2022", "Harry.Potter.and.the.Sorcerers.
    // Stone.2001". Every dot is a space, so without this the whole string is
    // the title, no year is found, and the lookup can never match — measured,
    // 46 films on this catalogue including King Kong and Harry Potter.
    // Deliberately narrow: NO spaces anywhere, at least two dots, and at least
    // one multi-letter segment, so initialisms ("S.W.A.T.") and ordinary
    // punctuation ("Mr. Harrigan's Phone", "9.5") are left alone.
    if (!/\s/.test(t) && (t.match(/\./g) || []).length >= 2 && /[A-Za-z0-9]{2,}\.[A-Za-z0-9]/.test(t)) {
      t = t.replace(/\./g, ' ');
    }
    const ym = t.match(/[([]\s*((19|20)\d{2})\s*[)\]]/);
    if (ym) year = +ym[1];
    t = t.replace(/[([][^)\]]*[)\]]/g, ' ');
    const langMatch = t.match(/^\s*([A-Za-z]{2,4})\s*[-|:]\s*(?=\S)/);
    if (langMatch && TITLE_LANG_PREFIX.test(langMatch[1])) t = t.slice(langMatch[0].length); // "EN -", "AR|" language tags
    t = t.replace(/\b(4k|uhd|fhd|fdh|hd|sd|2160p|1080p|720p|480p|h ?26[45]|x26[45]|hevc|hdr|dv|web[- ]?dl|webrip|bluray|brrip|dvdrip|hdrip|camrip|hdcam|predvd|multi|dual|sub(bed)?|dub(bed)?|vostfr|latino|castellano)\b/gi, ' ');
    // Only after the junk is gone is a trailing year really trailing
    // ("Avatar 2026 FHD [Multi]"). Never empty the title ("1917").
    const ye = t.match(/^(.*\S)\s+((19|20)\d{2})\s*$/);
    // ⚠ A trailing number more than a few years past "now" is not a release
    // year, it is part of the title — "Blade Runner 2049" was losing "2049"
    // to a fabricated year, leaving "Blade Runner" (1982) to search for
    // instead of the real film. A near-future year (an announced upcoming
    // release) still passes; only an implausibly distant one is rejected.
    if (ye && +ye[2] <= new Date().getFullYear() + 3) { if (!year) year = +ye[2]; t = ye[1]; }
    t = t.replace(/\s{2,}/g, ' ').trim().replace(/[-–:|.]+$/, '').trim();
    return { title: t, year };
  }

  // Persian-borrowed letters (ڤ پ چ گ ژ) show up in provider spellings of
  // Arabic titles ("راندڤو") while TMDB indexes the Arabic-letter spelling
  // ("راندفو" → Rendez-Vous, 2001). Fold them for ONE retry when the literal
  // spelling finds nothing — never as the first query, so titles genuinely
  // distinguished by those letters still match themselves first. Shared with
  // main.js (the TMDB local title index) as well as the renderer, so it lives
  // here rather than in app.js alone.
  function arabicFoldTitle(t) {
    return String(t || '')
      .replace(/ڤ/g, 'ف').replace(/پ/g, 'ب').replace(/چ/g, 'ج')
      .replace(/گ/g, 'ك').replace(/ژ/g, 'ز');
  }

  // Canonical key used to join a provider catalogue to an online discovery
  // feed. This is deliberately stricter than EPG normalization: hero cards
  // must not fuzzy-match a merely similar movie and then open the wrong title.
  function normalizeDiscoveryTitle(name) {
    const key = String(name || '');
    _ctCheckYear();
    let hit = _dtCache.get(key);
    if (hit === undefined) {
      if (_dtCache.size >= CT_CACHE_MAX) _dtCache.clear();
      hit = normalizeDiscoveryTitleRaw(key);
      _dtCache.set(key, hit);
    }
    return hit;
  }
  function normalizeDiscoveryTitleRaw(name) {
    let t = cleanTitle(name).title.toLowerCase().replace(/&/g, ' and ');
    // ASCII fast path (most provider titles): NFD and the accent strip are
    // no-ops, and after lower-casing \p{L}\p{N} is exactly a-z0-9.
    if (!/[^\x00-\x7f]/.test(t)) return t.replace(/['`]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
    try { t = t.normalize('NFD').replace(/[\u0300-\u036f]/g, ''); } catch {}
    return t.replace(/[\u2018\u2019'`]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  }

  function discoveryYear(item) {
    const direct = parseInt(item && item.year, 10);
    if (direct >= 1900 && direct <= new Date().getFullYear() + 1) return direct;
    const dated = String((item && (item.release_date || item.first_air_date || item.releaseDate)) || '').match(/\b(19\d\d|20\d\d)\b/);
    if (dated) return +dated[1];
    return cleanTitle(item && (item.name || item.title) || '').year || 0;
  }

  function heroItemScore(item, nowMs) {
    const now = new Date(nowMs == null ? Date.now() : nowMs);
    const currentYear = now.getFullYear();
    const year = discoveryYear(item);
    const rating = Math.max(0, Math.min(10, parseFloat(item && item.rating) || 0));
    const group = String(item && item.group || '');
    let score = year ? (year - 1900) * 100 : 0;
    // Provider "Latest/New Releases" shelves are useful when no discovery API
    // is configured, but they are only a boost — not the whole decision.
    if (/\b(new(?:est)?|latest|recent|premiere|box[ -]?office)\b|\b20(?:2[4-9]|3\d)\b/i.test(group)) score += 1400;
    if (year >= currentYear - 1) score += 900;
    else if (year >= currentYear - 3) score += 350;
    score += rating * 45;
    if (item && item.plot) score += 80;
    if (item && item.logo) score += 40;
    const added = Number(item && (item.added || item.last_modified)) || 0;
    if (added > 1000000000) score += Math.min(1200, Math.max(0, (added - 1500000000) / 100000));
    return score;
  }

  // Provider rows retain their identity across section changes. Reuse the
  // exact title normalization while its source name is unchanged; WeakMap
  // entries disappear with removed rows and a rename invalidates immediately.
  const heroTitleMemo = new WeakMap();
  function heroCatalogTitle(item) {
    const cached = heroTitleMemo.get(item);
    if (cached && cached.name === item.name) return cached.key;
    const key = normalizeDiscoveryTitle(item.name);
    heroTitleMemo.set(item, { name: item.name, key });
    return key;
  }

  /**
   * Match daily online discovery results to titles that really exist in the
   * user's provider catalogue. Returns wrappers so callers can label true
   * discovery matches while retaining a deterministic local fallback.
   */
  function pickHeroCatalog(catalog, discovery, opts) {
    opts = opts || {};
    const limit = Math.max(1, opts.limit || 8);
    const isSeries = !!opts.isSeries;
    const nowMs = opts.nowMs == null ? Date.now() : opts.nowMs;
    const remotes = Array.isArray(discovery) ? discovery : [];
    const wanted = new Set();
    remotes.forEach(remote => {
      [remote && remote.title, remote && remote.name, remote && remote.original_title, remote && remote.original_name]
        .map(normalizeDiscoveryTitle).filter(Boolean).forEach(x => wanted.add(x));
    });
    const byTitle = new Map();
    // Only the best 3x-limit unique local fallbacks are ever consumed below.
    // Keep that bounded set while scanning instead of allocating + sorting the
    // entire 100k-title catalogue (a measured multi-second UI stall on TV).
    const fallbackMax = Math.max(limit, limit * 3);
    const fallback = [];
    const fallbackCmp = (a, b) => b.score - a.score
      || String(a.item.name || '').localeCompare(String(b.item.name || ''));
    (Array.isArray(catalog) ? catalog : []).forEach(item => {
      if (!item || !item.logo) return;
      const key = heroCatalogTitle(item);
      if (!key) return;
      if (wanted.has(key)) {
        const list = byTitle.get(key) || [];
        list.push(item); byTitle.set(key, list);
      }
      // Charts discard fallback picks entirely. Avoid ranking every unrelated
      // title for that caller; normal hero callers retain the same fallback.
      if (opts.includeFallback === false) return;
      const entry = { item, key, score: heroItemScore(item, nowMs) };
      const duplicate = fallback.findIndex(x => x.key === key);
      if (duplicate >= 0) {
        if (fallbackCmp(entry, fallback[duplicate]) < 0) {
          fallback.splice(duplicate, 1);
        } else return;
      } else if (fallback.length >= fallbackMax && fallbackCmp(entry, fallback[fallback.length - 1]) >= 0) {
        return;
      }
      let at = fallback.findIndex(x => fallbackCmp(entry, x) < 0);
      if (at < 0) at = fallback.length;
      fallback.splice(at, 0, entry);
      if (fallback.length > fallbackMax) fallback.pop();
    });
    const usedTitles = new Set(), out = [];
    remotes.some((remote, rank) => {
      const aliases = [remote && remote.title, remote && remote.name, remote && remote.original_title, remote && remote.original_name]
        .map(normalizeDiscoveryTitle).filter(Boolean);
      let choices = [];
      for (const alias of aliases) {
        if (byTitle.has(alias)) { choices = byTitle.get(alias); break; }
      }
      if (!choices.length) return false;
      const remoteYear = discoveryYear(remote);
      // Movie remakes sharing a title need a year guard. Long-running series
      // remain eligible years after their first-air date, so title identity is
      // the stronger signal there.
      if (!isSeries && remoteYear) {
        const exact = choices.filter(x => !discoveryYear(x) || Math.abs(discoveryYear(x) - remoteYear) <= 1);
        if (exact.length) choices = exact;
        else return false;
      }
      choices.sort((a, b) => heroItemScore(b, nowMs) - heroItemScore(a, nowMs));
      const item = choices[0], key = heroCatalogTitle(item);
      if (!usedTitles.has(key)) {
        usedTitles.add(key);
        out.push({ item, source: 'trending', rank, backdropPath: remote.backdrop_path || '' });
      }
      return out.length >= limit;
    });

    if (out.length < limit) {
      const need = limit - out.length;
      const pool = fallback.filter(x => !usedTitles.has(x.key)).map(x => x.item)
        .slice(0, Math.max(need, limit * 3));
      const slots = Math.max(1, pool.length - need + 1);
      const day = Math.floor(nowMs / 86400000);
      const offset = slots > 1 ? day % slots : 0;
      pool.slice(offset, offset + need).forEach(item => {
        usedTitles.add(heroCatalogTitle(item));
        out.push({ item, source: 'new', rank: -1 });
      });
    }
    return out.slice(0, limit);
  }

  // True when a category / group name looks like adult content, so parental
  // control can auto-lock it without the user hand-picking categories out of
  // tens of thousands. Deliberately matches GROUP names, not channel names:
  // channel-level matches (a stray "Playboy TV" filed under "Cinema") would
  // otherwise lock a whole innocent category. Boundaries stop false hits like
  // "MAXXX" or "adultery". Latin tokens + the common Arabic markers the user's
  // providers use ("للكبار" = for adults, "سكس" = sex).
  function isAdultName(s) {
    s = String(s || '');
    if (/(?:سكس|إباح|اباح|للكبار|للبالغين|\+\s*18\s*عام)/.test(s)) return true;
    return /(?:^|[^a-z])(?:xxx|adult(?:s|o|os|e|es|i)?|porno?|eroti[ck]|hardcore|18\s*\+|\+\s*18|for\s+adults?|adults?\s+only|red\s*light|playboy|brazzers|hustler|penthouse|dorcel|onlyfans|nubiles|milf)(?:[^a-z]|$)/i.test(s);
  }

  // ── Smart Library: canonical categories + safe duplicate identity ────────
  //
  // Providers ship the SAME concept under many spellings ("NetFlix | أفلام
  // نتفليكس", "NETFLIX [ نيت فليكس]", "Netflix"), split one language across a
  // dozen genre shelves, and repeat a title in every quality they carry. The
  // measured shape of the user's real account: 133k titles but only ~374
  // distinct group strings — so classification runs per GROUP (cheap, cached),
  // never per title, and needs no network lookups at all.
  //
  // Markers that describe PACKAGING, not origin. Stripped before any origin
  // match: an English film with Arabic subtitles or an Arabic dub is still an
  // English film, and must never land in the Arabic shelf.
  const VOD_MARKERS = /(?:ar[.\s]*sub\w*|sub\s*arabic|multi\s*-?\s*sub\w*|multi\s*-?\s*audio|subtitled?|dubbed?|مترجم\S*|مدبلج\S*|\b4k\b|\buhd\b|\bfhd\b|\bhd\b|\bsd\b|\b2160p?\b|\b1080p?\b|\b720p?\b|hevc|الأعلي\s*جودة|الاعلي\s*جودة|all\s*time|\b(?:19|20)\d{2}\b)/gi;
  function stripVodMarkers(s) { return String(s || '').replace(VOD_MARKERS, ' '); }

  // ── The movie database's answer for "which network is this?" ─────────────
  // ⚠ The provider's folder name is a CLAIM about the network, and a measured
  // bad one. Their "Disney" folder held 99 titles, while Snow White (2025),
  // Lilo & Stitch (2025), Zootopia 2, Freakier Friday, TRON: Ares, Elio,
  // Thunderbolts, Avatar: Fire and Ash, The Mandalorian and Grogu and Hoppers
  // all sat in a generic "ENGLISH|  4k  [ AR.Sub]" folder — which is also why
  // the Disney+ shelf appeared to have nothing after 2024. Same standing rule
  // as age, year and genre: the database decides, the provider is the fallback
  // for what the database has nothing on.
  //
  // THREE signals, in this order of confidence:
  //  1. `production_companies` / TV `networks` says it is an ORIGINAL — a Pixar
  //     film, a Netflix or Apple original. Those never leave home, in any
  //     region, ever, so nothing outranks them.
  //  2. `watch/providers` — where it actually streams, counted per region.
  //     TMDB reports this per country and a licensed title lands on different
  //     services in different ones, so agreement across regions is the claim
  //     that carries; two brands each holding ONE region is an accident.
  //  3. The studio's own LIBRARY brand, when the regions had no answer: a
  //     Warner Bros. film belongs on Max even in a year nobody streams it.
  //
  // ⚠ Regional AGGREGATORS are deliberately absent from the service table.
  // JioHotstar is part-owned by Disney but carries everyone's licensed
  // catalogue — measured, it put "Reminders of Him" (Universal, streams on
  // Prime) onto the Disney+ shelf. Sky Go, Now TV, Movistar+ and Claro tv+ are
  // the same shape. A shelf is a brand, not a shop that happens to stock it.
  const MDB_SERVICE_BRANDS = [
    [/net\s*short/i, 'Netshort'],
    [/netflix/i, 'Netflix'],
    [/\bhbo\b|^max$|\bmax\b/i, 'HBO / Max'],
    [/disney/i, 'Disney+'],
    [/amazon|prime\s*video/i, 'Prime Video'],
    [/apple\s*tv/i, 'Apple TV+'],
    [/\bhulu\b/i, 'Hulu'],
    [/shahid/i, 'Shahid'],
    [/\bosn\b/i, 'OSN'],
    [/starz/i, 'StarzPlay'],
    [/\bviu\b/i, 'Viu'],
    [/watch\s*it/i, 'WatchIt'],
    [/paramount/i, 'Paramount+'],
    [/peacock/i, 'Peacock'],
    [/rotana/i, 'Rotana'],
    [/\bmbc\b/i, 'MBC'],
    [/discovery/i, 'Discovery'],
    [/national\s*geo/i, 'National Geographic'],
    // ⚠ THE LONG TAIL HAS A HOME TOO, and leaving it out is what made the
    // "English" shelf look like a dumping ground. The user: "under english
    // still a massive amount not mapped". It was not unmapped — it was mapped
    // to brands this table had never heard of. Sampled 30 titles off that shelf
    // and asked TMDB directly: only 4 stream nowhere and 4 have no TMDB entry
    // at all; the rest are on Tubi (10 of 30), Roku, Plex, Pluto, Shudder,
    // AMC+, MUBI. These are curated subscription services and they are exactly
    // as much a brand as Hulu is.
    [/\bmubi\b/i, 'MUBI'],
    [/shudder/i, 'Shudder'],
    [/\bamc\+|\bamc\s*plus/i, 'AMC+'],
    [/sundance\s*now/i, 'Sundance Now'],
    [/\bmgm\+|\bmgm\s*plus|\bepix\b/i, 'MGM+'],
    [/britbox/i, 'BritBox'],
    [/crunchyroll|\bfunimation\b/i, 'Crunchyroll'],
    [/shout!?\s*factory/i, 'Shout! Factory'],
    [/pure\s*flix/i, 'Pure Flix'],
    // ⚠ THE TAIL IS GLOBAL, not just English-language. Sampled 220 titles that
    // had been asked and answered "no network" (2026-07-30): 34% genuinely
    // stream nowhere, but the rest carry a real brand this table had never
    // heard of — mostly East-Asian and European curated subscription
    // services, ranked by how many titles they would unlock: U-NEXT (27),
    // TVING (18), Watcha (16), Filmin (15), wavve (15), Criterion Channel
    // (10), FOD (7), Catchplay (6). Same shape as the MUBI/Shudder/AMC+ batch
    // above, just further from the US market this app was first tuned on.
    [/u-?next/i, 'U-NEXT'],
    [/\btving\b/i, 'TVING'],
    [/\bwatcha\b/i, 'Watcha'],
    [/\bwavve\b/i, 'wavve'],
    [/\bfilmin\b/i, 'Filmin'],
    [/criterion\s*channel/i, 'Criterion Channel'],
    [/\bcda\s*premium\b/i, 'CDA Premium'],
    [/\bfod\b/i, 'FOD'],
    [/\bcatchplay\b/i, 'Catchplay'],
    // ⚠ Re-swept the English/Arabic shelves after the v5 batch above (still
    // 2,197+530 titles, 2026-07-30) and sampled 200 of what was STILL sitting
    // there unmapped: 58 of the 93 "has a real brand" hits were Hallmark's own
    // service, reseller-wrapped ("Hallmark+ Amazon Channel", "Hallmark TV
    // Amazon Channel", "Hallmark Media") — stripReseller already peels the
    // wrapper off, this table had just never heard of the bare brand
    // underneath. Crave (Bell Media, Canada) and Videoland (RTL, Netherlands)
    // were the next biggest. TOD is a MENA brand, same shape as Shahid/OSN.
    [/\bhallmark\b/i, 'Hallmark+'],
    [/\bcrave\b/i, 'Crave'],
    [/\bvideoland\b/i, 'Videoland'],
    [/\btod\b/i, 'TOD'],
    // ⚠ Forcing a full re-ask of the whole catalogue (three MIDX_NET_RULE
    // bumps in one day) surfaced the tail at a scale sampling never had:
    // 300 titles off English/Arabic, 2026-07-30. Same three shapes as every
    // round before — Hoopla/YouTube TV/Philo/fuboTV/Kanopy/StackTV/Sky Go/
    // Movistar/Claro tv+ topped the list again and stay excluded, same
    // reasons as always. These are the real, curated brands underneath that:
    // Kinopoisk and Okko (Russia), Polsat Box Go (Poland), Canal+ (France),
    // FilmBox+ and Filmoteket and Prima Plus (regional European curated
    // SVOD).
    [/\bokko\b/i, 'Okko'],
    [/\bkinopoisk\b/i, 'Kinopoisk'],
    [/polsat\s*box\s*go/i, 'Polsat Box Go'],
    [/\bcanal\+/i, 'Canal+'],
    [/filmbox\+?/i, 'FilmBox+'],
    [/\bfilmoteket\b/i, 'Filmoteket'],
    [/prima\s*plus/i, 'Prima Plus'],
    [/\blooke\b/i, 'Looke'],
  ];
  // The free, ad-supported tier. Real brands with real catalogues — but they
  // license broadly and cheaply, so a title being on Tubi says much less than a
  // title being on Hulu. They answer LAST, after the studio that owns the film
  // has had its say (see mdbNetwork step 4), or a Warner B-movie showing up on
  // Tubi in two regions would outrank Warner itself.
  //
  // ⚠ Not here on purpose: Hoopla and Kanopy (public-library lending — nearly
  // every indie documentary is on both, so it says nothing about the title),
  // and fuboTV / Philo / YouTube TV / StackTV (live-TV bundles, i.e. a shop).
  // Same reason Movistar+ and Claro tv+ are absent from the service table
  // above — MovistarTV showed up in the same 2026-07-30 sample, but it is the
  // aggregator this rule already excludes, not a new brand.
  const MDB_FREE_BRANDS = [
    [/\btubi\b/i, 'Tubi'],
    [/pluto\s*tv/i, 'Pluto TV'],
    [/roku\s*channel/i, 'The Roku Channel'],
    [/\bplex\b/i, 'Plex'],
    [/crackle/i, 'Crackle'],
    [/sbs\s*on\s*demand/i, 'SBS On Demand'],
    [/rakuten\s*tv/i, 'Rakuten TV'],
    [/\bfawesome\b/i, 'Fawesome'],
    [/fandango\s*at\s*home/i, 'Fandango at Home'],
    [/youtube\s*free/i, 'YouTube Free'],
    [/xumo\s*play/i, 'Xumo Play'],
  ];
  // ⚠ OWNERSHIP, and it comes in TWO strengths — conflating them was the bug.
  //
  // An ORIGINAL never leaves home: a Pixar film, a Marvel film, a Netflix or
  // Apple original is on that service in every country that has the service,
  // for good. Ownership there outranks anything watch/providers can say.
  const MDB_STUDIO_HOME = [
    [/^netflix/i, 'Netflix'],
    [/^hbo\b|hbo\s*(?:films|entertainment|original)/i, 'HBO / Max'],
    [/walt\s*disney|pixar|marvel\s*studios|lucasfilm|20th\s*century|searchlight|touchstone|freeform|abc\s*(?:signature|studios)/i, 'Disney+'],
    [/amazon\s*(?:studios|mgm)|mgm\s*(?:studios|television)/i, 'Prime Video'],
    [/apple\s*(?:studios|tv)/i, 'Apple TV+'],
    [/^hulu|\bfx\s*(?:productions|networks?)\b/i, 'Hulu'],
    [/shahid|mbc\s*studios/i, 'Shahid'],
    [/national\s*geo/i, 'National Geographic'],
  ];
  // A LIBRARY title is different: Warner Bros. Discovery owns Max, NBCUniversal
  // owns Peacock, Paramount owns Paramount+ and Lionsgate owns Starz, but those
  // companies also rent their back catalogue to whoever pays — measured,
  // "Reminders of Him" is a Universal film that streams on Prime in several
  // regions. So the studio answers only when the regions have no answer: it is
  // where the title BELONGS when nobody can say where it currently streams.
  //
  // ⚠ Both tables were one list with only "warner bros. television" in it and no
  // Universal at all, which is how "Justice League Warworld" (Warner Bros.
  // Animation), five Scooby-Doo films, "Doc Hollywood" and "The Sea Wolf"
  // (Warner Bros. Pictures), "Cape Fear", "All That Heaven Allows" and "The Life
  // of David Gale" (Universal Pictures) all ended up on the ENGLISH shelf. A
  // studio missing from these tables reads as "the database knows nothing" when
  // the database knew exactly.
  const MDB_STUDIO_LIBRARY = [
    [/\bhbo\b|warner\s*bros|warner\s*animation|warner\s*independent|new\s*line\s*cinema|castle\s*rock|hanna-?\s*barbera|cartoon\s*network|adult\s*swim|turner\s*(?:entertainment|network)|^dc$|^dc\s+(?:entertainment|comics|films|studios)/i, 'HBO / Max'],
    [/universal\s*(?:pictures|television|studios|animation|1440)|focus\s*features|illumination\s|dreamworks\s*animation|working\s*title|^nbc\b|\bsyfy\b|usa\s*network|telemundo|blumhouse/i, 'Peacock'],
    [/paramount|^cbs\b|showtime|nickelodeon|comedy\s*central|^mtv\b/i, 'Paramount+'],
    [/lions\s*gate|lionsgate|summit\s*entertainment|starz\b/i, 'StarzPlay'],
  ];
  function brandOf(name, table) {
    const s = String(name || '').trim();
    if (!s) return '';
    for (const [re, label] of table) if (re.test(s)) return label;
    return '';
  }
  // ⚠ "HBO Max Amazon Channel" is HBO Max SOLD THROUGH Amazon — not Prime Video.
  // TMDB lists a handful of these reseller wrappers per region and matching them
  // literally let the STORE outrank the brand; worse, it invented disagreement
  // between two entries that are the same service ("Paramount Plus" and
  // "Paramount+ Amazon Channel" in one region read as two brands, so the title
  // got no answer at all). Strip the wrapper, then match.
  const MDB_RESELLER = /\s+(?:amazon|apple\s*tv\+?|prime\s*video|roku|verizon|xfinity|fire\s*tv|youtube)\s*(?:premium\s*)?channel$/i;
  // ⚠ "The Roku Channel" IS a brand — Roku's own free service — while "Starz
  // Roku Premium Channel" is Starz sold through Roku. The wrapper pattern
  // matches both, and stripping it off the first leaves the bare word "The",
  // so the brand vanished. If nothing but an article survives, it was never a
  // wrapper.
  function stripReseller(name) {
    const s = String(name || '');
    const out = s.replace(MDB_RESELLER, '');
    return /^(?:the)?$/i.test(out.trim()) ? s : out;
  }
  function serviceBrandOf(name, table) {
    return brandOf(stripReseller(name), table || MDB_SERVICE_BRANDS);
  }
  // Count, per region, which brands from `table` carry this title on a
  // subscription/free tier. A rent/buy entry exists for practically every title
  // on practically every store, so those never vote.
  function regionVotes(regionProviders, table) {
    const votes = new Map();
    const rs = regionProviders && typeof regionProviders === 'object' ? regionProviders : {};
    for (const region of Object.keys(rs)) {
      const r = rs[region] || {};
      const seen = new Set();
      for (const p of [].concat(r.flatrate || [], r.free || [], r.ads || [])) {
        const b = serviceBrandOf(p && p.provider_name, table);
        if (b && !seen.has(b)) { seen.add(b); votes.set(b, (votes.get(b) || 0) + 1); }
      }
    }
    return [...votes.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  }
  // Several regions agreeing is the strongest thing anyone can say about a
  // licensed title. A LONE brand in a lone region has nothing contradicting it
  // and is the best evidence there is — two brands each claiming one region is
  // the licensing accident the rule exists for, and gets no answer.
  function voteWinner(rank) {
    if (rank.length && rank[0][1] >= 2) return rank[0][0];
    return rank.length === 1 ? rank[0][0] : '';
  }
  function studioBrand(studios, table) {
    for (const s of (studios || [])) {
      const b = brandOf(s, table);
      if (b) return b;
    }
    return '';
  }
  // `regionProviders`: TMDB's watch/providers `results` object (region → lists).
  // `studios`: production_companies / networks names.
  function mdbNetwork(regionProviders, studios) {
    // 1. An original is home wherever it is sold.
    const home = studioBrand(studios, MDB_STUDIO_HOME);
    if (home) return home;
    // 2. Where it streams on a SUBSCRIPTION service, counted per region. This
    // beats the studio that made it: a licensed title lives where it is sold.
    //
    // ⚠ "At least two regions" was written to ignore a licensing quirk, but it
    // deleted every brand that only EXISTS in one region. Hulu and Peacock are
    // US-only by design and could never reach two votes: measured, the Hulu
    // shelf held ONE title out of 34,457 visible movies and there was no
    // Peacock shelf at all. voteWinner therefore accepts a lone UNCONTESTED
    // brand — the quirk it guards against is DISAGREEMENT.
    const paid = voteWinner(regionVotes(regionProviders, MDB_SERVICE_BRANDS));
    if (paid) return paid;
    // 3. Nobody agrees, so ask who owns the library it came out of.
    const lib = studioBrand(studios, MDB_STUDIO_LIBRARY);
    if (lib) return lib;
    // 4. ⚠ LAST: the free, ad-supported tier — and it must be last. These
    // services license broadly and cheaply, so a Warner B-movie turning up on
    // Tubi in two regions would otherwise outrank Warner itself. But once the
    // studio has had its say and had none, "it streams free on Tubi and Roku"
    // is a real answer and a far better one than dumping the title on the
    // ENGLISH shelf, which is where 3,995 of 4,008 movies were sitting with the
    // database explicitly saying "no network" for them.
    return voteWinner(regionVotes(regionProviders, MDB_FREE_BRANDS));
  }

  // ── The LANGUAGE half of "a shelf is a network or a language" ─────────────
  // TMDB's `original_language` (ISO 639-1) is the database's answer to "what is
  // this title", and it is the missing column that made the shelves look
  // arbitrary: with no origin of its own, every title the network rule could
  // not place fell back to the provider's folder name — so an English film in
  // an Arabic-dubbed folder shelved as Arabic, and thousands of titles parked
  // on "English" simply because their folder said "ENGLISH| 4k [AR.Sub]".
  //
  // Grouped deliberately where the shelf is browsed as one thing: the Indian
  // regional languages, the Nordics, Thai/Vietnamese. Everything else keeps its
  // own name.
  const MDB_LANG_LABEL = {
    en: 'English', ar: 'Arabic', tr: 'Turkish', ko: 'Korean', ja: 'Japanese',
    zh: 'Chinese', cn: 'Chinese', es: 'Spanish', fr: 'French', it: 'Italian',
    de: 'German', ru: 'Russian', nl: 'Dutch', pt: 'Portuguese', fa: 'Persian',
    ku: 'Kurdish', he: 'Hebrew', el: 'Greek', pl: 'Polish', uk: 'Ukrainian',
    hi: 'Indian', ta: 'Indian', te: 'Indian', ml: 'Indian', kn: 'Indian',
    mr: 'Indian', pa: 'Indian', gu: 'Indian',
    bn: 'Bangladeshi', ur: 'Pakistani',
    th: 'Thai & Vietnamese', vi: 'Thai & Vietnamese',
    tl: 'Filipino', id: 'Indonesian', ms: 'Malay',
    da: 'Nordic', sv: 'Nordic', no: 'Nordic', nb: 'Nordic', nn: 'Nordic',
    fi: 'Nordic', is: 'Nordic',
  };
  function mdbOriginLang(code) {
    const c = String(code || '').trim().toLowerCase();
    // `xx` is TMDB's "no language" (silent film, wordless short).
    if (!c || c === 'xx') return '';
    const known = MDB_LANG_LABEL[c];
    if (known) return known;
    // ⚠ Anything the table does not name still gets a real language shelf
    // rather than dropping to "Other". This is the whole point: a playlist
    // added next year in a language nobody here anticipated names its own shelf
    // with no table to edit, because the runtime already knows every ISO code.
    try {
      const n = new Intl.DisplayNames(['en'], { type: 'language' }).of(c);
      // `.of()` echoes the code back when it recognises nothing.
      if (n && n.toLowerCase() !== c) return n.replace(/\s*\(.*\)\s*$/, '').trim();
    } catch (e) {}
    return '';
  }

  // The ORIGIN COUNTRY a title was made in, as the viewer filters by it
  // (2026-12-04: "original country like Arabic, Turkish, American — not the
  // language — and Arabic is one entry, not each Arab country"). `code` is
  // TMDB's ISO 3166-1 country (origin_country / production_countries); when the
  // database has not answered yet, a language that names exactly one origin
  // (ar, tr, ko…) stands in. An ambiguous language (en, es, fr…) says nothing.
  const ARAB_COUNTRIES = new Set(['AE', 'SA', 'EG', 'JO', 'LB', 'SY', 'IQ', 'KW', 'QA', 'BH', 'OM', 'YE', 'PS',
    'MA', 'DZ', 'TN', 'LY', 'SD', 'MR', 'SO', 'DJ', 'KM']);
  const COUNTRY_ADJ = { US: 'American', GB: 'British', TR: 'Turkish', IN: 'Indian', KR: 'Korean', JP: 'Japanese',
    CN: 'Chinese', HK: 'Chinese', TW: 'Chinese', FR: 'French', ES: 'Spanish', DE: 'German', IT: 'Italian',
    CA: 'Canadian', AU: 'Australian', MX: 'Mexican', BR: 'Brazilian', IR: 'Iranian', RU: 'Russian',
    PK: 'Pakistani', TH: 'Thai', PH: 'Filipino', ID: 'Indonesian', AR: 'Argentine', CO: 'Colombian',
    SE: 'Swedish', NO: 'Norwegian', DK: 'Danish', NL: 'Dutch', BE: 'Belgian', IE: 'Irish', NZ: 'New Zealand',
    PL: 'Polish', GR: 'Greek', IL: 'Israeli', ZA: 'South African', NG: 'Nigerian' };
  const LANG_ONE_ORIGIN = { ar: 'Arabic', tr: 'Turkish', ko: 'Korean', ja: 'Japanese', hi: 'Indian', ta: 'Indian',
    te: 'Indian', ml: 'Indian', kn: 'Indian', mr: 'Indian', bn: 'Indian', pa: 'Indian', fa: 'Iranian',
    th: 'Thai', zh: 'Chinese', cn: 'Chinese', ru: 'Russian', pl: 'Polish', el: 'Greek', he: 'Israeli' };
  function mdbOriginCountry(code, lang) {
    const c = String(code || '').trim().toUpperCase();
    if (c) {
      if (ARAB_COUNTRIES.has(c)) return 'Arabic';
      if (COUNTRY_ADJ[c]) return COUNTRY_ADJ[c];
      try {
        const n = new Intl.DisplayNames(['en'], { type: 'region' }).of(c);
        if (n && n.toUpperCase() !== c) return n;
      } catch (e) {}
    }
    return LANG_ONE_ORIGIN[String(lang || '').trim().toLowerCase()] || '';
  }
  // True when the language alone already settles the origin, so the database
  // need not be asked for the country (saves a request per Arabic/Turkish row).
  function originLangDecisive(lang) { return !!LANG_ONE_ORIGIN[String(lang || '').trim().toLowerCase()]; }

  // Streaming brands the user actually asked to filter by. Netshort precedes
  // Netflix so the more specific brand wins.
  /** @type {[RegExp, string][]} */
  const VOD_NETWORKS = [
    [/net\s*short|نيت\s*شورت/i, 'Netshort'],
    [/netflix|نتفليكس|نيت\s*فليكس/i, 'Netflix'],
    [/\bhbo\b|hbo\s*max|\bmax\s*original/i, 'HBO / Max'],
    [/disney|ديزني/i, 'Disney+'],
    [/amazon|prime\s*video|أمازون|امازون/i, 'Prime Video'],
    [/\bapple\b|أبل/i, 'Apple TV+'],
    [/\bhulu\b/i, 'Hulu'],
    [/shahid|شاهد/i, 'Shahid'],
    [/\bosn\b/i, 'OSN'],
    [/starz\s*play|starzplay|ستارز/i, 'StarzPlay'],
    [/\bviu\b/i, 'Viu'],
    [/watch\s*it|watchit/i, 'WatchIt'],
    [/paramount|بارامونت/i, 'Paramount+'],
    [/peacock/i, 'Peacock'],
    [/rotana|روتانا/i, 'Rotana'],
    [/\bmbc\b/i, 'MBC'],
    [/discovery|ديسكفري/i, 'Discovery'],
    [/national\s*geo|ناشيونال/i, 'National Geographic'],
  ];
  // Origin language/region. Specific dialects precede generic Arabic so
  // "AR EG Classic" files as Egyptian rather than being flattened.
  /** @type {[RegExp, string][]} */
  const VOD_REGIONS = [
    [/anime|أنمي|انمي/i, 'Anime'],
    [/turk|تركي|تركية/i, 'Turkish'],
    // Regional-language Indian cinema ships on its own shelves.
    [/\bindia\b|\bindian\b|hindi|bollywood|tamil|telugu|malayalam|punjabi|marathi|kannada|هندي|هندية/i, 'Indian'],
    [/bangla\w*|بنجلاديشية/i, 'Bangladeshi'],
    [/pakistan\w*|باكستاني/i, 'Pakistani'],
    [/korean?|كوري/i, 'Korean'],
    [/japan\w*|ياباني/i, 'Japanese'],
    [/chin(?:a|ese)|صيني/i, 'Chinese'],
    [/thai\b|فيتنامي|vietnam\w*/i, 'Thai & Vietnamese'],
    [/filipin\w*|philippin\w*|tagalog/i, 'Filipino'],
    // "Asia" (not just "Asian") is how several of these shelves are spelled.
    [/asia\w*|آسيوي\S*|أسيوي\S*|اسيوي\S*/i, 'Asian'],
    // ⚠ A COUNTRY IS NOT A LANGUAGE. Egyptian/Syrian/Jordanian/Lebanese/Gulf
    // were five shelves of the same language, sitting next to "Arabic" as if
    // they were something else — the user's words: "why we have Lebanon,
    // jordan etc? these were either Arabic so they need to be kept with
    // arabic". They are also exactly what the database answers `ar` for, so
    // splitting them here made the provider's folder name disagree with the
    // origin language for no gain. One language, one shelf; the Genre and Year
    // filters are how a big shelf is narrowed.
    [/\beg\b|egypt\w*|مصري|مصرية|syria\w*|سوري|سورية|jordan\w*|jordon\w*|الأردن|الاردن|leban\w*|لبناني|لبنانية|khaleeji|\bgulf\b|خليجي|kuwait\w*|كويتية|saudi|سعودية|\buae\b|اماراتية|إماراتية|bahrain\w*|بحرينية|qatar\w*|قطرية|\boman\b|عمانية|iraq\w*|عراقية|palestin\w*|فلسطينية|tunisia\w*|تونسية|libya\w*|ليبيا|morocc\w*|مغربية|algeria\w*|جزائرية|sudan\w*|سودانية|yemen\w*|يمنية|ramadan|رمضان|\bar\b|arabic|عربي\S*|عربية/i, 'Arabic'],
    [/french|fran\S*ais|\bfr\b|فرنسي/i, 'French'],
    [/spanish|espa\S*ol|اسباني|إسباني/i, 'Spanish'],
    [/ital(?:y|ian)|إيطالي|ايطالي/i, 'Italian'],
    // Provider shelves carry real typos ("garman", "Rusian") — match them.
    [/g[ae]rman|ألماني|الماني/i, 'German'],
    [/rus+ian|روسي/i, 'Russian'],
    [/dutch|netherland\w*/i, 'Dutch'],
    [/danish|denmark|swedish|norwegian|nordic/i, 'Nordic'],
    [/persian|iranian|فارسي|ايراني/i, 'Persian'],
    [/kurd\w*|كردي/i, 'Kurdish'],
    [/african|africa\b|أفريقي/i, 'African'],
    [/european|اوربية|أوروبي/i, 'European'],
    [/\blatin\w*/i, 'Latin'],
    // English last: a shelf like "ENGLISH| Action | EN" carries other tokens
    // too, and أجنبي/غربية ("foreign"/"western") is how these providers say
    // English-language content.
    [/english|\ben\b|أجنبي\S*|اجنبي\S*|أجنبية|اجنبية|غربي\S*/i, 'English'],
  ];
  // ⚠ NOT A SHELF SOURCE. A library shelf is a NETWORK or a LANGUAGE, and genre
  // is a FILTER in the toolbar next to Year and Age — shelving by it put
  // "Horror" (146 titles) and "Sci خيال علمي" (30) beside Netflix and Arabic as
  // if they were the same kind of thing, and did the dropdown's job twice.
  // These patterns survive only to recognise a folder name as *packaging* so
  // nothing downstream mistakes it for an origin; classifyVodGroup does not
  // return them. See VOD_SHELF_KINDS.
  /** @type {[RegExp, string][]} */
  const VOD_GENRE_WORDS = [
    [/kids|أطفال|اطفال|cartoon|كرتون/i, 'Kids & Family'],
    [/document\w*|وثائقي\S*|وثائقية|animal\s*planet/i, 'Documentaries'],
    [/sport\w*|رياض\S*|match\w*|مباريات|highlight\w*|ملخصات|wwe|wrestl\w*|مصارعة|fifa|world\s*cup|كأس\s*العالم/i, 'Sport'],
    [/concert\w*|حفلات|\bmusic\b|موسيقى|أغاني|اغاني/i, 'Music'],
    [/islamic|إسلامي\S*|اسلامي\S*|quran|قرآن|دينية/i, 'Religious'],
    [/oscar\w*|أوسكار|الاوسكار|award\w*|جوائز/i, 'Award Winners'],
    [/top\s*imdb|أفضل\s*مسلسلات|top\s*rated/i, 'Top Rated'],
    [/education\w*|تعليمية|دروس/i, 'Educational'],
    [/action|اكشن|أكشن/i, 'Action'],
    [/comedy|كوميدي/i, 'Comedy'],
    [/horror|رعب/i, 'Horror'],
    [/thriller|اثارة|إثارة/i, 'Thriller'],
    [/romance|رومانسي/i, 'Romance'],
    [/drama|دراما/i, 'Drama'],
    [/classic\w*|كلاسيك\S*/i, 'Classics'],
    [/animation/i, 'Animation'],
    [/tv\s*show\w*|برامج/i, 'TV Shows'],
  ];
  const VOD_KIND_RANK = { network: 0, region: 1, other: 3 };
  // ⚠⚠ THE SHELF AXIS, in one place. A library shelf is a NETWORK or a
  // LANGUAGE. Not a genre (that is a toolbar filter), not a country (Lebanon
  // and Jordan are Arabic), and not the provider's own folder name (star
  // vehicles, "مسلسلات رمضان", "Variety Vip") — those were 15 of the 52 series
  // shelves and they are what made the library look unmapped. Anything with no
  // network and no language lands on one honest "Other" shelf instead.
  const VOD_SHELF_KINDS = new Set(['network', 'region']);
  function isVodShelfKind(kind) { return VOD_SHELF_KINDS.has(kind); }

  // A provider shelf name → one canonical category. Brand wins over origin,
  // because that is the order the user browses in. This is the FALLBACK path:
  // the database (mdbNetwork / mdbOriginLang) answers first and the folder name
  // is consulted only for what the database has not answered yet.
  //
  // `skipNetwork` treats one network label as a non-match — the caller uses
  // this when other evidence (a real certificate) contradicts the provider's
  // own folder for THIS title, so it falls through to whatever origin shelf it
  // would otherwise earn instead of disappearing or staying under a brand it
  // plainly isn't.
  function classifyVodGroup(group, skipNetwork) {
    const raw = String(group || '');
    if (!raw.trim()) return { label: 'Uncategorised', kind: 'other' };
    for (const [re, label] of VOD_NETWORKS) {
      if (label === skipNetwork) continue;
      if (re.test(raw)) return { label, kind: 'network' };
    }
    const bare = stripVodMarkers(raw);
    for (const [re, label] of VOD_REGIONS) if (re.test(bare)) return { label, kind: 'region' };
    // ⚠ No genre tier. "Horror" and "Sci خيال علمي" were shelves here; a folder
    // that only names a genre says NOTHING about where the title belongs, so it
    // must fall through to the database's language and then to Other.
    return { label: 'Uncategorised', kind: 'other' };
  }
  // True when a folder name is packaging (a genre word) rather than an origin —
  // used only to keep VOD_GENRE_WORDS honest, never to name a shelf.
  function isVodGenreGroup(group) {
    const bare = stripVodMarkers(String(group || ''));
    return VOD_GENRE_WORDS.some(([re]) => re.test(bare));
  }

  // A shelf that matches no rule keeps its OWN name rather than being dumped
  // into one "Uncategorised" heap — the real catalogue's unmatched shelves are
  // mostly star vehicles ("Leonardo Dicaprio [ AR.Sub]", "The Rock"), which are
  // a perfectly good way to browse. Only the packaging noise is removed.
  function prettyGroupLabel(group) {
    let s = stripVodMarkers(String(group || ''));
    s = s.replace(/[[\]()|.]+/g, ' ').replace(/\s{2,}/g, ' ').trim().replace(/^[-–:]+|[-–:]+$/g, '').trim();
    return s || 'Other';
  }

  // Identity for collapsing repeats. Deliberately requires a YEAR: measured on
  // the real catalogue, title-only matching would have merged 23 different
  // James Bond films, 22 Cinderellas and 19 Lion Kings into one card each.
  // With the year it is the honest case — "avatar|2009" really was 12 copies
  // of one film. A title with no year anywhere returns '' and is never merged,
  // because a duplicate left showing is a far smaller harm than two different
  // films silently collapsed into one.
  //
  // ⚠ `dbYear` is what makes that rule actually WORK on a real catalogue. The
  // year was only ever read out of the FILENAME, and the provider stamps one on
  // films but almost never on series: measured, **28,088 of 28,519 visible
  // series copies carry no year**, so the merge was doing nothing at all for
  // them and the shelves were the pile of repeats the user reported ("these
  // mostly are duplicate videos by provider just kept repeating them"). The
  // movie database knows the year — that is the user's standing rule for year,
  // age and genre already — so a filename with none uses the database's answer
  // and merges on that.
  //
  // This does NOT reopen the Bond scar: a filename that HAS a year keeps it, so
  // the 23 Bond films stay 23 cards. Only year-less names consult the database,
  // and every year-less copy of one title asks the same question and gets the
  // same answer — so they collapse into each other, and they join a
  // year-bearing card only when the database's year for the bare title AGREES
  // with that card's year, which is the case where they are the same film.
  function libraryTitleKey(name, dbYear) {
    let { year } = cleanTitle(name);
    // Within one year of the filename's stamp the database is naming the SAME
    // film through a different release date (festival vs wide — measured on
    // this catalogue: 3,329 records agree exactly, 166 are off by one), so the
    // database's year is the identity and skewed provider stamps merge instead
    // of shipping "Belko 2016" and "Belko 2017" as two cards. More than one
    // off is a DIFFERENT film (the Bond/Cinderella scar): the filename keeps
    // its claim and remakes stay separate cards.
    if (dbYear > 1900 && (!year || Math.abs(dbYear - year) <= 1)) year = dbYear;
    if (!year) return '';
    const t = normalizeDiscoveryTitle(name);
    return t ? t + '|' + year : '';
  }

  // Ranks the copies of one title so the best-quality source plays by default.
  function qualityRank(name) {
    const s = String(name || '');
    if (/\b(?:4k|uhd|2160p?)\b/i.test(s)) return 400;
    if (/\b(?:fhd|1080p?)\b/i.test(s)) return 300;
    if (/\b(?:hd|720p?)\b/i.test(s)) return 200;
    if (/\b(?:sd|480p?|360p?|cam\w*|ts)\b/i.test(s)) return 100;
    return 150; // unlabelled: assume ordinary, below an explicit HD claim
  }

  // The metadata index (app.js metaIdx) keys on title + the YEAR IN THE
  // PROVIDER'S OWN FILENAME, so two folders of the same real film that don't
  // agree with each other on that year (one says "122", another "122 2019")
  // each get asked and stored separately — measured live, 3,211 of 34,620
  // resolved titles this way. Given every row already sharing one cleaned
  // title (any year, any filename), decide which are redundant copies of
  // another row in the list and may be dropped.
  //
  // Two rows are the same answer only when they already independently agree:
  // both are misses (nothing to disagree about — a miss carries no
  // film-specific data), or both resolved to the EXACT same real year, i.e.
  // TMDB's own answer, never the provider's filename guess. Rows that
  // resolved to DIFFERENT years are never touched — they are different real
  // films sharing a title (a live catalogue has four separate "A Christmas
  // Carol" adaptations: 1938/1951/1984/2018), the same identity risk
  // `libraryTitleKey` above already guards against for library cards.
  //
  // Within an agreeing group the newest rule version wins ties: an older row
  // can disagree on a column (say the network) purely because it predates a
  // rule refinement (see MIDX_NET_RULE in app.js), not because the film is
  // actually different — measured, "A Christmas Wish" (2011) carried Prime
  // Video under an nv:4 row and Plex under a fresher nv:7 row for the exact
  // same film. The most recently-touched row wins any remaining tie.
  // The newest rule version wins a tie, then the most recently-touched row —
  // an older row can disagree with a fresher one on a column (say the
  // network) purely because it predates a rule refinement (see MIDX_NET_RULE
  // in app.js), not because the film is actually different.
  function _metaIdxFreshest(list) {
    return list.reduce((a, b) => {
      if ((b.nv || 0) !== (a.nv || 0)) return (b.nv || 0) > (a.nv || 0) ? b : a;
      return (b.t || 0) > (a.t || 0) ? b : a;
    });
  }
  function metaIdxMergePlan(rows) {
    const groups = new Map(); // 'y'+year, or 'miss' -> rows[]
    for (const r of (rows || [])) {
      if (!r || !r.key) continue;
      const gk = r.year ? 'y' + r.year : 'miss';
      if (!groups.has(gk)) groups.set(gk, []);
      groups.get(gk).push(r);
    }
    const drop = [];
    groups.forEach(list => {
      if (list.length < 2) return;
      const best = _metaIdxFreshest(list);
      for (const r of list) if (r !== best) drop.push(r.key);
    });
    return drop;
  }

  // The forward-looking half of the same fix: before a copy with no row of
  // its own asks TMDB, is there already a TRUSTWORTHY answer for the same
  // title under a nearby filename year? `targetYear` is this copy's OWN
  // filename year (0 when it has none — a year-less copy has no anchor to
  // judge "close enough" against, so it is never guessed for); `candidates`
  // is every OTHER row already stored for the exact same cleaned title, any
  // year, any filename.
  //
  // A candidate is trustworthy only when it actually resolved to a real year
  // — a MISS says nothing about whether a DIFFERENT year's film exists, so
  // adopting one could permanently hide a real film a genuine search would
  // have found — and only when exactly one nearby year (this one, or ±1)
  // answers. Two disagreeing candidates in range means two real, different
  // films share this title (the Christmas Carol/Dracula shape above), and
  // guessing between them is the exact wrong-answer risk this must avoid.
  // Read-only by design: the caller serves the result, it never writes it
  // back under the new key, so adopting a sibling never grows the table —
  // only skips an avoidable TMDB request and its row.
  function pickMetaIdxSibling(targetYear, candidates) {
    if (!targetYear || !Array.isArray(candidates) || !candidates.length) return null;
    const found = candidates.filter(c => c && c.year);
    const exact = found.filter(c => c.year === targetYear);
    if (exact.length) return _metaIdxFreshest(exact);
    const near = found.filter(c => Math.abs(c.year - targetYear) === 1);
    const nearYears = new Set(near.map(c => c.year));
    if (nearYears.size === 1) return _metaIdxFreshest(near);
    return null;
  }

  /** @param {any} value */
  function videoCodec(value) {
    const v = String(value || '').toLowerCase();
    if (/(^|[\s,/])(av1|av01)([.\s,]|$)/.test(v)) return 'av1';
    if (/(^|[\s,/])(hevc|h265|h\.265|hvc1|hev1)([.\s,]|$)/.test(v)) return 'hevc';
    if (/(^|[\s,/])(h264|h\.264|avc|avc1|avc3)([.\s,]|$)/.test(v)) return 'h264';
    return '';
  }

  // Preserve provider evidence; never infer a codec from a name or extension.
  /** @param {any} row */
  function playbackMetadata(row) {
    const video = row && (row.video || row.stream_info && row.stream_info.video || row.info && row.info.video) || {};
    const codec = row && (row.videoCodec || row.video_codec || row.codec || row.codecs) || video.codec_name || video.codec || '';
    const protocol = row && (row.protocol || row.mimeType || row.mime_type || row.contentType || row.type) || '';
    return { ...(codec ? { videoCodec: String(codec) } : {}), ...(protocol ? { protocol: String(protocol) } : {}) };
  }

  /** @param {any} metadata @param {string} [url] */
  function playbackProtocol(metadata, url) {
    const p = String(metadata && (metadata.protocol || metadata.mimeType || metadata.type) || '').toLowerCase();
    if (/dash|application\/dash\+xml/.test(p)) return 'dash';
    if (/hls|mpegurl/.test(p)) return 'hls';
    if (/mpegts|video\/mp2t/.test(p)) return 'mpegts';
    if (/\.mpd(?:[?#]|$)/i.test(url || '')) return 'dash';
    if (/\.m3u8(?:[?#]|$)/i.test(url || '')) return 'hls';
    return 'direct';
  }

  /** @param {any} source @param {any} capabilities */
  function codecPreference(source, capabilities) {
    const raw = source && (source.videoCodec || source.codecs) || '';
    const codec = videoCodec(raw);
    if (!codec || !capabilities || capabilities[codec] !== true) return 0;
    // Exact RFC codec strings carry profile/bit-depth; the browser must accept
    // those too, rather than extrapolating from a baseline capability check.
    if (!capabilities.native && /[.]/.test(raw) && typeof MediaSource !== 'undefined') {
      try { if (!MediaSource.isTypeSupported('video/mp4; codecs="' + raw + '"')) return 0; } catch (_) { return 0; }
    }
    return codec === 'av1' ? 30 : codec === 'hevc' ? 20 : 10;
  }

  /** @param {string} text */
  function hlsCodecVariants(text) {
    if (!String(text).trimStart().startsWith('#EXTM3U')) return [];
    const variants = [];
    for (const line of String(text).split(/\r?\n/)) {
      if (!line.startsWith('#EXT-X-STREAM-INF:')) continue;
      const codecs = (line.match(/(?:^|[:,])CODECS="([^"]+)"/) || [])[1] || '';
      const bandwidth = Number((line.match(/(?:^|[:,])BANDWIDTH=(\d+)/) || [])[1]) || 0;
      const codec = videoCodec(codecs);
      if (codec && bandwidth) variants.push({ videoCodec: codec, bandwidth });
    }
    return variants;
  }

  return { hlsCodecVariants, videoCodec, playbackMetadata, playbackProtocol, codecPreference, esc, jsq, cleanLogo, timeAgo, resolvePlaylistSelection, shouldRefreshPlaylist, parseM3U, normalizeEpgKey, epgFallbackNames, equivalentLiveChannels, cleanTitle, arabicFoldTitle, normalizeDiscoveryTitle, pickHeroCatalog, isAdultName, classifyVodGroup, stripVodMarkers, prettyGroupLabel, libraryTitleKey, qualityRank, VOD_KIND_RANK, VOD_SHELF_KINDS, isVodShelfKind, isVodGenreGroup, mdbNetwork, mdbOriginLang, mdbOriginCountry, originLangDecisive, metaIdxMergePlan, pickMetaIdxSibling };
});
