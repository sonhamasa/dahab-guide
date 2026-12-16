#!/usr/bin/env node
// Blocks private IPTV data from reaching the public dahab-guide repository.
//
// Usage: node leak-check.js <dir> [--private-backup <dahab-iptv-backup.json>]
//
// Always: refuses playlist/cache/secret file types and anything shaped like
// an IPTV login (Xtream stream paths, get.php/player_api.php, user/pass
// query parameters, user:pass@host URLs).
// With --private-backup (only on the owner's PC, never in CI): also refuses
// the owner's real provider hosts, usernames and passwords, read from the
// local backup in memory. Matches are reported by file and kind only; the
// matched value is never printed.
'use strict';
const fs = require('fs');
const path = require('path');

const SKIP_DIRS = new Set(['.git', 'node_modules', 'vendor', 'out']);
const BLOCKED_FILES = [
  /\.m3u8?$/i, /\.env(\..*)?$/i, /(^|[\\/])playlist-cache([\\/]|$)/i,
  /dahab-iptv-backup.*\.json$/i, /dahab-catalogue-mapping\.json$/i,
  /\.(pem|key|p12|pfx|keystore|jks)$/i, /(^|[\\/])id_(rsa|ed25519)/i,
];
const PATTERNS = [
  ['xtream stream path', /https?:\/\/[^\s"'<>]+\/(?:live|movie|series|timeshift)\/[^\/\s"'<>]+\/[^\/\s"'<>]+\/\d+/i],
  ['xtream api', /(?:get|player_api|xmltv|panel_api)\.php\?[^\s"'<>]*(?:username|password)=/i],
  ['credentials in query', /[?&](?:username|password|passwd|pwd|token|apikey|api_key)=[^&\s"'<>]{3,}/i],
  ['credentials in url', /https?:\/\/[^\s:\/@"'<>]+:[^\s@\/"'<>]+@[^\s"'<>]+/i],
  ['github token', /\b(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{20,}/],
  ['private key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
];
// Documented placeholders and the publish script's own masked remote are fine.
const ALLOWED = [/x-access-token:\$\{/, /<user(?:name)?>|<pass(?:word)?>|\{user(?:name)?\}|\{pass(?:word)?\}/i, /:\*\*\*@/];

function privateValues(backupFile) {
  const out = [];
  const data = JSON.parse(fs.readFileSync(backupFile, 'utf8'));
  const store = data.localStorage || data.data || data;
  let lists = store.iboplayerPlaylists;
  if (typeof lists === 'string') lists = JSON.parse(lists);
  for (const pl of Array.isArray(lists) ? lists : []) {
    const cfg = pl && pl.cfg || {};
    for (const value of [cfg.u, cfg.p, cfg.url, cfg.epgUrl]) if (value && String(value).length >= 4) out.push(String(value));
    if (cfg.srv) {
      try { out.push(new URL(/^https?:/i.test(cfg.srv) ? cfg.srv : 'http://' + cfg.srv).hostname); } catch (_) { out.push(String(cfg.srv)); }
    }
  }
  return [...new Set(out.filter(v => v.length >= 4))];
}

function* walk(dir, root) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) { if (!SKIP_DIRS.has(entry.name)) yield* walk(path.join(dir, entry.name), root); continue; }
    yield path.relative(root, path.join(dir, entry.name));
  }
}

function check(root, secrets) {
  const problems = [];
  for (const rel of walk(root, root)) {
    if (BLOCKED_FILES.some(re => re.test(rel))) { problems.push(rel + ': blocked file type'); continue; }
    const abs = path.join(root, rel);
    if (fs.statSync(abs).size > 20 * 1024 * 1024) continue;
    const buf = fs.readFileSync(abs);
    if (buf.includes(0) && !/\.(json|js|md|yml|yaml|txt|html|css)$/i.test(rel)) continue; // binary image
    const text = buf.toString('utf8');
    for (const [kind, re] of PATTERNS) {
      const m = text.match(re);
      if (m && !ALLOWED.some(a => a.test(m[0]))) problems.push(rel + ': ' + kind);
    }
    for (const value of secrets) if (text.includes(value)) { problems.push(rel + ': owner provider detail'); break; }
  }
  return problems;
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const root = path.resolve(args[0] || '.');
  const i = args.indexOf('--private-backup');
  const secrets = i >= 0 ? privateValues(args[i + 1]) : [];
  const problems = check(root, secrets);
  if (problems.length) {
    console.error('[leak-check] BLOCKED — private data would be published:\n  ' + problems.join('\n  '));
    process.exit(1);
  }
  console.log('[leak-check] clean: ' + root + (secrets.length ? ' (also checked ' + secrets.length + ' private provider values)' : ''));
}
module.exports = { check, privateValues };
