// Maximo targets: targets/<name>.json (git-ignored, see targets/example.json).
// Shared by mdt upload and mdt rest: reading a target, its URLs, masking its
// secrets, and curl with URL + headers in a temporary config file (never on
// the command line, where other processes could read them).
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {P, curlExe, fail, readJson} from './util.mjs';

/** target names: targets/*.json except example.json */
export function targetNames() {
  if (!fs.existsSync(P.targets)) return [];
  return fs
    .readdirSync(P.targets)
    .filter(f => f.endsWith('.json') && f !== 'example.json')
    .map(f => f.slice(0, -5))
    .sort();
}

/** targets/<name>.json with protocol and domain checked (auth is up to the caller) */
export function readTarget(name) {
  if (!name) fail('pass --target <name> (a file targets/<name>.json, see targets/example.json)');
  const file = path.join(P.targets, `${name}.json`);
  const t = readJson(file);
  if (!t) fail(`target not found or invalid JSON: ${file}`);
  for (const k of ['protocol', 'domain']) if (!t[k]) fail(`${file}: missing "${k}"`);
  return {name, file, ...t};
}

/** a target for mdt upload */
export function loadTarget(name) {
  const t = readTarget(name);
  if (!t.accessToken && !t.apikey && !(t.userName && t.password)) fail(`${t.file}: set accessToken, apikey, or userName + password`);
  if (t.accessToken && !t.workspaceid) fail(`${t.file}: accessToken uploads need "workspaceid"`);
  return t;
}

const authOf = t => (t.accessToken ? 'MAS access token' : t.apikey ? 'API key' : t.userName && t.password ? `user ${t.userName}` : 'no credentials');

export function describeTarget(t) {
  return `${t.name}: ${t.protocol}://${t.domain}${t.port ? `:${t.port}` : ''} (${authOf(t)}${t.description ? `, ${t.description}` : ''})`;
}

/** one line for mdt status: host, auth kind, rest settings; never a secret */
export function targetSummary(name) {
  const t = readJson(path.join(P.targets, `${name}.json`));
  if (!t) return `${name}: empty or invalid JSON`;
  const host = `${t.protocol || '?'}://${t.domain || '?'}${t.port ? `:${t.port}` : ''}`;
  return `${name.padEnd(12)} ${host}  ${authOf(t)}, rest via ${t.restVia || 'local'}${t.readOnly ? ', readOnly' : ''}`;
}

/** <protocol>://<domain>[:port][/<context>] */
export function maximoBase(t) {
  const ctx = t.context === '' || t.context === false ? '' : `/${t.context || 'maximo'}`;
  return `${t.protocol}://${t.domain}${t.port ? `:${t.port}` : ''}${ctx}`;
}

export const maxauthOf = t => Buffer.from(`${t.userName}:${t.password}`).toString('base64');

/** every secret of a target, as is and URL-encoded */
export function secretsOf(t) {
  const raw = [t.apikey, t.password, t.accessToken, t.userName && t.password ? maxauthOf(t) : null].filter(Boolean).map(String);
  return [...new Set(raw.flatMap(s => [s, encodeURIComponent(s)]))].sort((a, b) => b.length - a.length);
}

/** s => s with every secret replaced by *** */
export const masker = secrets => s => secrets.filter(Boolean).reduce((acc, v) => acc.split(v).join('***'), String(s ?? ''));

/** run curl with {method, url, headers} in a temporary config file (mode 600, deleted afterwards) */
export function curlK(req, args, {insecure = false} = {}) {
  const q = s => `"${String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
  const cfgFile = path.join(P.tmp, `curl-${process.pid}.cfg`);
  fs.mkdirSync(P.tmp, {recursive: true});
  fs.writeFileSync(cfgFile, [`url = ${q(req.url)}`, `request = ${q(req.method)}`, ...req.headers.map(h => `header = ${q(h)}`)].join('\n') + '\n', {mode: 0o600});
  try {
    const r = spawnSync(curlExe(), [...(insecure ? ['-k'] : []), '-K', cfgFile, ...args], {encoding: 'utf8', maxBuffer: 1 << 26});
    if (r.error) fail(`curl: ${r.error.message}`);
    return r;
  } finally {
    fs.rmSync(cfgFile, {force: true});
  }
}
