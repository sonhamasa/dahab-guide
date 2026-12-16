#!/usr/bin/env node
'use strict';

// Adds only reviewed provider-Adult logo matches to the current public logo
// index. The GitHub tree update preserves all current EPG shards and feed data.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { execFileSync } = require('node:child_process');
const sharp = require('sharp');
const C = require('../../lib/iptv-core');

const OVERRIDES_FILE = path.join(__dirname, 'adult-logo-overrides.json');
const REPO = 'sonhamasa/dahab-guide';
const API = 'https://api.github.com';
const PAGES_MANIFEST = 'https://sonhamasa.github.io/dahab-guide/guide/v1/manifest.json';
const APPLY = process.argv.includes('--apply');
const sha = b => crypto.createHash('sha256').update(b).digest('hex');
const log = s => process.stdout.write(`[adult-logos] ${s}\n`);

async function normalizeLogo(raw) {
  const image = sharp(raw, { limitInputPixels: 20_000_000, failOn: 'warning' }).trim({ threshold: 10 });
  const meta = await image.metadata();
  const shortest = Math.min(meta.width || 0, meta.height || 0);
  const longest = Math.max(meta.width || 0, meta.height || 0);
  // Text wordmarks such as the Commons Brazzers SVG are naturally wide and
  // short. Keep those legible while still rejecting tiny badges and pixels.
  if (!meta.width || !meta.height || shortest < 8 || (shortest < 16 && longest < 64)) {
    throw new Error(`logo is too small (${meta.width}x${meta.height})`);
  }
  const resized = await image.resize(512, 512, { fit: 'inside', withoutEnlargement: true }).toBuffer();
  const size = await sharp(resized).metadata();
  const pad = Math.max(4, Math.round(Math.max(size.width, size.height) * 0.08));
  const buffer = await sharp(resized).extend({ top: pad, bottom: pad, left: pad, right: pad,
    background: { r: 0, g: 0, b: 0, alpha: 0 } }).webp({ lossless: true, effort: 5 }).toBuffer();
  const output = await sharp(buffer).metadata();
  return { buffer, width: output.width, height: output.height };
}

async function fetchBuffer(url) {
  let last;
  for (let attempt = 0; attempt < 3; attempt++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 45000);
    try {
      const res = await fetch(url, { redirect: 'follow', signal: ctrl.signal, headers: {
        'User-Agent': 'Dahab-Reviewed-Logo-Publisher/1.0', Accept: 'image/*, application/json, */*',
      } });
      if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
      return Buffer.from(await res.arrayBuffer());
    } catch (error) {
      last = error;
      if (attempt < 2) await new Promise(resolve => setTimeout(resolve, 500 * (attempt + 1)));
    } finally { clearTimeout(timer); }
  }
  throw last;
}

function tokenFromGh() {
  return execFileSync('C:\\Program Files\\GitHub CLI\\gh.exe', ['auth', 'token'], { encoding: 'utf8' }).trim();
}

async function ghApi(token, method, route, body) {
  const res = await fetch(API + route, { method, headers: {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'Content-Type': 'application/json',
    'User-Agent': 'Dahab-Reviewed-Logo-Publisher/1.0',
  }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  if (!res.ok) throw new Error(`GitHub API ${method} ${route}: HTTP ${res.status}: ${text.slice(0, 500)}`);
  return text ? JSON.parse(text) : {};
}

function decodeContent(file) {
  if (!file || !file.content || file.encoding !== 'base64') throw new Error('GitHub API returned no base64 file content');
  return Buffer.from(file.content.replace(/\s/g, ''), 'base64');
}

async function main() {
  const input = JSON.parse(fs.readFileSync(OVERRIDES_FILE, 'utf8'));
  if (input.schema !== 1 || !Array.isArray(input.rows) || input.rows.length < 1) {
    throw new Error('expected a non-empty reviewed Adult logo set');
  }
  const canonicalIds = new Set();
  for (const row of input.rows) {
    if (!row.canonicalId || canonicalIds.has(row.canonicalId)) throw new Error(`duplicate/missing canonical ID: ${row.canonicalId}`);
    canonicalIds.add(row.canonicalId);
    if (!row.reviewStatus.startsWith('ASSIGNED:') || !/^https:\/\//i.test(row.logoUrl)) {
      throw new Error(`unreviewed or unsafe logo assignment: ${row.canonicalId}`);
    }
  }

  const token = tokenFromGh();
  if (!token) throw new Error('GitHub CLI has no authenticated token');
  const [branch, liveManifest] = await Promise.all([
    ghApi(token, 'GET', `/repos/${REPO}/git/ref/heads/main`),
    (async () => (await (await fetch(PAGES_MANIFEST + '?_=' + Date.now())).json()))(),
  ]);
  const parentSha = branch.object && branch.object.sha;
  if (!parentSha) throw new Error('could not resolve dahab-guide main branch');
  const [commit, manifestFile] = await Promise.all([
    ghApi(token, 'GET', `/repos/${REPO}/git/commits/${parentSha}`),
    ghApi(token, 'GET', `/repos/${REPO}/contents/guide/v1/manifest.json?ref=${parentSha}`),
  ]);
  const manifestBytes = decodeContent(manifestFile);
  const manifest = JSON.parse(manifestBytes.toString('utf8'));
  if (!liveManifest || !liveManifest.logos || manifest.generatedAt !== liveManifest.generatedAt
    || manifest.logos.path !== liveManifest.logos.path) {
    throw new Error('Pages source differs from the live guide manifest; refusing to update against stale data');
  }
  // The current compressed logo index is larger than the GitHub Contents API
  // 1 MB inline limit; fetch the immutable commit-addressed raw object instead.
  const oldGzip = await fetchBuffer(`https://raw.githubusercontent.com/${REPO}/${parentSha}/guide/v1/${manifest.logos.path}`);
  if (sha(oldGzip) !== manifest.logos.sha256) throw new Error('current logo index hash does not match live manifest');
  const index = JSON.parse(zlib.gunzipSync(oldGzip).toString('utf8'));
  if (index.schema !== 2 || !index.assets || !index.aliases) throw new Error('unsupported current logo-index schema');

  const uniqueUrls = Array.from(new Set(input.rows.map(row => row.logoUrl)));
  const normalizedByUrl = new Map();
  const remoteByUrl = new Set();
  for (const url of uniqueUrls) {
    try { normalizedByUrl.set(url, await normalizeLogo(await fetchBuffer(url))); }
    catch (error) {
      // A previously reviewed Imgur asset may reject server-side fetches while
      // remaining usable by clients. Keep the reviewed original URL as a
      // remote fallback and record it explicitly in the index provenance.
      if (/^https:\/\/i\.imgur\.com\//i.test(url)) { remoteByUrl.add(url); continue; }
      throw new Error(`cannot validate reviewed logo ${url}: ${error.message}`);
    }
  }

  const newAssets = {};
  const aliasTargets = new Map();
  const conflicts = [];
  let aliasCandidates = 0;
  for (const row of input.rows) {
    const normalized = normalizedByUrl.get(row.logoUrl);
    const contentHash = normalized ? sha(normalized.buffer) : sha(Buffer.from(row.logoUrl));
    const assetId = normalized ? 'reviewedadult.' + contentHash.slice(0, 24)
      : 'reviewedadult.remote.' + contentHash.slice(0, 24);
    if (normalized) {
      const rel = `assets/logos/${contentHash.slice(0, 24)}.webp`;
      const prior = newAssets[assetId] || {};
      newAssets[assetId] = {
        ...prior,
        id: prior.id || row.canonicalId,
        canonicalIds: Array.from(new Set([...(prior.canonicalIds || []), row.canonicalId])),
        path: rel, hash: contentHash, w: normalized.width, h: normalized.height,
        curated: true,
        provenance: prior.provenance || (row.logoUrl.includes('wikimedia.org') ? 'reviewed-wikimedia-commons' : 'reviewed-logo-match'),
        sourceUrl: prior.sourceUrl || row.logoUrl,
        ...(row.sourcePage ? { sourcePage: row.sourcePage } : {}),
        ...(row.license ? { license: row.license } : {}),
        ...(row.attribution ? { attribution: row.attribution } : {}),
        ...(row.changes ? { changes: row.changes } : {}),
      };
    } else {
      const prior = newAssets[assetId] || {};
      newAssets[assetId] = { ...prior, id: prior.id || row.canonicalId,
        canonicalIds: Array.from(new Set([...(prior.canonicalIds || []), row.canonicalId])),
        url: row.logoUrl, hash: contentHash, curated: true,
        provenance: prior.provenance || 'reviewed-logo-match-remote-fallback', sourceUrl: prior.sourceUrl || row.logoUrl,
        ...(row.sourcePage ? { sourcePage: row.sourcePage } : {}),
        ...(row.license ? { license: row.license } : {}),
        ...(row.attribution ? { attribution: row.attribution } : {}),
        ...(row.changes ? { changes: row.changes } : {}) };
    }
    const names = [row.name, ...(row.providerNames || []), ...(row.aliases || [])];
    for (const name of names) {
      const alias = C.normalizeEpgKey(name);
      if (!alias) continue;
      aliasCandidates++;
      const prior = aliasTargets.get(alias);
      if (prior && prior.hash !== contentHash) {
        conflicts.push({ alias, first: prior.canonicalId, second: row.canonicalId });
        continue;
      }
      aliasTargets.set(alias, { assetId, hash: contentHash, canonicalId: row.canonicalId });
    }
  }
  if (conflicts.length) throw new Error(`reviewed rows have ${conflicts.length} conflicting alias keys: ${JSON.stringify(conflicts.slice(0, 8))}`);

  const replacedExisting = [];
  for (const [alias, target] of aliasTargets) {
    const existingId = index.aliases[alias];
    if (existingId && existingId !== target.assetId) {
      const existing = index.assets[existingId];
      replacedExisting.push({ alias, old: existing && existing.id || existingId, new: target.canonicalId });
    }
    index.aliases[alias] = target.assetId;
  }
  Object.assign(index.assets, newAssets);

  const newGzip = zlib.gzipSync(Buffer.from(JSON.stringify(index)), { level: 9 });
  const digest = sha(newGzip);
  const indexPath = `logos.${digest.slice(0, 16)}.json.gz`;
  manifest.logos = { path: indexPath, sha256: digest, bytes: newGzip.length,
    decodedBytes: zlib.gunzipSync(newGzip).length, encoding: 'gzip' };
  const newAssetCount = Object.keys(newAssets).length;
  manifest.logoStats = { ...(manifest.logoStats || {}),
    curated: (+manifest.logoStats?.curated || 0) + newAssetCount,
    published: (+manifest.logoStats?.published || 0) + newAssetCount,
    assets: Object.keys(index.assets).length,
    aliases: Object.keys(index.aliases).length,
    reviewedAdultRows: input.rows.length,
    reviewedAdultAssets: newAssetCount,
    reviewedAdultAliases: aliasTargets.size,
  };
  manifest.logoOverrides = { schema: 1, source: 'reviewed-provider-adult-channels', rows: input.rows.length,
    reviewedAt: new Date().toISOString(), sourceWorkbookSha256: input.sourceWorkbookSha256 };
  const newManifest = Buffer.from(JSON.stringify(manifest, null, 2) + '\n');

  const summary = { rows: input.rows.length, uniqueSourceUrls: uniqueUrls.length, remoteFallbackUrls: Array.from(remoteByUrl),
    newImageAssets: newAssetCount, aliasCandidates, newAliasKeys: aliasTargets.size,
    replacedExistingAliases: replacedExisting.length, replacedExistingAliasExamples: replacedExisting.slice(0, 12),
    guideGeneratedAt: manifest.generatedAt, currentGuideShardCount: Object.keys(manifest.shards || {}).length,
    newLogoIndex: indexPath, logoIndexSha256: digest, mode: APPLY ? 'publish' : 'dry-run' };
  log(JSON.stringify(summary));
  if (!APPLY) return;

  const blobs = [];
  const addBlob = async (repoPath, content) => {
    const blob = await ghApi(token, 'POST', `/repos/${REPO}/git/blobs`,
      { content: Buffer.from(content).toString('base64'), encoding: 'base64' });
    blobs.push({ path: repoPath, mode: '100644', type: 'blob', sha: blob.sha });
  };
  await addBlob('guide/v1/manifest.json', newManifest);
  await addBlob(`guide/v1/${indexPath}`, newGzip);
  const uniqueAssets = new Map();
  for (const row of input.rows) {
    const normalized = normalizedByUrl.get(row.logoUrl);
    if (!normalized) continue;
    const contentHash = sha(normalized.buffer);
    uniqueAssets.set(contentHash, normalized.buffer);
  }
  for (const [hash, buffer] of uniqueAssets) await addBlob(`guide/v1/assets/logos/${hash.slice(0, 24)}.webp`, buffer);
  const tree = await ghApi(token, 'POST', `/repos/${REPO}/git/trees`, { base_tree: commit.tree.sha, tree: blobs });
  const newCommit = await ghApi(token, 'POST', `/repos/${REPO}/git/commits`, {
    message: 'guide: publish reviewed Adult channel logos', tree: tree.sha, parents: [parentSha],
  });
  await ghApi(token, 'PATCH', `/repos/${REPO}/git/refs/heads/main`, { sha: newCommit.sha, force: false });
  log(`published commit ${newCommit.sha}; current EPG shards and expiration were preserved`);
}

main().catch(error => { console.error('[adult-logos] FAILED: ' + error.message); process.exitCode = 1; });
