// Manage part "scripts": Maximo automation scripts (object structure MXAPIAUTOSCRIPT) as files
//
//   Manage/scripts/<NAME>.<py|js|txt>   the source exactly as in Maximo (CRLF -> LF, trailing newline)
//   Manage/launchpoints/<NAME>.yaml     script settings, variables, launch points with their variables
//
// export: Maximo -> files, and a drift baseline in .mdt/manage/<target>/ (scripts.json +
//         copies of what was exported, base/)
// diff:   Maximo rendered through the same writer vs the local files (unified diff), and
//         drift: changed in Maximo after the last export
// import: local files -> Maximo, only what differs (PATCH, MERGE by name) or POST for new
//         scripts. Never deletes. Stops for scripts changed in Maximo since the last
//         export (--force overrides). Re-exports what it imported.
//
// REST goes through a restSession (comm/rest.mjs): the target's API key, local or via device.
import fs from 'node:fs';
import path from 'node:path';
import {P, c, confirm, fail, git, info, ok, rel, sha256, warn} from '../util.mjs';
import {COMMENTS, emit, equal, parse} from './yaml.mjs';

const OS = 'os/mxapiautoscript';
const PAGE = 500;
const FETCH_BY_NAME_MAX = 40; // more names than this: fetch everything and pick

export const DIR = {scripts: path.join(P.manage, 'scripts'), launchpoints: path.join(P.manage, 'launchpoints')};

const EXT = {python: 'py', jython: 'py', javascript: 'js', nashorn: 'js'};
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

// set by Maximo: shown in the YAML, never sent
const READ_ONLY = new Set(['autoscript', 'createdby', 'createddate', 'changeby', 'changedate', 'userdefined', 'createdbyemail', 'createdbyphone', 'owneremail', 'ownerphone']);

const lf = s => String(s).replace(/\r\n?/g, '\n');
/** a script source as stored here: LF, ending with a newline (an empty source stays empty) */
export const normSource = s => {
  const t = lf(s ?? '');
  return t && !t.endsWith('\n') ? `${t}\n` : t;
};

/** an href as a path for the target: Maximo may answer with another host name (e.g. the -ui route) than the target's */
const pathOf = href => String(href).replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]+/i, '');
const by = key => (a, b) => (String(a[key]) < String(b[key]) ? -1 : String(a[key]) > String(b[key]) ? 1 : 0);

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
  doc.variables = [...(rec.autoscriptvars || [])].sort(by('varname')).map(v => fields(v, ORDER.variable));
  doc.launchpoints = [...(rec.scriptlaunchpoint || [])].sort(by('launchpointname')).map(lp => {
    const d = fields(lp, ORDER.launchpoint);
    const vars = [...(lp.launchpointvars || [])].sort(by('varname')).map(v => fields(v, ORDER.lpvariable));
    if (vars.length) d.variables = vars;
    return d;
  });
  return doc;
}

const header = (name, ext) =>
  `# Automation script ${name} as in Maximo (MXAPIAUTOSCRIPT): settings, variables, launch points.\n` +
  `# Source: ../scripts/${name}.${ext}. Written by mdt manage export scripts; a comment after a value is Maximo's description of it.\n`;

/** {name, ext, source, yaml} of one record, as export writes them */
export function render(rec) {
  const name = rec.autoscript;
  const ext = extOf(rec.scriptlanguage);
  return {name, ext, source: normSource(rec.source), yaml: header(name, ext) + emit(toDoc(rec))};
}

// ---------------------------------------------------------------- local files

const fileOf = {
  yaml: name => path.join(DIR.launchpoints, `${name}.yaml`),
  source: (name, ext) => path.join(DIR.scripts, `${name}.${ext}`)
};

/** names of the local scripts: launchpoints/*.yaml, plus scripts/* without one */
export function localNames() {
  const names = new Set();
  if (fs.existsSync(DIR.launchpoints)) for (const f of fs.readdirSync(DIR.launchpoints)) if (f.endsWith('.yaml')) names.add(f.slice(0, -5));
  if (fs.existsSync(DIR.scripts)) for (const f of fs.readdirSync(DIR.scripts)) if (/\.(py|js|txt)$/.test(f)) names.add(f.replace(/\.(py|js|txt)$/, ''));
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
  for (const k of ['variables', 'launchpoints']) {
    if (doc[k] === undefined || doc[k] === null) doc[k] = [];
    if (!Array.isArray(doc[k])) fail(`${rel(yf)}: ${k} must be a list`);
  }
  const ext = extOf(doc.scriptlanguage);
  const sf = fileOf.source(name, ext);
  return {name, ext, yaml, doc, source: fs.existsSync(sf) ? fs.readFileSync(sf, 'utf8') : null, yamlFile: yf, sourceFile: sf};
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
const baseJson = t => path.join(baseDir(t), 'scripts.json');
const baseCopy = (t, kind, file) => path.join(baseDir(t), 'base', kind, file);

function readBaseline(t) {
  try {
    return JSON.parse(fs.readFileSync(baseJson(t), 'utf8'));
  } catch {
    return {};
  }
}

const sorted = entries => Object.fromEntries(entries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)));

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

/** unified diff of two texts (null = no file), labelled; '' when equal */
function udiff(a, b, labelA, labelB) {
  if (a === b) return '';
  const tmp = path.join(P.tmp, `manage-${process.pid}`);
  fs.mkdirSync(tmp, {recursive: true});
  const fa = path.join(tmp, 'a');
  const fb = path.join(tmp, 'b');
  try {
    if (a !== null) fs.writeFileSync(fa, a);
    if (b !== null) fs.writeFileSync(fb, b);
    const r = git(['diff', '--no-index', '--no-color', a === null ? '/dev/null' : rel(fa), b === null ? '/dev/null' : rel(fb)], {allowFail: true});
    const lines = String(r.stdout || '').split('\n');
    const hunk = lines.findIndex(l => l.startsWith('@@'));
    if (hunk < 0) return '';
    // git's header names the temp files: label both sides instead
    return [`--- ${a === null ? '/dev/null' : labelA}`, `+++ ${b === null ? '/dev/null' : labelB}`, ...lines.slice(hunk)].join('\n').replace(/\n+$/, '');
  } finally {
    fs.rmSync(tmp, {recursive: true, force: true});
  }
}

/** the diff Maximo -> local of one script (source + YAML); '' when the files match */
function scriptDiff(t, name, srv, loc) {
  const r = srv ? render(srv) : null;
  const ext = loc?.ext || r?.ext;
  const srcLocal = loc?.source === null || loc?.source === undefined ? null : normSource(loc.source);
  const parts = [
    udiff(r ? r.source : null, srcLocal, `${t.name}:scripts/${name}.${r?.ext || ext}`, `Manage/scripts/${name}.${ext}`),
    udiff(r ? r.yaml : null, loc ? lf(loc.yaml) : null, `${t.name}:launchpoints/${name}.yaml`, `Manage/launchpoints/${name}.yaml`)
  ];
  return parts.filter(Boolean).join('\n').replace(/\n+$/, '');
}

// ---------------------------------------------------------------- export

const writeIfChanged = (file, text) => {
  const old = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
  if (old === text) return false;
  fs.mkdirSync(path.dirname(file), {recursive: true});
  fs.writeFileSync(file, text);
  return true;
};

/** Maximo -> Manage/scripts + Manage/launchpoints (+ baseline). names = [] for all. */
export async function exportScripts(s, names = [], {quiet = false} = {}) {
  const t = s.target;
  const server = await fetchScripts(s, names);
  for (const n of names) if (!server.has(n)) warn(`${n}: no such script on ${t.name}`);
  const baseline = readBaseline(t);
  const counts = {written: 0, same: 0, migrated: 0};
  const changed = [];
  for (const rec of [...server.values()].sort(by('autoscript'))) {
    const r = render(rec);
    let touched = writeIfChanged(fileOf.source(r.name, r.ext), r.source);
    for (const other of ['py', 'js', 'txt']) {
      const f = fileOf.source(r.name, other);
      if (other !== r.ext && fs.existsSync(f)) {
        fs.rmSync(f); // the language changed: one source file per script
        touched = true;
      }
    }
    touched = writeIfChanged(fileOf.yaml(r.name), r.yaml) || touched;
    const txt = path.join(DIR.launchpoints, `${r.name}.txt`);
    if (fs.existsSync(txt)) {
      fs.rmSync(txt); // the plain-text format before YAML
      counts.migrated++;
    }
    if (touched) {
      counts.written++;
      changed.push(r.name);
    } else counts.same++;
    baseline[r.name] = {...stampOf(rec), sourceHash: sha256(r.source), yamlHash: sha256(r.yaml), exportedAt: new Date().toISOString()};
    writeIfChanged(baseCopy(t, 'scripts', `${r.name}.${r.ext}`), r.source);
    writeIfChanged(baseCopy(t, 'launchpoints', `${r.name}.yaml`), r.yaml);
  }
  fs.mkdirSync(baseDir(t), {recursive: true});
  fs.writeFileSync(baseJson(t), `${JSON.stringify(sorted(Object.entries(baseline)), null, 1)}\n`);
  if (!quiet) {
    if (changed.length && changed.length <= 30) for (const n of changed) console.log(`  ${c.green('M')} ${n}`);
    ok(`${server.size} script(s) from ${t.name}: ${counts.written} written, ${counts.same} unchanged${counts.migrated ? `, ${counts.migrated} launchpoints/*.txt replaced by .yaml` : ''}`);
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
  const server = await fetchScripts(s, names);
  const baseline = readBaseline(t);
  const list = names.length ? names : [...new Set([...localNames(), ...server.keys()])].sort();
  const res = {changed: [], onlyLocal: [], onlyServer: [], drift: [], same: 0};
  for (const name of list) {
    const srv = server.get(name);
    const loc = readLocal(name);
    const hasLocal = !!loc || ['py', 'js', 'txt'].some(e => fs.existsSync(fileOf.source(name, e)));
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
    if (k === 'variables' || k === 'launchpoints' || keep.has(k)) continue;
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

const withoutNulls = o => Object.fromEntries(Object.entries(o).filter(([k, v]) => !blank(v) && k !== 'variables'));

/** children by name: [{name, body, what}] for new and changed ones, and the names only on the server */
function childChanges(srvList, locList, key, kind, nested, createOnly = []) {
  const srvBy = new Map((srvList || []).map(x => [x[key], x]));
  const seen = new Set();
  const bodies = [];
  const what = [];
  const ignored = [];
  for (const x of locList || []) {
    if (blank(x?.[key])) fail(`a ${kind} without ${key}`);
    seen.add(x[key]);
    const s = srvBy.get(x[key]);
    const sub = nested ? nested(s?.variables, x.variables, x[key]) : null;
    if (!s) {
      bodies.push({...withoutNulls(x), ...(sub?.bodies.length ? {launchpointvars: sub.bodies} : {})});
      what.push(`${kind} ${x[key]} (new)`);
      continue;
    }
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
    }
  }
  const serverOnly = [...srvBy.keys()].filter(k => !seen.has(k)).map(k => `${kind} ${k}`);
  return {bodies, what, ignored, serverOnly};
}

/** what import sends for one script: {body|null, what[], ignored[], serverOnly[]} */
export function changesOf(srvRec, loc) {
  const srv = toDoc(srvRec);
  const {out, ignored} = changedFields(srv, loc.doc, new Set(['autoscript']));
  const what = Object.keys(out);
  const body = {...out};
  if (loc.source !== null && normSource(loc.source) !== normSource(srvRec.source)) {
    body.source = normSource(loc.source);
    what.unshift('source');
  }
  const vars = childChanges(srv.variables, loc.doc.variables, 'varname', 'variable');
  // actionname: only read when Maximo creates an ACTION launch point, never returned
  const lps = childChanges(
    srv.launchpoints,
    loc.doc.launchpoints,
    'launchpointname',
    'launch point',
    (s, l, name) => childChanges(s, l, 'varname', `launch point ${name} variable`),
    ['actionname']
  );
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
  for (const [k, v] of Object.entries(d)) if (k !== 'variables' && k !== 'launchpoints' && !READ_ONLY.has(k) && !blank(v)) body[k] = v;
  body.source = normSource(loc.source);
  if (d.variables.length) body.autoscriptvars = d.variables.map(withoutNulls);
  if (d.launchpoints.length) {
    body.scriptlaunchpoint = d.launchpoints.map(lp => ({...withoutNulls(lp), ...(lp.variables?.length ? {launchpointvars: lp.variables.map(withoutNulls)} : {})}));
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
  const want = names.length ? names : localNames();
  if (!want.length) fail(`no local scripts (${rel(DIR.launchpoints)}/*.yaml)`);
  const locals = [];
  for (const name of want) {
    const loc = readLocal(name);
    if (loc) locals.push(loc);
    else if (names.length) fail(`${name}: no ${rel(fileOf.yaml(name))}`);
    else warn(`${name}: ${rel(DIR.scripts)} has its source but there is no ${rel(fileOf.yaml(name))}: skipped`);
  }
  const server = await fetchScripts(s, locals.map(l => l.name));
  const baseline = readBaseline(t);
  const plan = [];
  const stopped = [];
  let same = 0;
  for (const loc of locals) {
    const srv = server.get(loc.name);
    if (!srv) {
      if (loc.source === null) fail(`${loc.name} is new: it needs ${rel(loc.sourceFile)}`);
      if (!loc.doc.scriptlanguage) fail(`${rel(loc.yamlFile)}: a new script needs scriptlanguage`);
      const d = scriptDiff(t, loc.name, null, loc);
      console.log(`${c.bold(`${loc.name}: new on ${t.name} (POST)`)}\n${d}\n`);
      for (const w of actionNotes(loc.doc.launchpoints)) info(`${loc.name}: ${w}`);
      plan.push({name: loc.name, kind: 'new', body: newScriptBody(loc)});
      continue;
    }
    if (loc.source === null) warn(`${loc.name}: no ${rel(loc.sourceFile)}: the source in Maximo stays as it is`);
    const ch = changesOf(srv, loc);
    for (const x of ch.serverOnly) warn(`${loc.name}: ${x} exists on ${t.name} only (not deleted)`);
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
      const bs = baseCopy(t, 'scripts', `${loc.name}.${r.ext}`);
      const byml = baseCopy(t, 'launchpoints', `${loc.name}.yaml`);
      if (base && fs.existsSync(byml)) {
        const bd = [
          udiff(fs.existsSync(bs) ? fs.readFileSync(bs, 'utf8') : null, r.source, `export:scripts/${loc.name}.${r.ext}`, `${t.name}:scripts/${loc.name}.${r.ext}`),
          udiff(fs.readFileSync(byml, 'utf8'), r.yaml, `export:launchpoints/${loc.name}.yaml`, `${t.name}:launchpoints/${loc.name}.yaml`)
        ]
          .filter(Boolean)
          .join('\n');
        if (bd) console.log(`${c.dim(`changed in Maximo since the export (baseline -> ${t.name}):`)}\n${bd}\n`);
      }
      continue;
    }
    console.log(`${c.bold(`${loc.name}: changed (PATCH${drifted ? ', --force' : ''}): ${ch.what.join('; ')}`)}\n${d}\n`);
    const newLps = (loc.doc.launchpoints || []).filter(lp => !(srv.scriptlaunchpoint || []).some(x => x.launchpointname === lp.launchpointname));
    for (const w of actionNotes(newLps)) info(`${loc.name}: ${w}`);
    plan.push({name: loc.name, kind: 'change', href: pathOf(srv.href), body: ch.body});
  }
  const summary = `${plan.filter(p => p.kind === 'new').length} new, ${plan.filter(p => p.kind === 'change').length} changed, ${same} unchanged${stopped.length ? `, ${stopped.length} stopped` : ''} (target ${t.name})`;
  const stopMsg = () =>
    `not sent, changed in Maximo after the last export: ${stopped.join(', ')}. Take Maximo's version with mdt manage export scripts <NAME>, or overwrite it with --force.`;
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
