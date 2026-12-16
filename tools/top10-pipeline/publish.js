#!/usr/bin/env node
'use strict';
// Publishes the weekly Top-10 feed to GitHub Pages.
//
// The feed is ONE small object (manifest.json), so the upload is atomic.
// It is pushed to the branch Pages serves (main), alongside the guide.
// 2026-12-16: it pushed to the retired gh-pages branch from 2026-09-27 on,
// so every weekly run "succeeded" while the app kept the Sep 26 list.
//
// GitHub Pages serves it at:
//   https://<user>.github.io/<repo>/top10/v1/manifest.json

const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const ROOT = path.join(__dirname, '..', '..');
const OUT = path.resolve(process.env.DAHAB_TOP10_OUT || path.join(__dirname, 'out'));
const PREFIX = 'top10/v1/';
const BRANCH = process.env.DAHAB_TOP10_BRANCH || 'main';

// Target repo for top10 assets (GitHub Pages).
const GUIDE_REPO = process.env.DAHAB_GUIDE_REPO || 'sonhamasa/dahab-guide';
function getRepoInfo() { return GUIDE_REPO; }

function log(s) { console.log('[top10] ' + s); }

async function main() {
  const manifestPath = path.join(OUT, 'manifest.json');
  if (!fs.existsSync(manifestPath)) throw new Error('run top10:build first');
  const feed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  if (feed.schema !== 1 || !feed.generatedAt) throw new Error('manifest invalid: schema/generatedAt');
  if (!Array.isArray(feed.movies) || feed.movies.length < 10 || !Array.isArray(feed.series) || feed.series.length < 10) {
    throw new Error('manifest invalid: need at least 10 ranked movie and series candidates');
  }

  const repo = getRepoInfo();
  log('publishing to GitHub Pages: ' + repo);

  const tmpDir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'top10-pages-'));
  try {
    execSync('git init', { cwd: tmpDir, stdio: 'ignore' });
    execSync('git config user.name "top10-pipeline[bot]"', { cwd: tmpDir, stdio: 'ignore' });
    execSync('git config user.email "top10-pipeline[bot]@users.noreply.github.com"', { cwd: tmpDir, stdio: 'ignore' });

    // The Pages repo is large: fetch tree metadata only and check out top10/.
    execSync('git sparse-checkout init --no-cone', { cwd: tmpDir, stdio: 'ignore' });
    execSync('git sparse-checkout set --no-cone "/top10/"', { cwd: tmpDir, stdio: 'ignore' });
    const ghPagesUrl = `https://github.com/${repo}.git`;
    execSync(`git remote add origin ${ghPagesUrl}`, { cwd: tmpDir, stdio: 'ignore' });
    // Never start an orphan branch over a fetch failure: that would replace
    // the whole site. A missing branch is an error here.
    execSync(`git fetch --depth 1 --filter=blob:none ${ghPagesUrl} ${BRANCH}`, { cwd: tmpDir, stdio: 'ignore', timeout: 180000 });
    execSync(`git checkout -B ${BRANCH} FETCH_HEAD`, { cwd: tmpDir, stdio: 'ignore' });
    log('checked out ' + BRANCH);

    // Write the top10 manifest
    const destDir = path.join(tmpDir, PREFIX);
    fs.mkdirSync(destDir, { recursive: true });
    fs.copyFileSync(manifestPath, path.join(destDir, 'manifest.json'));
    log('wrote ' + PREFIX + 'manifest.json');

    // Stage and commit
    execSync('git add --sparse -- top10', { cwd: tmpDir, stdio: 'ignore' });
    const diff = execSync('git diff --cached --stat', { cwd: tmpDir, encoding: 'utf8' }).trim();
    if (!diff) {
      log('no changes — top10 is already up to date');
      return;
    }
    execSync(`git commit -m "top10: weekly feed ${feed.generatedAt.slice(0, 10)}"`, { cwd: tmpDir, stdio: 'ignore' });

    // Use the configured Git credential helper and a normal fast-forward push.
    // Never put a token in the process arguments or overwrite a newer feed.
    const token = process.env.GITHUB_TOKEN || '';
    const pushUrl = token ? `https://x-access-token:${token}@github.com/${repo}.git` : 'origin';
    execSync(`git push ${pushUrl} ${BRANCH}`, { cwd: tmpDir, stdio: 'ignore', timeout: 180000 });
    log('pushed to ' + BRANCH);

    const publicBase = `https://${repo.split('/')[0]}.github.io/${repo.split('/')[1]}/`;
    const publicUrl = publicBase + PREFIX + 'manifest.json';
    // LIVE only when Pages serves THIS feed: an old valid feed is not success.
    let live = false;
    for (let i = 0; i < 20 && !live; i++) {
      await new Promise(r => setTimeout(r, 15000));
      try {
        const check = await fetch(publicUrl + '?_=' + Date.now());
        const pub = check.ok ? await check.json() : null;
        live = !!pub && pub.generatedAt === feed.generatedAt;
      } catch {}
    }
    if (!live) throw new Error('pushed, but Pages still does not serve ' + feed.generatedAt + ' after 5 min');
    log('LIVE ' + publicUrl + ' (' + feed.generatedAt + ')');
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
}

main().catch(e => { console.error('[top10] publish FAILED: ' + e.message); process.exit(1); });
