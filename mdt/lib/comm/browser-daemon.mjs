// Detached background daemon for `mdt browser start`:
//   1. Launches local Chrome/Edge with --remote-debugging-port and an isolated profile.
//   2. Attaches CDP Fetch.enable on the page tab so requests under the Manage Graphite
//      app path (/maximo/oslc/graphite/<app>/) are served from local out/<app>/www/
//      while auth redirects (MAS LDAP/SAML/OIDC) and Maximo API calls go to Manage.
//   3. Enforces target.readOnly at the network boundary (blocks non-GET API/OSLC writes).
//   4. Captures recent network traffic and serves a loopback control API for status/reload/switch/stop.
//   5. Via device: runs the proxy that gives the browser the device's network (device-proxy.mjs).
// Without an app (appId null) the browser shows Manage itself and nothing is served locally.
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {DeviceProxy} from './device-proxy.mjs';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.cjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.eot': 'application/vnd.ms-fontobject',
  '.xml': 'application/xml; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.wasm': 'application/wasm'
};

// Matches login / SAML auto-POST / OIDC pages that must render as-is instead of being replaced by index.html.
const LOGIN_HTML_RE = /(?:name=["']SAML(?:Request|Response)["']|j_security_check|oidcclient|\/auth\/login|ibm-mas-login|mas-login|<form[^>]+action=["'][^"']*(?:login|auth|saml))/i;

// Auth endpoints under /<context>/ that may POST even on a readOnly target so login/logout still work.
const AUTH_PATH_RE = /(?:^|\/)(?:login|logout|j_security_check|oidc|auth|whoami)(?:\/|$)/i;

const MAX_NET = 500;

const launchFile = process.argv[2];
if (!launchFile || !fs.existsSync(launchFile)) process.exit(1);
const cfg = JSON.parse(fs.readFileSync(launchFile, 'utf8'));

function log(msg) {
  try {
    fs.mkdirSync(path.dirname(cfg.logFile), {recursive: true});
    fs.appendFileSync(cfg.logFile, `${new Date().toISOString()} ${msg}\n`);
  } catch {
    /* ignore log failures */
  }
}

function spkiHashesFromPem(file) {
  const pem = fs.readFileSync(file, 'utf8');
  const blocks = pem.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) || [];
  return blocks.map(b => {
    const cert = new crypto.X509Certificate(b);
    const der = cert.publicKey.export({type: 'spki', format: 'der'});
    return crypto.createHash('sha256').update(der).digest('base64');
  });
}

function canonicalOrigin(t) {
  const port = t.port && !((t.protocol === 'https' && String(t.port) === '443') || (t.protocol === 'http' && String(t.port) === '80')) ? `:${t.port}` : '';
  return `${t.protocol}://${t.domain}${port}`;
}

function contextPrefix(t) {
  return t.context === '' || t.context === false ? '' : `/${String(t.context || 'maximo').replace(/^\/+|\/+$/g, '')}`;
}

function normalizeGraphiteBase(ctx, customPath) {
  const raw = customPath || `${ctx}/oslc/graphite`;
  const clean = `/${String(raw).replace(/^\/+|\/+$/g, '')}`;
  return clean === '/' ? '' : clean;
}

class DaemonCdp {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    this.listeners = [];
    ws.onmessage = ev => {
      let m;
      try {
        m = JSON.parse(ev.data);
      } catch {
        return;
      }
      if (m.id && this.pending.has(m.id)) {
        const fn = this.pending.get(m.id);
        this.pending.delete(m.id);
        fn(m);
      } else if (m.method) {
        for (const l of this.listeners) l(m);
      }
    };
  }
  send(method, params = {}, timeoutMs = 15000) {
    return new Promise((res, rej) => {
      if (this.ws.readyState !== WebSocket.OPEN) return rej(new Error('CDP socket closed'));
      const id = ++this.id;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rej(new Error(`CDP timeout: ${method}`));
      }, timeoutMs);
      this.pending.set(id, m => {
        clearTimeout(timer);
        res(m);
      });
      this.ws.send(JSON.stringify({id, method, params}));
    });
  }
  on(fn) {
    this.listeners.push(fn);
  }
}

async function waitForChrome(cdpPort, chromeProc, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (chromeProc.exitCode !== null) throw new Error(`browser exited immediately (code ${chromeProc.exitCode})`);
    try {
      const r = await fetch(`http://127.0.0.1:${cdpPort}/json/list`, {signal: AbortSignal.timeout(1000)});
      if (r.ok) {
        const list = await r.json();
        const page = list.find(t => t.type === 'page' && t.webSocketDebuggerUrl);
        if (page) return page;
      }
    } catch {
      /* still starting */
    }
    await new Promise(r => setTimeout(r, 200));
  }
  throw new Error('timed out waiting for browser DevTools port');
}

// ---------------------------------------------------------------- state

const origin = canonicalOrigin(cfg.target);
const ctx = contextPrefix(cfg.target);

const state = {
  appId: cfg.appId,
  wwwDir: cfg.wwwDir,
  urlPath: cfg.urlPath || (cfg.appId && cfg.target.graphitePath) || null, // app: the Graphite base path; no app: the page to open
  buildMeta: cfg.buildMeta || null,
  currentUrl: 'about:blank',
  targetId: null,
  chromePid: null,
  startedAt: new Date().toISOString(),
  stats: {localServed: 0, passthrough: 0, blockedWrites: 0, errors: 0}
};

// target.loginUrl: the login page to use instead of the identity provider MAS picks by default
// (e.g. LDAP where SAML is the default). When the page leaves Manage for a login, go there, once
// per login. A login page opened directly ends on the MAS home page: from there, go on to where
// the session starts. Reaching Manage arms it again (session expired, logout).
/** loginUrl's page with (at least) loginUrl's parameters: /login/ alone may still go to another provider */
function isLoginPage(url) {
  const [is, want] = [new URL(url), new URL(cfg.target.loginUrl)];
  return is.origin === want.origin && is.pathname === want.pathname && [...want.searchParams].every(([k, v]) => is.searchParams.get(k) === v);
}

/** the MAS home page (home.<mas domain>, <workspace>.home.<mas domain>); before the login it only redirects */
function isMasHome(url) {
  const home = new URL(cfg.target.loginUrl).hostname.replace(/^auth\./, 'home.');
  const {hostname} = new URL(url);
  return home.startsWith('home.') && (hostname === home || hostname.endsWith(`.${home}`));
}

let loginArmed = !!cfg.target.loginUrl;
let loginPending = false; // on loginUrl, not back yet
function redirectLogin(cdp, url) {
  if (!cfg.target.loginUrl || !/^https?:/i.test(url)) return;
  if (new URL(url).origin === origin) {
    loginArmed = true;
    loginPending = false;
    return;
  }
  if (loginPending && isMasHome(url)) {
    loginPending = false;
    log(`login done: ${url.split(/[?#]/)[0]} -> ${entryUrl()}`);
    cdp.send('Page.navigate', {url: entryUrl()}, 60000).catch(e => log(`login return error: ${e.message}`));
    return;
  }
  if (!loginArmed) return;
  loginArmed = false;
  loginPending = true;
  if (isLoginPage(url)) return; // already there
  log(`login: ${url.split(/[?#]/)[0]} -> ${cfg.target.loginUrl}`);
  cdp.send('Page.navigate', {url: cfg.target.loginUrl}, 60000).catch(e => log(`login navigate error: ${e.message}`));
}

/** where the session starts: the app, or without one the Manage page (or full URL) in urlPath */
function entryUrl() {
  return state.appId ? appPaths().url : new URL(state.urlPath || `${ctx}/`, origin).href;
}

function appPaths() {
  const base = normalizeGraphiteBase(ctx, state.urlPath);
  const prefix = `${base}/${state.appId}/`;
  const bare = `${base}/${state.appId}`;
  const url = `${origin}${prefix}index.html`;
  return {base, prefix, bare, url};
}

// Network ring buffer
const netLog = [];
const netById = new Map();

function pushNet(entry) {
  netLog.push(entry);
  if (netLog.length > MAX_NET) {
    const dropped = netLog.shift();
    if (dropped?._id) netById.delete(dropped._id);
  }
}

function resolveLocalFile(wwwDir, relPath) {
  let decoded;
  try {
    decoded = decodeURIComponent(relPath);
  } catch {
    return null;
  }
  const clean = decoded.replace(/^\/+/, '');
  const root = path.resolve(wwwDir);
  const full = path.resolve(root, clean);
  if (full !== root && !full.startsWith(root + path.sep)) return null;
  if (!fs.existsSync(full) || !fs.statSync(full).isFile()) return null;
  return full;
}

function isReadOnlyBlocked(urlObj, method) {
  if (!cfg.target.readOnly) return false;
  if (urlObj.origin !== origin) return false;
  const p = urlObj.pathname;
  const apiPrefix = `${ctx}/api/`;
  const oslcPrefix = `${ctx}/oslc/`;
  if (!p.startsWith(apiPrefix) && !p.startsWith(oslcPrefix)) return false;
  if (state.appId && p.startsWith(appPaths().prefix)) return false;
  if (AUTH_PATH_RE.test(p)) return false;
  const upper = String(method || 'GET').toUpperCase();
  if (!['GET', 'HEAD', 'OPTIONS'].includes(upper)) return true;
  if (/[?&]action=wsmethod:/i.test(urlObj.search)) return true;
  return false;
}

function fetchPatterns() {
  const patterns = [];
  if (state.appId) {
    const {prefix, bare} = appPaths();
    patterns.push(
      {urlPattern: `${origin}${prefix}*`, requestStage: 'Request'},
      {urlPattern: `${origin}${bare}`, resourceType: 'Document', requestStage: 'Response'},
      {urlPattern: `${origin}${prefix}`, resourceType: 'Document', requestStage: 'Response'},
      {urlPattern: `${origin}${prefix}index.html*`, resourceType: 'Document', requestStage: 'Response'}
    );
  }
  if (cfg.target.readOnly) {
    patterns.push({urlPattern: `${origin}${ctx || ''}/*`, requestStage: 'Request'});
  }
  return patterns;
}

/** an empty pattern list would mean "every request": without patterns nothing is intercepted */
function applyFetchPatterns(cdp) {
  const patterns = fetchPatterns();
  return patterns.length ? cdp.send('Fetch.enable', {patterns}) : cdp.send('Fetch.disable');
}

function isAppEntryPath(pathname) {
  const {prefix, bare} = appPaths();
  return pathname === bare || pathname === prefix || pathname === `${prefix}index.html`;
}

async function fulfillFile(cdp, requestId, filePath, method, url, resourceType) {
  const buf = fs.readFileSync(filePath);
  const ext = path.extname(filePath).toLowerCase();
  const mime = MIME[ext] || 'application/octet-stream';
  await cdp.send(
    'Fetch.fulfillRequest',
    {
      requestId,
      responseCode: 200,
      responseHeaders: [
        {name: 'Content-Type', value: mime},
        {name: 'Cache-Control', value: 'no-store, no-cache, must-revalidate'},
        {name: 'X-Mdt-Local', value: '1'}
      ],
      body: buf.toString('base64')
    },
    30000
  );
  state.stats.localServed++;
}

function headerValue(headers, name) {
  const want = name.toLowerCase();
  const hit = (headers || []).find(h => String(h.name || '').toLowerCase() === want);
  return hit ? String(hit.value || '') : '';
}

async function handlePaused(cdp, p) {
  const {requestId, request, resourceType, responseStatusCode, responseErrorReason, responseHeaders} = p;
  const isResponseStage = responseStatusCode !== undefined || responseErrorReason !== undefined;
  const method = request?.method || 'GET';
  const url = request?.url || '';
  let urlObj;
  try {
    urlObj = new URL(url);
  } catch {
    return cdp.send(isResponseStage ? 'Fetch.continueResponse' : 'Fetch.continueRequest', {requestId});
  }

  try {
    if (isResponseStage) {
      if (responseErrorReason) {
        state.stats.passthrough++;
        return await cdp.send('Fetch.continueResponse', {requestId});
      }
      // Let redirects (MAS OIDC / SAML / LDAP) and 401 challenges pass through natively.
      if ((responseStatusCode >= 300 && responseStatusCode < 400) || responseStatusCode === 401) {
        log(`auth passthrough (${responseStatusCode}) ${url}`);
        state.stats.passthrough++;
        return await cdp.send('Fetch.continueResponse', {requestId});
      }
      // If server returned 200 with an HTML login/SAML form, let it render.
      if (responseStatusCode >= 200 && responseStatusCode < 300 && /html/i.test(headerValue(responseHeaders, 'content-type'))) {
        try {
          const bodyRes = await cdp.send('Fetch.getResponseBody', {requestId}, 5000);
          const raw = bodyRes.result?.body || '';
          const text = bodyRes.result?.base64Encoded ? Buffer.from(raw, 'base64').toString('utf8') : raw;
          if (LOGIN_HTML_RE.test(text.slice(0, 65536))) {
            log(`login HTML passthrough (${responseStatusCode}) ${url}`);
            state.stats.passthrough++;
            return await cdp.send('Fetch.continueResponse', {requestId});
          }
        } catch (e) {
          log(`getResponseBody skipped: ${e.message}`);
        }
      }
      const indexFile = resolveLocalFile(state.wwwDir, 'index.html');
      if (indexFile) {
        log(`serve local index.html (server was ${responseStatusCode}) ${url}`);
        return await fulfillFile(cdp, requestId, indexFile, method, url, resourceType);
      }
      state.stats.passthrough++;
      return await cdp.send('Fetch.continueResponse', {requestId});
    }

    // Request stage
    if (isReadOnlyBlocked(urlObj, method)) {
      log(`BLOCKED readOnly ${method} ${url}`);
      state.stats.blockedWrites++;
      const msg = JSON.stringify({Error: {message: `Blocked by mdt browser: target "${cfg.target.name}" has readOnly: true`}});
      return await cdp.send('Fetch.fulfillRequest', {
        requestId,
        responseCode: 403,
        responseHeaders: [
          {name: 'Content-Type', value: 'application/json; charset=utf-8'},
          {name: 'X-Mdt-Blocked', value: 'readOnly'}
        ],
        body: Buffer.from(msg, 'utf8').toString('base64')
      });
    }

    if (state.appId && urlObj.origin === origin) {
      const {prefix} = appPaths();
      // Let Document requests for the app entry pass to Manage so Response stage sees auth redirects.
      if (resourceType === 'Document' && isAppEntryPath(urlObj.pathname)) {
        return await cdp.send('Fetch.continueRequest', {requestId});
      }
      if (urlObj.pathname.startsWith(prefix)) {
        const relPath = urlObj.pathname.slice(prefix.length) || 'index.html';
        const localFile = resolveLocalFile(state.wwwDir, relPath);
        if (localFile) {
          return await fulfillFile(cdp, requestId, localFile, method, url, resourceType);
        }
      }
    }

    state.stats.passthrough++;
    return await cdp.send('Fetch.continueRequest', {requestId});
  } catch (e) {
    state.stats.errors++;
    log(`fetch handler error for ${url}: ${e.message}`);
    try {
      await cdp.send(isResponseStage ? 'Fetch.continueResponse' : 'Fetch.continueRequest', {requestId});
    } catch {
      /* ignore */
    }
  }
}

function writeSession() {
  const data = {
    daemonPid: process.pid,
    chromePid: state.chromePid,
    cdpPort: cfg.cdpPort,
    ctrlPort: cfg.ctrlPort,
    targetId: state.targetId,
    appId: state.appId,
    wwwDir: state.wwwDir,
    urlPath: state.urlPath,
    targetName: cfg.target.name,
    targetReadOnly: !!cfg.target.readOnly,
    via: cfg.device ? 'device' : 'local',
    appUrl: entryUrl(),
    profileDir: cfg.profileDir,
    viewport: cfg.viewport || null,
    headless: !!cfg.headless,
    buildMeta: state.buildMeta,
    startedAt: state.startedAt
  };
  fs.mkdirSync(path.dirname(cfg.sessionFile), {recursive: true});
  const tmp = `${cfg.sessionFile}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`);
  fs.renameSync(tmp, cfg.sessionFile);
}

function removeSession() {
  try {
    const cur = JSON.parse(fs.readFileSync(cfg.sessionFile, 'utf8'));
    if (cur.daemonPid === process.pid) fs.rmSync(cfg.sessionFile, {force: true});
  } catch {
    /* already gone */
  }
}

async function readBody(req) {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  return raw ? JSON.parse(raw) : {};
}

let proxy = null; // via device

async function main() {
  fs.mkdirSync(cfg.profileDir, {recursive: true});
  if (cfg.device) {
    proxy = new DeviceProxy({...cfg.device, log});
    await proxy.start();
  }

  const chromeArgs = [
    `--remote-debugging-port=${cfg.cdpPort}`,
    `--user-data-dir=${cfg.profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-sync'
  ];
  if (cfg.headless) chromeArgs.push('--headless=new');
  if (cfg.viewport) chromeArgs.push(`--window-size=${cfg.viewport.width + 40},${cfg.viewport.height + 120}`);
  else chromeArgs.push('--window-size=1280,900');

  if (cfg.target.cacert) {
    try {
      const hashes = spkiHashesFromPem(cfg.target.cacert);
      if (hashes.length) chromeArgs.push(`--ignore-certificate-errors-spki-list=${hashes.join(',')}`);
    } catch (e) {
      log(`failed to extract SPKI from cacert: ${e.message}`);
    }
  } else if (cfg.target.insecure) {
    chromeArgs.push('--ignore-certificate-errors');
  }
  // every request of this browser, and every name lookup, through the device; no fallback to the PC's network
  if (proxy) chromeArgs.push(`--proxy-server=http://127.0.0.1:${proxy.port}`);
  chromeArgs.push('about:blank');

  log(`spawning browser: ${cfg.chromeExe} (cdp=${cfg.cdpPort}, ctrl=${cfg.ctrlPort}, app=${state.appId || '-'}, target=${cfg.target.name}, via=${proxy ? `device ${cfg.device.serial}` : 'local'})`);
  const chrome = spawn(cfg.chromeExe, chromeArgs, {stdio: 'ignore'});
  state.chromePid = chrome.pid;

  let shuttingDown = false;
  let server = null;
  let cdp = null;

  const shutdown = async (reason = 'stop') => {
    if (shuttingDown) return;
    shuttingDown = true;
    log(`shutting down (${reason})`);
    try {
      if (cdp && cdp.ws.readyState === WebSocket.OPEN) {
        await Promise.race([cdp.send('Browser.close').catch(() => {}), new Promise(r => setTimeout(r, 1500))]);
        cdp.ws.close();
      }
    } catch {
      /* ignore */
    }
    try {
      server?.close();
    } catch {
      /* ignore */
    }
    if (chrome.exitCode === null) {
      try {
        chrome.kill();
      } catch {
        /* ignore */
      }
    }
    await proxy?.close().catch(e => log(`proxy close: ${e.message}`));
    removeSession();
    process.exit(0);
  };

  chrome.on('exit', code => {
    log(`browser exited (code ${code})`);
    shutdown('chrome-exit');
  });
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  const page = await waitForChrome(cfg.cdpPort, chrome);
  state.targetId = page.id;

  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => {
    ws.onopen = res;
    ws.onerror = () => rej(new Error('daemon CDP websocket failed'));
  });
  ws.onclose = () => {
    if (!shuttingDown) {
      log('page target closed');
      shutdown('page-closed');
    }
  };
  cdp = new DaemonCdp(ws);

  cdp.on(m => {
    if (m.method === 'Fetch.requestPaused') {
      handlePaused(cdp, m.params);
    } else if (m.method === 'Page.frameNavigated' && !m.params.frame?.parentId) {
      state.currentUrl = m.params.frame.url;
      redirectLogin(cdp, m.params.frame.url);
    } else if (m.method === 'Network.requestWillBeSent') {
      const p = m.params;
      const entry = {
        _id: p.requestId,
        _t0: Date.now(),
        ts: new Date().toISOString(),
        method: p.request?.method || 'GET',
        url: p.request?.url || '',
        type: p.type || 'Other',
        status: null,
        source: 'server'
      };
      netById.set(p.requestId, entry);
      pushNet(entry);
    } else if (m.method === 'Network.responseReceived') {
      const p = m.params;
      const entry = netById.get(p.requestId);
      if (entry) {
        entry.status = p.response?.status ?? null;
        entry.mimeType = p.response?.mimeType || undefined;
        entry.durationMs = Date.now() - entry._t0;
        const hdrs = p.response?.headers || {};
        if (hdrs['X-Mdt-Local'] || hdrs['x-mdt-local']) entry.source = 'local';
        if (hdrs['X-Mdt-Blocked'] || hdrs['x-mdt-blocked']) entry.source = 'blocked';
      }
    } else if (m.method === 'Network.loadingFailed') {
      const p = m.params;
      const entry = netById.get(p.requestId);
      if (entry) {
        entry.error = p.errorText || 'failed';
        entry.durationMs = Date.now() - entry._t0;
      }
    }
  });

  await cdp.send('Page.enable');
  await cdp.send('Network.enable');
  await cdp.send('Network.setCacheDisabled', {cacheDisabled: true});
  await cdp.send('Network.setBypassServiceWorker', {bypass: true});
  if (cfg.viewport) {
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: cfg.viewport.width,
      height: cfg.viewport.height,
      deviceScaleFactor: cfg.viewport.deviceScaleFactor || 1,
      mobile: !!cfg.viewport.mobile
    });
  }
  await applyFetchPatterns(cdp);

  const startUrl = entryUrl();
  state.currentUrl = startUrl;

  server = http.createServer(async (req, res) => {
    const json = (code, obj) => {
      res.writeHead(code, {'Content-Type': 'application/json; charset=utf-8'});
      res.end(JSON.stringify(obj));
    };
    try {
      const u = new URL(req.url, `http://127.0.0.1:${cfg.ctrlPort}`);
      if (req.method === 'GET' && u.pathname === '/status') {
        return json(200, {
          ok: true,
          daemonPid: process.pid,
          chromePid: state.chromePid,
          cdpPort: cfg.cdpPort,
          ctrlPort: cfg.ctrlPort,
          targetId: state.targetId,
          appId: state.appId,
          wwwDir: state.wwwDir,
          targetName: cfg.target.name,
          targetReadOnly: !!cfg.target.readOnly,
          via: proxy ? 'device' : 'local',
          device: proxy ? {serial: cfg.device.serial, proxyPort: proxy.port, ...proxy.stats} : null,
          appUrl: entryUrl(),
          currentUrl: state.currentUrl,
          profileDir: cfg.profileDir,
          viewport: cfg.viewport || null,
          headless: !!cfg.headless,
          buildMeta: state.buildMeta,
          startedAt: state.startedAt,
          stats: state.stats
        });
      }
      if (req.method === 'GET' && u.pathname === '/network') {
        const items = netLog.map(({_id, _t0, ...rest}) => rest);
        return json(200, {items});
      }
      if (req.method === 'POST' && u.pathname === '/reload') {
        const body = await readBody(req);
        if (body.wwwDir) state.wwwDir = body.wwwDir;
        if (body.buildMeta !== undefined) state.buildMeta = body.buildMeta;
        writeSession();
        cdp.send('Page.reload', {ignoreCache: true}, 60000).catch(e => log(`reload error: ${e.message}`));
        return json(200, {ok: true, url: state.currentUrl});
      }
      if (req.method === 'POST' && u.pathname === '/switch') {
        const body = await readBody(req);
        if (body.appId !== undefined) state.appId = body.appId; // null: Manage itself
        if (body.wwwDir !== undefined) state.wwwDir = body.wwwDir;
        if (body.urlPath !== undefined) state.urlPath = body.urlPath;
        if (body.buildMeta !== undefined) state.buildMeta = body.buildMeta;
        await applyFetchPatterns(cdp);
        const nextUrl = entryUrl();
        state.currentUrl = nextUrl;
        writeSession();
        cdp.send('Page.navigate', {url: nextUrl}, 60000).catch(e => log(`switch navigate error: ${e.message}`));
        return json(200, {ok: true, appId: state.appId, url: nextUrl});
      }
      if (req.method === 'POST' && u.pathname === '/stop') {
        json(200, {ok: true});
        setTimeout(() => shutdown('api-stop'), 50);
        return;
      }
      json(404, {error: 'not found'});
    } catch (e) {
      json(500, {error: e.message});
    }
  });

  await new Promise((res, rej) => {
    server.on('error', rej);
    server.listen(cfg.ctrlPort, '127.0.0.1', res);
  });

  writeSession();
  log(`daemon ready, navigating to ${startUrl}`);
  cdp.send('Page.navigate', {url: startUrl}, 60000).catch(e => log(`navigate error: ${e.message}`));
}

main().catch(async e => {
  log(`fatal: ${e.stack || e.message}`);
  await proxy?.close().catch(() => {});
  removeSession();
  process.exit(1);
});
