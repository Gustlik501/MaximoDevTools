// Local Chromium (Chrome/Edge) preview session + CDP connector for `mdt browser`.
// Serves built bundles (out/<app>/www) over the real Manage Graphite URL via a background
// CDP Fetch interceptor (browser-daemon.mjs), so MAS LDAP/SAML/OIDC login works natively.
// Without a bundle the browser opens Manage itself. Via device (--via, or the target's restVia),
// all its connections leave from the connected device (device-proxy.mjs).
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {P, abs, c, fail, info, ok, readJson, rel, warn} from '../util.mjs';
import {Device} from './device.mjs';
import {viaOf} from './rest.mjs';
import {readTarget, targetNames} from './target.mjs';

const DAEMON_SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'browser-daemon.mjs');

const VIEWPORTS = {
  phone: {width: 390, height: 844, deviceScaleFactor: 2, mobile: true},
  tablet: {width: 820, height: 1180, deviceScaleFactor: 2, mobile: true}
};

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const {port} = s.address();
      s.close(() => resolve(port));
    });
    s.on('error', reject);
  });
}

export function parseViewport(spec) {
  if (!spec || spec === true) return null;
  const s = String(spec).toLowerCase();
  if (VIEWPORTS[s]) return VIEWPORTS[s];
  const m = s.match(/^(\d{3,4})x(\d{3,4})$/);
  if (!m) fail(`bad --viewport "${spec}" (use phone, tablet, or WxH like 412x915)`);
  const width = Number(m[1]);
  const height = Number(m[2]);
  return {width, height, deviceScaleFactor: width <= 900 ? 2 : 1, mobile: width <= 900};
}

/** Find Chrome, Edge or Chromium on the host (or use cfg.browser.executable / --browser). */
export function resolveBrowser(cfg, override) {
  const custom = override || cfg?.browser?.executable;
  if (custom) {
    const p = abs(String(custom));
    if (fs.existsSync(p)) return {path: p, from: override ? '--browser' : 'mdt.json'};
    fail(`browser executable not found: ${p}`);
  }
  const cands = [];
  if (process.platform === 'win32') {
    const pf = process.env.ProgramFiles || 'C:\\Program Files';
    const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    const local = process.env.LocalAppData || '';
    cands.push(
      path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      local && path.join(local, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe')
    );
  } else if (process.platform === 'darwin') {
    cands.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Chromium.app/Contents/MacOS/Chromium'
    );
  } else {
    for (const dir of (process.env.PATH || '').split(path.delimiter).filter(Boolean)) {
      for (const bin of ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge']) {
        cands.push(path.join(dir, bin));
      }
    }
  }
  for (const p of cands.filter(Boolean)) {
    if (fs.existsSync(p)) return {path: p, from: 'installed'};
  }
  return null;
}

/** the page a session without an app opens: a path on the target or a full URL; null = Manage's start page */
function managePage(p) {
  if (p === undefined || p === true) return null;
  const s = String(p);
  if (/^[a-z]:[\\/]/i.test(s)) fail(`"${s}" is a Windows path: Git Bash turns a leading / into one. Drop the leading / (or set MSYS_NO_PATHCONV=1).`);
  if (/^https?:\/\//i.test(s)) return s;
  return `/${s.replace(/^\/+/, '')}`;
}

/** the target's "loginUrl", checked: a full http(s) URL, or null */
function loginUrlOf(t) {
  if (!t.loginUrl) return null;
  try {
    if (/^https?:$/.test(new URL(t.loginUrl).protocol)) return t.loginUrl;
  } catch {
    /* not a URL */
  }
  fail(`${rel(t.file)}: "loginUrl" must be a full URL, e.g. https://auth.<mas domain>/login/?id=default-ldap#/ldap`);
}

export function resolveTarget(name) {
  if (name) return readTarget(name);
  const names = targetNames();
  if (names.length === 1) return readTarget(names[0]);
  if (!names.length) fail('no targets in targets/: copy targets/example.json to targets/<name>.json');
  fail(`several targets (${names.join(', ')}): pass --target <name>`);
}

function pidAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function ctrlFetch(session, pathname, {method = 'GET', body} = {}) {
  const r = await fetch(`http://127.0.0.1:${session.ctrlPort}${pathname}`, {
    method,
    headers: body ? {'Content-Type': 'application/json'} : undefined,
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(10000)
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || `daemon HTTP ${r.status}`);
  return data;
}

/** Live session info from the running daemon, or null if none is running (cleans up stale state). */
export async function activeSession() {
  const s = readJson(P.browserSession);
  if (!s) return null;
  try {
    return await ctrlFetch(s, '/status');
  } catch {
    if (!pidAlive(s.daemonPid)) fs.rmSync(P.browserSession, {force: true});
    return null;
  }
}

export async function requireSession() {
  const s = await activeSession();
  if (!s) fail('no browser preview is running: start one with `mdt browser start [app] --target <name>`');
  return s;
}

/** Connector compatible with drive.mjs (ui, tap, type, key, scroll, wait, eval, state, console, screenshot). */
export function browserConnector(session) {
  return {
    kind: 'browser',
    session,
    async openEndpoint() {
      return {
        listUrl: `http://127.0.0.1:${session.cdpPort}/json/list`,
        pickPage: list =>
          list.find(t => t.type === 'page' && t.id === session.targetId) ||
          list.find(t => t.type === 'page' && !String(t.url || '').startsWith('devtools://')) ||
          list.find(t => t.type === 'page'),
        cleanup: () => {}
      };
    }
  };
}

const NO_APP = {appId: null, wwwDir: null, meta: null};

/**
 * Start a browser preview session (or switch/reload if one is already running on the same target).
 * `bundle`: {appId, wwwDir, meta, from}, or null for Manage itself (opt.path = the page to open)
 */
export async function startBrowser(cfg, bundle, opt = {}) {
  const target = resolveTarget(opt.target);
  const via = viaOf(target, opt);
  if (!bundle && target.readOnly) {
    fail(`target ${target.name} is read-only ("readOnly": true in ${rel(target.file)}): mdt can only block writes under /api/ and /oslc/, and Manage's own pages save through /ui/. Use your own browser for this environment.`);
  }
  if (bundle && !fs.existsSync(path.join(bundle.wwwDir, 'index.html'))) {
    fail(`no index.html in ${rel(bundle.wwwDir)}: run \`mdt mobile build ${bundle.appId} --debug\` first`);
  }
  const urlPath = bundle ? opt.path || target.graphitePath || null : managePage(opt.path);
  bundle ??= NO_APP;
  const what = bundle.appId || 'Manage';

  const cur = await activeSession();
  if (cur) {
    const sameTarget = cur.targetName === target.name;
    const sameProfile = !opt.profile || path.basename(cur.profileDir) === `${target.name}-${opt.profile}`;
    const sameVia = cur.via === via && (via !== 'device' || !opt.serial || cur.device?.serial === opt.serial);
    if (sameTarget && sameProfile && sameVia && !opt.restart) {
      if (bundle.appId && cur.appId === bundle.appId && cur.wwwDir === bundle.wwwDir && !opt.path) {
        await ctrlFetch(cur, '/reload', {method: 'POST', body: {wwwDir: bundle.wwwDir, buildMeta: bundle.meta}});
        ok(`reloaded ${bundle.appId} in running browser (${cur.appUrl})`);
        return activeSession();
      }
      const sw = await ctrlFetch(cur, '/switch', {
        method: 'POST',
        body: {appId: bundle.appId, wwwDir: bundle.wwwDir, urlPath, buildMeta: bundle.meta}
      });
      ok(`switched running browser to ${what} (${sw.url})`);
      return activeSession();
    }
    info(`stopping previous browser session (${cur.appId || 'Manage'} on ${cur.targetName}, via ${cur.via}) ...`);
    await stopBrowser({quiet: true});
  }

  const found = resolveBrowser(cfg, opt.browser);
  if (!found) fail('no Chrome, Edge or Chromium found (set "browser.executable" in mdt.json or pass --browser <path>)');

  let device = null;
  if (via === 'device') {
    const dev = new Device(cfg, opt).select();
    device = {adb: dev.adb, serial: dev.serial};
  }

  const cdpPort = await freePort();
  const ctrlPort = await freePort();
  const profileName = opt.profile ? `${target.name}-${String(opt.profile).replace(/[^a-z0-9._-]/gi, '_')}` : target.name;
  const profileDir = path.join(P.browserProfiles, profileName);
  const viewport = parseViewport(opt.viewport);

  let cacertAbs = null;
  if (target.cacert) {
    cacertAbs = abs(String(target.cacert));
    if (!fs.existsSync(cacertAbs)) fail(`${rel(target.file)}: "cacert" file not found: ${cacertAbs}`);
  }

  fs.mkdirSync(P.browser, {recursive: true});
  const launchFile = path.join(P.browser, 'launch.json');
  fs.writeFileSync(
    launchFile,
    JSON.stringify(
      {
        appId: bundle.appId,
        wwwDir: bundle.wwwDir,
        urlPath,
        buildMeta: bundle.meta || null,
        device,
        target: {
          name: target.name,
          protocol: target.protocol,
          domain: target.domain,
          port: target.port || null,
          context: target.context === undefined ? 'maximo' : target.context,
          readOnly: !!target.readOnly,
          insecure: !!target.insecure,
          cacert: cacertAbs,
          graphitePath: target.graphitePath || null,
          loginUrl: loginUrlOf(target)
        },
        profileDir,
        chromeExe: found.path,
        headless: !!opt.headless,
        viewport,
        cdpPort,
        ctrlPort,
        sessionFile: P.browserSession,
        logFile: P.browserLog
      },
      null,
      2
    )
  );

  // Remove any stale session file before spawning
  fs.rmSync(P.browserSession, {force: true});
  const child = spawn(process.execPath, [DAEMON_SCRIPT, launchFile], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true
  });
  child.unref();

  const deadline = Date.now() + 25000;
  while (Date.now() < deadline) {
    const s = await activeSession();
    if (s && s.daemonPid === child.pid) {
      ok(`browser preview started: ${what} on ${s.targetName}${s.targetReadOnly ? ' (readOnly: API writes blocked)' : ''}`);
      info(`url       ${s.appUrl}`);
      if (s.device) info(`network   all of it through device ${s.device.serial} (proxy 127.0.0.1:${s.device.proxyPort})`);
      if (bundle.appId) info(`bundle    ${rel(s.wwwDir)}${bundle.meta?.debug ? ' (debug, source maps + test hook)' : ' (release)'}`);
      info(`devtools  http://127.0.0.1:${s.cdpPort}  (profile: ${rel(s.profileDir)})`);
      if (!s.headless) info('log in as your test user in Chrome (LDAP / SAML); click manually or drive with `mdt browser ui|tap|state|console`');
      return s;
    }
    if (!pidAlive(child.pid)) {
      const tail = fs.existsSync(P.browserLog) ? fs.readFileSync(P.browserLog, 'utf8').trim().split(/\r?\n/).slice(-8).join('\n  ') : '';
      fail(`browser daemon exited before becoming ready${tail ? `:\n  ${tail}` : ''}`);
    }
    await new Promise(r => setTimeout(r, 250));
  }
  fail(`timed out starting browser preview (see ${rel(P.browserLog)})`);
}

export async function reloadBrowser(bundle = null) {
  const s = await requireSession();
  const body = bundle ? {wwwDir: bundle.wwwDir, buildMeta: bundle.meta} : {};
  await ctrlFetch(s, '/reload', {method: 'POST', body});
  ok(`reloaded ${s.appId || 'Manage'} (${s.currentUrl || s.appUrl})`);
}

export async function stopBrowser({quiet = false} = {}) {
  const s = readJson(P.browserSession);
  if (!s) {
    if (!quiet) info('no browser preview is running');
    return;
  }
  try {
    await ctrlFetch(s, '/stop', {method: 'POST'});
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && (pidAlive(s.daemonPid) || pidAlive(s.chromePid))) {
      await new Promise(r => setTimeout(r, 150));
    }
  } catch {
    for (const pid of [s.chromePid, s.daemonPid]) {
      if (pidAlive(pid)) {
        try {
          process.kill(pid);
        } catch {
          /* ignore */
        }
      }
    }
  }
  fs.rmSync(P.browserSession, {force: true});
  if (!quiet) ok('stopped browser preview');
}

export async function browserNetwork(opt = {}) {
  const s = await requireSession();
  const {items} = await ctrlFetch(s, '/network');
  let list = items || [];
  if (opt.errors) list = list.filter(i => i.error || (i.status !== null && i.status >= 400) || i.source === 'blocked');
  if (opt.api) list = list.filter(i => /\/(oslc|api)\//i.test(i.url) && i.source !== 'local');
  if (opt.grep) {
    const re = new RegExp(String(opt.grep), 'i');
    list = list.filter(i => re.test(i.url) || re.test(i.error || ''));
  }
  return list.slice(-Number(opt.limit || 100));
}

export async function printBrowserStatus(cfg) {
  const found = resolveBrowser(cfg);
  console.log(`browser   ${found ? `${found.path} (${found.from})` : c.yellow('not found (install Chrome/Edge or set browser.executable in mdt.json)')}`);
  const s = await activeSession();
  if (!s) {
    console.log('session   not running (start with: mdt browser start [app] --target <name>)');
    return;
  }
  console.log(`session   running (daemon pid ${s.daemonPid}, browser pid ${s.chromePid}, ${s.headless ? 'headless' : 'visible'})`);
  if (s.appId) console.log(`app       ${s.appId}  (${rel(s.wwwDir)}${s.buildMeta?.debug ? ', debug' : s.buildMeta ? ', release' : ''})`);
  else console.log('app       none: Manage itself, nothing served locally');
  console.log(`target    ${s.targetName}${s.targetReadOnly ? c.yellow('  readOnly (API writes blocked)') : ''}`);
  if (s.device) {
    const d = s.device;
    console.log(`network   via device ${d.serial} (proxy 127.0.0.1:${d.proxyPort}): ${d.connections} connection(s)${d.failed ? c.red(`, ${d.failed} failed, last ${d.lastFailure}`) : ''}`);
  }
  console.log(`app url   ${s.appUrl}`);
  if (s.currentUrl && s.currentUrl !== s.appUrl) console.log(`page url  ${s.currentUrl}`);
  console.log(`devtools  http://127.0.0.1:${s.cdpPort}  (profile: ${rel(s.profileDir)})`);
  if (s.viewport) console.log(`viewport  ${s.viewport.width}x${s.viewport.height}${s.viewport.mobile ? ' (mobile)' : ''}`);
  if (s.stats && (s.appId || s.targetReadOnly)) {
    const st = s.stats;
    console.log(`requests  ${st.localServed} local, ${st.passthrough} server${st.blockedWrites ? c.yellow(`, ${st.blockedWrites} blocked (readOnly)`) : ''}${st.errors ? c.red(`, ${st.errors} errors`) : ''}`);
  }
}
