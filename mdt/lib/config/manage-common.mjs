// Shared plumbing of the Manage parts (manage-*.mjs), and the engine of the parts that keep
// one YAML file per Maximo record (maxgroup, groupuser, maxdomain, maxintobject, ...) or per
// group of rows that are records of their own (oslcquery: per object structure, query: per
// application).
//
//   export: Maximo -> Manage/<part>/<ID>.yaml, and a drift baseline in .mdt/manage/<target>/
//           (<part>.json: sha256 of each exported file, base/<part>/: copies of them)
//   diff:   Maximo rendered through the same writer vs the local files (unified diff), and
//           drift: a record whose rendering differs from what was exported last
//   import: local files -> Maximo, so that Maximo holds what the file says: the part's plan()
//           adds, changes and (unless --no-prune) removes child rows. Records themselves are
//           never deleted (a file's record; the rows of oslcquery and query are). Stops for
//           records changed in Maximo since the last export (--force overrides). Re-exports
//           what it sent.
import fs from 'node:fs';
import path from 'node:path';
import {P, c, confirm, fail, git, info, ok, rel, sha256, warn} from '../util.mjs';
import {emit, equal, parse, COMMENTS} from './yaml.mjs';

export const PAGE = 500;
const BY_ID_MAX = 40; // ids per "in [...]" query

export const lf = s => String(s).replace(/\r\n?/g, '\n');
/** an href as a path for the target: Maximo may answer with another host name (e.g. the -ui route) than the target's */
export const pathOf = href => String(href).replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]+/i, '');
export const by = key => (a, b) => (String(a[key]) < String(b[key]) ? -1 : String(a[key]) > String(b[key]) ? 1 : 0);
export const sorted = entries => Object.fromEntries(entries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)));
export const blank = v => v === undefined || v === null || v === '';
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** unified diff of two texts (null = no file), labelled; '' when equal */
export function udiff(a, b, labelA, labelB) {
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

export const writeIfChanged = (file, text) => {
  const old = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
  if (old === text) return false;
  fs.mkdirSync(path.dirname(file), {recursive: true});
  fs.writeFileSync(file, text);
  return true;
};

/** every member of a collection query, following responseInfo.nextPage */
export async function fetchAll(s, input, what = 'records') {
  const all = [];
  for (let page = 0; input; page++) {
    if (page >= 200) fail(`more than 200 pages of ${what}: stopped`);
    const r = await s.request('GET', input);
    all.push(...(r.json?.member || []));
    const next = r.json?.responseInfo?.nextPage?.href;
    input = next ? pathOf(next) : null;
  }
  return all;
}

/** records by id in chunks of "<key> in [...]"; query(where) -> path */
export async function fetchByIds(s, ids, key, query, what) {
  const all = [];
  for (let i = 0; i < ids.length; i += BY_ID_MAX) {
    const chunk = ids.slice(i, i + BY_ID_MAX);
    all.push(...(await fetchAll(s, query(`${key} in [${chunk.map(n => JSON.stringify(String(n))).join(',')}]`), what)));
  }
  return all;
}

/**
 * as fetchByIds, for object structures where Maximo fails on some records (HTTP 500 on
 * MXINTOBJECT DMEXPGROUP on Bela): a chunk Maximo answers with an HTTP error is fetched id by
 * id, and the ids it still fails on are skipped with a warning (their files stay as they are).
 * Errors without an HTTP status (no connection, the device relay) still stop.
 */
export async function fetchByIdsSkipping(s, ids, key, query, what) {
  const httpError = e => /: HTTP \d{3}/.test(String(e?.message));
  const all = [];
  for (let i = 0; i < ids.length; i += BY_ID_MAX) {
    const chunk = ids.slice(i, i + BY_ID_MAX);
    try {
      all.push(...(await fetchByIds(s, chunk, key, query, what)));
    } catch (e) {
      if (!httpError(e)) throw e;
      for (const id of chunk) {
        try {
          all.push(...(await fetchByIds(s, [id], key, query, what)));
        } catch (e1) {
          if (!httpError(e1)) throw e1;
          warn(`${id}: skipped, Maximo can't return it (${String(e1.message).replace(/^.*?: (HTTP \d{3})/, '$1')})`);
        }
      }
    }
  }
  return all;
}

/** the distinct values of one field over a whole object structure (the ids of a part whose file holds rows) */
export async function distinctIds(s, os, key, what) {
  const rows = await fetchAll(s, `${os}?oslc.select=${key}&oslc.pageSize=${PAGE * 4}`, what);
  return [...new Set(rows.map(r => r[key]).filter(v => !blank(v)).map(String))].sort();
}

/** rows as one record per value of `key`: {[key]: value, [child]: [rows]} (a file that holds rows) */
export function groupRows(rows, key, child) {
  const out = new Map();
  for (const r of rows) {
    const id = String(r[key]);
    if (!out.has(id)) out.set(id, {[key]: id, [child]: []});
    out.get(id)[child].push(r);
  }
  return [...out.values()];
}

// ---------------------------------------------------------------- record -> YAML fields

const PLUMBING = new Set(['href', 'localref', '_rowstamp']);

/**
 * the plain fields of a REST record in a stable order (`order` first, the rest sorted),
 * without REST plumbing, numeric *id keys, empty values and `skip`; Maximo's
 * *_description as comments. `only` keeps just those keys.
 */
export function fieldsOf(rec, {order = [], skip = new Set(), only = null} = {}) {
  const out = {};
  const comments = {};
  const keys = Object.keys(rec || {}).filter(
    k =>
      !PLUMBING.has(k) &&
      !skip.has(k) &&
      !k.endsWith('_collectionref') &&
      !k.endsWith('_description') &&
      !(k.endsWith('id') && typeof rec[k] === 'number') &&
      (rec[k] === null || typeof rec[k] !== 'object') &&
      (!only || only.includes(k))
  );
  for (const k of [...order.filter(k => keys.includes(k)), ...keys.filter(k => !order.includes(k)).sort()]) {
    const v = rec[k];
    if (blank(v)) continue;
    out[k] = typeof v === 'string' ? lf(v) : v;
    if (rec[`${k}_description`]) comments[k] = rec[`${k}_description`];
  }
  out[COMMENTS] = comments;
  return out;
}

/** a list of records as YAML items, sorted by their `key` fields (then everything else) */
export function itemsOf(list, {key = [], order = [], skip, only, nested} = {}) {
  const items = (list || []).map(x => {
    const d = fieldsOf(x, {order: [...key, ...order], skip, only});
    if (nested) {
      for (const [k, fn] of Object.entries(nested)) {
        const sub = fn(x);
        if (sub.length) d[k] = sub;
      }
    }
    return d;
  });
  const sortKey = d => [...key.map(k => d[k] ?? ''), JSON.stringify(d)];
  return items.sort((a, b) => {
    const ka = sortKey(a);
    const kb = sortKey(b);
    for (let i = 0; i < ka.length; i++) {
      const x = ka[i];
      const y = kb[i];
      const r = typeof x === 'number' && typeof y === 'number' ? x - y : cmp(String(x), String(y));
      if (r) return r;
    }
    return 0;
  });
}

// ---------------------------------------------------------------- comparing parsed YAML

/** the fields of loc that differ from srv, as they are sent (a string emptied here is sent as '') */
export function fieldChanges(srv, loc, fields) {
  const out = {};
  for (const k of fields) {
    const a = blank(srv?.[k]) ? null : srv[k];
    const b = blank(loc?.[k]) ? null : loc[k];
    if (equal(a, b)) continue;
    if (b === null) {
      if (typeof a === 'string') out[k] = ''; // removed here: clear it in Maximo
    } else out[k] = b;
  }
  return out;
}

const keyOf = (x, key) => JSON.stringify(key.map(k => (blank(x?.[k]) ? null : x[k])));
const keyText = (x, key) => key.filter(k => !blank(x?.[k])).map(k => x[k]).join('/');
const plainItem = (x, drop = []) => Object.fromEntries(Object.entries(x).filter(([k, v]) => !blank(v) && !drop.includes(k)));

/**
 * child rows matched by their `key` fields. Returns what to send for new and changed rows,
 * `{<keys>, _action: 'Delete'}` for rows only in Maximo when prune is set, what changed
 * (what[]), and the rows only in Maximo that are kept (serverOnly[]).
 * required: key fields a row must have (default: the key without orgid/siteid, which are
 * empty for global rows). fields: the fields compared (default: all of both sides).
 * also: fields sent with the key of a changed or removed row (Maximo's own key has them).
 * ignore: fields that are neither compared nor sent (Maximo sets them).
 * nested: {yamlKey: {json, key, required, also, ignore}} rows one level down.
 */
export function childChanges(srvList, locList, {key, required, fields, kind, prune = false, nested = {}, also = [], ignore = []}) {
  const srvBy = new Map((srvList || []).map(x => [keyOf(x, key), x]));
  required ||= key.filter(k => k !== 'orgid' && k !== 'siteid');
  const ident = (x, s) => plainItem(Object.fromEntries([...key, ...also].map(k => [k, blank(x?.[k]) ? s?.[k] : x[k]])));
  const seen = new Set();
  const bodies = [];
  const what = [];
  const serverOnly = [];
  for (const x of locList || []) {
    if (!x || typeof x !== 'object' || Array.isArray(x)) fail(`${kind}: a list item that is not a mapping`);
    if (required.some(k => blank(x[k]))) fail(`${kind}: a row without ${required.join(', ')}`);
    const id = keyOf(x, key);
    if (seen.has(id)) fail(`${kind} ${keyText(x, key)}: twice in the file`);
    seen.add(id);
    const s = srvBy.get(id);
    const sub = {};
    for (const [yk, n] of Object.entries(nested)) {
      const r = childChanges(s?.[yk], x[yk], {...n, kind: `${kind} ${keyText(x, key)} ${yk}`, prune});
      if (r.bodies.length) sub[n.json] = r.bodies;
      what.push(...r.what);
      serverOnly.push(...r.serverOnly);
    }
    if (!s) {
      bodies.push({...plainItem(x, [...Object.keys(nested), ...ignore]), ...sub});
      what.push(`${kind} ${keyText(x, key)} (new)`);
      continue;
    }
    const compared = (fields || [...new Set([...Object.keys(s), ...Object.keys(x)])]).filter(f => !key.includes(f) && !(f in nested) && !ignore.includes(f));
    const out = fieldChanges(s, x, compared);
    if (Object.keys(out).length || Object.keys(sub).length) {
      bodies.push({...ident(x, s), ...out, ...sub});
      if (Object.keys(out).length) what.push(`${kind} ${keyText(x, key)}: ${Object.keys(out).join(', ')}`);
    }
  }
  for (const [id, s] of srvBy) {
    if (seen.has(id)) continue;
    if (prune) {
      bodies.push({...ident(s), _action: 'Delete'});
      what.push(`${kind} ${keyText(s, key)} (remove)`);
    } else serverOnly.push(`${kind} ${keyText(s, key)}`);
  }
  return {bodies, what, serverOnly};
}

/**
 * rows that are Maximo records of their own (a file holds the rows of one object structure or
 * application): the requests that make Maximo hold the file's rows. New rows are POSTed to
 * `os` with `parent` (the file's key) and all their fields, changed rows PATCHed with the
 * changed fields, rows only in Maximo DELETEd when prune is set.
 * srvRows: REST records (href). locRows: the file's rows. item(record) -> the row as a file
 * shows it. key, required, ignore, kind: as for childChanges. Rows that are only in Maximo
 * and are not removed although prune is set are reported in notSent[]: all of them when
 * `hold` gives a reason (the file drifted), and those locked(record) gives a reason for
 * (Maximo won't delete that row).
 */
export function rowRequests(srvRows, locRows, {os, parent = {}, key, required = key, ignore = [], kind, prune = false, item, hold = null, locked = () => null}) {
  const srvBy = new Map((srvRows || []).map(r => [keyOf(r, key), r]));
  const seen = new Set();
  const requests = [];
  const removals = [];
  const what = [];
  const serverOnly = [];
  const notSent = [];
  for (const x of locRows || []) {
    if (!x || typeof x !== 'object' || Array.isArray(x)) fail(`${kind}: a list item that is not a mapping`);
    if (required.some(k => blank(x[k]))) fail(`${kind}: a row without ${required.join(', ')}`);
    const id = keyOf(x, key);
    if (seen.has(id)) fail(`${kind} ${keyText(x, key)}: twice in the file`);
    seen.add(id);
    const raw = srvBy.get(id);
    if (!raw) {
      requests.push({method: 'POST', path: os, data: {...parent, ...plainItem(x, ignore)}});
      what.push(`${kind} ${keyText(x, key)} (new)`);
      continue;
    }
    const s = item(raw);
    const compared = [...new Set([...Object.keys(s), ...Object.keys(x)])].filter(f => !key.includes(f) && !ignore.includes(f));
    const out = fieldChanges(s, x, compared);
    if (!Object.keys(out).length) continue;
    requests.push({method: 'PATCH', path: pathOf(raw.href), data: out});
    what.push(`${kind} ${keyText(x, key)}: ${Object.keys(out).join(', ')}`);
  }
  for (const [id, raw] of srvBy) {
    if (seen.has(id)) continue;
    const why = prune ? hold || locked(raw) : null;
    if (why) notSent.push(`${kind} ${keyText(raw, key)} is not in the file, but ${why}`);
    else if (prune) {
      removals.push({method: 'DELETE', path: pathOf(raw.href)});
      what.push(`${kind} ${keyText(raw, key)} (remove)`);
    } else serverOnly.push(`${kind} ${keyText(raw, key)}`);
  }
  // removals last: when an earlier request fails, nothing was deleted yet
  return {requests: [...requests, ...removals], what, serverOnly, notSent};
}

// ---------------------------------------------------------------- names

const isPattern = n => /[*?]/.test(n);
const patternRe = n => new RegExp(`^${String(n).replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`, 'i');

/** ids that match names (exact, then case-insensitive, or * ? patterns); unknown = exact names not in ids */
export function matchNames(names, ids) {
  const out = new Set();
  const unknown = [];
  for (const n of names) {
    if (isPattern(n)) {
      const re = patternRe(n);
      const hits = ids.filter(id => re.test(id));
      if (!hits.length) warn(`${n}: matches nothing`);
      for (const h of hits) out.add(h);
    } else {
      const hit = ids.find(id => id === n) ?? ids.find(id => id.toUpperCase() === String(n).toUpperCase());
      if (hit !== undefined) out.add(hit);
      else unknown.push(n);
    }
  }
  return {ids: [...out], unknown};
}

// ---------------------------------------------------------------- the engine

/**
 * export / diff / import of a Manage part kept as one YAML file per Maximo record.
 *
 * spec: {
 *   part, noun, os, key,                // 'maxgroup', 'security group', 'os/mxapigroup', 'groupname'
 *   dir,                                // Manage/<part>
 *   defaultAll,                         // no NAMEs: every record (true) or the ones that have a file (false)
 *   listIds(s) -> [id],                 // every id on the server (cheap)
 *   fetch(s, ids) -> [record],          // full records of those ids
 *   toDoc(record) -> doc,               // the YAML document
 *   header(id) -> text,                 // comment lines on top of the file
 *   check(doc, file),                   // validate a local document (fail on errors)
 *   prepare(s, [{doc, srv}]) -> ctx,    // optional, import only: what plan() needs besides the record
 *   fresh(record) -> bool,              // optional: a record with nothing an import could overwrite (no
 *                                       // rows yet): import sends to it without an export baseline
 *   plan(srvRecord|null, doc, {prune, ctx, drift}) -> {kind, what[], notSent[], serverOnly[], requests[]}
 *                                       // drift: the record changed in Maximo after the last export
 *                                       // (the import goes on only with --force)
 *                                       // requests: {method, path, data}; path null = the record
 *                                       // that the POST before it created; a DELETE has no data
 *   importNote,                         // shown before sending
 *   rows,                               // optional: a file holds rows that are records of their own
 *                                       // ('query definition'); the wording of import follows it
 * }
 */
export function recordPart(spec) {
  const fileOf = id => path.join(spec.dir, `${String(id).replace(/[^A-Za-z0-9_.-]/g, '_')}.yaml`);
  const render = rec => spec.header(rec[spec.key]) + emit(spec.toDoc(rec));

  /** Map id -> {id, file, yaml, doc} of the local files (parsed and checked) */
  function locals() {
    const out = new Map();
    if (!fs.existsSync(spec.dir)) return out;
    for (const f of fs.readdirSync(spec.dir).filter(f => f.endsWith('.yaml')).sort()) {
      const file = path.join(spec.dir, f);
      const yaml = fs.readFileSync(file, 'utf8');
      let doc;
      try {
        doc = parse(yaml, rel(file));
      } catch (e) {
        fail(e.message);
      }
      if (!doc || typeof doc !== 'object' || Array.isArray(doc)) fail(`${rel(file)}: not a YAML mapping`);
      const id = blank(doc[spec.key]) ? f.slice(0, -5) : String(doc[spec.key]);
      doc[spec.key] = id;
      if (out.has(id)) fail(`${spec.noun} ${id}: in ${rel(out.get(id).file)} and ${rel(file)}`);
      spec.check(doc, rel(file));
      out.set(id, {id, file, yaml, doc});
    }
    return out;
  }

  const baseDir = t => path.join(P.state, 'manage', t.name);
  const baseJson = t => path.join(baseDir(t), `${spec.part}.json`);
  const baseCopy = (t, id) => path.join(baseDir(t), 'base', spec.part, path.basename(fileOf(id)));
  const readBaseline = t => {
    try {
      return JSON.parse(fs.readFileSync(baseJson(t), 'utf8'));
    } catch {
      return {};
    }
  };
  const drifted = (baseline, id, yaml) => !baseline[id] || baseline[id].hash !== sha256(yaml);

  /** the ids export and diff work on: {ids (server case), unknown, all, serverIds} */
  async function resolve(s, names, opt, local) {
    const all = !names.length && (opt.all || spec.defaultAll);
    if (!names.length && !all && !local.size) fail(`no local ${spec.part} files (${rel(spec.dir)}/*.yaml): name them (mdt manage export ${spec.part} NAME 'PREFIX*') or use --all`);
    const serverIds = await spec.listIds(s);
    if (all) return {ids: serverIds, unknown: [], all: true, serverIds};
    const m = matchNames(names.length ? names : [...local.keys()], [...new Set([...serverIds, ...local.keys()])]);
    const known = new Set(serverIds);
    return {ids: m.ids.filter(id => known.has(id)), unknown: [...m.unknown, ...m.ids.filter(id => !known.has(id))], all: false, serverIds};
  }

  async function fetchMap(s, ids) {
    const recs = ids.length ? await spec.fetch(s, ids) : [];
    return new Map(recs.map(r => [String(r[spec.key]), r]));
  }

  /** the href of one record, by id */
  async function hrefOf(s, id) {
    const [r] = await fetchAll(s, `${spec.os}?oslc.select=${spec.key}&oslc.where=${spec.key}=${JSON.stringify(String(id))}`);
    return r?.href ? pathOf(r.href) : null;
  }

  async function exportPart(s, names = [], opt = {}) {
    const t = s.target;
    const local = locals();
    const {ids, unknown, all, serverIds} = await resolve(s, names, opt, local);
    // a file of rows whose last row an import has just removed: Maximo has nothing under that id now
    const emptied = opt.sent && spec.rows ? unknown.filter(n => local.has(n)) : [];
    for (const n of unknown) if (!emptied.includes(n)) warn(`${n}: no such ${spec.noun} on ${t.name}`);
    const server = await fetchMap(s, ids);
    const baseline = readBaseline(t);
    for (const id of emptied) {
      delete baseline[id];
      fs.rmSync(baseCopy(t, id), {force: true});
    }
    const changed = [];
    for (const id of [...server.keys()].sort()) {
      const yaml = render(server.get(id));
      if (writeIfChanged(local.get(id)?.file || fileOf(id), yaml)) changed.push(id);
      baseline[id] = {hash: sha256(yaml), exportedAt: new Date().toISOString()};
      writeIfChanged(baseCopy(t, id), yaml);
    }
    fs.mkdirSync(baseDir(t), {recursive: true});
    fs.writeFileSync(baseJson(t), `${JSON.stringify(sorted(Object.entries(baseline)), null, 1)}\n`);
    if (!opt.quiet) {
      if (changed.length && changed.length <= 30) for (const n of changed) console.log(`  ${c.green('M')} ${n}`);
      ok(`${server.size} ${spec.noun}(s) from ${t.name}: ${changed.length} written, ${server.size - changed.length} unchanged`);
      if (all) {
        const known = new Set(serverIds);
        const gone = [...local.keys()].filter(n => !known.has(n));
        if (gone.length) warn(`only here, not on ${t.name} (kept): ${gone.join(', ')}`);
      }
      info(`baseline for drift checks: ${rel(baseJson(t))}`);
    }
    return {server, changed, emptied};
  }

  const diffOf = (t, id, srvYaml, loc) =>
    udiff(srvYaml, loc ? lf(loc.yaml) : null, `${t.name}:${spec.part}/${path.basename(fileOf(id))}`, loc ? rel(loc.file) : `${rel(spec.dir)}/${path.basename(fileOf(id))}`);

  async function diffPart(s, names = [], opt = {}) {
    const t = s.target;
    const local = locals();
    const {ids, unknown, all} = await resolve(s, names, opt, local);
    const server = await fetchMap(s, ids);
    const baseline = readBaseline(t);
    const list = [...new Set([...ids, ...unknown.filter(n => local.has(n)), ...(all ? [...local.keys()] : [])])].sort();
    for (const n of unknown) if (!local.has(n)) warn(`${n}: neither on ${t.name} nor here`);
    const res = {changed: [], onlyLocal: [], onlyServer: [], drift: [], same: 0};
    for (const id of list) {
      const srv = server.get(id);
      const loc = local.get(id);
      if (!srv && !loc) continue; // listed on the server, but its record was skipped (warned) and there is no file
      const srvYaml = srv ? render(srv) : null;
      if (srv && baseline[id] && drifted(baseline, id, srvYaml)) res.drift.push(id);
      if (srv && !loc) {
        res.onlyServer.push(id);
        continue;
      }
      const d = diffOf(t, id, srvYaml, loc);
      if (!srv) res.onlyLocal.push(id);
      else if (d) res.changed.push(id);
      else res.same++;
      if (d) console.log(`${d}\n`);
    }
    const line = (label, l) => l.length && console.log(`${label} (${l.length}): ${l.length > 60 ? `${l.slice(0, 60).join(', ')}, ...` : l.join(', ')}`);
    line(c.yellow('changed'), res.changed);
    line(c.green(`only here (new for ${t.name})`), res.onlyLocal);
    line(`only on ${t.name}`, res.onlyServer);
    line(c.red('changed in Maximo after the last export'), res.drift);
    if (!res.changed.length && !res.onlyLocal.length && !res.onlyServer.length && !res.drift.length) ok(`no differences: ${res.same} ${spec.noun}(s) match ${t.name}`);
    else info(`${res.same} ${spec.noun}(s) match ${t.name}`);
    return res;
  }

  async function importPart(s, names = [], opt = {}) {
    const t = s.target;
    const prune = !opt['no-prune'];
    const local = locals();
    if (!local.size) fail(`no local ${spec.part} files (${rel(spec.dir)}/*.yaml)`);
    const m = names.length ? matchNames(names, [...local.keys()]) : {ids: [...local.keys()], unknown: []};
    if (m.unknown.length) fail(`no local file for: ${m.unknown.join(', ')} (${rel(spec.dir)}/*.yaml)`);
    const serverIds = await spec.listIds(s);
    const server = await fetchMap(s, matchNames(m.ids, serverIds).ids);
    const srvOf = id => server.get(id) ?? [...server.values()].find(r => String(r[spec.key]).toUpperCase() === id.toUpperCase());
    const ctx = spec.prepare ? await spec.prepare(s, m.ids.map(id => ({doc: local.get(id).doc, srv: srvOf(id) || null}))) : null;
    const baseline = readBaseline(t);
    const plan = [];
    const stopped = [];
    let same = 0;
    for (const id of m.ids.sort()) {
      const loc = local.get(id);
      const srv = srvOf(id);
      const sid = srv ? String(srv[spec.key]) : id;
      const srvYaml = srv ? render(srv) : null;
      // a record another part has just created (a new group without members) was never exported
      const drift = !!srv && drifted(baseline, sid, srvYaml) && !(!baseline[sid] && spec.fresh?.(srv));
      const p = spec.plan(srv || null, loc.doc, {prune, ctx, drift});
      for (const x of p.serverOnly || []) warn(`${id}: ${x} exists on ${t.name} only (kept${prune ? '' : ': --no-prune'})`);
      for (const x of p.notSent || []) warn(`${id}: not sent: ${x}`);
      if (!p.what.length) {
        same++;
        continue;
      }
      const d = diffOf(t, id, srvYaml, loc);
      if (drift && !opt.force) {
        stopped.push(id);
        const why = baseline[sid] ? 'changed in Maximo after the last export' : `no export baseline for ${t.name}`;
        console.log(`${c.red(`${id}: ${why}: not sent`)}\n${c.dim(`${t.name} now -> local file:`)}\n${d}\n`);
        const bc = baseCopy(t, sid);
        if (baseline[sid] && fs.existsSync(bc)) {
          const bd = udiff(fs.readFileSync(bc, 'utf8'), srvYaml, `export:${spec.part}/${path.basename(bc)}`, `${t.name}:${spec.part}/${path.basename(bc)}`);
          if (bd) console.log(`${c.dim(`changed in Maximo since the export (baseline -> ${t.name}):`)}\n${bd}\n`);
        }
        continue;
      }
      const state = p.kind !== 'new' ? 'changed' : spec.rows ? `no ${spec.rows} on ${t.name} yet` : `new on ${t.name}`;
      console.log(`${c.bold(`${id}: ${state}${drift ? ' (--force)' : ''}: ${p.what.join('; ')}`)}\n${d}\n`);
      if (opt['dry-run']) for (const r of p.requests) console.log(c.dim(`  would send: ${r.method} ${r.path ?? '<href of the new record>'}${r.data === undefined ? '' : ` ${JSON.stringify(r.data)}`}`));
      plan.push({id: sid, ...p});
    }
    const summary = `${plan.filter(p => p.kind === 'new').length} new, ${plan.filter(p => p.kind !== 'new').length} changed, ${same} unchanged${stopped.length ? `, ${stopped.length} stopped` : ''} (target ${t.name}${prune ? '' : ', --no-prune'})`;
    const stopMsg = () =>
      `not sent, changed in Maximo after the last export (or never exported): ${stopped.join(', ')}. Take Maximo's version with mdt manage export ${spec.part} <NAME>, or overwrite it with --force.`;
    if (opt['dry-run'] || !plan.length) {
      info(`${summary}${opt['dry-run'] ? '. Dry run: nothing sent' : '. Nothing to send'}`);
      if (stopped.length) fail(stopMsg());
      return {plan, stopped};
    }
    info(summary);
    if (spec.importNote) info(spec.importNote);
    if (!opt.yes) await confirm(`Send ${plan.length} ${spec.noun}(s) to ${t.name}? [y/N]`);
    const done = [];
    for (const p of plan) {
      let created = null;
      let sent = 0;
      try {
        for (const r of p.requests) {
          const target = r.path ?? (created ||= await hrefOf(s, p.id));
          if (!target) fail(`${p.id}: created on ${t.name}, but its href is unknown: the rest was not sent (${r.method} ${JSON.stringify(r.data)})`);
          const res = await s.request(r.method, target, {data: r.data});
          sent++;
          if (r.method === 'POST') created = res.location ? pathOf(res.location) : null;
        }
      } catch (e) {
        // what went before stays in Maximo: say so, and keep the files and baseline of the finished ones right
        if (sent) warn(`${p.id}: ${sent} of ${p.requests.length} request(s) were sent before the error, so ${t.name} holds part of the change. See mdt manage diff ${spec.part} ${p.id} --target ${t.name}; import --force sends the rest.`);
        if (done.length) await exportPart(s, done, {quiet: true, sent: true}).catch(() => {});
        throw e;
      }
      done.push(p.id);
      ok(`${p.id}: ${spec.rows ? `${sent} request(s) sent to` : p.kind === 'new' ? 'created on' : 'updated on'} ${t.name}`);
    }
    const {emptied} = await exportPart(s, done, {quiet: true, sent: true});
    if (done.length > emptied.length) ok(`re-exported ${done.length - emptied.length} ${spec.noun}(s): files and baseline match ${t.name}`);
    for (const id of emptied) info(`${id}: no ${spec.rows} left on ${t.name}: ${rel(local.get(id)?.file || fileOf(id))} holds none and can be deleted`);
    if (stopped.length) fail(stopMsg());
    return {plan, stopped};
  }

  return {export: exportPart, diff: diffPart, import: importPart, keepCase: !!spec.keepCase};
}
