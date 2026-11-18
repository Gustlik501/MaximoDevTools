// mdt rest: Maximo REST with a target's API key (targets/<name>.json), sent with
// curl from the PC (like mdt mobile upload). via device: the same curl, but the connection
// goes through the connected device, for when only the device reaches Maximo
// (customer VPN).
//
//   GET     as is
//   POST    creates (JSON body)
//   PATCH   POST + x-method-override: PATCH + patchtype: MERGE
//   DELETE  a real HTTP DELETE (Maximo ignores x-method-override: DELETE on a POST: 200, nothing deleted)
//
// Policy key `rest` (GET = read, anything else = write). A target with
// "readOnly": true refuses everything but GET, whatever the policy.
//
// via device: a TCP relay on the device (`adb shell toybox nc -L -s 127.0.0.1 -p <dp>
// toybox nc <domain> <port>`, one forked nc per connection, under `timeout`) plus
// `adb forward tcp:<lp> tcp:<dp>`; curl connects with
// `--connect-to <domain>:<port>:127.0.0.1:<lp>`.
// Host name, SNI, certificate check and Host header stay those of the server: TLS is
// end to end, the device only copies bytes and no app session is involved. The relay
// and the forward live only for the one request.
//
// restSession(): the same for mdt commands that send several requests (mdt manage):
// parsed JSON back, one tunnel for the whole session.
import fs from 'node:fs';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {Device} from './device.mjs';
import {P, c, fail, rel} from '../util.mjs';
import {curlK, masker, maxauthOf, maximoBase, readTarget, secretsOf, targetNames, tlsArgs} from './target.mjs';

export const METHODS = ['GET', 'POST', 'PATCH', 'DELETE'];
export const USAGE =
  "usage: mdt rest GET|POST|PATCH|DELETE <path> [--target T] [--data '<json>' | --data @file.json] [--action wsmethod:X] [--properties a,b] [--via device|local] [--serial S] [--raw] [--dry-run]";
const TIMEOUT_S = 120; // one request
const RELAY_WAIT_MS = 5000; // until the relay on the device listens
const RELAY_LIFETIME_S = TIMEOUT_S + 30; // the relay ends by itself even if mdt is killed without cleanup
const SESSION_RELAY_S = 600; // a restSession's relay (several requests); renewed before it runs out

// stdout carries the response only; everything else goes to stderr
const note = (...a) => console.error(c.dim('[mdt]'), ...a);

// ---------------------------------------------------------------- the request

function pickTarget(name) {
  if (name && name !== true) return readTarget(String(name));
  const names = targetNames();
  if (names.length === 1) return readTarget(names[0]);
  fail(names.length ? `which target? pass --target ${names.join(' | ')}` : 'no targets yet: copy targets/example.json to targets/<name>.json');
}

function authOf(t, {dryRun = false} = {}) {
  if (t.apikey) return {api: 'api', kind: 'API key', headers: [`apikey: ${t.apikey}`]};
  if (t.userName && t.password) return {api: 'oslc', kind: `user ${t.userName}`, headers: [`maxauth: ${maxauthOf(t)}`]};
  const msg = `${rel(t.file)}: mdt rest needs "apikey" (or userName + password)${t.accessToken ? '; an accessToken alone only works for uploads' : ''}. Put the Maximo API key into "apikey" there.`;
  if (!dryRun) fail(msg);
  return {api: 'api', kind: 'no credentials yet', headers: ['apikey: <not set>'], missing: msg};
}

/** percent-encode what a URL can't carry (space, ", #, {}, non-ASCII ...); existing %XX escapes stay */
const encodeUnsafe = s => s.replace(/%(?![0-9a-f]{2})/gi, '%25').replace(/[^A-Za-z0-9\-._~:/?[\]@!$&'()*+,;=%]/gu, ch => encodeURIComponent(ch));

/** the part after /api/ (or /oslc/). Accepts a leading /, <context>/, api/, oslc/, and full URLs (hrefs) of the target's host. */
export function restPath(t, input) {
  let p = String(input ?? '').trim();
  if (!p) fail(`which path? e.g. whoami or "os/mxapiwodetail?oslc.where=wonum=\\"1001\\""\n${USAGE}`);
  if (/^[a-z]:[\\/]/i.test(p)) fail(`"${p}" is a Windows path: Git Bash turns a leading / into one. Drop the leading / (or set MSYS_NO_PATHCONV=1).`);
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(p)) {
    let u = null;
    try {
      u = new URL(p);
    } catch {
      fail(`not a valid URL: ${p}`);
    }
    const host = u.hostname.toLowerCase();
    if (host === 'childkey') fail(`${p} is the href of a child object (http://childkey#...), not a path: use the href of the record it belongs to`);
    if (host !== String(t.domain).toLowerCase()) fail(`${u.hostname} is not the host of target ${t.name} (${t.domain})`);
    p = u.pathname + u.search;
  }
  p = p.replace(/^\/+/, '');
  const ctx = t.context === '' || t.context === false ? '' : String(t.context || 'maximo').toLowerCase();
  if (ctx && p.toLowerCase().startsWith(`${ctx}/`)) p = p.slice(ctx.length + 1);
  p = p.replace(/^(api|oslc)\//i, '');
  if (!p || /^(api|oslc)$/i.test(p)) fail(`no resource in "${input}": e.g. whoami, os/mxapiwodetail`);
  return p;
}

function readData(d) {
  if (d === true) fail("--data needs a value: '<json>' or @file.json");
  let text = String(d);
  if (text.startsWith('@')) {
    const f = path.resolve(text.slice(1));
    if (!fs.existsSync(f)) fail(`--data: no file ${f}`);
    text = fs.readFileSync(f, 'utf8').replace(/^﻿/, '');
  }
  try {
    JSON.parse(text);
  } catch (e) {
    fail(`--data is not valid JSON (${e.message})`);
  }
  return text.trim();
}

/** {method, httpMethod, url, headers: ['name: value'], body: string|null, auth}; secrets only in headers */
export function buildRequest(t, method, input, opt = {}) {
  const m = String(method || '').toUpperCase();
  if (!METHODS.includes(m)) fail(USAGE);
  if (opt.action !== undefined) {
    if (m !== 'POST' && m !== 'PATCH') fail('--action goes with POST or PATCH');
    if (opt.action === true) fail('--action needs a value, e.g. --action wsmethod:changeStatus');
  }
  if (opt.properties === true) fail('--properties needs a list, e.g. --properties wonum,href (or *)');
  let body = null;
  if (opt.data !== undefined) {
    if (m === 'GET' || m === 'DELETE') fail(`${m} takes no --data`);
    body = readData(opt.data);
  } else if (m === 'POST' || m === 'PATCH') {
    if (opt.action === undefined) fail(`${m} needs --data '<json>' or --data @file.json`);
    body = '{}';
  }
  const auth = authOf(t, {dryRun: !!opt['dry-run']});
  let q = encodeUnsafe(restPath(t, input));
  if (!/[?&]lean=/i.test(q)) q += `${q.includes('?') ? '&' : '?'}lean=1`;
  if (opt.action !== undefined) q += `&action=${encodeURIComponent(String(opt.action)).replace(/%3A/gi, ':')}`;
  const headers = [...auth.headers, 'accept: application/json'];
  if (body !== null) headers.push('content-type: application/json');
  if (m === 'PATCH') headers.push('x-method-override: PATCH', 'patchtype: MERGE');
  if (opt.properties !== undefined) headers.push(`properties: ${opt.properties}`);
  return {
    method: m,
    httpMethod: m === 'GET' || m === 'DELETE' ? m : 'POST',
    url: `${maximoBase(t)}/${auth.api}/${q}`,
    headers,
    body: m === 'GET' || m === 'DELETE' ? null : (body ?? ''),
    auth
  };
}

/** everything before the network: target, checks, the request. Nothing is sent. */
export function prepareRest(pos, opt) {
  const [method, input, extra] = pos;
  if (!method) fail(USAGE);
  if (extra !== undefined) fail(`one path only (also got "${extra}"): quote paths that contain ? or &`);
  const m = String(method).toUpperCase();
  if (!METHODS.includes(m)) fail(USAGE);
  const t = pickTarget(opt.target);
  if (t.readOnly && m !== 'GET') fail(`target ${t.name} is read-only ("readOnly": true in ${rel(t.file)}): GET only. Nothing was sent.`);
  const via = viaOf(t, opt);
  const req = buildRequest(t, m, input, opt);
  return {t, req, via};
}

/** --via, else the target's restVia, else local */
export function viaOf(t, opt) {
  const via = String(opt.via && opt.via !== true ? opt.via : t.restVia || 'local').toLowerCase();
  if (via !== 'device' && via !== 'local') fail(`--via device|local (got ${via})`);
  return via;
}

/**
 * Maximo REST for mdt commands (mdt manage ...): JSON in, parsed JSON out, errors as
 * MdtError. Via device, one tunnel serves every request of the session (renewed before
 * the relay's own time limit); close() removes it. Nothing is sent before request().
 */
export function restSession(cfg, opt = {}) {
  const t = pickTarget(opt.target);
  const via = viaOf(t, opt);
  const mask = masker(secretsOf(t));
  let dev = null;
  let tn = null;
  let opened = 0;
  const onSignal = () => {
    tn?.close();
    process.exit(130);
  };
  const close = () => {
    tn?.close();
    tn = null;
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
  };
  const tunnel = async () => {
    // a request must end before the relay's `timeout` does
    if (tn && Date.now() - opened > (SESSION_RELAY_S - TIMEOUT_S - 10) * 1000) {
      tn.close();
      tn = null;
    }
    if (tn) return tn;
    dev ??= new Device(cfg, opt).select();
    tn = await openTunnel(dev, t.domain, serverPort(t), SESSION_RELAY_S);
    opened = Date.now();
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    process.once('SIGINT', onSignal);
    process.once('SIGTERM', onSignal);
    note(`tunnel: 127.0.0.1:${tn.lp} -> device ${tn.serial} port ${tn.dp} -> ${t.domain}:${serverPort(t)}`);
    return tn;
  };
  /** {status, json, location}; fails on HTTP >= 400 */
  const request = async (method, input, {data, properties} = {}) => {
    const m = String(method).toUpperCase();
    if (t.readOnly && m !== 'GET') fail(`target ${t.name} is read-only ("readOnly": true in ${rel(t.file)}): GET only. Nothing was sent.`);
    const req = buildRequest(t, m, input, {data: data === undefined ? undefined : JSON.stringify(data), properties});
    const res = via === 'device' ? curlRest(t, req, mask, await tunnel()) : curlRest(t, req, mask);
    if (!res.status) fail(`no response: ${res.error || 'request failed'}`);
    const text = String(res.body ?? '');
    let json = null;
    try {
      json = text.trim() ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    if (res.status >= 400) {
      const msg = maximoError(text);
      fail(`${m} ${mask(input)}: HTTP ${res.status}${msg ? `: ${msg}` : text.trim() ? `: ${text.trim().slice(0, 300)}` : ''}`);
    }
    return {status: res.status, json, location: res.location};
  };
  return {target: t, via, request, close};
}

export async function sendRest(cfg, {t, req, via}, opt) {
  const mask = masker(secretsOf(t));
  if (opt['dry-run']) return dryRun(t, req, via, mask);
  const res = via === 'device' ? await viaDevice(cfg, t, req, opt, mask) : curlRest(t, req, mask);
  printResponse(res, opt);
}

/** the server's port: the target's, or the protocol's default */
export const serverPort = t => Number(t.port) || (String(t.protocol).toLowerCase() === 'http' ? 80 : 443);

function dryRun(t, req, via, mask) {
  const sentAs = req.httpMethod !== req.method ? ` (sent as ${req.httpMethod})` : '';
  console.log(`${req.method}${sentAs} ${mask(req.url)}`);
  for (const h of req.headers) console.log(`  ${mask(h)}`);
  if (req.body) console.log(`  body ${req.body}`);
  const tls = t.cacert ? `, --cacert ${t.cacert}` : t.insecure ? ', -k (insecure)' : '';
  const tunnel = `relay on the device to ${t.domain}:${serverPort(t)} + adb forward, curl --connect-to ${t.domain}:${serverPort(t)}:127.0.0.1:<local port>`;
  console.log(`target ${t.name}, via ${via}${via === 'device' ? ` (${tunnel})` : ''}${tls}`);
  if (req.auth.missing) console.error(c.yellow(`[mdt] ${req.auth.missing}`));
  note('dry run: nothing sent');
}

function printResponse(res, opt) {
  if (!res.status) fail(`no response: ${res.error || 'request failed'}`);
  note(`HTTP ${res.status} in ${((res.ms || 0) / 1000).toFixed(2)}s${res.location ? `  Location: ${res.location}` : ''}`);
  const text = String(res.body ?? '');
  let json;
  try {
    json = text.trim() ? JSON.parse(text) : undefined;
  } catch {
    json = undefined;
  }
  if (opt.raw) {
    if (text) process.stdout.write(text.endsWith('\n') ? text : `${text}\n`);
  } else if (json !== undefined) console.log(JSON.stringify(json, null, 2));
  else if (text.trim()) console.log(text.length > 4000 ? `${text.slice(0, 4000)}\n...(${text.length} chars: --raw prints all)` : text);
  if (res.status >= 400) {
    const msg = maximoError(text);
    fail(`HTTP ${res.status}${msg ? `: ${msg}` : ''}`);
  }
}

/** "message (reasonCode)" of a Maximo error body, lean ({Error}) or OSLC ({oslc:Error}); null if it isn't one */
export function maximoError(text) {
  let j;
  try {
    j = JSON.parse(text);
  } catch {
    return null;
  }
  const e = j && typeof j === 'object' ? j.Error || j['oslc:Error'] || j.error : null;
  if (!e || typeof e !== 'object') return null;
  const message = String(e.message || e['oslc:message'] || '');
  const reason = e.reasonCode || e['spi:reasonCode'];
  return [message, reason && !message.includes(reason) ? `(${reason})` : ''].filter(Boolean).join(' ') || null;
}

// ---------------------------------------------------------------- curl (both ways)

/** the request with curl; tunnel = {lp, serial} when it goes through the device */
function curlRest(t, req, mask, tunnel = null) {
  note(`${req.method} ${mask(req.url)} via ${tunnel ? `device ${tunnel.serial}` : 'local'} (${req.auth.kind})`);
  const outFile = path.join(P.tmp, `rest-${process.pid}.out`);
  const inFile = path.join(P.tmp, `rest-${process.pid}.in`);
  const args = ['-sS', '-g', '--connect-timeout', '15', '--max-time', String(TIMEOUT_S), '-o', outFile, '-w', '%{http_code} %{time_total} %header{location}'];
  if (tunnel) args.push('--connect-to', `${t.domain}:${serverPort(t)}:127.0.0.1:${tunnel.lp}`);
  try {
    if (req.body !== null) {
      fs.mkdirSync(P.tmp, {recursive: true});
      fs.writeFileSync(inFile, req.body);
      args.push('--data-binary', `@${inFile}`);
    }
    const r = curlK({method: req.httpMethod, url: req.url, headers: req.headers}, args, tlsArgs(t));
    if (r.status !== 0) fail(curlError(t, r, mask, !!tunnel));
    const [code, secs, location] = mask(r.stdout).trim().split(/\s+/);
    return {status: Number(code), ms: Number(secs) * 1000, location, body: fs.existsSync(outFile) ? mask(fs.readFileSync(outFile, 'utf8')) : ''};
  } finally {
    for (const f of [outFile, inFile]) fs.rmSync(f, {force: true});
  }
}

function curlError(t, r, mask, viaDev) {
  const msg = mask(String(r.stderr || '').trim()).replace(/^curl: /, '') || 'no detail';
  const tlsTrust = /SEC_E_UNTRUSTED_ROOT|SEC_E_CERT|CERT_E_|CRYPT_E_|certificate|issuer/i.test(msg);
  let hint = '';
  if (tlsTrust || r.status === 60) {
    hint = `\n  TLS: this PC does not trust the server's certificate. Put the CA (PEM) into "cacert" in ${rel(t.file)}, or "insecure": true (test clusters only)`;
  } else if (viaDev && [7, 28, 35, 52, 56].includes(r.status)) {
    hint = `\n  through the device: the relay on the device got no connection to ${t.domain}:${serverPort(t)}. Is the device on the customer network/VPN?`;
  } else if (!viaDev && [6, 7, 28].includes(r.status)) {
    const where = {6: `${t.domain} does not resolve from this PC`, 7: `no connection to ${t.domain}`, 28: `no answer from ${t.domain} in time`}[r.status];
    hint = `\n  ${where}: not on the customer network/VPN? Send it through the device: --via device (or "restVia": "device" in ${rel(t.file)})`;
  }
  return `curl exit ${r.status}: ${msg}${hint}`;
}

// ---------------------------------------------------------------- via device: the tunnel

const sleep = ms => new Promise(res => setTimeout(res, ms));

/** TCP ports something listens on, on the device (IPv4 and IPv6) */
function listening(dev) {
  const out = dev.cap(['shell', 'cat /proc/net/tcp /proc/net/tcp6'], {allowFail: true}).stdout || '';
  const ports = new Set();
  for (const m of out.matchAll(/^\s*\d+:\s+[0-9A-F]+:([0-9A-F]{4})\s+[0-9A-F]+:[0-9A-F]{4}\s+0A\s/gim)) ports.add(parseInt(m[1], 16));
  return ports;
}

/** the relay's command line (bounded by timeout), and a pkill pattern for it that doesn't match the pkill's own shell */
const relayCmd = (dp, host, port, lifetime = RELAY_LIFETIME_S) => `timeout ${lifetime} toybox nc -L -s 127.0.0.1 -p ${dp} toybox nc ${host} ${port}`;
const relayPattern = dp => `nc -L -s 127.0.0.1 -p ${String(dp).slice(0, -1)}[${String(dp).slice(-1)}] `;

/** relay on the device + adb forward: {serial, dp, lp, close()}. Nothing on the device changes but these two. */
export async function openTunnel(dev, host, port, lifetime = RELAY_LIFETIME_S) {
  const busy = listening(dev);
  let dp;
  do dp = 20000 + Math.floor(Math.random() * 10000);
  while (busy.has(dp));
  const child = spawn(dev.adb, dev.args(['shell', relayCmd(dp, host, port, lifetime)]), {stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true});
  let stderr = '';
  let exited = null;
  child.stderr.on('data', d => (stderr += d));
  child.on('exit', code => (exited = code ?? 'killed'));
  child.on('error', e => (exited = e.message));
  const tn = {serial: dev.serial, dp, lp: null};
  let closed = false;
  // synchronous, so that it also works from a signal handler; idempotent
  tn.close = () => {
    if (closed) return;
    closed = true;
    if (tn.lp) dev.cap(['forward', '--remove', `tcp:${tn.lp}`], {allowFail: true});
    if (exited === null) child.kill(); // adbd ends the relay when its shell goes away
    dev.cap(['shell', `pkill -f '${relayPattern(dp)}'`], {allowFail: true}); // and if it didn't: no listener stays behind
  };
  try {
    const t0 = Date.now();
    while (!listening(dev).has(dp)) {
      if (exited !== null) fail(`the relay on the device stopped: ${stderr.trim() || `exit ${exited}`}`);
      if (Date.now() - t0 > RELAY_WAIT_MS) fail(`the relay on the device does not listen on port ${dp} after ${RELAY_WAIT_MS / 1000}s${stderr.trim() ? `: ${stderr.trim()}` : ''}`);
      await sleep(150);
    }
    const r = dev.cap(['forward', 'tcp:0', `tcp:${dp}`], {allowFail: true});
    tn.lp = Number(String(r.stdout).trim());
    if (r.status !== 0 || !tn.lp) fail(`adb forward failed: ${String(r.stderr || r.stdout).trim()}`);
    return tn;
  } catch (e) {
    tn.close();
    throw e;
  }
}

async function viaDevice(cfg, t, req, opt, mask) {
  const dev = new Device(cfg, opt).select();
  const port = serverPort(t);
  const tn = await openTunnel(dev, t.domain, port);
  const onSignal = () => {
    tn.close();
    process.exit(130);
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  try {
    note(`tunnel: 127.0.0.1:${tn.lp} -> device ${tn.serial} port ${tn.dp} -> ${t.domain}:${port}`);
    return curlRest(t, req, mask, tn);
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    tn.close();
  }
}
