'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const G = require('../../lib/guide-core');
const P = require('./pipeline-core');

const PLACEHOLDER = /^(?:tv guide is not available|programme guide is not available|no programme data)$/i;

function hasUsableCurrentNext(programs, nowMs) {
  const valid = (programs || []).filter(p => p && +p.e > +p.s && p.t && !PLACEHOLDER.test(String(p.t).trim()));
  return valid.some(p => +p.s <= nowMs && +p.e > nowMs)
    && valid.some(p => +p.s > nowMs && +p.s < nowMs + 12 * 3600000);
}

function parseSiteStatuses(markdown) {
  const sites = new Map();
  String(markdown || '').split(/\r?\n/).forEach(line => {
    const link = line.match(/href="sites\/([^\"]+)"/);
    if (!link) return;
    const cells = Array.from(line.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g), m => m[1]);
    if (cells.length < 3) return;
    const count = Number((cells[1].match(/\d+/) || [])[0] || 0);
    const status = cells[2].replace(/<[^>]*>/g, '').trim();
    sites.set(link[1], { count, status, healthy: status === '🟢' });
  });
  return sites;
}

function selectScrapeMappings(targets, guides, feeds, channels, siteStatuses, registry, nowMs, maxSitesPerChannel) {
  const channelById = new Map((channels || []).map(ch => [String(ch.id || '').toLowerCase(), ch]));
  const feedById = new Map((feeds || []).map(feed => [`${feed.channel}@${feed.id}`, feed]));
  const needed = new Map();
  (targets || []).forEach(target => {
    (target.shard && target.shard.channels || []).forEach(channel => {
      if (hasUsableCurrentNext(channel.programs, nowMs)) return;
      const canonical = registry.resolve(channel.id, channel.names || []);
      if (!canonical) return;
      const entry = needed.get(canonical) || { channelId: canonical, targets: new Set() };
      entry.targets.add(target.id);
      needed.set(canonical, entry);
    });
  });

  const mappings = [];
  for (const entry of needed.values()) {
    const channel = channelById.get(entry.channelId.toLowerCase());
    if (!channel) continue;
    const rows = (guides || []).filter(row => row && row.channel === entry.channelId && row.site && row.site_id
      && siteStatuses.get(row.site)?.healthy);
    const withFeed = rows.map(row => ({ row, feed: feedById.get(`${row.channel}@${row.feed}`) || null }))
      .filter(x => !x.row.feed || x.feed);
    if (!withFeed.length) continue;
    const mainRows = withFeed.filter(x => x.feed && x.feed.is_main === true);
    const pool = mainRows.length ? mainRows : withFeed;
    const country = String(channel.country || '').toUpperCase();
    const ranked = pool.map(({ row, feed }) => {
      const areas = feed && Array.isArray(feed.broadcast_area) ? feed.broadcast_area : [];
      const languages = feed && Array.isArray(feed.languages) ? feed.languages.map(x => String(x).toLowerCase()) : [];
      const lang = String(row.lang || '').toLowerCase();
      const countryFit = country && areas.includes('c/' + country) ? 1 : 0;
      const languageFit = languages.includes(lang) ? 1 : 0;
      const site = siteStatuses.get(row.site);
      const score = (feed && feed.is_main === true ? 1000 : 0) + countryFit * 100 + languageFit * 50 + Math.min(site.count, 200) / 1000;
      return { row, feed, score };
    }).sort((a, b) => b.score - a.score || a.row.site.localeCompare(b.row.site) || String(a.row.site_id).localeCompare(String(b.row.site_id)));
    const seenSites = new Set();
    let selected = 0;
    for (const { row, feed } of ranked) {
      if (seenSites.has(row.site)) continue;
      seenSites.add(row.site);
      const feedId = feed ? String(feed.id) : String(row.feed || '');
      const xmltvId = feedId ? `${entry.channelId}@${feedId}` : entry.channelId;
      mappings.push({
        channelId: entry.channelId,
        channelName: channel.name || row.site_name || entry.channelId,
        site: row.site,
        siteId: String(row.site_id),
        language: String(row.lang || 'en').toLowerCase(),
        feedId,
        xmltvId,
        targets: Array.from(entry.targets),
      });
      selected++;
      if (selected >= Math.max(1, Number(maxSitesPerChannel) || 2)) break;
    }
  }
  return {
    eligibleChannels: needed.size,
    mappings,
    gaps: Array.from(needed.values()).map(entry => ({ channelId: entry.channelId, targets: Array.from(entry.targets) })),
  };
}

function xmlEscape(value) {
  return String(value == null ? '' : value).replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/\"/g, '&quot;').replace(/'/g, '&apos;');
}

function channelsXml(mappings) {
  const rows = (mappings || []).map(m => `  <channel site="${xmlEscape(m.site)}" lang="${xmlEscape(m.language)}" xmltv_id="${xmlEscape(m.xmltvId)}" site_id="${xmlEscape(m.siteId)}">${xmlEscape(m.channelName)}</channel>`);
  return `<?xml version="1.0" encoding="UTF-8"?>\n<channels>\n${rows.join('\n')}\n</channels>\n`;
}

function runScraper(options) {
  const repoDir = path.resolve(options.repoDir);
  const mappings = options.mappings || [];
  if (!mappings.length) return { sites: [], stats: { mappings: 0, channels: 0, programmes: 0, nowNextChannels: 0 } };
  const tempDir = path.join(repoDir, 'temp', 'dahab-guide');
  const inputFile = path.join(tempDir, 'channels.xml');
  const outputDir = path.join(tempDir, 'output');
  fs.mkdirSync(outputDir, { recursive: true });
  fs.writeFileSync(inputFile, channelsXml(mappings), 'utf8');
  fs.readdirSync(outputDir).forEach(name => {
    const file = path.join(outputDir, name);
    if (fs.statSync(file).isFile()) fs.unlinkSync(file);
  });
  const relativeInput = path.relative(repoDir, inputFile).replace(/\\/g, '/');
  const relativeOutput = path.relative(repoDir, outputDir).replace(/\\/g, '/') + '/{site}.xml';
  const args = ['-r', '@swc-node/register', 'scripts/commands/epg/grab.ts',
    `--channels=${relativeInput}`, `--output=${relativeOutput}`,
    `--days=${Math.max(2, Math.ceil((+options.windowHours || 72) / 24) + 1)}`,
    '--maxConnections=2', '--delay=250', '--timeout=30000'];
  const result = spawnSync(process.execPath, args, {
    cwd: repoDir,
    encoding: 'utf8',
    windowsHide: true,
    timeout: Math.max(60000, +options.timeoutMs || 20 * 60000),
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error && !fs.readdirSync(outputDir).some(name => name.endsWith('.xml'))) throw result.error;
  const mappingByXmlId = new Map();
  mappings.forEach(mapping => {
    const ids = mappingByXmlId.get(mapping.xmltvId) || new Set();
    ids.add(mapping.channelId);
    mappingByXmlId.set(mapping.xmltvId, ids);
  });
  const siteFiles = fs.readdirSync(outputDir).filter(name => name.endsWith('.xml')).sort();
  const sites = [];
  for (const fileName of siteFiles) {
    const site = fileName.slice(0, -4);
    const sourceParsed = P.parseXMLTV(fs.readFileSync(path.join(outputDir, fileName)), options.nowMs, options.windowHours);
    const parsed = { chans: {}, names: {}, icons: {} };
    Object.keys(sourceParsed.chans).forEach(xmltvId => {
      const owners = mappingByXmlId.get(xmltvId);
      if (!owners || owners.size !== 1) return;
      const id = Array.from(owners)[0];
      parsed.chans[id] = (parsed.chans[id] || []).concat(sourceParsed.chans[xmltvId]);
      parsed.names[id] = [...new Set([...(parsed.names[id] || []), ...(sourceParsed.names[xmltvId] || [])])];
      if (sourceParsed.icons[xmltvId]) parsed.icons[id] = sourceParsed.icons[xmltvId];
    });
    Object.keys(parsed.chans).forEach(id => {
      parsed.chans[id].sort((a, b) => a.s - b.s);
      if (!hasUsableCurrentNext(parsed.chans[id], options.nowMs)) delete parsed.chans[id];
    });
    const channels = Object.keys(parsed.chans).length;
    const programmes = Object.values(parsed.chans).reduce((sum, rows) => sum + rows.length, 0);
    const usable = { chans: parsed.chans, names: parsed.names, icons: parsed.icons };
    const validation = G.validateGuide ? G.validateGuide(usable, options.nowMs) : { ok: channels > 0, stats: { nowNextChannels: channels } };
    sites.push({
      id: site,
      parsed: usable,
      stats: { channels, programmes, nowNextChannels: channels, validationOk: validation.ok },
      reason: channels ? '' : 'no-current-and-next',
    });
  }
  const all = new Map();
  sites.forEach(site => Object.keys(site.parsed.chans).forEach(id => {
    const row = all.get(id) || { programs: 0, targets: new Set() };
    row.programs += site.parsed.chans[id].length;
    mappings.filter(m => m.channelId === id && m.site === site.id).forEach(m => m.targets.forEach(t => row.targets.add(t)));
    all.set(id, row);
  }));
  return {
    sites,
    stats: {
      mappings: mappings.length,
      channels: all.size,
      programmes: Array.from(all.values()).reduce((sum, row) => sum + row.programs, 0),
      nowNextChannels: all.size,
      requestErrors: String(result.stdout || '').split(/\r?\n/).filter(line => /\bERR:/i.test(line)).length,
      exitCode: result.status == null ? -1 : result.status,
      timedOut: !!(result.error && result.error.code === 'ETIMEDOUT'),
      error: result.error ? String(result.error.message || result.error).slice(0, 240) : '',
      stderr: result.stderr ? String(result.stderr).trim().split(/\r?\n/).slice(-4).join(' ').slice(0, 400) : '',
    },
  };
}

module.exports = { channelsXml, hasUsableCurrentNext, parseSiteStatuses, runScraper, selectScrapeMappings };
