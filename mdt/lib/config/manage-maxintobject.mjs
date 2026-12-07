// Manage part "maxintobject": object structures (MAXINTOBJECT, object structure MXINTOBJECT)
//
//   Manage/maxintobject/<INTOBJECTNAME>.yaml   the object structure's settings, maxintobjdetail (its
//                                              objects, by hierarchypath) with maxintobjcols (included,
//                                              excluded and non-persistent attributes) and maxintobjalias,
//                                              and maxintobjapp
//
// The query definitions of an object structure (Object Structures > Query Definition) are a table
// of their own, OSLCQUERY: part oslcquery. Bela has 806 object structures (293 user-defined);
// without NAMEs, export and diff work on all of them.
// Import: one PATCH with the changed settings and the added, changed and (unless --no-prune)
// removed rows; a new object structure is one POST with everything. Rows are matched as Maximo
// keys them: an object by its hierarchypath (sent with its objectname and Maximo's objectid), an attribute row by
// name and intobjfldtype, an alias by name (sent with its maxintobjaliasid), an application by
// app and usewith. Object structures are never deleted. REST writes need INSERT, SAVE and DELETE
// on MXINTOBJECT for the API key's user (with READ only: BMXAA0024E, ADD not allowed).
import path from 'node:path';
import {P, fail} from '../util.mjs';
import {PAGE, childChanges, distinctIds, fetchByIdsSkipping, fieldChanges, fieldsOf, itemsOf, pathOf, recordPart} from './manage-common.mjs';

const OS = 'os/mxintobject';

const HEAD = ['intobjectname', 'description', 'module', 'usewith', 'usewithproduct', 'authapp', 'userdefined', 'queryonly', 'configurable', 'primaryapi', 'loadqueryfromapp'];
const DETAIL = ['objectname', 'parentobjname', 'relation', 'objectorder', 'processorder'];
const TABLES = ['maxintobjdetail', 'maxintobjapp'];
// what Maximo sets itself: neither compared nor sent
const STAMP = ['changeby', 'changedate'];
const HEAD_SET = [...STAMP, 'userdefined', 'aliasconflict'];
const DETAIL_SET = [...STAMP, 'userdefined', 'relationjoinrequired', 'relationcardinality', 'objectid'];

/** the YAML document of one object structure; the rows of a detail don't repeat its intobjectname or objectname */
function toDoc(rec) {
  const doc = fieldsOf(rec, {order: HEAD});
  const skip = new Set(['intobjectname']);
  const skipObject = new Set(['intobjectname', 'objectname']);
  const details = itemsOf(rec.maxintobjdetail, {
    key: ['hierarchypath'],
    order: DETAIL,
    skip,
    nested: {
      maxintobjcols: d => itemsOf(d.maxintobjcols, {key: ['name'], order: ['intobjfldtype'], skip: skipObject}),
      maxintobjalias: d => itemsOf(d.maxintobjalias, {key: ['name'], order: ['aliasname'], skip: skipObject})
    }
  });
  if (details.length) doc.maxintobjdetail = details;
  const apps = itemsOf(rec.maxintobjapp, {key: ['app'], skip});
  if (apps.length) doc.maxintobjapp = apps;
  return doc;
}

const header = id =>
  `# Object structure ${id} as in Maximo (MAXINTOBJECT, MXINTOBJECT): settings, maxintobjdetail with maxintobjcols\n` +
  `# and maxintobjalias, maxintobjapp. Its query definitions: ../oslcquery/. Written by mdt manage export maxintobject;\n` +
  `# a comment after a value is Maximo's description of it (in the API key user's language).\n`;

function check(doc, file) {
  for (const t of TABLES) if (doc[t] !== undefined && doc[t] !== null && !Array.isArray(doc[t])) fail(`${file}: ${t} must be a list`);
  for (const d of doc.maxintobjdetail || []) {
    if (!d || typeof d !== 'object' || !d.hierarchypath) fail(`${file}: a maxintobjdetail row without hierarchypath`);
    for (const t of ['maxintobjcols', 'maxintobjalias']) if (d[t] !== undefined && d[t] !== null && !Array.isArray(d[t])) fail(`${file}: ${d.hierarchypath}: ${t} must be a list`);
  }
}

/** Maximo's record as the file shows it, with the ids Maximo keys its rows by (the file has none) */
function withIds(rec) {
  const doc = toDoc(rec);
  const raw = new Map((rec.maxintobjdetail || []).map(d => [d.hierarchypath, d]));
  for (const d of doc.maxintobjdetail || []) {
    const r = raw.get(d.hierarchypath);
    d.objectid = r.objectid;
    const alias = new Map((r.maxintobjalias || []).map(a => [a.name, a.maxintobjaliasid]));
    for (const a of d.maxintobjalias || []) a.maxintobjaliasid = alias.get(a.name);
  }
  return doc;
}

const depth = d => String(d.hierarchypath || '').split('/').length;

/** what import sends for one object structure */
function plan(srvRec, doc, {prune}) {
  const srv = srvRec ? withIds(srvRec) : null;
  const fields = [...new Set([...Object.keys(srv || {}), ...Object.keys(doc)])].filter(k => k !== 'intobjectname' && !TABLES.includes(k) && !HEAD_SET.includes(k));
  const head = fieldChanges(srv || {}, doc, fields);
  // a parent before its children (Maximo works out a new object's place from its parent)
  const local = [...(doc.maxintobjdetail || [])].sort((a, b) => depth(a) - depth(b));
  const details = childChanges(srv?.maxintobjdetail, local, {
    key: ['hierarchypath'],
    also: ['objectname', 'objectid'],
    ignore: DETAIL_SET,
    kind: 'object',
    prune,
    nested: {
      maxintobjcols: {json: 'maxintobjcols', key: ['name', 'intobjfldtype'], ignore: STAMP},
      maxintobjalias: {json: 'maxintobjalias', key: ['name'], also: ['maxintobjaliasid'], ignore: ['maxintobjaliasid']}
    }
  });
  // removed objects last, and a child before its parent
  const removed = details.bodies.filter(b => b._action === 'Delete').sort((a, b) => depth(b) - depth(a));
  const objects = [...details.bodies.filter(b => b._action !== 'Delete'), ...removed];
  const apps = childChanges(srv?.maxintobjapp, doc.maxintobjapp, {key: ['app', 'usewith'], ignore: [...STAMP, 'userdefined'], kind: 'application', prune});
  const body = {...head, ...(objects.length ? {maxintobjdetail: objects} : {}), ...(apps.bodies.length ? {maxintobjapp: apps.bodies} : {})};
  const what = [...Object.keys(head), ...details.what, ...apps.what];
  const serverOnly = [...details.serverOnly, ...apps.serverOnly];
  if (!srvRec) {
    return {kind: 'new', what: ['new object structure'], notSent: [], serverOnly, requests: [{method: 'POST', path: OS, data: {intobjectname: doc.intobjectname, ...body}}]};
  }
  return {kind: 'change', what, notSent: [], serverOnly, requests: what.length ? [{method: 'PATCH', path: pathOf(srvRec.href), data: body}] : []};
}

const part = recordPart({
  part: 'maxintobject',
  noun: 'object structure',
  os: OS,
  key: 'intobjectname',
  dir: path.join(P.manage, 'maxintobject'),
  defaultAll: true,
  listIds: s => distinctIds(s, OS, 'intobjectname', 'object structures'),
  // Maximo fails on some object structures (HTTP 500 on DMEXPGROUP on Bela): those are skipped with a warning
  fetch: (s, ids) => fetchByIdsSkipping(s, ids, 'intobjectname', where => `${OS}?oslc.select=*&oslc.pageSize=${PAGE}&oslc.where=${where}`, 'object structures'),
  toDoc,
  header,
  check,
  plan
});

export const {export: exportMaxintobject, diff: diffMaxintobject, import: importMaxintobject} = part;
export {toDoc, plan};
