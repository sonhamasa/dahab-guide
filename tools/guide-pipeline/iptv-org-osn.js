'use strict';

const crypto = require('crypto');

const HOUR = 3600000;
const OSN_KEY = Buffer.from('65a04b9b5591f27c837fac433274b494403e0eec5b43698060c28e1162d4460f', 'hex');
const OSN_IV = Buffer.from('b7cc0a48d6d023bc1a2a670953ec5622', 'hex');
const MENA_AREAS = new Set([
  'r/ARAB', 'r/MAGHREB', 'r/MENA', 'r/MIDEAST',
  'c/AE', 'c/SA', 'c/EG', 'c/LB', 'c/QA', 'c/KW', 'c/BH', 'c/OM',
  'c/JO', 'c/IQ', 'c/YE', 'c/SY', 'c/PS', 'c/MA', 'c/DZ', 'c/TN', 'c/LY',
]);
const PLACEHOLDER = /^(?:tv guide is not available|programme guide is not available|no programme data)$/i;

function encrypt(value) {
  const cipher = crypto.createCipheriv('aes-256-cbc', OSN_KEY, OSN_IV);
  return cipher.update(JSON.stringify(value), 'utf8', 'base64') + cipher.final('base64');
}

function decrypt(value) {
  const decipher = crypto.createDecipheriv('aes-256-cbc', OSN_KEY, OSN_IV);
  return decipher.update(String(value || ''), 'base64', 'utf8') + decipher.final('utf8');
}

function localParts(epochMs, timeZone) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(new Date(epochMs));
  const get = type => parts.find(part => part.type === type)?.value || '';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

function addLocalDays(date, days) {
  const [year, month, day] = String(date).split('-').map(Number);
  const next = new Date(Date.UTC(year, month - 1, day + days));
  return `${next.getUTCFullYear()}-${String(next.getUTCMonth() + 1).padStart(2, '0')}-${String(next.getUTCDate()).padStart(2, '0')}`;
}

function localDateTimeToEpoch(value, timeZone) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  const text = String(value || '').trim();
  if (!text) return 0;
  if (/^\d{12,13}$/.test(text)) return +text;
  if (/(?:Z|[+-]\d{2}:?\d{2})$/i.test(text)) {
    const parsed = Date.parse(text);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  const match = text.match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?/);
  if (!match) return 0;
  const wanted = [match[1], match[2], match[3], match[4], match[5], match[6] || '00'];
  const wantedAsUtc = Date.UTC(+wanted[0], +wanted[1] - 1, +wanted[2], +wanted[3], +wanted[4], +wanted[5]);
  let guess = wantedAsUtc;
  for (let i = 0; i < 4; i++) {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
    }).formatToParts(new Date(guess));
    const get = type => +(parts.find(part => part.type === type)?.value || 0);
    const representedAsUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second'));
    const correction = wantedAsUtc - representedAsUtc;
    guess += correction;
    if (!correction) break;
  }
  const fraction = match[7] ? Number(`0.${match[7]}`) * 1000 : 0;
  return guess + fraction;
}

function scheduleDateRange(timeZone, nowMs, windowHours) {
  const from = localParts(nowMs - 6 * HOUR, timeZone);
  const to = localParts(nowMs + (+windowHours || 72) * HOUR, timeZone);
  const dates = [];
  for (let date = from; date <= to; date = addLocalDays(date, 1)) dates.push(date);
  return dates;
}

function hasCurrentAndNext(programs, nowMs) {
  const valid = (programs || []).filter(p => p && +p.e > +p.s && p.t).sort((a, b) => +a.s - +b.s);
  const current = valid.some(p => +p.s <= nowMs && +p.e > nowMs);
  const next = valid.some(p => +p.s > nowMs && +p.s < nowMs + 12 * HOUR);
  return current && next;
}

function existingByCanonical(shard, registry) {
  const map = new Map();
  (shard && shard.channels || []).forEach(ch => {
    const id = registry.resolve(ch.id, ch.names || []) || ch.id;
    const key = String(id || '').toLowerCase();
    if (!key) return;
    const row = map.get(key) || [];
    row.push(...(ch.programs || []));
    map.set(key, row);
  });
  return map;
}

function selectCandidates(guides, feeds, channels, existingShard, registry, nowMs) {
  const feedById = new Map((feeds || []).map(feed => [`${feed.channel}@${feed.id}`, feed]));
  const channelById = new Map((channels || []).map(channel => [String(channel.id || '').toLowerCase(), channel]));
  const existing = existingByCanonical(existingShard, registry);
  const guideRows = (guides || []).filter(row => row && row.site === 'osn.com' && row.channel && row.feed && row.site_id && ['ar', 'en'].includes(String(row.lang || '').toLowerCase()));
  const byChannel = new Map();
  guideRows.forEach(row => {
    const feed = feedById.get(`${row.channel}@${row.feed}`);
    if (!feed || !Array.isArray(feed.timezones) || !feed.timezones.length) return;
    const areas = Array.isArray(feed.broadcast_area) ? feed.broadcast_area : [];
    if (!areas.some(area => MENA_AREAS.has(area))) return;
    const key = String(row.channel).toLowerCase();
    const entry = byChannel.get(key) || { channelId: row.channel, channel: channelById.get(key), feeds: new Map() };
    const feedEntry = entry.feeds.get(row.feed) || { feed, guides: [] };
    feedEntry.guides.push(row);
    entry.feeds.set(row.feed, feedEntry);
    byChannel.set(key, entry);
  });

  const selected = [];
  const skippedAdequate = [];
  for (const entry of byChannel.values()) {
    if (!entry.channel) continue;
    const feedsForChannel = [...entry.feeds.values()];
    const mainFeeds = feedsForChannel.filter(x => x.feed.is_main === true);
    const chosenFeed = (mainFeeds.length ? mainFeeds : feedsForChannel).sort((a, b) => String(a.feed.id).localeCompare(String(b.feed.id)))[0];
    if (!chosenFeed) continue;
    const guide = chosenFeed.guides.find(row => String(row.lang).toLowerCase() === 'ar')
      || chosenFeed.guides.find(row => String(row.lang).toLowerCase() === 'en');
    const timeZone = chosenFeed.feed.timezones[0];
    if (!guide || !timeZone) continue;
    const programs = existing.get(entry.channelId.toLowerCase()) || [];
    if (hasCurrentAndNext(programs, nowMs)) {
      skippedAdequate.push(entry.channelId);
      continue;
    }
    selected.push({
      channelId: entry.channelId,
      name: entry.channel.name || guide.site_name || entry.channelId,
      siteName: guide.site_name || entry.channel.name || entry.channelId,
      feedId: chosenFeed.feed.id,
      feedAreas: chosenFeed.feed.broadcast_area || [],
      siteId: String(guide.site_id),
      language: String(guide.lang || 'ar').toLowerCase(),
      timeZone,
    });
  }
  return { selected, skippedAdequate };
}

function unpackResponse(value) {
  let data = value;
  if (typeof data === 'string' || Buffer.isBuffer(data)) data = JSON.parse(String(data));
  if (data && data.encrypted) data = JSON.parse(decrypt(data.encrypted));
  return data || {};
}

function localized(program, lang, field) {
  const tree = program && program[field];
  if (typeof tree === 'string') return tree;
  if (!tree || typeof tree !== 'object') return '';
  return String(tree[lang] || tree.ar || tree.en || Object.values(tree)[0] || '');
}

function localizedVariants(program, field) {
  const tree = program && program[field];
  if (!tree || typeof tree !== 'object' || Array.isArray(tree)) return {};
  const out = {};
  Object.keys(tree).forEach(code => {
    const lang = String(code || '').trim().replace(/_/g, '-').toLowerCase();
    const value = String(tree[code] || '').trim();
    if (lang && value) out[lang] = value;
  });
  return out;
}

function parseListings(entry, candidate, nowMs, windowHours) {
  const lower = nowMs - 6 * HOUR;
  const upper = nowMs + (+windowHours || 72) * HOUR;
  return (Array.isArray(entry && entry.listings) ? entry.listings : []).map(item => {
    const rawProgram = item && item.program || {};
    const start = localDateTimeToEpoch(item && item.startTime, candidate.timeZone);
    const end = localDateTimeToEpoch(item && item.endTime, candidate.timeZone);
    const title = localized(rawProgram, candidate.language, 'titleLocalized').trim();
    const description = localized(rawProgram, candidate.language, 'descriptionLocalized').replace(/\s+/g, ' ').trim().slice(0, 600);
    if (!start || !end || end <= start || end < lower || start > upper || !title || PLACEHOLDER.test(title)) return null;
    const result = { s: start, e: end, t: title };
    const titles = localizedVariants(rawProgram, 'titleLocalized');
    if (Object.keys(titles).length) result.titles = titles;
    if (description) result.d = description;
    const subtitle = localized(rawProgram, candidate.language, 'seriesTitleLocalized').trim();
    if (subtitle) result.w = subtitle;
    return result;
  }).filter(Boolean).sort((a, b) => a.s - b.s);
}

async function requestBatch(ids, start, end, batchNumber, fetchImpl) {
  const base = `https://www.osn.com/apidata/tv-schedule-timeline?t=batch${batchNumber}-time${start}-${end}-boxAndroid`;
  const response = await fetchImpl(base, {
    signal: AbortSignal.timeout(30000),
    headers: {
      'User-Agent': 'Dahab-Guide-Pipeline/1.0',
      Accept: 'application/json',
      'X-Encrypted-Data': encrypt({ channelGuid: ids.join('|'), startTime: start, endTime: end }),
    },
  });
  if (!response.ok) throw new Error(`OSN HTTP ${response.status}`);
  return unpackResponse(await response.text());
}

async function grabOsn(guides, feeds, channels, existingShard, registry, options) {
  options = options || {};
  const nowMs = Number.isFinite(+options.nowMs) ? +options.nowMs : Date.now();
  const windowHours = Number.isFinite(+options.windowHours) ? +options.windowHours : 72;
  const fetchImpl = options.fetch || globalThis.fetch;
  if (typeof fetchImpl !== 'function') throw new Error('fetch is unavailable');
  const { selected, skippedAdequate } = selectCandidates(guides, feeds, channels, existingShard, registry, nowMs);
  const parsed = { chans: {}, names: {}, icons: {} };
  if (!selected.length) return { parsed, stats: { eligible: 0, skippedAdequate: skippedAdequate.length, requested: 0, channels: 0, programs: 0 } };

  const byZone = new Map();
  selected.forEach(candidate => {
    const list = byZone.get(candidate.timeZone) || [];
    list.push(candidate);
    byZone.set(candidate.timeZone, list);
  });
  let requested = 0;
  const requestFailures = [];
  for (const [timeZone, candidates] of byZone) {
    const siteIds = [...new Set(candidates.map(candidate => candidate.siteId))];
    const dateRange = scheduleDateRange(timeZone, nowMs, windowHours);
    for (const date of dateRange) {
      const start = localDateTimeToEpoch(`${date}T00:00:00`, timeZone);
      const end = localDateTimeToEpoch(`${addLocalDays(date, 1)}T00:00:00`, timeZone);
      for (let offset = 0; offset < siteIds.length; offset += 5) {
        const ids = siteIds.slice(offset, offset + 5);
        requested++;
        let data;
        try {
          data = await requestBatch(ids, start, end, Math.floor(offset / 5) + 1, fetchImpl);
        } catch (error) {
          requestFailures.push({ timeZone, date, reason: String(error && error.message || error).slice(0, 180) });
          continue;
        }
        const entries = Array.isArray(data.entries) ? data.entries : [];
        const bySiteId = new Map(entries.map(entry => [String(entry.guid), entry]));
        for (const candidate of candidates) {
          if (!ids.includes(candidate.siteId)) continue;
          const entry = bySiteId.get(candidate.siteId);
          if (!entry) continue;
          const programmes = parseListings(entry, candidate, nowMs, windowHours);
          if (!programmes.length) continue;
          const id = candidate.channelId;
          parsed.chans[id] = parsed.chans[id] || [];
          parsed.chans[id] = parsed.chans[id].concat(programmes);
          parsed.names[id] = [...new Set([...(parsed.names[id] || []), candidate.name, candidate.siteName].filter(Boolean))];
        }
        await new Promise(resolve => setTimeout(resolve, options.delayMs == null ? 250 : Math.max(0, +options.delayMs)));
      }
    }
  }
  Object.keys(parsed.chans).forEach(id => {
    const byStart = new Map();
    parsed.chans[id].sort((a, b) => a.s - b.s).forEach(program => {
      const old = byStart.get(program.s);
      if (!old || (program.d || '').length > (old.d || '').length) byStart.set(program.s, program);
    });
    parsed.chans[id] = [...byStart.values()].sort((a, b) => a.s - b.s);
    if (!parsed.chans[id].length) delete parsed.chans[id];
  });
  const programs = Object.values(parsed.chans).reduce((sum, rows) => sum + rows.length, 0);
  return {
    parsed,
    stats: {
      eligible: selected.length,
      skippedAdequate: skippedAdequate.length,
      requested,
      requestFailures,
      channels: Object.keys(parsed.chans).length,
      programmes: programs,
      nowNextChannels: Object.values(parsed.chans).filter(rows => hasCurrentAndNext(rows, nowMs)).length,
      timeZones: byZone.size,
    },
  };
}

module.exports = {
  addLocalDays,
  hasCurrentAndNext,
  localDateTimeToEpoch,
  parseListings,
  scheduleDateRange,
  selectCandidates,
  grabOsn,
};
