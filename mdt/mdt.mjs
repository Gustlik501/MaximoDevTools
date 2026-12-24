#!/usr/bin/env node
/*
 * mdt - Maximo Dev Tools: Maximo Mobile and Manage configuration in git. See README.md
 * (usage) and docs/internals.md (how the IBM image, the build, the device and Maximo fit together).
 *
 *   mdt mobile ...    Mobile/Framework, Mobile/Apps: build, package, upload, upgrade (lib/config/mobile.mjs)
 *   mdt device ...    the connected device: push, deploy, reload, backup, restore, ui, tap, ... (lib/comm/device.mjs, drive.mjs, adb.mjs)
 *   mdt browser ...   local Chrome/Edge preview: start, deploy, reload, stop, ui, tap, network, ... (lib/comm/browser.mjs, drive.mjs)
 *   mdt manage ...    Manage/: export, diff, import per part (lib/config/manage-*.mjs)
 *   mdt rest ...      Maximo REST with a target's API key (lib/comm/rest.mjs)
 *
 * Requires Node >= 22, Podman (or Docker), git, curl. adb ships in mdt/platform-tools (mdt device adb update).
 */
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import * as proj from './lib/config/mobile.mjs';
import * as manageAutoscript from './lib/config/manage-autoscript.mjs';
import * as manageCrontaskdef from './lib/config/manage-crontaskdef.mjs';
import * as manageGroupuser from './lib/config/manage-groupuser.mjs';
import * as manageMaxdomain from './lib/config/manage-maxdomain.mjs';
import * as manageMaxgroup from './lib/config/manage-maxgroup.mjs';
import * as manageMaxintobject from './lib/config/manage-maxintobject.mjs';
import * as manageOslcquery from './lib/config/manage-oslcquery.mjs';
import * as managePersongroup from './lib/config/manage-persongroup.mjs';
import * as managePersongroupteam from './lib/config/manage-persongroupteam.mjs';
import * as manageQuery from './lib/config/manage-query.mjs';
import {containerRun, containerScript, engine, engineStatus} from './lib/container.mjs';
import {Device, backup, detectBuildEnv, printDevice, pushBundle, reload, restoreBackup} from './lib/comm/device.mjs';
import {activeSession, browserConnector, browserNetwork, printBrowserStatus, reloadBrowser, requireSession, resolveBrowser, resolveTarget, startBrowser, stopBrowser} from './lib/comm/browser.mjs';
import {BUNDLE, OSES, adbVersion, bundledAdb, bundledRevision, resolveAdb, updateAdb} from './lib/comm/adb.mjs';
import {describeTarget, loadTarget, uploadZip} from './lib/comm/upload.mjs';
import {targetNames, targetSummary} from './lib/comm/target.mjs';
import {openTunnel, prepareRest, restSession, sendRest, serverPort, viaOf} from './lib/comm/rest.mjs';
import * as drive from './lib/comm/drive.mjs';
import {ALIASES, LEVELS, OPTIONAL, POLICY_FILES, classifyMdt, decide, loadPolicy, writeLocalPolicy} from './lib/policy.mjs';
import {
  APP_ID_RE,
  MdtError,
  P,
  ROOT,
  TOOL_DIR,
  appOf,
  c,
  capture,
  confirm,
  fail,
  git,
  info,
  listApps,
  loadCfg,
  ok,
  readJson,
  rel,
  run,
  saveCfg,
  sha256File,
  stamp,
  tarExe,
  walk,
  warn
} from './lib/util.mjs';

const HOOK_HINT = 'Claude Code hook NOT installed: copy mdt/agent/claude-settings.json to .claude/settings.json (then commit it)';
function hookInstalled() {
  const f = path.join(ROOT, '.claude', 'settings.json');
  return fs.existsSync(f) && fs.readFileSync(f, 'utf8').includes('policy-hook.mjs');
}

// ================================================================ setup

function doctor(cfg, {quiet = false} = {}) {
  const rows = [];
  const add = (name, good, detail) => rows.push({name, good, detail});
  const major = Number(process.versions.node.split('.')[0]);
  add('node', major >= 22, `v${process.versions.node}${major >= 22 ? '' : ' (need >= 22)'}`);
  let es = engineStatus(cfg);
  if (!es.ok && engine(cfg) === 'podman' && process.platform !== 'linux') {
    info('podman is not ready, trying `podman machine start` ...');
    spawnSync('podman', ['machine', 'start'], {stdio: 'inherit'});
    es = engineStatus(cfg);
  }
  add(engine(cfg), es.ok, es.ok ? `ready (${es.arch})` : es.why);
  const g = spawnSync('git', ['--version'], {encoding: 'utf8'});
  add('git', g.status === 0, (g.stdout || 'missing').trim());
  add('repo', proj.isGitRepo(), proj.isGitRepo() ? 'git repository' : 'not a git repository (upgrades need one: git init)');
  const curl = spawnSync(process.platform === 'win32' ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'curl.exe') : 'curl', ['--version'], {encoding: 'utf8'});
  add('curl', curl.status === 0, (curl.stdout || 'missing').split('\n')[0].trim());
  const found = resolveAdb(cfg);
  const adb = found?.path || null;
  add('adb', !!adb, adb ? `${adb} (${found.from}, ${adbVersion(adb) || 'does not run'})` : 'not found: mdt device adb update (only needed for device commands)');
  if (adb) {
    const devs = new Device({...cfg, device: {...cfg.device, adb}}).devices();
    add('device', devs.length > 0, devs.length ? devs.join(', ') : 'none connected');
  }
  const br = resolveBrowser(cfg);
  add('browser', !!br, br ? `${br.path} (${br.from})` : 'not found (install Chrome/Edge, or set browser.executable in mdt.json)');
  add('policy', hookInstalled(), hookInstalled() ? 'Claude Code hook installed' : HOOK_HINT);
  if (!quiet) for (const r of rows) console.log(`  ${r.good ? c.green('ok ') : c.yellow('-- ')} ${r.name.padEnd(7)} ${r.detail}`);
  if (major < 22) fail('Node 22 or newer is required');
  return {adb, engineOk: es.ok};
}

async function cmdInit(cfg, {opt}) {
  console.log(c.bold(`mdt project: ${ROOT}`));
  const d = doctor(cfg);
  for (const dir of [P.fwOotb, P.fwCust, P.appsOotb, P.appsCust, P.images, P.patches, P.targets, P.dist, P.state]) fs.mkdirSync(dir, {recursive: true});

  if (!d.engineOk) warn('container engine not ready: skipping the image');
  else if (!proj.fwMeta()) {
    if (proj.imageTars().length) proj.importFrameworkOotb(cfg, null, opt.packages ? {packages: String(opt.packages).split(',')} : {});
    else warn('no image yet: copy the graphite-configuration .tar into images/ and run mdt init again');
  } else {
    try {
      proj.ensureImage(cfg, proj.fwMeta().image);
    } catch (e) {
      warn(e.message);
    }
  }

  if (d.adb && !Object.keys(cfg.buildEnv).length) {
    try {
      const det = detectBuildEnv(new Device(cfg, opt).ensure());
      if (det) {
        cfg.buildEnv = det.env;
        info(`build env from ${det.appId} on the device: ${Object.entries(det.env).map(([k, v]) => `${k}=${v}`).join(' ')}`);
      }
    } catch (e) {
      info(`build env not read from a device (${e.message.split('\n')[0]}); set it with mdt mobile env set if needed`);
    }
  }
  saveCfg(cfg);
  console.log('');
  cmdStatus(cfg);
}

function cmdStatus(cfg) {
  const meta = proj.fwMeta();
  console.log(c.bold('Mobile/Framework'));
  if (!meta) console.log('  no OOTB yet: put the graphite-configuration tar into images/ and run mdt init');
  else {
    const cmp = proj.compareTree(proj.trees()[0]);
    console.log(`  OOTB        graphite-configuration ${meta.version}-${meta.release} (image ${meta.image.slice(0, 12)}), maximo-js-api ${meta.tools?.['maximo-js-api']}, ${meta.packages.join(', ')}`);
    console.log(`  CUSTOMIZED  ${cmp.changed.length} changed, ${cmp.added.length} added, ${cmp.deleted.length} removed vs OOTB`);
  }
  console.log(c.bold('Mobile/Apps'));
  const apps = Object.values(listApps());
  if (!apps.length) console.log('  none: mdt mobile ootb app <MAF Configuration download> (creates OOTB + CUSTOMIZED)');
  for (const a of apps) {
    const t = proj.trees().find(x => x.name === a.id);
    const cmp = a.ootb && a.cust ? proj.compareTree(t) : null;
    console.log(
      `  ${a.id.padEnd(14)} ${a.folder.padEnd(14)} OOTB ${String(a.ootb?.info.version || c.yellow('missing')).padEnd(10)} CUSTOMIZED ${String(a.cust?.info.version || c.yellow('missing')).padEnd(10)}${cmp ? ` ${cmp.changed.length + cmp.added.length + cmp.deleted.length} file(s) customized` : ''}`
    );
  }
  const pending = proj.upgradePending();
  if (pending) console.log(c.yellow(`\n${pending}`));
  const st = readJson(path.join(P.upgrades, 'state.json'));
  const first = proj.pendingOotb('HEAD').filter(p => p.initial);
  if (first.length) console.log(c.yellow(`\nfirst OOTB import not committed yet (${[...new Set(first.map(p => p.root))].join(', ')}): git add -A && git commit`));
  if (st && !pending && proj.pendingOotb('HEAD').some(p => !p.initial)) console.log(c.yellow(`\nupgrade merged, not committed yet (report: ${st.report})`));
  const conflicts = proj.conflictFiles([P.fwCust, P.appsCust]);
  if (conflicts.length) console.log(c.red(`\nunresolved conflict markers in ${conflicts.length} file(s):\n  ${conflicts.slice(0, 20).join('\n  ')}`));
  console.log(c.bold('\nbuild env'));
  const env = Object.entries(cfg.buildEnv);
  console.log(env.length ? env.map(([k, v]) => `  ${k}=${v}`).join('\n') : '  (none: mdt mobile env detect | mdt mobile env set VITE_MAS_DOMAIN=...)');
  const targets = targetNames();
  console.log(c.bold('targets') + c.dim('  (mdt mobile upload, mdt rest, mdt manage: targets/<name>.json)'));
  console.log(targets.length ? targets.map(n => `  ${targetSummary(n)}`).join('\n') : '  none (copy targets/example.json)');
  const pol = loadPolicy().policy;
  console.log(c.bold('agent policy') + `  ${Object.entries(pol).map(([k, v]) => `${k}=${v}`).join(' ')}${hookInstalled() ? '' : c.yellow('  (hook not installed)')}`);
}

function cmdEnv(cfg, {pos, opt}) {
  const sub = pos[0];
  if (sub === 'detect') {
    const det = detectBuildEnv(new Device(cfg, opt).ensure(), pos[1]);
    if (!det) fail('no VITE_* build env found in the apps on the device');
    cfg.buildEnv = {...cfg.buildEnv, ...det.env};
    saveCfg(cfg);
    ok(`from ${det.appId}: ${Object.entries(det.env).map(([k, v]) => `${k}=${v}`).join(' ')}`);
  } else if (sub === 'set') {
    for (const kv of pos.slice(1)) {
      const i = kv.indexOf('=');
      if (i < 1 || !/^(VITE_|REACT_APP_|GRAPHITE_)/.test(kv.slice(0, i))) fail(`expected VITE_X=value (got ${kv})`);
      cfg.buildEnv[kv.slice(0, i)] = kv.slice(i + 1);
    }
    saveCfg(cfg);
  } else if (sub === 'unset') {
    for (const k of pos.slice(1)) delete cfg.buildEnv[k];
    saveCfg(cfg);
  } else if (sub && sub !== 'show') fail(`unknown: mdt mobile env ${sub}`);
  const env = Object.entries(cfg.buildEnv);
  console.log(env.length ? env.map(([k, v]) => `${k}=${v}`).join('\n') : '(no build env)');
}

// ================================================================ OOTB, diff, upgrade

function cmdOotb(cfg, {pos, opt}) {
  const sub = pos[0];
  if (sub === 'framework') {
    proj.importFrameworkOotb(cfg, pos[1], opt.packages ? {packages: String(opt.packages).split(',')} : {});
    saveCfg(cfg);
    return afterOotb();
  }
  if (sub === 'app') {
    const r = proj.importAppOotb(pos[1], {as: opt.as});
    ok(`Mobile/Apps/OOTB/${r.folder} = ${r.ai.id} ${r.ai.version}`);
    for (const w of r.warnings) warn(`not pristine? ${w}`);
    if (r.created) info(`Mobile/Apps/CUSTOMIZED/${r.folder} created as a copy of OOTB`);
    return afterOotb();
  }
  fail('usage: mdt mobile ootb framework [image.tar] [--packages a,b] | mdt mobile ootb app <download.zip|folder> [--as FOLDER]');
}

function afterOotb() {
  if (proj.upgradePending()) info('OOTB differs from the last commit: run mdt mobile upgrade --dry-run, then mdt mobile upgrade');
  else if (proj.pendingOotb('HEAD').some(p => p.initial)) info('first import: commit it (git add -A && git commit) as the project\'s starting point');
}

function cmdDiff(cfg, {pos, opt}) {
  const want = pos[0] ? String(pos[0]).toLowerCase() : null;
  const list = proj.trees().filter(t => !want || t.name === want || t.folder?.toLowerCase() === want);
  if (!list.length) fail(`unknown: ${pos[0]} (framework or an app id)`);
  fs.mkdirSync(P.patches, {recursive: true});
  for (const t of list) {
    if (!fs.existsSync(t.ootb) || !fs.existsSync(t.cust)) {
      warn(`${t.label}: OOTB or CUSTOMIZED missing`);
      continue;
    }
    const {patch, cmp} = proj.patchOf(t);
    const n = cmp.changed.length + cmp.added.length + cmp.deleted.length;
    const file = path.join(P.patches, `${t.name}.patch`);
    if (!opt['no-save']) fs.writeFileSync(file, patch);
    console.log(`${c.bold(t.label.padEnd(24))} ${String(n).padStart(4)} file(s): ${cmp.changed.length} changed, ${cmp.added.length} added, ${cmp.deleted.length} removed${opt['no-save'] ? '' : `  -> ${rel(file)}`}`);
    if (opt.stat || opt.files) {
      for (const f of cmp.changed) console.log(`    M ${f}`);
      for (const f of cmp.added) console.log(`    A ${f}`);
      for (const f of cmp.deleted) console.log(`    D ${f}`);
    }
  }
}

function cmdUpgrade(cfg, {opt}) {
  const {results, runDir} = proj.upgrade(cfg, {base: opt.base || 'HEAD', dryRun: !!opt['dry-run'], force: !!opt.force});
  const count = a => results.filter(r => r.action === a).length;
  console.log(`\n${opt['dry-run'] ? c.bold('dry run: nothing written') : c.bold('merged into CUSTOMIZED')}`);
  const rows = [
    ['took IBM\'s new version', count('took-ibm')],
    ['merged cleanly (both changed)', count('merged')],
    ['added by IBM', count('added')],
    ['deleted by IBM', count('deleted')],
    ['kept yours', count('kept-yours')],
    ['to review', count('review')],
    ['CONFLICTS', count('conflict')]
  ];
  for (const [l, n] of rows) if (n) console.log(`  ${String(n).padStart(4)}  ${l}`);
  for (const r of results.filter(x => x.action === 'conflict' || x.action === 'review')) console.log(`        ${r.action === 'conflict' ? c.red('C') : c.yellow('?')} ${r.file}${r.note ? c.dim(`  ${r.note}`) : ''}`);
  console.log(`report: ${rel(path.join(runDir, 'REPORT.md'))}`);
  if (!opt['dry-run']) {
    const meta = proj.fwMeta();
    console.log(`\nNext: resolve conflicts (search for <<<<<<<), mdt mobile build <app> --debug, test, then\n  git add -A && git commit -m "Upgrade to ${meta ? `graphite-configuration ${meta.version}` : 'new IBM release'}"${meta ? ` && git tag ootb-${meta.version}` : ''}`);
  }
}

// ================================================================ build / package / upload

function buildApp(cfg, appRef, opt) {
  const meta = proj.buildImage(cfg);
  const app = appOf(appRef);
  if (!app.cust) fail(`Mobile/Apps/CUSTOMIZED/${app.folder} is missing`);
  const pending = proj.upgradePending();
  if (pending) fail(pending);
  const marks = proj.conflictFiles([app.cust.dir, P.fwCust]);
  if (marks.length) fail(`unresolved conflict markers:\n  ${marks.join('\n  ')}`);
  const out = P.out(app.id);
  const useFw = !opt['no-framework'] && fs.existsSync(P.fwCust) && fs.existsSync(P.fwOotb);
  const fwCmp = useFw ? proj.compareTree(proj.trees()[0]) : null;
  info(
    `build ${c.bold(app.id)} ${app.cust.info.version} on graphite-configuration ${meta.version} (${opt.debug ? 'debug' : 'release'}, framework: ${useFw ? `${fwCmp.changed.length + fwCmp.added.length} customized file(s)` : 'stock'})`
  );
  const mounts = [
    [app.cust.dir, '/src', 'ro'],
    [TOOL_DIR, '/mdt', 'ro'],
    [out, '/out']
  ];
  if (useFw) mounts.push([P.fwCust, '/framework', 'ro'], [P.fwOotb, '/ootb', 'ro']);
  // VITE_*/REACT_APP_* end up in the app's process.env; the MAS pod sets
  // VITE_ROUTING_MODE, VITE_MAS_DOMAIN, VITE_ROOT_PATH (mdt mobile env detect copies them)
  const env = Object.fromEntries(Object.entries(cfg.buildEnv || {}).filter(([k]) => /^(VITE_|REACT_APP_|GRAPHITE_)/.test(k)));
  const t0 = Date.now();
  const r = containerRun(
    cfg,
    meta.image,
    mounts,
    {...env, MDT_DEBUG: opt.debug ? '1' : '0', MDT_FRAMEWORK: useFw ? '1' : '0', MDT_TEST_HOOK: opt['no-test-hook'] ? '0' : '1'},
    containerScript('build-app.sh')
  );
  if (r.status !== 0) fail(`build failed (exit ${r.status})`);
  const bm = readJson(path.join(out, 'mdt-build.json')) || fail('build finished without mdt-build.json');
  const gitv = args => (proj.isGitRepo() ? git(args, {allowFail: true}).stdout?.trim() || null : null);
  const custRel = rel(app.cust.dir);
  Object.assign(bm, {
    image: meta.image,
    ootb: {framework: `${meta.version}-${meta.release}`, frameworkTools: meta.tools, app: app.ootb?.info.version || null},
    app: {id: app.id, folder: app.folder, masId: app.cust.info.masId, title: app.cust.info.title, platform: app.cust.info.platform},
    commit: gitv(['rev-parse', '--short', 'HEAD']),
    dirty: !!gitv(['status', '--porcelain', '--', custRel, 'Mobile/Framework/CUSTOMIZED']),
    buildEnv: env
  });
  fs.writeFileSync(path.join(out, 'mdt-build.json'), JSON.stringify(bm, null, 1));
  ok(`built ${rel(path.join(out, bm.zip))} in ${Math.round((Date.now() - t0) / 1000)}s`);
  return {app, out, meta: bm};
}

function cmdPackage(cfg, appRef, opt) {
  const {app, out, meta} = buildApp(cfg, appRef, {...opt, debug: false});
  if (meta.dirty) warn('CUSTOMIZED has uncommitted changes: release.json records the commit plus "dirty"');
  const dir = path.join(P.dist, app.id, `${meta.version}-${stamp()}`);
  fs.mkdirSync(dir, {recursive: true});
  const artifacts = {};
  const cfgZip = meta.configZip || `${meta.appId.toUpperCase()}.zip`;
  for (const f of [meta.zip, cfgZip, 'app-source.zip']) {
    fs.copyFileSync(path.join(out, f), path.join(dir, f));
    artifacts[f] = sha256File(path.join(dir, f));
  }
  fs.writeFileSync(path.join(dir, 'release.json'), JSON.stringify({...meta, artifacts, packagedAt: new Date().toISOString()}, null, 1));
  console.log(`\n${c.bold(rel(dir))}`);
  console.log(`  ${meta.zip.padEnd(34)} app binary for Maximo: mdt mobile upload ${app.id} --target <name>`);
  console.log(`  ${cfgZip.padEnd(34)} sources for the MAS Configuration app (Upload), rebuilt there`);
  console.log(`  ${'app-source.zip'.padEnd(34)} raw source archive (the one inside the binary)`);
  console.log(`  ${'release.json'.padEnd(34)} versions, image, git commit, sha256`);
  console.log(`Test this exact build on the device: mdt device push ${app.id} --release  (or browser: mdt browser start ${app.id} --release --target <name>)`);
  return dir;
}

function latestRelease(appId, which) {
  if (which && which !== true && which !== 'latest') {
    const d = path.resolve(which);
    if (!fs.existsSync(path.join(d, 'release.json'))) fail(`${d} is not a release folder (no release.json)`);
    return d;
  }
  const base = path.join(P.dist, appId);
  const dirs = fs.existsSync(base) ? fs.readdirSync(base).map(d => path.join(base, d)).filter(d => fs.existsSync(path.join(d, 'release.json'))) : [];
  if (!dirs.length) fail(`no packaged release for ${appId}: mdt mobile package ${appId}`);
  return dirs.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0];
}

async function cmdUpload(cfg, appRef, opt) {
  const app = appOf(appRef);
  const t = loadTarget(opt.target);
  const dir = latestRelease(app.id, opt.release);
  const rj = readJson(path.join(dir, 'release.json'));
  const zip = path.join(dir, rj.zip);
  if (sha256File(zip) !== rj.artifacts[rj.zip]) fail(`${rj.zip} does not match release.json (modified?)`);
  if (rj.debug) fail('refusing to upload a debug build');
  console.log(`release ${rel(dir)}: ${rj.appId} ${rj.version}, framework OOTB ${rj.ootb?.framework}, ${rj.framework ? `${rj.framework.changed.length + rj.framework.added.length} customized framework file(s)` : 'stock framework'}, commit ${rj.commit || '?'}${rj.dirty ? ' (dirty)' : ''}`);
  console.log(`target  ${describeTarget(t)}`);
  if (!opt.yes && !opt['dry-run']) await confirm(`Upload ${rj.appId} ${rj.version} to ${t.name}? Type the app id to confirm:`, rj.appId);
  const meta = {appId: rj.appId, masId: rj.app?.masId, version: rj.version, description: rj.app?.title};
  // like mdt rest: --via device (or the target's restVia) sends the same curl through a tunnel on the device
  const via = viaOf(t, opt);
  if (via !== 'device' || opt['dry-run']) {
    if (via === 'device') info(`via device: relay on the device to ${t.domain}:${serverPort(t)} + adb forward`);
    uploadZip(t, meta, zip, {dryRun: !!opt['dry-run']});
  } else {
    const dev = new Device(cfg, opt).select();
    const port = serverPort(t);
    const tn = await openTunnel(dev, t.domain, port, 900);
    const onSignal = () => {
      tn.close();
      process.exit(130);
    };
    process.once('SIGINT', onSignal);
    process.once('SIGTERM', onSignal);
    try {
      info(`tunnel: 127.0.0.1:${tn.lp} -> device ${tn.serial} port ${tn.dp} -> ${t.domain}:${port}`);
      uploadZip(t, meta, zip, {tunnel: {lp: tn.lp, port}});
    } finally {
      process.off('SIGINT', onSignal);
      process.off('SIGTERM', onSignal);
      tn.close();
    }
  }
  if (!opt['dry-run']) {
    fs.appendFileSync(path.join(dir, 'uploads.log'), `${new Date().toISOString()} ${t.name} ${t.domain}\n`);
    console.log('Devices pick the new version up on their next app update check / login.');
  }
}

// Bake Mobile/Framework/CUSTOMIZED (its difference to OOTB) into a new image.
function cmdImageBuild(cfg, opt) {
  const meta = proj.buildImage(cfg);
  const cmp = proj.compareTree(proj.trees()[0]);
  if (!cmp.changed.length && !cmp.added.length) fail('Mobile/Framework/CUSTOMIZED has no changes vs OOTB: nothing to bake');
  const marks = proj.conflictFiles([P.fwCust]);
  if (marks.length) fail(`unresolved conflict markers:\n  ${marks.join('\n  ')}`);
  const ctx = path.join(P.state, 'image-build');
  fs.rmSync(ctx, {recursive: true, force: true});
  fs.mkdirSync(path.join(ctx, 'overlay'), {recursive: true});
  info(`compiling ${cmp.changed.length + cmp.added.length} framework file(s) with the image's Babel ...`);
  const r = containerRun(
    cfg,
    meta.image,
    [
      [TOOL_DIR, '/mdt', 'ro'],
      [P.fwCust, '/framework', 'ro'],
      [P.fwOotb, '/ootb', 'ro'],
      [ctx, '/out']
    ],
    {},
    'node /mdt/container/compile-framework.cjs --framework /framework --ootb /ootb --overlay /out/overlay --report /out/framework-report.json'
  );
  if (r.status !== 0) fail('framework compile failed');
  const report = readJson(path.join(ctx, 'framework-report.json'));
  const files = [...walk(path.join(ctx, 'overlay'))];
  const staleMaps = files.filter(f => f.endsWith('.js')).map(f => `/graphite/node_modules/@maximo/${f}.map`);
  const commit = proj.isGitRepo() ? git(['rev-parse', '--short', 'HEAD'], {allowFail: true}).stdout.trim() : '';
  const tag = opt.tag || `localhost/mdt/graphite-configuration:${meta.version}-mdt.${stamp()}`;
  const lines = [
    '# generated by mdt mobile image build',
    `FROM ${meta.image}`,
    'USER root',
    'COPY --chown=wiotp:root overlay/ /graphite/node_modules/@maximo/',
    // IBM's external .map files no longer match the patched files (ours carry inline maps)
    ...(staleMaps.length ? [`RUN rm -f ${staleMaps.join(' ')}`] : []),
    `LABEL mdt.base-image="${meta.image}" mdt.framework-files="${report.changed.length + report.added.length}" mdt.commit="${commit}"`,
    'USER wiotp',
    ''
  ];
  fs.writeFileSync(path.join(ctx, 'Containerfile'), lines.join('\n'));
  fs.writeFileSync(path.join(ctx, 'CHANGES.txt'), [...report.changed.map(f => `M ${f}`), ...report.added.map(f => `A ${f}`)].join('\n') + '\n');
  info(`building ${tag}`);
  run(engine(cfg), ['build', '-t', tag, '-f', path.join(ctx, 'Containerfile'), ctx]);
  const inImage = files.map(f => `/graphite/node_modules/@maximo/${f}`);
  const v = capture(engine(cfg), ['run', '--rm', tag, 'sha256sum', ...inImage]).stdout;
  const want = Object.fromEntries(files.map(f => [`/graphite/node_modules/@maximo/${f}`, sha256File(path.join(ctx, 'overlay', f))]));
  const bad = v.split(/\r?\n/).filter(Boolean).map(l => l.split(/\s+/)).filter(([h, f]) => want[f] !== h);
  if (bad.length) fail(`image verification failed for: ${bad.map(b => b[1]).join(', ')}`);
  ok(`verified ${files.length} file(s) in ${tag}`);
  if (opt.save) {
    const saved = path.resolve(opt.save === true ? path.join(P.dist, 'images', `graphite-configuration-${meta.version}-mdt-${stamp()}.tar`) : opt.save);
    fs.mkdirSync(path.dirname(saved), {recursive: true});
    info(`saving ${rel(saved)} (docker-archive, same format as IBM's tar) ...`);
    run(engine(cfg), ['save', '--format', 'docker-archive', '-o', saved, tag]);
  }
  console.log(`\nBuild context: ${rel(ctx)}\nNext: push ${tag} to your registry and point the graphite-configuration deployment at it (README: "Shipping to production").`);
}

// ================================================================ device

// Every bundle on the device carries app-source.zip (the full project).
function cmdAppImport(cfg, appId, opt) {
  appId = String(appId || '').toLowerCase();
  if (!APP_ID_RE.test(appId)) fail('usage: mdt mobile app import <appId> [--ootb] [--as FOLDER]');
  const dev = new Device(cfg, opt).ensure();
  if (!dev.listApps().includes(appId)) fail(`${appId} is not installed on the device`);
  const zip = path.join(P.tmp, `${appId}-app-source.zip`);
  if (dev.pullTo(`cat ${dev.appDir(appId)}/app-source.zip`, zip) < 100) fail(`no app-source.zip for ${appId} on the device`);
  if (opt.ootb) {
    const r = proj.importAppOotb(zip, {as: opt.as});
    ok(`Mobile/Apps/OOTB/${r.folder} = ${appId} ${r.ai.version} from the device`);
    for (const w of r.warnings) warn(`not pristine? ${w}`);
    return;
  }
  const folder = opt.as || appId.toUpperCase();
  const dest = path.join(P.appsCust, folder);
  if (fs.existsSync(dest) && fs.readdirSync(dest).length) fail(`${rel(dest)} exists and is not empty`);
  fs.mkdirSync(dest, {recursive: true});
  run(tarExe(), ['-xf', zip, '-C', dest]);
  fs.rmSync(zip, {force: true});
  ok(`Mobile/Apps/CUSTOMIZED/${folder} = ${appId} as deployed on the server`);
  warn(`add its pristine version too (mdt mobile ootb app <download> --as ${folder}) so upgrades can merge it`);
}

function buildFor(cfg, appRef, opt) {
  const app = appOf(appRef);
  if (opt.release) {
    const dir = latestRelease(app.id, opt.release);
    const rj = readJson(path.join(dir, 'release.json'));
    const idx = path.join(P.tmp, `${app.id}-index.html`);
    fs.mkdirSync(P.tmp, {recursive: true});
    fs.writeFileSync(idx, capture(tarExe(), ['-xOf', path.join(dir, rj.zip), 'index.html'], {binary: true}).stdout);
    return {app, meta: rj, zip: path.join(dir, rj.zip), index: idx, from: rel(dir)};
  }
  const out = P.out(app.id);
  const meta = readJson(path.join(out, 'mdt-build.json')) || fail(`no build for ${app.id}: mdt mobile build ${app.id}`);
  return {app, meta, zip: path.join(out, meta.zip), index: path.join(out, 'www', 'index.html'), wwwDir: path.join(out, 'www'), from: rel(out)};
}

function browserBundleFor(cfg, appRef, opt) {
  const b = buildFor(cfg, appRef, opt);
  if (b.wwwDir) return {appId: b.app.id, wwwDir: b.wwwDir, meta: b.meta, from: b.from};
  const stage = path.join(P.browser, 'release', b.app.id, 'www');
  fs.rmSync(stage, {recursive: true, force: true});
  fs.mkdirSync(stage, {recursive: true});
  run(tarExe(), ['-xf', b.zip, '-C', stage]);
  return {appId: b.app.id, wwwDir: stage, meta: b.meta, from: b.from};
}

async function cmdPush(cfg, appRef, opt) {
  const b = buildFor(cfg, appRef, opt);
  const dir = `files/www/apps/${b.app.id}`;
  const steps = [
    opt['no-backup'] ? null : `backup   ${dir} -> .mdt/backups/${b.app.id}/<time>.tar`,
    `upload   ${b.meta.zip} -> <sandbox>/cache/`,
    opt['keep-old-assets'] ? null : `clean    ${dir}/assets (everything there comes from the build)`,
    `unzip    into ${dir} (merge: the shell's cordova.js, cordova_plugins.js, plugins/ stay)`,
    'verify   index.html sha256 on the device == local',
    opt['no-reload'] ? null : opt.restart ? 'restart  Maximo Mobile' : `reload   ${b.app.id} inside Navigator via DevTools`
  ].filter(Boolean);
  console.log(`push ${b.app.id} ${b.meta.version} (${b.meta.debug ? 'debug' : 'release'}, ${b.from}) to ${cfg.device.package}:`);
  steps.forEach(s => console.log(`  ${s}`));
  if (opt['dry-run']) return;
  const dev = new Device(cfg, opt).ensure();
  if (!dev.listApps().includes(b.app.id)) fail(`${b.app.id} is not on the device yet: log in once so Maximo Mobile downloads it (push replaces an installed app)`);
  const onDevice = dev.readBuildJson(b.app.id);
  if (onDevice?.version && onDevice.version !== b.meta.buildJsonVersion && onDevice.version !== b.meta.version) warn(`device has ${onDevice.version}, pushing ${b.meta.version}`);
  if (!opt['no-backup']) backup(dev, b.app.id);
  pushBundle(dev, b.app.id, b.zip, b.index, {keepOldAssets: !!opt['keep-old-assets']});
  ok(`pushed ${b.app.id} ${b.meta.version}`);
  if (!opt['no-reload']) await reload(dev, b.app.id, {restart: !!opt.restart});
}

async function cmdRestore(cfg, appRef, file, opt) {
  const appId = String(appRef || '').toLowerCase();
  const dir = P.backups(appId);
  const tars = fs.existsSync(dir) ? fs.readdirSync(dir).filter(f => f.endsWith('.tar')).sort() : [];
  const tar = file ? path.resolve(file) : tars.length ? path.join(dir, tars[0]) : null;
  if (!tar || !fs.existsSync(tar)) fail(`no backup for ${appId} in ${rel(dir)}`);
  if (!file) warn(`restoring the OLDEST backup (closest to what the server delivered): ${rel(tar)}`);
  if (opt['dry-run']) return;
  const dev = new Device(cfg, opt).ensure();
  restoreBackup(dev, appId, tar);
  if (!opt['no-reload']) await reload(dev, appId, {restart: !!opt.restart});
}

// ================================================================ agent policy

function cmdPolicy(cfg, {pos}) {
  if (pos[0] === 'set') {
    const changes = {};
    for (const kv of pos.slice(1)) {
      const i = kv.indexOf('=');
      const old = i < 0 ? kv : kv.slice(0, i);
      const v = i < 0 ? undefined : kv.slice(i + 1);
      const k = ALIASES[old] || old;
      if (!LEVELS[k]) fail(`unknown policy key ${old} (keys: ${Object.keys(LEVELS).join(', ')})`);
      if (ALIASES[old]) info(`${old} is now called ${k}: writing ${k}`);
      if (v === '') changes[k] = null; // key= removes it from AGENTS.local.md
      else if (!LEVELS[k].includes(v)) fail(`${k} must be one of: ${LEVELS[k].join(' | ')}${OPTIONAL[k] ? ` (or ${k}= to follow ${OPTIONAL[k]})` : ''}`);
      else changes[k] = v;
    }
    if (!Object.keys(changes).length) fail('usage: mdt policy set device=auto device-ui=ask mobile-framework=read-only manage-import=ask ... (key= removes a key)');
    writeLocalPolicy(changes);
    ok(`wrote ${rel(POLICY_FILES[1])}`);
  }
  const {policy, sources, aliases} = loadPolicy();
  console.log(c.bold('agent policy') + c.dim('  (AGENTS.md, overridden by AGENTS.local.md)'));
  const w = Math.max(...Object.keys(LEVELS).map(k => k.length)) + 1;
  for (const k of Object.keys(LEVELS)) {
    if (policy[k] === undefined) console.log(`  ${k.padEnd(w)} ${c.dim(`${'-'.padEnd(10)} unset: follows ${OPTIONAL[k]}   options: ${LEVELS[k].join(' | ')}`)}`);
    else console.log(`  ${k.padEnd(w)} ${policy[k].padEnd(10)} ${c.dim(`${sources[k]}   options: ${LEVELS[k].join(' | ')}`)}`);
  }
  for (const a of aliases) warn(`${a.file} uses the old key "${a.old}": rename it to "${a.key}"${a.file === 'AGENTS.md' ? '' : ` (mdt policy set ${a.key}=... rewrites ${a.file})`}`);
  console.log(hookInstalled() ? c.dim('  Claude Code hook: installed (.claude/settings.json)') : c.yellow(`  ${HOOK_HINT}`));
}

// Refuse blocked actions for non-interactive callers (agents). People in a
// terminal are not stopped; the Claude Code hook also asks for "ask" levels.
function enforcePolicy(pos, opt) {
  const flags = ['dry-run', 'reload', 'action'].filter(k => opt[k] !== undefined).map(k => `--${k}`);
  refuseIfBlocked(classifyMdt([...pos, ...flags]));
}

function refuseIfBlocked(cls) {
  if (!cls) return;
  const d = decide(loadPolicy().policy, cls);
  if (d.decision === 'deny' && !process.stdin.isTTY && !process.env.MDT_POLICY_OVERRIDE) {
    fail(`blocked by agent policy (${d.key}: ${d.level}). Change it with \`mdt policy set ${d.key}=...\` in your own terminal, or edit AGENTS.local.md.`);
  }
}

// ================================================================ Maximo REST

async function cmdRest(cfg, {pos, opt}) {
  const r = prepareRest(pos, opt); // checks and builds the request, sends nothing
  if (r.via === 'device' && !opt['dry-run']) refuseIfBlocked('device-read'); // device: off also stops mdt rest --via device (adb shell + forward)
  return sendRest(cfg, r, opt);
}

// ================================================================ Maximo Manage configuration (Manage/)

// one entry per Manage part, named after its Maximo table (and one in MANAGE_PARTS, lib/policy.mjs,
// for its import key). keepCase: NAMEs are not upper-cased (group names like mxeladmin).
const MANAGE = {
  autoscript: {export: manageAutoscript.exportScripts, diff: manageAutoscript.diffScripts, import: manageAutoscript.importScripts},
  maxgroup: {export: manageMaxgroup.exportMaxgroup, diff: manageMaxgroup.diffMaxgroup, import: manageMaxgroup.importMaxgroup, keepCase: true},
  groupuser: {export: manageGroupuser.exportGroupuser, diff: manageGroupuser.diffGroupuser, import: manageGroupuser.importGroupuser, keepCase: true},
  maxdomain: {export: manageMaxdomain.exportMaxdomain, diff: manageMaxdomain.diffMaxdomain, import: manageMaxdomain.importMaxdomain},
  persongroup: {export: managePersongroup.exportPersongroup, diff: managePersongroup.diffPersongroup, import: managePersongroup.importPersongroup},
  persongroupteam: {export: managePersongroupteam.exportPersongroupteam, diff: managePersongroupteam.diffPersongroupteam, import: managePersongroupteam.importPersongroupteam},
  crontaskdef: {export: manageCrontaskdef.exportCrontaskdef, diff: manageCrontaskdef.diffCrontaskdef, import: manageCrontaskdef.importCrontaskdef, keepCase: true},
  maxintobject: {export: manageMaxintobject.exportMaxintobject, diff: manageMaxintobject.diffMaxintobject, import: manageMaxintobject.importMaxintobject},
  oslcquery: {export: manageOslcquery.exportOslcquery, diff: manageOslcquery.diffOslcquery, import: manageOslcquery.importOslcquery},
  query: {export: manageQuery.exportQuery, diff: manageQuery.diffQuery, import: manageQuery.importQuery}
};
const RENAMED_PARTS = {scripts: 'autoscript'};

async function cmdManage(cfg, {pos, opt}) {
  const [verb, part, ...names] = pos;
  if (!verb || verb === 'help') return void process.stdout.write(HELP.manage);
  if (!['export', 'diff', 'import'].includes(verb)) fail(`unknown: mdt manage ${verb} (export | diff | import <part>)`);
  if (!part) fail(`usage: mdt manage ${verb} <part> [NAME...] [--target T]   parts: ${Object.keys(MANAGE).join(', ')}`);
  if (RENAMED_PARTS[part]) fail(`renamed: use mdt manage ${verb} ${RENAMED_PARTS[part]} (Maximo's table names); its first run moves Manage/scripts + Manage/launchpoints to Manage/autoscript`);
  if (!MANAGE[part]) fail(`unknown Manage part "${part}" (parts: ${Object.keys(MANAGE).join(', ')})`);
  const s = restSession(cfg, opt);
  if (s.via === 'device') refuseIfBlocked('device-read'); // the requests go through the device (adb shell + forward)
  try {
    await MANAGE[part][verb](s, names.map(n => (MANAGE[part].keepCase ? String(n) : String(n).toUpperCase())), opt);
  } finally {
    s.close();
  }
}

// ================================================================ driving the app (device & browser)

async function cmdDrive(conn, cmd, rest, opt, {reloadFn} = {}) {
  const ns = conn.kind || 'device';
  const app = opt.app || 'current';
  switch (cmd) {
    case 'ui': {
      const u = await drive.uiDump(conn, {app, all: !!opt.all, textLimit: Number(opt['text-limit'] || 2500)});
      return console.log(opt.json ? JSON.stringify(u, null, 1) : drive.formatUi(u));
    }
    case 'tap':
      return drive.tap(conn, rest[0], opt);
    case 'type': {
      const hasOpt = opt.id || opt.selector || opt.text;
      return drive.type(conn, hasOpt ? undefined : rest[0], hasOpt ? rest[0] : rest[1], opt);
    }
    case 'key':
      return drive.key(conn, rest[0] || '');
    case 'scroll':
      return drive.scroll(conn, rest[0] || 'down', opt);
    case 'wait':
      if (!rest[0] && !opt.selector) fail(`usage: mdt ${ns} wait "<text>" | --selector <css>  [--timeout 20] [--gone]`);
      return drive.waitFor(conn, rest[0], opt);
    case 'eval':
      if (!rest[0]) fail(`usage: mdt ${ns} eval "<js expression>" [--app <id>${ns === 'device' ? '|navigator' : ''}]`);
      return console.log(JSON.stringify(await drive.evalJs(conn, rest[0], {app}), null, 1));
    case 'state': {
      const st = await drive.appState(conn, {app});
      if (st?.error) fail(st.error);
      if (!st.hook) return warn(`${st.app}: no test hook. It exists in mdt debug builds only: mdt ${ns} deploy ${st.app} --debug`);
      return console.log(JSON.stringify(st, null, 1));
    }
    case 'console': {
      const before = opt.reload && reloadFn ? async () => reloadFn(opt, rest) : null;
      const msgs = await drive.consoleLog(conn, opt, before);
      if (opt.json) return console.log(JSON.stringify(msgs, null, 1));
      for (const m of msgs.slice(-Number(opt.limit || 200))) console.log(`${m.level.padEnd(9)} ${m.text.slice(0, 500)}${m.at ? c.dim(`  @${m.at}`) : ''}`);
      return info(`${msgs.length} message(s)${opt.errors ? ' (errors/warnings only)' : ''}`);
    }
    case 'screenshot': {
      const outFile = opt.out ? path.resolve(opt.out) : undefined;
      return console.log(ns === 'browser' || opt.webview ? await drive.webviewScreenshot(conn, outFile) : drive.screenshot(conn.dev, outFile));
    }
    case 'logcat':
      return console.log(drive.logcat(conn.dev, opt));
  }
}

function cmdAdb(cfg, {pos, opt}) {
  if (pos[0] === 'update') return void updateAdb(opt);
  if (pos[0]) fail('usage: mdt device adb [update [--os windows,linux,macosx|all] [--channel stable|beta|dev|canary] [--force]]');
  const found = resolveAdb(cfg);
  console.log(`  in use   ${found ? `${found.path}  (${found.from}, adb ${adbVersion(found.path) || 'does not run'})` : 'none: mdt device adb update'}`);
  for (const os of OSES) {
    const v = bundledRevision(os);
    if (v) console.log(`  bundled  ${os.padEnd(8)} platform-tools ${v}  ${rel(path.join(BUNDLE, os))}`);
  }
  if (found && found.from !== 'mdt/platform-tools' && bundledAdb()) {
    info('mdt.json device.adb wins over the bundled adb: remove it to use mdt/platform-tools (one adb per machine at a time, see README)');
  }
}

// ================================================================ main

const HELP = {
  main: `mdt - Maximo Dev Tools: Maximo Mobile and Manage configuration in git   (project ${ROOT})

  mdt <namespace> <command> ...          mdt help <namespace>: its commands and options

namespaces
  mobile    Maximo Mobile (Mobile/Framework, Mobile/Apps): build, package, upload, publish,
            ootb, upgrade, diff, app import, image build, env
  device    the connected Android device: push, deploy, reload, backup, restore, status, adb,
            ui, tap, type, key, scroll, wait, state, eval, console, screenshot, logcat
  browser   local Chrome/Edge preview: start, deploy, reload, stop, status,
            ui, tap, type, key, scroll, wait, state, eval, console, screenshot, network
  manage    Maximo Manage configuration (Manage/): export | diff | import <part>
            parts: autoscript, maxgroup, groupuser, maxdomain, persongroup, persongroupteam, crontaskdef,
            maxintobject, oslcquery, query
  rest      Maximo REST with a target's API key: mdt rest GET|POST|PATCH|DELETE <path>

general
  init                        prerequisites, Mobile/Framework/OOTB from images/*.tar, build env from the device
  doctor | status
  policy | policy set key=value ...   agent policy (AGENTS.md defaults, AGENTS.local.md per clone)
  help [mobile|device|browser|manage|rest]

project layout
  Mobile/Framework/OOTB  Mobile/Framework/CUSTOMIZED      IBM framework / yours (builds use CUSTOMIZED)
  Mobile/Apps/OOTB/<APP>  Mobile/Apps/CUSTOMIZED/<APP>    IBM app / yours
  Manage/autoscript/<NAME>.py|js + <NAME>.yaml               automation scripts: source / fields and launch points
  Manage/maxgroup/<GROUP>.yaml  Manage/groupuser/<GROUP>.yaml  security groups: rights and settings / members
  Manage/maxdomain/<DOMAINID>.yaml                             domains: statuses, value lists, table domains
  Manage/persongroup/<GROUP>.yaml  Manage/persongroupteam/<GROUP>.yaml  person groups: settings / members
  Manage/crontaskdef/<CRONTASK>.yaml                           cron tasks with their instances and parameters
  Manage/maxintobject/<OS>.yaml  Manage/oslcquery/<OS>.yaml  object structures / their query definitions
  Manage/query/<APP>.yaml                                      saved queries of the applications
`,
  mobile: `mdt mobile: Maximo Mobile apps and framework   (Mobile/Framework, Mobile/Apps)

OOTB, customizations, Maximo upgrades
  ootb framework [image.tar] [--packages a,b]     Mobile/Framework/OOTB := sources from the image
  ootb app <download.zip|folder> [--as FOLDER]    Mobile/Apps/OOTB/<APP> := pristine app download
  diff [framework|<app>] [--files] [--no-save]    CUSTOMIZED vs OOTB -> patches/<name>.patch
  upgrade [--dry-run] [--base REF] [--force]      merge OOTB changes since REF (default HEAD) into CUSTOMIZED
  env | env detect [app] | env set VITE_X=... | env unset VITE_X     build env baked into the apps

build & import
  build <app> [--debug] [--no-framework]
  app import <appId> [--ootb] [--as FOLDER]       an installed app's sources, from the device

release
  package <app>               release build -> dist/<app>/<version>-<time>/ (binary, source zips, release.json)
  upload <app> --target T [--release dir] [--dry-run] [--yes] [--via device|local]   send the packaged binary to Maximo
  publish <app> --target T    package + upload
  image build [--tag T] [--save [file.tar]]   bake Mobile/Framework/CUSTOMIZED into a new image
`,
  device: `mdt device: the connected Android device   (adb; --serial <id> when several are connected)

  status                      APK version, DEBUGGABLE?, DevTools socket, app versions on the device
  adb | adb update [--os windows,linux,macosx|all] [--channel beta]   Google's platform-tools in mdt/platform-tools

install & reload   (needs a debuggable Maximo Mobile APK)
  push <app> [--release [dir]] [--dry-run] [--no-backup] [--no-reload] [--restart] [--keep-old-assets]
  deploy <app> [--debug] [--no-framework]         build + push
  reload [app] [--restart] | restore <app> [backup.tar] | backup <app>

drive & test the app   (target = the visible app; --app <id>|navigator)
  ui [--all] [--json]         visible controls as [ref] lines + page text
  tap <ref|"text"> | --id <element id> | --selector css | --xy x,y [--nth N] [--js]
  type <ref|"text"> "value" [--clear] [--enter]
  key back|wake|enter|tab|escape|backspace|arrowdown|arrowup
  scroll [down|up|<ref>]      wait "<text>" | --selector css [--timeout 20] [--gone]
  state                       page, page stack, datasource counts (debug builds)
  eval "<js>"                 run JS in the app window, print the result
  console [--seconds 3] [--errors] [--reload]     logcat [--lines 200] [--grep re]
  screenshot [--webview] [--out f.png]
`,
  browser: `mdt browser: local Chrome/Edge preview connected to a target   (targets/<name>.json)

preview lifecycle   (serves out/<app>/www on the real Manage URL; MAS LDAP/SAML login works natively)
  start <app> --target T [--release [dir]] [--headless] [--viewport phone|tablet|WxH]
                         [--profile name] [--path /maximo/oslc/graphite] [--browser exe] [--restart] [--dry-run]
  start --target T [--path maximo/ui/... | URL]   no app: Manage itself (or that page), no build needed
  deploy <app> [--target T] [--debug] [--no-framework] [--headless] [--viewport ...]   build + start/reload
  --via device [--serial S]   the browser gets its whole network (names included) from the connected device, for
                              when only the device reaches the servers (VPN); the target's "restVia" is the default
  reload                      reload the page (picks up a new build; keeps your login session)
  stop                        close the managed browser and stop the interceptor daemon
  status                      running session, target, URL, DevTools port, intercepted/blocked request counts

drive & debug the app   (same CDP driver as mdt device; you can click & use F12 DevTools manually too)
  ui [--all] [--json]         visible controls as [ref] lines + page text
  tap <ref|"text"> | --id <element id> | --selector css | --xy x,y [--nth N] [--js]
  type <ref|"text"> "value" [--clear] [--enter]
  key back|enter|tab|escape|backspace|arrowdown|arrowup
  scroll [down|up|<ref>]      wait "<text>" | --selector css [--timeout 20] [--gone]
  state                       page, page stack, datasource counts (debug builds)
  eval "<js>"                 run JS in the app window, print the result
  console [--seconds 3] [--errors] [--reload]
  network [--errors] [--api] [--grep re] [--limit 100] [--json]
  screenshot [--out f.png]
`,
  manage: `mdt manage: Maximo Manage configuration in Manage/, part by part   (targets/<name>.json, as mdt rest)

  export <part> [NAME|'PREFIX*'...] [--all] [--target T]   Maximo -> files + drift baseline in .mdt/manage/<target>/
  diff <part> [NAME...] [--all] [--target T]     Maximo vs the files (unified diff): changed, only here, only in Maximo,
                                                 and drift: changed in Maximo after the last export
  import <part> [NAME...] [--target T] [--dry-run] [--yes] [--force] [--no-prune]
                                                 files -> Maximo, so that Maximo holds what the files say: adds and
                                                 changes, and removes rows only in Maximo (--no-prune keeps them).
                                                 Records themselves are never deleted. Stops for records changed in
                                                 Maximo since the export (--force overrides). --dry-run shows the
                                                 requests; asks before sending (--yes); re-exports after.

parts (named after Maximo's tables)
  autoscript  automation scripts: Manage/autoscript/<NAME>.py|js + <NAME>.yaml (fields, autoscriptvars,
              scriptlaunchpoint with launchpointvars). Without NAMEs: every script. Was "scripts": its first
              run moves Manage/scripts + Manage/launchpoints here (git mv).
  maxgroup    security groups: Manage/maxgroup/<GROUP>.yaml (settings, applicationauth app: [options],
              siteauth, locauth, securityrestrict, limittolerance, ...). Without NAMEs: every group. Import sends
              the fields and rights (MXAPIGROUP sigoption.authorized); conditional rights and the other tables
              are compared and reported, MXAPIGROUP can't write them.
  groupuser   members of security groups: Manage/groupuser/<GROUP>.yaml (userids). Without NAMEs: every group.
              The API key's user needs Authorize Group Reassignment (GRPREASSIGNAUTH) for the groups it changes.
  maxdomain   domains: Manage/maxdomain/<DOMAINID>.yaml (synonymdomain, alndomain, numericdomain,
              numrangedomain, maxtabledomain/crossoverdomain, maxdomvalcond). Without NAMEs: the domains that
              have a file here; --all: every domain.
  persongroup person groups: Manage/persongroup/<GROUP>.yaml (settings). Without NAMEs: every person group.
  persongroupteam  members of person groups: Manage/persongroupteam/<GROUP>.yaml (persongroupteam rows:
              resppartygroup is the member, respparty the member itself or an alternate). Without NAMEs:
              every person group. Persons that don't exist on the target are reported, not sent.
  crontaskdef cron tasks: Manage/crontaskdef/<CRONTASK>.yaml (fields, crontaskinstance by instancename with
              crontaskparam). Without NAMEs: every cron task. Import adds, changes and (unless --no-prune)
              removes instances and sets parameter values; Maximo creates the parameter rows itself. The
              values of password-like parameters are neither exported nor sent.
  maxintobject  object structures: Manage/maxintobject/<OS>.yaml (settings, maxintobjdetail with maxintobjcols
              and maxintobjalias, maxintobjapp). Without NAMEs: every object structure. Import sends the
              changed settings and rows in one request; an object structure is never deleted.
  oslcquery   query definitions of object structures (the saved-query names of REST and Mobile datasources):
              Manage/oslcquery/<OS>.yaml (oslcquery rows by clausename). Without NAMEs: every object structure
              that has one. Import sends a request per row: POST a new one, PATCH a changed one, DELETE one
              that is only in Maximo (unless --no-prune).
  query       saved queries of the applications: Manage/query/<APP>.yaml (query rows by clausename and owner,
              public and private). A query definition of type appclause takes its condition from here.
              Without NAMEs: every application that has one. Import as for oslcquery; a file that a user's
              new search has changed in Maximo since the export stops as drift. Maximo lets only a query's
              owner delete it: import deletes the API key user's own and reports the others.
              REST writes to these three need INSERT, SAVE and DELETE on MXINTOBJECT, MXAPIOSLCQUERY and
              MXAPIQUERY for the API key's user.

  --via device|local [--serial S]: as for mdt rest. Policy: rest (reading Maximo), manage (writing Manage/),
  manage-import or manage-import-<part>, and rest (writing to Maximo: both must allow it).
`,
  rest: `mdt rest: Maximo REST   (targets/<name>.json with an API key; policy key rest: GET = read, anything else = write)

  rest GET|POST|PATCH|DELETE <path> [--target T] [--data '<json>' | --data @file.json]
       [--action wsmethod:changeStatus] [--properties a,b] [--via device|local] [--serial S] [--raw] [--dry-run]

  <path> after /<context>/api/: whoami, "os/mxapiwodetail?oslc.where=wonum=\\"1001\\"", an href
  --via device: the same curl, tunneled through the device (when only it reaches Maximo)
`
};

// namespace -> commands; old commands only say where they went
const NAMESPACES = {
  mobile: ['build', 'package', 'upload', 'publish', 'ootb', 'upgrade', 'diff', 'app', 'image', 'env'],
  device: ['push', 'deploy', 'reload', 'backup', 'restore', 'status', 'adb', 'ui', 'tap', 'type', 'key', 'scroll', 'wait', 'state', 'eval', 'console', 'screenshot', 'logcat'],
  browser: ['start', 'deploy', 'reload', 'stop', 'status', 'ui', 'tap', 'type', 'key', 'scroll', 'wait', 'state', 'eval', 'console', 'screenshot', 'network'],
  manage: ['export', 'diff', 'import']
};
const MOVED = Object.fromEntries(
  ['mobile', 'device'].flatMap(ns => NAMESPACES[ns].filter(x => x !== 'status').map(x => [x, ns]))
);
const MOBILE_MOVED_TO_DEVICE = new Set(['push', 'deploy', 'reload', 'backup', 'restore']);

const VALUE_OPTS = new Set([
  'packages', 'name', 'tag', 'save', 'out', 'target', 'release', 'serial', 'as', 'to', 'base',
  'app', 'selector', 'text', 'nth', 'xy', 'seconds', 'timeout', 'lines', 'grep', 'limit', 'text-limit', 'id', 'os', 'channel',
  'data', 'action', 'properties', 'via', 'viewport', 'profile', 'path', 'browser'
]);

function parseArgs(argv) {
  const pos = [];
  const opt = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const [k, v] = a.slice(2).split(/=(.*)/s, 2);
      if (v !== undefined) opt[k] = v;
      else if (VALUE_OPTS.has(k) && argv[i + 1] !== undefined && !argv[i + 1].startsWith('--')) opt[k] = argv[++i];
      else opt[k] = true;
    } else pos.push(a);
  }
  return {pos, opt};
}

async function mobile(cfg, cmd, rest, opt) {
  const a = {pos: rest, opt};
  switch (cmd) {
    case 'ootb':
      return cmdOotb(cfg, a);
    case 'diff':
      return cmdDiff(cfg, a);
    case 'upgrade':
      return cmdUpgrade(cfg, a);
    case 'env':
      return cmdEnv(cfg, a);
    case 'build':
      return void buildApp(cfg, rest[0], opt);
    case 'package':
      return void cmdPackage(cfg, rest[0], opt);
    case 'upload':
      return cmdUpload(cfg, rest[0], opt);
    case 'publish': {
      loadTarget(opt.target); // fail before building if the target is wrong
      const dir = cmdPackage(cfg, rest[0], opt);
      return cmdUpload(cfg, rest[0], {...opt, release: dir});
    }
    case 'image':
      if (rest[0] === 'build') return cmdImageBuild(cfg, opt);
      return fail('usage: mdt mobile image build [--tag T] [--save [file.tar]]');
    case 'app':
      if (rest[0] === 'import') return cmdAppImport(cfg, rest[1], opt);
      return fail('usage: mdt mobile app import <appId> [--ootb] [--as FOLDER]');
  }
}

async function device(cfg, cmd, rest, opt) {
  if (cmd === 'status') return printDevice(new Device(cfg, opt));
  if (cmd === 'adb') return cmdAdb(cfg, {pos: rest, opt});
  if (cmd === 'backup') {
    const dev = new Device(cfg, opt).ensure();
    const appId = String(rest[0] || '').toLowerCase();
    if (!dev.listApps().includes(appId)) fail(`${appId || '<app>'} is not installed on the device`);
    return void backup(dev, appId);
  }
  if (cmd === 'push') return cmdPush(cfg, rest[0], opt);
  if (cmd === 'deploy') {
    if (opt['dry-run']) {
      const app = appOf(rest[0]);
      console.log(`device deploy ${app.id} (${opt.debug ? 'debug' : 'release'}): would build then push to ${cfg.device.package}`);
      return;
    }
    buildApp(cfg, rest[0], opt);
    return cmdPush(cfg, rest[0], opt);
  }
  if (cmd === 'reload') return reload(new Device(cfg, opt).ensure(), String(rest[0] || 'navigator').toLowerCase(), {restart: !!opt.restart});
  if (cmd === 'restore') return cmdRestore(cfg, rest[0], rest[1], opt);
  const dev = new Device(cfg, opt).ensure();
  return cmdDrive(drive.deviceConnector(dev), cmd, rest, opt, {
    reloadFn: (o, r) => reload(dev, String(o.app || r[0] || 'navigator').toLowerCase())
  });
}

/** device: off also stops mdt browser via device (adb shell + forward), like mdt rest --via device */
function refuseIfDeviceOff(opt) {
  if (viaOf(resolveTarget(opt.target), opt) === 'device') refuseIfBlocked('device-read');
}

async function browser(cfg, cmd, rest, opt) {
  if (cmd === 'status') return printBrowserStatus(cfg);
  if (cmd === 'stop') return stopBrowser();
  if (cmd === 'start') {
    const bundle = rest[0] ? browserBundleFor(cfg, rest[0], opt) : null; // no app: Manage itself
    if (opt['dry-run']) {
      const br = resolveBrowser(cfg, opt.browser);
      const t = resolveTarget(opt.target);
      console.log(bundle ? `browser start ${bundle.appId} (${bundle.meta?.debug ? 'debug' : 'release'}, ${bundle.from}):` : 'browser start: Manage itself, no local bundle:');
      if (bundle) console.log(`  bundle   ${rel(bundle.wwwDir)}`);
      console.log(`  target   ${t.name} (${t.domain})`);
      console.log(`  network  ${viaOf(t, opt) === 'device' ? 'all of it through the connected device' : 'this PC'}`);
      console.log(`  browser  ${br ? br.path : 'not found'}`);
      return;
    }
    refuseIfDeviceOff(opt);
    return void (await startBrowser(cfg, bundle, opt));
  }
  if (cmd === 'deploy') {
    const cur = await activeSession();
    const effOpt = !opt.target && cur ? {...opt, target: cur.targetName, via: opt.via || cur.via} : opt;
    if (opt['dry-run']) {
      const app = appOf(rest[0]);
      console.log(`browser deploy ${app.id} (${opt.debug ? 'debug' : 'release'}): would build then ${cur ? 'reload/switch' : 'start'} browser on ${effOpt.target || '(sole target)'}`);
      return;
    }
    refuseIfDeviceOff(effOpt);
    buildApp(cfg, rest[0], opt);
    const bundle = browserBundleFor(cfg, rest[0], effOpt);
    return void (await startBrowser(cfg, bundle, effOpt));
  }
  if (cmd === 'reload') {
    const s = await requireSession();
    if (!s.appId) return reloadBrowser();
    const outMeta = readJson(path.join(P.out(s.appId), 'mdt-build.json'));
    const bundle = outMeta && fs.existsSync(path.join(P.out(s.appId), 'www', 'index.html')) ? {wwwDir: path.join(P.out(s.appId), 'www'), meta: outMeta} : null;
    return reloadBrowser(bundle);
  }
  if (cmd === 'network') {
    const items = await browserNetwork(opt);
    if (opt.json) return console.log(JSON.stringify(items, null, 1));
    for (const i of items) {
      const st = i.error ? c.red('ERR') : i.status === null ? c.dim('...') : i.status >= 400 ? c.red(String(i.status)) : c.green(String(i.status));
      const tag = i.source === 'local' ? c.dim('[local]  ') : i.source === 'blocked' ? c.yellow('[blocked]') : '         ';
      console.log(`${st.padEnd(4)} ${i.method.padEnd(6)} ${tag} ${i.url}${i.durationMs !== undefined ? c.dim(` (${i.durationMs}ms)`) : ''}${i.error ? c.red(`  ${i.error}`) : ''}`);
    }
    return info(`${items.length} request(s)${opt.errors ? ' (errors/blocked only)' : ''}${opt.api ? ' (Maximo API only)' : ''}`);
  }
  const s = await requireSession();
  return cmdDrive(browserConnector(s), cmd, rest, opt, {
    reloadFn: () => reloadBrowser()
  });
}

async function main() {
  const {pos, opt} = parseArgs(process.argv.slice(2));
  const [cmd, sub, ...rest] = pos;
  if (MOVED[cmd]) fail(`moved: use mdt ${MOVED[cmd]} ${cmd}`);
  if (cmd === 'mobile' && MOBILE_MOVED_TO_DEVICE.has(sub)) fail(`moved: use mdt device ${sub}`);
  const cfg = loadCfg();
  enforcePolicy(pos, opt);
  if (cmd === 'mobile' || cmd === 'device' || cmd === 'browser') {
    if (!sub || sub === 'help') return void process.stdout.write(HELP[cmd]);
    if (!NAMESPACES[cmd].includes(sub)) fail(`unknown: mdt ${cmd} ${sub} (mdt help ${cmd})`);
    return cmd === 'mobile' ? mobile(cfg, sub, rest, opt) : cmd === 'device' ? device(cfg, sub, rest, opt) : browser(cfg, sub, rest, opt);
  }
  const a = {pos: pos.slice(1), opt};
  switch (cmd) {
    case 'manage':
      return cmdManage(cfg, a);
    case 'rest':
      if (!sub || sub === 'help') return void process.stdout.write(HELP.rest);
      return cmdRest(cfg, a);
    case 'init':
      return cmdInit(cfg, a);
    case 'doctor':
      return void doctor(cfg);
    case 'status':
      return cmdStatus(cfg);
    case 'policy':
      return cmdPolicy(cfg, a);
    case undefined:
    case 'help':
      return void process.stdout.write(HELP[String(sub || 'main').toLowerCase()] || HELP.main);
    default:
      fail(`unknown command "${cmd}": mdt help`);
  }
}

main().catch(e => {
  if (e instanceof MdtError) console.error(c.red(`[mdt] ${e.message}`));
  else console.error(e);
  process.exit(1);
});
