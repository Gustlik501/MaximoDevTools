// Manage part "oslcquery": the query definitions of object structures (OSLCQUERY, object
// structure MXAPIOSLCQUERY), the saved-query names that REST clients and Maximo Mobile datasources use
//
//   Manage/oslcquery/<INTOBJECTNAME>.yaml   intobjectname and its oslcquery rows, by clausename
//
// OSLCQUERY is a table of its own, linked to MAXINTOBJECT by intobjectname (Object Structures >
// Select Action > Query Definition). A row's querytype says where its condition is: osclause (the
// SQL in clause), appclause (a saved query of the application in app: part query, file
// ../query/<APP>.yaml) or method (a Java method of the object). Bela has 254 rows in 96 object
// structures; without NAMEs, export and diff work on all of them.
// Import: every row is a Maximo record of its own, matched by clausename, querytype and app
// (with intobjectname Maximo's key): a new row is a POST, a changed one a PATCH with the changed
// fields, a row only in Maximo a DELETE unless --no-prune. A row whose querytype or app changes
// is added and the old one removed. REST writes need INSERT, SAVE and DELETE on MXAPIOSLCQUERY
// for the API key's user (with READ only: BMXAA0031E, read only).
import path from 'node:path';
import {P, fail} from '../util.mjs';
import {PAGE, distinctIds, fetchByIds, fieldsOf, groupRows, itemsOf, recordPart, rowRequests} from './manage-common.mjs';

const OS = 'os/mxapioslcquery';

const KEY = ['clausename', 'querytype', 'app'];
const ORDER = ['querytype', 'description', 'app', 'method', 'ispublic', 'filter', 'owner', 'usage', 'clause', 'qbeclause'];
const SKIP = new Set(['intobjectname']);
// after a change in Maximo, a row that is only there is not deleted
const HOLD = "it stays: the file's rows changed in Maximo after the last export, so it may be someone's new one (export, remove it from the file again, import)";

/** the YAML document of one object structure's query definitions */
function toDoc(rec) {
  return {intobjectname: rec.intobjectname, oslcquery: itemsOf(rec.oslcquery, {key: ['clausename'], order: ORDER, skip: SKIP})};
}

const header = id =>
  `# Query definitions of the object structure ${id} as in Maximo (OSLCQUERY, MXAPIOSLCQUERY): Object Structures >\n` +
  `# Query Definition. Object structure: ../maxintobject/. Written by mdt manage export oslcquery;\n` +
  `# a comment after a value is Maximo's description of it (in the API key user's language).\n`;

function check(doc, file) {
  if (!Array.isArray(doc.oslcquery)) fail(`${file}: oslcquery must be a list`);
  for (const q of doc.oslcquery) if (!q || typeof q !== 'object' || !q.clausename) fail(`${file}: an oslcquery row without clausename`);
  for (const k of Object.keys(doc)) if (k !== 'intobjectname' && k !== 'oslcquery') fail(`${file}: ${k}: an oslcquery file has intobjectname and oslcquery only`);
}

/** what import sends for one object structure's query definitions */
function plan(srvRec, doc, {prune, drift}) {
  const r = rowRequests(srvRec?.oslcquery, doc.oslcquery, {
    os: OS,
    parent: {intobjectname: doc.intobjectname},
    key: KEY,
    required: ['clausename', 'querytype'],
    kind: 'query definition',
    prune,
    hold: drift ? HOLD : null,
    item: row => fieldsOf(row, {skip: SKIP})
  });
  return {kind: srvRec ? 'change' : 'new', what: r.what, notSent: r.notSent, serverOnly: r.serverOnly, requests: r.requests};
}

const part = recordPart({
  part: 'oslcquery',
  noun: 'object structure',
  os: OS,
  key: 'intobjectname',
  dir: path.join(P.manage, 'oslcquery'),
  defaultAll: true,
  listIds: s => distinctIds(s, OS, 'intobjectname', 'query definitions'),
  fetch: async (s, ids) =>
    groupRows(await fetchByIds(s, ids, 'intobjectname', where => `${OS}?oslc.select=*&oslc.pageSize=${PAGE}&oslc.where=${where}`, 'query definitions'), 'intobjectname', 'oslcquery'),
  toDoc,
  header,
  check,
  plan,
  rows: 'query definition',
  importNote: 'every query definition is a request of its own (POST, PATCH or DELETE)'
});

export const {export: exportOslcquery, diff: diffOslcquery, import: importOslcquery} = part;
export {toDoc, plan};
