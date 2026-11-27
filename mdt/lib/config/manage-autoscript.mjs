// Manage part "autoscript": Maximo automation scripts (AUTOSCRIPT, object structure MXAPIAUTOSCRIPT)
//
//   Manage/autoscript/<NAME>.<py|js|txt>   the source exactly as in Maximo (CRLF -> LF, trailing newline)
//   Manage/autoscript/<NAME>.yaml          the script's fields, autoscriptvars, scriptlaunchpoint
//                                          with their launchpointvars
//
// export: Maximo -> files, and a drift baseline in .mdt/manage/<target>/ (autoscript.json +
//         copies of what was exported, base/autoscript/)
// diff:   Maximo rendered through the same writer vs the local files (unified diff), and
//         drift: changed in Maximo after the last export
// import: local files -> Maximo, so that Maximo holds what the files say: PATCH (MERGE by
//         name) with what differs, variables and launch points only in Maximo as
//         {name, _action: Delete} unless --no-prune; POST for new scripts. Scripts themselves
//         are never deleted. Stops for scripts changed in Maximo since the last export
//         (--force overrides). Re-exports what it imported.
//
// Before 2026-11 this part was called "scripts", with Manage/scripts/ and Manage/launchpoints/
// and the YAML keys variables/launchpoints: migrate() moves such a project over (git mv).
//
// REST goes through a restSession (comm/rest.mjs): the target's API key, local or via device.
import fs from 'node:fs';
import path from 'node:path';
import {P, c, confirm, fail, git, info, ok, rel, sha256, warn} from '../util.mjs';
import {by, lf, pathOf, sorted, udiff, writeIfChanged} from './manage-common.mjs';
import {COMMENTS, emit, equal, parse} from './yaml.mjs';

const OS = 'os/mxapiautoscript';
const PAGE = 500;
const FETCH_BY_NAME_MAX = 40; // more names than this: fetch everything and pick

export const DIR = path.join(P.manage, 'autoscript');
const OLD = {scripts: path.join(P.manage, 'scripts'), launchpoints: path.join(P.manage, 'launchpoints')};

const EXT = {python: 'py', jython: 'py', javascript: 'js', nashorn: 'js'};
const EXTS = ['py', 'js', 'txt'];
export const extOf = lang => EXT[String(lang || '').toLowerCase()] || 'txt';

// REST plumbing and fields that are no settings (source has its own file)
const SKIP = new Set(['href', 'localref', '_rowstamp', 'source', 'statusdate', 'binaryscriptsource']);
const skipKey = (k, v) => SKIP.has(k) || k.endsWith('_collectionref') || k.endsWith('_description') || (k.endsWith('id') && typeof v === 'number');

// key order in the YAML: these first, the rest sorted
const ORDER = {
  script: ['autoscript', 'description', 'scriptlanguage', 'active', 'status', 'loglevel', 'version', 'userdefined', 'interface', 'owner', 'createdby', 'createddate', 'changeby', 'changedate'],
  variable: ['varname', 'vartype', 'varbindingtype', 'varbindingvalue', 'literaldatatype', 'allowoverride'],
  launchpoint: ['launchpointname', 'launchpointtype', 'description', 'active', 'objectname', 'attributename', 'actionname', 'add', 'update', 'delete', 'objectevent', 'eventtype', 'evcontext', 'condition'],
  lpvariable: ['varname', 'varbindingvalue', 'overridden']
};

// the lists in a script's YAML, as Maximo names them
const LISTS = new Set(['autoscriptvars', 'scriptlaunchpoint', 'launchpointvars']);

// set by Maximo: shown in the YAML, never sent
const READ_ONLY = new Set(['autoscript', 'createdby', 'createddate', 'changeby', 'changedate', 'userdefined', 'createdbyemail', 'createdbyphone', 'owneremail', 'ownerphone']);

/** a script source as stored here: LF, ending with a newline (an empty source stays empty) */
export const normSource = s => {
  const t = lf(s ?? '');
  return t && !t.endsWith('\n') ? `${t}\n` : t;
};

// ---------------------------------------------------------------- record -> files

/** the fields of one record the YAML keeps, in a stable order; Maximo's *_description as comments */
function fields(rec, order) {
  const out = {};
  const comments = {};
  const keys = Object.keys(rec).filter(k => !skipKey(k, rec[k]) && (rec[k] === null || typeof rec[k] !== 'object'));
  for (const k of [...order.filter(k => keys.includes(k)), ...keys.filter(k => !order.includes(k)).sort()]) {
    const v = rec[k];
    if (v === null || v === undefined || v === '') continue;
    out[k] = typeof v === 'string' ? lf(v) : v;
    if (rec[`${k}_description`]) comments[k] = rec[`${k}_description`];
  }
  out[COMMENTS] = comments;
  return out;
}

/** the YAML document of one MXAPIAUTOSCRIPT record (lean JSON) */
export function toDoc(rec) {
  const doc = fields(rec, ORDER.script);
  doc.autoscriptvars = [...(rec.autoscriptvars || [])].sort(by('varname')).map(v => fields(v, ORDER.variable));
  doc.scriptlaunchpoint = [...(rec.scriptlaunchpoint || [])].sort(by('launchpointname')).map(lp => {
    const d = fields(lp, ORDER.launchpoint);
    const vars = [...(lp.launchpointvars || [])].sort(by('varname')).map(v => fields(v, ORDER.lpvariable));
    if (vars.length) d.launchpointvars = vars;
    return d;
  });
  return doc;
}

const header = (name, ext) =>
  `# Automation script ${name} as in Maximo (AUTOSCRIPT, MXAPIAUTOSCRIPT): fields, autoscriptvars, scriptlaunchpoint.\n` +
  `# Source: ${name}.${ext}. Written by mdt manage export autoscript; a comment after a value is Maximo's description of it.\n`;

/** {name, ext, source, yaml} of one record, as export writes them */
export function render(rec) {
  const name = rec.autoscript;
  const ext = extOf(rec.scriptlanguage);
  return {name, ext, source: normSource(rec.source), yaml: header(name, ext) + emit(toDoc(rec))};
}

// ---------------------------------------------------------------- local files

const fileOf = {
  yaml: name => path.join(DIR, `${name}.yaml`),
  source: (name, ext) => path.join(DIR, `${name}.${ext}`)
};

/** names of the local scripts: autoscript/*.yaml, plus sources without one */
export function localNames() {
  const names = new Set();
  if (fs.existsSync(DIR)) {
    for (const f of fs.readdirSync(DIR)) {
      const m = f.match(/^(.+)\.(yaml|py|js|txt)$/);
      if (m) names.add(m[1]);
    }
  }
  return [...names].sort();
}

/** {name, ext, yaml, doc, source} of a local script, or null without its YAML file */
export function readLocal(name) {
  const yf = fileOf.yaml(name);
  if (!fs.existsSync(yf)) return null;
  const yaml = fs.readFileSync(yf, 'utf8');
  let doc;
  try {
    doc = parse(yaml, rel(yf));
  } catch (e) {
    fail(e.message);
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) fail(`${rel(yf)}: not a YAML mapping`);
  if (doc.autoscript !== undefined && String(doc.autoscript) !== name) fail(`${rel(yf)}: autoscript is ${doc.autoscript}, the file name says ${name}`);
  if (doc.variables !== undefined || doc.launchpoints !== undefined) fail(`${rel(yf)}: variables/launchpoints are now called autoscriptvars/scriptlaunchpoint`);
  for (const k of ['autoscriptvars', 'scriptlaunchpoint']) {
    if (doc[k] === undefined || doc[k] === null) doc[k] = [];
    if (!Array.isArray(doc[k])) fail(`${rel(yf)}: ${k} must be a list`);
  }
  for (const lp of doc.scriptlaunchpoint) {
    if (lp?.variables !== undefined) fail(`${rel(yf)}: launch point ${lp.launchpointname}: variables is now called launchpointvars`);
    if (lp?.launchpointvars !== undefined && lp.launchpointvars !== null && !Array.isArray(lp.launchpointvars)) fail(`${rel(yf)}: launchpointvars must be a list`);
  }
  const ext = extOf(doc.scriptlanguage);
  const sf = fileOf.source(name, ext);
  return {name, ext, yaml, doc, source: fs.existsSync(sf) ? fs.readFileSync(sf, 'utf8') : null, yamlFile: yf, sourceFile: sf};
}

// ---------------------------------------------------------------- migration from "scripts"

/** an old launchpoints/<NAME>.yaml text with the new key names and header; throws if it can't be converted */
function convertOldYaml(text, name) {
  const body = lf(text)
    .replace(/^(#[^\n]*\n)+/, '')
    .replace(/^variables:/m, 'autoscriptvars:')
    .replace(/^launchpoints:/m, 'scriptlaunchpoint:')
    .replace(/^(\s+)variables:/gm, '$1launchpointvars:');
  const doc = parse(body, name);
  if (!doc || typeof doc !== 'object' || doc.variables !== undefined || doc.launchpoints !== undefined) throw new Error(`${name}: not converted`);
  for (const lp of doc.scriptlaunchpoint || []) if (lp?.variables !== undefined) throw new Error(`${name}: launch point variables not converted`);
  return header(name, extOf(doc.scriptlanguage)) + body;
}

const filesIn = (dir, re) => (fs.existsSync(dir) ? fs.readdirSync(dir).filter(f => re.test(f)) : []);

/** move files into a directory: git mv for tracked ones, a plain rename for the rest */
function moveInto(files, dir) {
  fs.mkdirSync(dir, {recursive: true});
  for (let i = 0; i < files.length; i += 100) git(['mv', '-k', ...files.slice(i, i + 100).map(rel), rel(dir)], {allowFail: true});
  for (const f of files) if (fs.existsSync(f)) fs.renameSync(f, path.join(dir, path.basename(f)));
}

/** remove a directory that holds nothing but .gitkeep */
function dropIfEmpty(dir) {
  if (!fs.existsSync(dir)) return;
  if (fs.readdirSync(dir).some(f => f !== '.gitkeep')) return;
  if (fs.existsSync(path.join(dir, '.gitkeep'))) git(['rm', '-q', '-f', '--ignore-unmatch', rel(path.join(dir, '.gitkeep'))], {allowFail: true});
  fs.rmSync(dir, {recursive: true, force: true});
}

/** Manage/scripts + Manage/launchpoints (part "scripts") -> Manage/autoscript; local files only */
export function migrate() {
  const sources = filesIn(OLD.scripts, /\.(py|js|txt)$/).map(f => path.join(OLD.scripts, f));
  const yamls = filesIn(OLD.launchpoints, /\.yaml$/).map(f => path.join(OLD.launchpoints, f));
  // launchpoints/*.txt: the format before YAML, replaced by the .yaml of the same script
  for (const f of filesIn(OLD.launchpoints, /\.txt$/)) {
    if (fs.existsSync(path.join(OLD.launchpoints, f.replace(/\.txt$/, '.yaml')))) fs.rmSync(path.join(OLD.launchpoints, f));
    else warn(`${rel(path.join(OLD.launchpoints, f))}: the format before YAML, not moved: mdt manage export autoscript writes its YAML`);
  }
  if (!sources.length && !yamls.length) {
    dropIfEmpty(OLD.scripts);
    dropIfEmpty(OLD.launchpoints);
    return 0;
  }
  const clash = [...sources, ...yamls].map(f => path.join(DIR, path.basename(f))).filter(f => fs.existsSync(f));
  if (clash.length) fail(`Manage/scripts or Manage/launchpoints and ${rel(DIR)} both have: ${clash.map(f => path.basename(f)).join(', ')}. Keep one of each by hand.`);
  // convert everything first: nothing moves if one file can't be converted
  const converted = yamls.map(f => {
    const name = path.basename(f, '.yaml');
    try {
      return {name, text: convertOldYaml(fs.readFileSync(f, 'utf8'), name)};
    } catch (e) {
      return fail(`${rel(f)}: can't rename its keys to autoscriptvars/scriptlaunchpoint/launchpointvars (${e.message}): fix it by hand`);
    }
  });
  moveInto([...sources, ...yamls], DIR);
  for (const {name, text} of converted) fs.writeFileSync(fileOf.yaml(name), text);
  dropIfEmpty(OLD.scripts);
  dropIfEmpty(OLD.launchpoints);
  // drift baselines of every target: scripts.json -> autoscript.json, base/scripts + base/launchpoints -> base/autoscript
  const stateDir = path.join(P.state, 'manage');
  for (const t of fs.existsSync(stateDir) ? fs.readdirSync(stateDir) : []) {
    const d = path.join(stateDir, t);
    if (fs.existsSync(path.join(d, 'scripts.json')) && !fs.existsSync(path.join(d, 'autoscript.json'))) fs.renameSync(path.join(d, 'scripts.json'), path.join(d, 'autoscript.json'));
    const nb = path.join(d, 'base', 'autoscript');
    for (const f of filesIn(path.join(d, 'base', 'scripts'), /\.(py|js|txt)$/)) {
      fs.mkdirSync(nb, {recursive: true});
      fs.renameSync(path.join(d, 'base', 'scripts', f), path.join(nb, f));
    }
    for (const f of filesIn(path.join(d, 'base', 'launchpoints'), /\.yaml$/)) {
      const old = path.join(d, 'base', 'launchpoints', f);
      try {
        fs.mkdirSync(nb, {recursive: true});
        fs.writeFileSync(path.join(nb, f), convertOldYaml(fs.readFileSync(old, 'utf8'), path.basename(f, '.yaml')));
      } catch {
        // a base copy is only shown when import stops for drift; the next export writes it again
      }
      fs.rmSync(old);
    }
    for (const k of ['scripts', 'launchpoints']) fs.rmSync(path.join(d, 'base', k), {recursive: true, force: true});
  }
  ok(`moved ${yamls.length} script(s) from Manage/scripts + Manage/launchpoints to ${rel(DIR)} (git mv), YAML keys now autoscriptvars, scriptlaunchpoint, launchpointvars`);
  for (const md of [path.join(P.manage, 'README.md'), path.join(P.manage, 'CHANGES.md')]) {
    if (!fs.existsSync(md)) continue;
    const lines = fs.readFileSync(md, 'utf8').split('\n');
    lines.forEach((l, i) => {
      if (/\b(scripts|launchpoints)\/|manage (export|diff|import)\b[^\n`]*\bscripts\b/.test(l)) warn(`${rel(md)}:${i + 1} still names the old folders or part: ${l.trim().slice(0, 120)}`);
    });
  }
  return yamls.length;
}

// ---------------------------------------------------------------- Maximo

/** Map name -> record; all scripts, or the named ones */
async function fetchScripts(s, names = []) {
  const where = names.length && names.length <= FETCH_BY_NAME_MAX ? `&oslc.where=autoscript in [${names.map(n => `"${n}"`).join(',')}]` : '';
  let input = `${OS}?oslc.select=*&oslc.pageSize=${PAGE}&oslc.orderBy=%2Bautoscript${where}`;
  const all = [];
  for (let page = 0; input; page++) {
    if (page >= 200) fail('more than 200 pages of scripts: stopped');
    const r = await s.request('GET', input);
    all.push(...(r.json?.member || []));
    const next = r.json?.responseInfo?.nextPage?.href;
    input = next ? pathOf(next) : null;
  }
  const want = new Set(names);
  return new Map(all.filter(r => !names.length || want.has(r.autoscript)).map(r => [r.autoscript, r]));
}

// ---------------------------------------------------------------- drift baseline

const baseDir = t => path.join(P.state, 'manage', t.name);
const baseJson = t => path.join(baseDir(t), 'autoscript.json');
const baseCopy = (t, file) => path.join(baseDir(t), 'base', 'autoscript', file);

function readBaseline(t) {
  try {
    return JSON.parse(fs.readFileSync(baseJson(t), 'utf8'));
  } catch {
    return {};
  }
}

/** what tells whether a script changed in Maximo: rowstamps of the script, its launch points and variables, changedate */
function stampOf(rec) {
  return {
    rowstamp: rec._rowstamp ?? null,
    changedate: rec.changedate ?? null,
    launchpoints: sorted((rec.scriptlaunchpoint || []).map(l => [l.launchpointname, l._rowstamp ?? null])),
    // script variables by name, launch point variables as <launch point>/<variable>
    variables: sorted([
      ...(rec.autoscriptvars || []).map(v => [v.varname, v._rowstamp ?? null]),
      ...(rec.scriptlaunchpoint || []).flatMap(l => (l.launchpointvars || []).map(v => [`${l.launchpointname}/${v.varname}`, v._rowstamp ?? null]))
    ])
  };
}

const sameStamp = (a, b) => ['rowstamp', 'changedate', 'launchpoints', 'variables'].every(k => JSON.stringify(a?.[k] ?? null) === JSON.stringify(b?.[k] ?? null));

function driftText(srv, base) {
  const now = stampOf(srv);
  const what = [];
  if (now.rowstamp !== base.rowstamp || now.changedate !== base.changedate) what.push(`script (changedate ${base.changedate} -> ${now.changedate}${srv.changeby ? ` by ${srv.changeby}` : ''})`);
  for (const k of new Set([...Object.keys(now.launchpoints), ...Object.keys(base.launchpoints || {})])) if (now.launchpoints[k] !== base.launchpoints?.[k]) what.push(`launch point ${k}`);
  for (const k of new Set([...Object.keys(now.variables), ...Object.keys(base.variables || {})])) if (now.variables[k] !== base.variables?.[k]) what.push(`variable ${k}`);
  return what.join(', ');
}

// ---------------------------------------------------------------- diffs

/** the diff Maximo -> local of one script (source + YAML); '' when the files match */
function scriptDiff(t, name, srv, loc) {
  const r = srv ? render(srv) : null;
  const ext = loc?.ext || r?.ext;
  const srcLocal = loc?.source === null || loc?.source === undefined ? null : normSource(loc.source);
  const parts = [
    udiff(r ? r.source : null, srcLocal, `${t.name}:autoscript/${name}.${r?.ext || ext}`, `${rel(DIR)}/${name}.${ext}`),
    udiff(r ? r.yaml : null, loc ? lf(loc.yaml) : null, `${t.name}:autoscript/${name}.yaml`, `${rel(DIR)}/${name}.yaml`)
  ];
  return parts.filter(Boolean).join('\n').replace(/\n+$/, '');
}

// ---------------------------------------------------------------- export

/** Maximo -> Manage/autoscript (+ baseline). names = [] for all. */
export async function exportScripts(s, names = [], {quiet = false} = {}) {
  const t = s.target;
  migrate();
  const server = await fetchScripts(s, names);
  for (const n of names) if (!server.has(n)) warn(`${n}: no such script on ${t.name}`);
  const baseline = readBaseline(t);
  const changed = [];
  let same = 0;
  for (const rec of [...server.values()].sort(by('autoscript'))) {
    const r = render(rec);
    let touched = writeIfChanged(fileOf.source(r.name, r.ext), r.source);
    for (const other of EXTS) {
      const f = fileOf.source(r.name, other);
      if (other !== r.ext && fs.existsSync(f)) {
        fs.rmSync(f); // the language changed: one source file per script
        touched = true;
      }
    }
    touched = writeIfChanged(fileOf.yaml(r.name), r.yaml) || touched;
    if (touched) changed.push(r.name);
    else same++;
    baseline[r.name] = {...stampOf(rec), sourceHash: sha256(r.source), yamlHash: sha256(r.yaml), exportedAt: new Date().toISOString()};
    writeIfChanged(baseCopy(t, `${r.name}.${r.ext}`), r.source);
    writeIfChanged(baseCopy(t, `${r.name}.yaml`), r.yaml);
  }
  fs.mkdirSync(baseDir(t), {recursive: true});
  fs.writeFileSync(baseJson(t), `${JSON.stringify(sorted(Object.entries(baseline)), null, 1)}\n`);
  if (!quiet) {
    if (changed.length && changed.length <= 30) for (const n of changed) console.log(`  ${c.green('M')} ${n}`);
    ok(`${server.size} script(s) from ${t.name}: ${changed.length} written, ${same} unchanged`);
    if (!names.length) {
      const gone = localNames().filter(n => !server.has(n));
      if (gone.length) warn(`only here, not on ${t.name} (kept): ${gone.join(', ')}`);
    }
    info(`baseline for drift checks: ${rel(baseJson(t))}`);
  }
  return {server, changed};
}

// ---------------------------------------------------------------- diff

/** Maximo vs local files; returns {changed, onlyLocal, onlyServer, drift} */
export async function diffScripts(s, names = [], {print = true} = {}) {
  const t = s.target;
  migrate();
  const server = await fetchScripts(s, names);
  const baseline = readBaseline(t);
  const list = names.length ? names : [...new Set([...localNames(), ...server.keys()])].sort();
  const res = {changed: [], onlyLocal: [], onlyServer: [], drift: [], same: 0};
  for (const name of list) {
    const srv = server.get(name);
    const loc = readLocal(name);
    const hasLocal = !!loc || EXTS.some(e => fs.existsSync(fileOf.source(name, e)));
    if (srv && baseline[name] && !sameStamp(stampOf(srv), baseline[name])) res.drift.push(`${name}: ${driftText(srv, baseline[name])}`);
    if (!srv && !hasLocal) {
      warn(`${name}: neither on ${t.name} nor here`);
      continue;
    }
    if (srv && !loc) {
      res.onlyServer.push(name);
      continue;
    }
    const d = scriptDiff(t, name, srv, loc);
    if (!srv) res.onlyLocal.push(name);
    else if (d) res.changed.push(name);
    else res.same++;
    if (d && print) console.log(`${d}\n`);
  }
  if (print) {
    const line = (label, l) => l.length && console.log(`${label} (${l.length}): ${l.join(', ')}`);
    line(c.yellow('changed'), res.changed);
    line(c.green(`only here (new for ${t.name})`), res.onlyLocal);
    line(`only on ${t.name}`, res.onlyServer);
    if (res.drift.length) console.log(`${c.red(`changed in Maximo after the last export (${res.drift.length})`)}:\n  ${res.drift.join('\n  ')}`);
    if (!res.changed.length && !res.onlyLocal.length && !res.onlyServer.length && !res.drift.length) ok(`no differences: ${res.same} script(s) match ${t.name}`);
    else info(`${res.same} script(s) match ${t.name}`);
  }
  return res;
}

// ---------------------------------------------------------------- import

const blank = v => v === undefined || v === null;

/** fields of `loc` that differ from `srv` (both parsed YAML maps); lists and keys left out */
function changedFields(srv, loc, keep) {
  const out = {};
  const ignored = [];
  for (const k of new Set([...Object.keys(srv), ...Object.keys(loc)])) {
    if (LISTS.has(k) || keep.has(k)) continue;
    const a = srv[k];
    const b = loc[k];
    if (equal(blank(a) ? null : a, blank(b) ? null : b)) continue;
    if (READ_ONLY.has(k)) ignored.push(k);
    else if (blank(b)) {
      if (typeof a === 'string') out[k] = ''; // removed here: clear it in Maximo
      else ignored.push(k);
    } else out[k] = b;
  }
  return {out, ignored};
}

const withoutNulls = o => Object.fromEntries(Object.entries(o).filter(([k, v]) => !blank(v) && !LISTS.has(k)));

/**
 * children by name: bodies for new and changed ones, {name, _action: Delete} for the ones only
 * in Maximo when prune is set (else listed in serverOnly)
 */
function childChanges(srvList, locList, key, kind, {prune, nested, createOnly = []} = {}) {
  const srvBy = new Map((srvList || []).map(x => [x[key], x]));
  const seen = new Set();
  const bodies = [];
  const what = [];
  const ignored = [];
  const serverOnly = [];
  for (const x of locList || []) {
    if (blank(x?.[key])) fail(`a ${kind} without ${key}`);
    seen.add(x[key]);
    const s = srvBy.get(x[key]);
    if (!s) {
      bodies.push({...withoutNulls(x), ...(x.launchpointvars?.length ? {launchpointvars: x.launchpointvars.map(withoutNulls)} : {})});
      what.push(`${kind} ${x[key]} (new)`);
      continue;
    }
    const sub = nested ? nested(s.launchpointvars, x.launchpointvars, x[key]) : null;
    const {out, ignored: ign} = changedFields(s, x, new Set([key, ...createOnly]));
    ignored.push(...ign.map(f => `${kind} ${x[key]}: ${f}`));
    const n = Object.keys(out);
    if (n.length || sub?.bodies.length) {
      bodies.push({[key]: x[key], ...out, ...(sub?.bodies.length ? {launchpointvars: sub.bodies} : {})});
      if (n.length) what.push(`${kind} ${x[key]}: ${n.join(', ')}`);
    }
    if (sub) {
      what.push(...sub.what);
      ignored.push(...sub.ignored);
      serverOnly.push(...sub.serverOnly);
    }
  }
  for (const k of [...srvBy.keys()].filter(k => !seen.has(k))) {
    if (prune) {
      bodies.push({[key]: k, _action: 'Delete'});
      what.push(`${kind} ${k} (remove)`);
    } else serverOnly.push(`${kind} ${k}`);
  }
  return {bodies, what, ignored, serverOnly};
}

/** what import sends for one script: {body|null, what[], ignored[], serverOnly[]} */
export function changesOf(srvRec, loc, {prune = true} = {}) {
  const srv = toDoc(srvRec);
  const {out, ignored} = changedFields(srv, loc.doc, new Set(['autoscript']));
  const what = Object.keys(out);
  const body = {...out};
  if (loc.source !== null && normSource(loc.source) !== normSource(srvRec.source)) {
    body.source = normSource(loc.source);
    what.unshift('source');
  }
  const vars = childChanges(srv.autoscriptvars, loc.doc.autoscriptvars, 'varname', 'variable', {prune});
  // actionname: only read when Maximo creates an ACTION launch point, never returned
  const lps = childChanges(srv.scriptlaunchpoint, loc.doc.scriptlaunchpoint, 'launchpointname', 'launch point', {
    prune,
    createOnly: ['actionname'],
    nested: (s, l, name) => childChanges(s, l, 'varname', `launch point ${name} variable`, {prune})
  });
  if (vars.bodies.length) body.autoscriptvars = vars.bodies;
  if (lps.bodies.length) body.scriptlaunchpoint = lps.bodies;
  return {
    body: Object.keys(body).length ? body : null,
    what: [...what, ...vars.what, ...lps.what],
    ignored: [...ignored, ...vars.ignored, ...lps.ignored],
    serverOnly: [...vars.serverOnly, ...lps.serverOnly]
  };
}

/** POST body of a script that is only here */
export function newScriptBody(loc) {
  const d = loc.doc;
  const body = {autoscript: loc.name};
  for (const [k, v] of Object.entries(d)) if (!LISTS.has(k) && !READ_ONLY.has(k) && !blank(v)) body[k] = v;
  body.source = normSource(loc.source);
  if (d.autoscriptvars.length) body.autoscriptvars = d.autoscriptvars.map(withoutNulls);
  if (d.scriptlaunchpoint.length) {
    body.scriptlaunchpoint = d.scriptlaunchpoint.map(lp => ({...withoutNulls(lp), ...(lp.launchpointvars?.length ? {launchpointvars: lp.launchpointvars.map(withoutNulls)} : {})}));
  }
  return body;
}

/** notes for new ACTION launch points: MXAPIAUTOSCRIPT takes actionname (non-persistent) only when it creates one */
const actionNotes = launchpoints =>
  (launchpoints || [])
    .filter(lp => String(lp.launchpointtype).toUpperCase() === 'ACTION')
    .map(lp =>
      lp.actionname
        ? `new ACTION launch point ${lp.launchpointname}: uses the action ${lp.actionname}`
        : `new ACTION launch point ${lp.launchpointname}: Maximo creates an action named after it (actionname: <ACTION> in the YAML reuses an existing one)`
    );

/** local files -> Maximo. names = [] for every local script. */
export async function importScripts(s, names, opt = {}) {
  const t = s.target;
  const prune = !opt['no-prune'];
  migrate();
  const want = names.length ? names : localNames();
  if (!want.length) fail(`no local scripts (${rel(DIR)}/*.yaml)`);
  const locals = [];
  for (const name of want) {
    const loc = readLocal(name);
    if (loc) locals.push(loc);
    else if (names.length) fail(`${name}: no ${rel(fileOf.yaml(name))}`);
    else warn(`${name}: ${rel(DIR)} has its source but no ${name}.yaml: skipped`);
  }
  const server = await fetchScripts(s, locals.map(l => l.name));
  const baseline = readBaseline(t);
  const plan = [];
  const stopped = [];
  let same = 0;
  const show = p => opt['dry-run'] && console.log(c.dim(`  would send: ${p.kind === 'new' ? `POST ${OS}` : `PATCH ${p.href}`} ${JSON.stringify(p.body)}`));
  for (const loc of locals) {
    const srv = server.get(loc.name);
    if (!srv) {
      if (loc.source === null) fail(`${loc.name} is new: it needs ${rel(loc.sourceFile)}`);
      if (!loc.doc.scriptlanguage) fail(`${rel(loc.yamlFile)}: a new script needs scriptlanguage`);
      const d = scriptDiff(t, loc.name, null, loc);
      console.log(`${c.bold(`${loc.name}: new on ${t.name} (POST)`)}\n${d}\n`);
      for (const w of actionNotes(loc.doc.scriptlaunchpoint)) info(`${loc.name}: ${w}`);
      const p = {name: loc.name, kind: 'new', body: newScriptBody(loc)};
      show(p);
      plan.push(p);
      continue;
    }
    if (loc.source === null) warn(`${loc.name}: no ${rel(loc.sourceFile)}: the source in Maximo stays as it is`);
    const ch = changesOf(srv, loc, {prune});
    for (const x of ch.serverOnly) warn(`${loc.name}: ${x} exists on ${t.name} only (kept: --no-prune)`);
    if (ch.ignored.length) info(`${loc.name}: set by Maximo, not sent: ${ch.ignored.join(', ')}`);
    if (!ch.body) {
      same++;
      continue;
    }
    const d = scriptDiff(t, loc.name, srv, loc);
    const base = baseline[loc.name];
    const drifted = !base || !sameStamp(stampOf(srv), base);
    if (drifted && !opt.force) {
      stopped.push(loc.name);
      console.log(
        `${c.red(`${loc.name}: ${base ? `changed in Maximo after the last export (${driftText(srv, base)})` : `no export baseline for ${t.name}`}: not sent`)}\n` +
          `${c.dim(`${t.name} now -> local files:`)}\n${d}\n`
      );
      const r = render(srv);
      const bs = baseCopy(t, `${loc.name}.${r.ext}`);
      const byml = baseCopy(t, `${loc.name}.yaml`);
      if (base && fs.existsSync(byml)) {
        const bd = [
          udiff(fs.existsSync(bs) ? fs.readFileSync(bs, 'utf8') : null, r.source, `export:autoscript/${loc.name}.${r.ext}`, `${t.name}:autoscript/${loc.name}.${r.ext}`),
          udiff(fs.readFileSync(byml, 'utf8'), r.yaml, `export:autoscript/${loc.name}.yaml`, `${t.name}:autoscript/${loc.name}.yaml`)
        ]
          .filter(Boolean)
          .join('\n');
        if (bd) console.log(`${c.dim(`changed in Maximo since the export (baseline -> ${t.name}):`)}\n${bd}\n`);
      }
      continue;
    }
    console.log(`${c.bold(`${loc.name}: changed (PATCH${drifted ? ', --force' : ''}): ${ch.what.join('; ')}`)}\n${d}\n`);
    const newLps = (loc.doc.scriptlaunchpoint || []).filter(lp => !(srv.scriptlaunchpoint || []).some(x => x.launchpointname === lp.launchpointname));
    for (const w of actionNotes(newLps)) info(`${loc.name}: ${w}`);
    const p = {name: loc.name, kind: 'change', href: pathOf(srv.href), body: ch.body};
    show(p);
    plan.push(p);
  }
  const summary = `${plan.filter(p => p.kind === 'new').length} new, ${plan.filter(p => p.kind === 'change').length} changed, ${same} unchanged${stopped.length ? `, ${stopped.length} stopped` : ''} (target ${t.name}${prune ? '' : ', --no-prune'})`;
  const stopMsg = () =>
    `not sent, changed in Maximo after the last export: ${stopped.join(', ')}. Take Maximo's version with mdt manage export autoscript <NAME>, or overwrite it with --force.`;
  if (opt['dry-run'] || !plan.length) {
    info(`${summary}${opt['dry-run'] ? '. Dry run: nothing sent' : '. Nothing to send'}`);
    if (stopped.length) fail(stopMsg());
    return {plan, stopped};
  }
  info(summary);
  if (!opt.yes) await confirm(`Send ${plan.length} script(s) to ${t.name}? [y/N]`);
  for (const p of plan) {
    if (p.kind === 'new') await s.request('POST', OS, {data: p.body});
    else await s.request('PATCH', p.href, {data: p.body});
    ok(`${p.name}: ${p.kind === 'new' ? 'created' : 'updated'} on ${t.name}`);
  }
  await exportScripts(s, plan.map(p => p.name), {quiet: true});
  ok(`re-exported ${plan.length} script(s): files and baseline match ${t.name}`);
  if (stopped.length) fail(stopMsg());
  return {plan, stopped};
}
