#!/usr/bin/env node
'use strict';
// Publish guide artifacts to the configured GitHub Pages source (main/root).
//
// Replaces the Supabase storage upload with a git-based deploy:
//   1. Fetch the Pages source branch into a temp directory
//   2. Copy all built shards + manifest into guide/v1/
//   3. Commit and push
//   4. Clean up
//
// GitHub Pages serves the files at:
//   https://<user>.github.io/<repo>/guide/v1/manifest.json
//
// Requires: git, GITHUB_TOKEN (or gh auth login) for push access.
// In CI, the checkout action provides write access via the default GITHUB_TOKEN.

const fs = require('fs');
const path = require('path');
const { execSync, execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..', '..');
const OUT = path.resolve(process.env.DAHAB_GUIDE_OUT || path.join(__dirname, 'out'));
const PREFIX = 'guide/v1/';
const BRANCH = process.env.DAHAB_GUIDE_BRANCH || 'main';

// Target repo for guide assets (GitHub Pages). The main repo (Dahab-IPTV)
// is private and doesn't support GitHub Pages on the Free plan, so guide
// assets live in a dedicated public repo.
const GUIDE_REPO = process.env.DAHAB_GUIDE_REPO || 'sonhamasa/dahab-guide';
function getRepoInfo() { return GUIDE_REPO; }

function walk(dir) {
  const out = [];
  for (const name of fs.readdirSync(dir)) {
    const p = path.join(dir, name);
    const st = fs.statSync(p);
    if (st.isDirectory()) out.push(...walk(p));
    else out.push(p);
  }
  return out;
}

function log(s) { console.log('[guide] ' + s); }

// Every build adds a new content-addressed generation and nothing ever left:
// by 2026-12-03 guide/v1 held 3.3 GB of shards and 30,596 logo images (180 in
// use) — 4.2 GB against the 1 GB GitHub Pages limit, so the Pages deploy timed
// out and the new manifest never went live. Keep what the new and the
// previous manifest reference (a device can still be mid-fetch of the
// previous generation); git history keeps everything else.
const PRUNABLE = /^guide\/v1\/(shards\/.+|assets\/logos\/(?:[0-9a-f]{2}\/)?[^/]+\.webp|(health|logos)\.[0-9a-f]+\.json(\.gz)?)$/;
function manifestRefs(manifest, readObject) {
  const keep = new Set();
  if (!manifest) return keep;
  Object.values(manifest.shards || {}).forEach(ref => ref && ref.path && keep.add(PREFIX + ref.path));
  for (const key of ['health', 'logos']) {
    const ref = manifest[key];
    if (!ref || !ref.path) continue;
    keep.add(PREFIX + ref.path);
    if (key !== 'logos') continue;
    const body = readObject(PREFIX + ref.path);
    if (!body) throw new Error('logo bundle unreadable: ' + ref.path);
    const raw = body[0] === 0x1f && body[1] === 0x8b ? require('zlib').gunzipSync(body) : body;
    const text = raw.toString('utf8');
    (text.match(/assets\/logos\/(?:[0-9a-f]{2}\/)?[0-9a-f]+\.webp/g) || []).forEach(x => keep.add(PREFIX + x));
  }
  return keep;
}
function pruneOldGenerations(tmpDir, newManifest, previousManifest) {
  const readNew = rel => {
    const f = path.join(OUT, rel.slice(PREFIX.length));
    return fs.existsSync(f) ? fs.readFileSync(f) : null;
  };
  const readOld = rel => {
    try { return execFileSync('git', ['show', 'HEAD:' + rel], { cwd: tmpDir, maxBuffer: 256 * 1024 * 1024, timeout: 180000 }); }
    catch { return null; }
  };
  const keep = manifestRefs(newManifest, rel => readNew(rel) || readOld(rel));
  let prev = new Set();
  try { prev = manifestRefs(previousManifest, readOld); } catch (e) { log('previous generation unreadable, keeping only the new one: ' + e.message); }
  prev.forEach(x => keep.add(x));
  // Refuse to prune from a manifest that looks incomplete.
  if (Object.keys(newManifest.shards || {}).length < 10) throw new Error('new manifest has too few shards to prune safely');
  const listed = execFileSync('git', ['ls-tree', '-r', '--name-only', 'HEAD', '--', 'guide/v1'], {
    cwd: tmpDir, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 }).split('\n').filter(Boolean);
  const drop = listed.filter(rel => PRUNABLE.test(rel) && !keep.has(rel));
  if (!drop.length) return 0;
  const list = path.join(tmpDir, '..', path.basename(tmpDir) + '-prune.txt');
  fs.writeFileSync(list, drop.join('\n') + '\n');
  try {
    execFileSync('git', ['rm', '--cached', '--sparse', '-q', '--ignore-unmatch', '--pathspec-from-file=' + list],
      { cwd: tmpDir, stdio: 'ignore', timeout: 600000 });
  } finally { try { fs.unlinkSync(list); } catch {} }
  return drop.length;
}

async function main() {
  const manifestPath = path.join(OUT, 'manifest.json');
  if (!fs.existsSync(manifestPath)) throw new Error('run guide:build first');

  const repo = getRepoInfo();
  log('publishing to GitHub Pages: ' + repo);

  // Build artifacts list (everything in OUT except build-summary.json and manifest.json itself)
  const files = walk(OUT).filter(p => {
    const base = path.basename(p);
    return base !== 'build-summary.json' && base !== 'manifest.json';
  });
  log(`artifacts: ${files.length} shards/logos + manifest.json`);

  // Create a temp directory for the gh-pages working tree
  const tmpDir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'guide-pages-'));
  try {
    // Initialize a fresh repo and fetch the gh-pages branch (if it exists)
    execSync('git init', { cwd: tmpDir, stdio: 'ignore' });
    execSync('git config user.name "guide-pipeline[bot]"', { cwd: tmpDir, stdio: 'ignore' });
    execSync('git config user.email "guide-pipeline[bot]@users.noreply.github.com"', { cwd: tmpDir, stdio: 'ignore' });
    // Guide shards and logo images are already gzip/WebP compressed. Avoid
    // spending minutes trying to recompress tens of thousands of binary blobs.
    execSync('git config core.compression 0', { cwd: tmpDir, stdio: 'ignore' });
    // The Pages repo retains many immutable guide generations. Fetch commit/tree
    // metadata without downloading every old shard, and keep guide/v1 sparse;
    // the new generation is added below while the existing index entries stay
    // in the commit unchanged.
    execSync('git sparse-checkout init --no-cone', { cwd: tmpDir, stdio: 'ignore' });
    execSync('git sparse-checkout set --no-cone "/*" "!/guide/v1/"', { cwd: tmpDir, stdio: 'ignore' });

    // Fetch the existing source branch; preserve the website and update feed.
    const ghPagesUrl = `https://github.com/${repo}.git`;
    execSync(`git remote add origin ${ghPagesUrl}`, { cwd: tmpDir, stdio: 'ignore' });
    try {
      execSync(`git fetch --depth 1 --filter=blob:none ${ghPagesUrl} ${BRANCH}`, { cwd: tmpDir, stdio: 'ignore', timeout: 180000 });
      execSync(`git checkout -B ${BRANCH} FETCH_HEAD`, { cwd: tmpDir, stdio: 'ignore' });
      log('checked out existing gh-pages branch');
    } catch (fetchError) {
      // Only use an orphan branch for a genuinely new target. Treating network,
      // auth, or checkout failures as first publish creates a divergent history
      // and the subsequent push is rejected (leaving the manifest stale).
      let remoteHasBranch = false;
      try {
        const refs = execSync(`git ls-remote --heads ${ghPagesUrl} ${BRANCH}`, {
          cwd: tmpDir, encoding: 'utf8', timeout: 60000,
        }).trim();
        remoteHasBranch = refs.length > 0;
      } catch (probeError) {
        throw new Error(`could not fetch Pages branch and could not verify its state: ${probeError.message}`);
      }
      if (remoteHasBranch) {
        throw new Error(`could not fetch existing Pages branch ${BRANCH}: ${fetchError.message}`);
      }
      execSync(`git checkout --orphan ${BRANCH}`, { cwd: tmpDir, stdio: 'ignore' });
      log('created orphan branch for first publish');
    }

    // The live manifest, read before it is replaced: its objects stay one
    // more generation for devices still fetching them.
    let previousManifest = null;
    try {
      previousManifest = JSON.parse(execFileSync('git', ['show', 'HEAD:' + PREFIX + 'manifest.json'],
        { cwd: tmpDir, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 120000 }));
    } catch {}

    // Copy manifest first (smallest file, establishes the generation)
    const destManifest = path.join(tmpDir, PREFIX, 'manifest.json');
    fs.mkdirSync(path.dirname(destManifest), { recursive: true });
    fs.copyFileSync(manifestPath, destManifest);

    // Copy all shards/logos
    let copied = 0;
    for (const file of files) {
      const rel = path.relative(OUT, file).replace(/\\/g, '/');
      const dest = path.join(tmpDir, PREFIX, rel);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(file, dest);
      copied++;
    }
    log(`copied ${copied} artifacts + manifest.json`);

    // Stage and commit
    execSync('git add --sparse -- guide/v1', { cwd: tmpDir, stdio: 'ignore' });
    try {
      const pruned = pruneOldGenerations(tmpDir, JSON.parse(fs.readFileSync(manifestPath, 'utf8')), previousManifest);
      log('pruned ' + pruned + ' objects no live or previous manifest references');
    } catch (e) {
      // Pruning is housekeeping; publishing the new guide matters more.
      log('WARNING: prune skipped: ' + e.message);
    }
    // Check for changes without capturing a per-file diff. Large logo feeds
    // can stage tens of thousands of files, which exceeds execSync's default
    // output buffer when `git diff --stat` is captured as a string.
    let hasStagedChanges = true;
    try {
      execFileSync('git', ['diff', '--cached', '--quiet'], { cwd: tmpDir, stdio: 'ignore' });
      hasStagedChanges = false;
    } catch (error) {
      if (error.status !== 1) throw error;
    }
    if (!hasStagedChanges) {
      log('no changes — gh-pages is already up to date');
      return;
    }
    if (process.env.DAHAB_GUIDE_DRYRUN === '1') {
      const staged = execFileSync('git', ['diff', '--cached', '--name-status'], { cwd: tmpDir, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 })
        .split('\n').filter(Boolean);
      log('DRY RUN: ' + staged.filter(x => x[0] === 'D').length + ' removals, ' + staged.filter(x => x[0] !== 'D').length + ' additions/changes; nothing pushed');
      return;
    }
    const generatedAt = JSON.parse(fs.readFileSync(manifestPath, 'utf8')).generatedAt || new Date().toISOString();
    // -q and no rename detection: the commit summary otherwise downloads every
    // removed blob of the partial clone just to print "N files changed".
    execSync(`git -c diff.renames=false commit -q --no-status -m "guide: update shards ${generatedAt.slice(0, 19)}"`, { cwd: tmpDir, stdio: 'ignore' });

    // Normal push preserves concurrent website/feed updates; retry a rejected
    // publication from a fresh checkout rather than rewriting branch history.
    // Use GITHUB_TOKEN if available, otherwise rely on gh auth
    const token = process.env.GITHUB_TOKEN || '';
    if (token) {
      const authUrl = `https://x-access-token:${token}@github.com/${repo}.git`;
      execSync(`git push ${authUrl} ${BRANCH}`, { cwd: tmpDir, stdio: 'ignore', timeout: 900000 });
    } else {
      execSync(`git push origin ${BRANCH}`, { cwd: tmpDir, stdio: 'ignore', timeout: 900000 });
    }
    log('pushed to Pages source branch ' + BRANCH);

    // Verify the public URL is live
    const publicBase = `https://${repo.split('/')[0]}.github.io/${repo.split('/')[1]}/`;
    const manifestUrl = publicBase + PREFIX + 'manifest.json';
    // GitHub Pages can take a few seconds to deploy; verify after a brief pause
    await new Promise(r => setTimeout(r, 3000));
    try {
      const check = await fetch(manifestUrl + '?_=' + Date.now());
      if (check.ok) {
        const published = await check.json();
        const expected = JSON.parse(fs.readFileSync(manifestPath, 'utf8')).generatedAt;
        if (published.generatedAt === expected) {
          log('LIVE ' + manifestUrl);
        } else if (published.generatedAt) {
          log('PUSHED; Pages still serves ' + published.generatedAt + ' until its deploy finishes (' + manifestUrl + ')');
        } else {
          log('WARNING: manifest fetched but generatedAt missing — Pages may still be deploying');
        }
      } else {
        log('WARNING: manifest fetch returned HTTP ' + check.status + ' — Pages may still be deploying');
      }
    } catch (e) {
      log('WARNING: could not verify public URL (Pages may still be deploying): ' + e.message);
    }
  } finally {
    // Clean up temp directory
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
}

main().catch(e => { console.error('[guide] publish FAILED: ' + e.message); process.exit(1); });
