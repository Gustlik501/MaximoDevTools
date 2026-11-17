// mdt rest: Maximo REST with a target's API key (targets/<name>.json), sent from
// the PC (curl, like mdt upload) or from the device: inside the Navigator WebView
// over DevTools, for when only the device reaches Maximo (customer VPN).
//
//   GET     as is
//   POST    creates (JSON body)
//   PATCH   POST + x-method-override: PATCH + patchtype: MERGE
//   DELETE  POST + x-method-override: DELETE
//
// Policy key `rest` (GET = read, anything else = write). A target with
// "readOnly": true refuses everything but GET, whatever the policy.
//
// via device: window.defaultFetch (Maximo Mobile's native fetch: no CORS) with the
// apikey header. It also sends the WebView's session cookies, so an identity
// guard runs first: whoami through it must answer as the key owner (whoami through
// XMLHttpRequest + ?apikey=, which carries no session). If it answers as the device
// user, GET falls back to XMLHttpRequest and writes are refused. The guard also
// checks that the device's own session still answers as the device user afterwards.
import fs from 'node:fs';
import path from 'node:path';
import {Device} from './device.mjs';
import {Cdp} from './drive.mjs';
import {P, c, fail, rel} from './util.mjs';
import {curlK, masker, maxauthOf, maximoBase, readTarget, secretsOf, targetNames} from './target.mjs';

export const METHODS = ['GET', 'POST', 'PATCH', 'DELETE'];
export const USAGE =
  "usage: mdt rest GET|POST|PATCH|DELETE <path> [--target T] [--data '<json>' | --data @file.json] [--action wsmethod:X] [--properties a,b] [--via device|local] [--serial S] [--raw] [--dry-run]";
const TIMEOUT_S = 120; // one request
const GUARD_TIMEOUT_S = 30; // each whoami of the identity guard

// stdout carries the response only; everything else goes to stderr
const note = (...a) => console.error(c.dim('[mdt]'), ...a);
const loud = msg => console.error(c.yellow(`[mdt] ${msg}`));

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
  if (m === 'DELETE') headers.push('x-method-override: DELETE');
  if (opt.properties !== undefined) headers.push(`properties: ${opt.properties}`);
  return {
    method: m,
    httpMethod: m === 'GET' ? 'GET' : 'POST',
    url: `${maximoBase(t)}/${auth.api}/${q}`,
    headers,
    body: m === 'GET' ? null : (body ?? ''),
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
  const via = String(opt.via && opt.via !== true ? opt.via : t.restVia || 'local').toLowerCase();
  if (via !== 'device' && via !== 'local') fail(`--via device|local (got ${via})`);
  const req = buildRequest(t, m, input, opt);
  if (via === 'device' && !t.apikey && !opt['dry-run']) fail(`--via device needs "apikey" in ${rel(t.file)} (userName + password works --via local only)`);
  return {t, req, via};
}

export async function sendRest(cfg, {t, req, via}, opt) {
  const mask = masker(secretsOf(t));
  if (opt['dry-run']) return dryRun(t, req, via, mask);
  const res = via === 'device' ? await viaDevice(cfg, t, req, opt, mask) : viaLocal(t, req, mask);
  printResponse(res, opt);
}

function dryRun(t, req, via, mask) {
  const sentAs = req.httpMethod !== req.method ? ` (sent as ${req.httpMethod})` : '';
  console.log(`${req.method}${sentAs} ${mask(req.url)}`);
  for (const h of req.headers) console.log(`  ${mask(h)}`);
  if (req.body) console.log(`  body ${req.body}`);
  console.log(
    `target ${t.name}, via ${via}${via === 'device' ? ' (window.defaultFetch after the identity guard; GET falls back to XMLHttpRequest if Maximo answers as the device user)' : ''}`
  );
  if (req.auth.missing) loud(req.auth.missing);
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

// ---------------------------------------------------------------- via local: curl

function viaLocal(t, req, mask) {
  note(`${req.method} ${mask(req.url)} via local (${req.auth.kind})`);
  const outFile = path.join(P.tmp, `rest-${process.pid}.out`);
  const inFile = path.join(P.tmp, `rest-${process.pid}.in`);
  const args = ['-sS', '-g', '--connect-timeout', '15', '--max-time', String(TIMEOUT_S), '-o', outFile, '-w', '%{http_code} %{time_total} %header{location}'];
  try {
    if (req.body !== null) {
      fs.mkdirSync(P.tmp, {recursive: true});
      fs.writeFileSync(inFile, req.body);
      args.push('--data-binary', `@${inFile}`);
    }
    const r = curlK({method: req.httpMethod, url: req.url, headers: req.headers}, args, {insecure: !!t.insecure});
    if (r.status !== 0) fail(curlError(t, r, mask));
    const [code, secs, location] = mask(r.stdout).trim().split(/\s+/);
    return {status: Number(code), ms: Number(secs) * 1000, location, body: fs.existsSync(outFile) ? mask(fs.readFileSync(outFile, 'utf8')) : ''};
  } finally {
    for (const f of [outFile, inFile]) fs.rmSync(f, {force: true});
  }
}

function curlError(t, r, mask) {
  const msg = mask(String(r.stderr || '').trim()).replace(/^curl: /, '') || 'no detail';
  const where = {6: `${t.domain} does not resolve from this PC`, 7: `no connection to ${t.domain}`, 28: `no answer from ${t.domain} in time`}[r.status];
  const hint = where
    ? `\n  ${where}: not on the customer network/VPN? Send it from the device: --via device (or "restVia": "device" in ${rel(t.file)})`
    : r.status === 60
      ? '\n  TLS certificate not trusted: "insecure": true in the target (self-signed test clusters only)'
      : '';
  return `curl exit ${r.status}: ${msg}${hint}`;
}

// ---------------------------------------------------------------- via device: Navigator WebView

// page-side helpers, put in front of each page script (A = arguments)
const PAGE_LIB = `
const __fetch = async (url, init) => {
  if (typeof window.defaultFetch !== 'function') return {status: 0, error: 'window.defaultFetch is missing in the Navigator page'};
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(new Error('timeout after ' + A.timeout / 1000 + 's')), A.timeout);
  const t0 = Date.now();
  try {
    const r = await window.defaultFetch(url, Object.assign({}, init, {signal: ctl.signal}));
    const body = await r.text();
    return {status: r.status, body, location: (r.headers && r.headers.get('location')) || undefined, ms: Date.now() - t0};
  } catch (e) {
    return {status: 0, error: String((e && e.message) || e)};
  } finally {
    clearTimeout(timer);
  }
};
const __xhr = url => new Promise(res => {
  const t0 = Date.now();
  const x = new XMLHttpRequest();
  x.open('GET', url);
  x.setRequestHeader('Accept', 'application/json');
  x.timeout = A.timeout;
  x.onload = () => res({status: x.status, body: x.responseText, ms: Date.now() - t0});
  x.onerror = () => res({status: 0, error: 'XMLHttpRequest failed (network or CORS)'});
  x.ontimeout = () => res({status: 0, error: 'timeout after ' + A.timeout / 1000 + 's'});
  x.send();
});
const __who = r => {
  if (r.status !== 200) return {status: r.status, error: r.error || String(r.body || '').slice(0, 2000)};
  try {
    const j = JSON.parse(r.body);
    return {status: 200, userName: j.userName, loginID: j.loginID, personid: j.personid};
  } catch (e) {
    return {status: 200, error: 'whoami did not answer JSON'};
  }
};
const __session = async () => __who(await __fetch(A.base + '/whoami?lean=1', {method: 'GET', headers: {accept: 'application/json'}}));
`;

// device session, key owner (XHR: no cookies sent or stored), the key through defaultFetch, device session again.
// If the server answered the session-less whoami with anything but 200 (an invalid key is a 400),
// the key is not sent along with the session at all.
const GUARD = `
const sessionBefore = await __session();
const owner = __who(await __xhr(A.base + '/whoami?lean=1&apikey=' + encodeURIComponent(A.key)));
if (owner.status !== 0 && owner.status !== 200) return {sessionBefore, owner};
const fetched = __who(await __fetch(A.base + '/whoami?lean=1', {method: 'GET', headers: {apikey: A.key, accept: 'application/json'}}));
const sessionAfter = await __session();
return {sessionBefore, owner, fetched, sessionAfter};
`;

const FETCH = `
const r = await __fetch(A.url, {method: A.method, headers: A.headers, body: A.body === null ? undefined : A.body});
r.sessionAfter = await __session();
return r;
`;

const XHR = 'return await __xhr(A.url);';

/** evaluate a page script in the Navigator window; secrets masked in everything that comes back */
async function inPage(s, script, args, timeoutS, mask) {
  const expr = `(async () => { const A = ${JSON.stringify({...args, timeout: timeoutS * 1000})}; ${PAGE_LIB}
try { ${script} } catch (e) { return {pageError: String((e && e.stack) || e)}; } })()`;
  let r;
  try {
    r = await s.evaluate(expr, (timeoutS * 4 + 30) * 1000);
  } catch (e) {
    fail(mask(e.message));
  }
  r = JSON.parse(mask(JSON.stringify(r ?? null)));
  if (!r) fail('no answer from the Navigator page');
  if (r.pageError) fail(`page error: ${r.pageError}`);
  return r;
}

const loginOf = w => {
  const id = w && w.status === 200 ? w.userName || w.loginID || w.personid : null;
  return id ? String(id).toUpperCase() : null;
};

/** one whoami result in words: the login, or what went wrong */
const whoText = w => {
  if (!w) return 'not asked';
  if (loginOf(w)) return loginOf(w);
  const detail = w.error ? maximoError(w.error) || String(w.error).replace(/\s+/g, ' ').slice(0, 200) : '';
  return `${w.status ? `HTTP ${w.status}` : 'failed'}${detail ? ` (${detail})` : ''}`;
};

/** what the identity guard saw, for the log */
export const guardSummary = g =>
  `identity guard: device session ${whoText(g.sessionBefore)}; key without session (XHR) ${whoText(g.owner)}; key via defaultFetch ${whoText(g.fetched)}; device session after ${whoText(g.sessionAfter)}`;

/** who the key belongs to and whether defaultFetch with the key runs as that user; fails when it can't tell */
export function judgeIdentity(g) {
  const device = loginOf(g.sessionBefore);
  const after = loginOf(g.sessionAfter);
  if (device && after && device !== after) {
    fail(
      `the device's own Maximo session answered as ${device} before the API key request and as ${after} after it: ` +
        `Maximo Mobile may now act as ${after}. Check the app (mdt rest --via device must not be used on this device until this is understood).`
    );
  }
  let owner = loginOf(g.owner);
  const fetched = loginOf(g.fetched);
  if (!owner && fetched && device && fetched !== device) owner = fetched; // the key won over the session
  if (!owner) {
    const st = g.owner?.status;
    const hint = st >= 400 && st < 500 ? ' Is "apikey" in the target right for this server?' : '';
    fail(`cannot tell whom the API key belongs to: whoami with the key answered ${whoText(g.owner)}.${hint} Only whoami was sent.`);
  }
  return {owner, fetched, device, fetchOk: fetched === owner};
}

async function viaDevice(cfg, t, req, opt, mask) {
  const dev = new Device(cfg, opt).ensure();
  const s = await Cdp.open(dev);
  try {
    const base = `${maximoBase(t)}/api`;
    const g = await inPage(s, GUARD, {base, key: t.apikey}, GUARD_TIMEOUT_S, mask);
    note(guardSummary(g));
    const who = judgeIdentity(g);
    if (who.fetchOk) {
      note(`as ${who.owner} via device`);
      note(`${req.method} ${mask(req.url)}`);
      const headers = Object.fromEntries(req.headers.map(h => [h.slice(0, h.indexOf(':')), h.slice(h.indexOf(':') + 1).trim()]));
      const res = await inPage(s, FETCH, {base, url: req.url, method: req.httpMethod, headers, body: req.body}, TIMEOUT_S, mask);
      const after = loginOf(res.sessionAfter);
      if (who.device && after && after !== who.device) {
        loud(`after this request the device's own Maximo session answers as ${after}, not ${who.device}: Maximo Mobile may now act as ${after}. Check the app.`);
      }
      return res;
    }
    const why = who.fetched
      ? `Maximo answers the apikey header from the device as ${who.fetched}${who.fetched === who.device ? ' (the device user)' : ''}, not as the key owner ${who.owner}`
      : 'the request with the apikey header got no usable answer';
    if (req.method !== 'GET') fail(`refused: ${why}. Nothing was sent. Only GET works this way (XMLHttpRequest, no session); writes need --via local from a network that reaches ${t.domain}.`);
    note(`as ${who.owner} via device (XMLHttpRequest: ${why})`);
    note(`${req.method} ${mask(req.url)}`);
    return await inPage(s, XHR, {url: `${req.url}&apikey=${encodeURIComponent(t.apikey)}`}, TIMEOUT_S, mask);
  } finally {
    s.close();
  }
}
