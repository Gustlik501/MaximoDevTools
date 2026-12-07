// Manage part "query": saved queries of the applications (QUERY, object structure MXAPIQUERY)
//
//   Manage/query/<APP>.yaml   app and its query rows, by clausename and owner: public ones and
//                             the users' own (ispublic false)
//
// A query definition of type appclause (part oslcquery) takes its condition from here. Bela has
// 956 saved queries (204 public, 752 private); without NAMEs, export and diff work on every
// application that has one. A user's private queries change whenever the user saves a search.
// Import: every row is a Maximo record of its own, matched by clausename and owner (with app
// Maximo's key): a new row is a POST (for any owner), a changed one a PATCH with the changed
// fields, a row only in Maximo a DELETE unless --no-prune. Maximo lets only a query's owner
// delete it (BMXAA3897E), so import deletes the queries of the API key's user and reports the
// others. Two public queries of an application can't have the same name (signature#notunique).
// A file that a user's new search has changed in Maximo since the export stops as drift, like
// every part. REST writes need INSERT, SAVE and DELETE on MXAPIQUERY for the API key's user
// (with READ only: BMXAA0024E, ADD not allowed).
import path from 'node:path';
import {P, fail, warn} from '../util.mjs';
import {PAGE, distinctIds, fetchByIds, fieldsOf, groupRows, itemsOf, recordPart, rowRequests} from './manage-common.mjs';

const OS = 'os/mxapiquery';

const KEY = ['clausename', 'owner'];
const ORDER = ['ispublic', 'description', 'clause'];
const SKIP = new Set(['app']);
// after a change in Maximo, a row that is only there is not deleted
const HOLD = "it stays: the file's rows changed in Maximo after the last export, so it may be a user's new search (export, remove it from the file again, import)";

/** the YAML document of one application's saved queries */
function toDoc(rec) {
  return {app: rec.app, query: itemsOf(rec.query, {key: KEY, order: ORDER, skip: SKIP})};
}

const header = id =>
  `# Saved queries of the application ${id} as in Maximo (QUERY, MXAPIQUERY): public and private (owner).\n` +
  `# Query definitions that use them: ../oslcquery/ (querytype appclause). Written by mdt manage export query;\n` +
  `# a comment after a value is Maximo's description of it (in the API key user's language).\n`;

function check(doc, file) {
  if (!Array.isArray(doc.query)) fail(`${file}: query must be a list`);
  for (const q of doc.query) if (!q || typeof q !== 'object' || !q.clausename || !q.owner) fail(`${file}: a query row without clausename and owner`);
  for (const k of Object.keys(doc)) if (k !== 'app' && k !== 'query') fail(`${file}: ${k}: a query file has app and query only`);
}

/** the API key's user: the only one whose queries Maximo lets the import delete */
async function prepare(s) {
  try {
    const me = (await s.request('GET', 'whoami')).json || {};
    return {user: String(me.userName || me.loginUserName || '').toUpperCase() || null};
  } catch (e) {
    warn(`can't tell the API key's user (${e.message}): Maximo itself will refuse to delete another owner's query`);
    return {user: null};
  }
}

/** what import sends for one application's saved queries */
function plan(srvRec, doc, {prune, drift, ctx}) {
  const r = rowRequests(srvRec?.query, doc.query, {
    os: OS,
    parent: {app: doc.app},
    key: KEY,
    kind: 'query',
    prune,
    hold: drift ? HOLD : null,
    item: row => fieldsOf(row, {skip: SKIP}),
    locked: row =>
      ctx?.user && String(row.owner).toUpperCase() !== ctx.user ? `only its owner can delete it (BMXAA3897E): ${doc.app} > Manage Queries as ${row.owner}; the API key's user is ${ctx.user}` : null
  });
  return {kind: srvRec ? 'change' : 'new', what: r.what, notSent: r.notSent, serverOnly: r.serverOnly, requests: r.requests};
}

const part = recordPart({
  part: 'query',
  noun: 'application',
  os: OS,
  key: 'app',
  dir: path.join(P.manage, 'query'),
  defaultAll: true,
  listIds: s => distinctIds(s, OS, 'app', 'saved queries'),
  fetch: async (s, ids) => groupRows(await fetchByIds(s, ids, 'app', where => `${OS}?oslc.select=*&oslc.pageSize=${PAGE}&oslc.where=${where}`, 'saved queries'), 'app', 'query'),
  toDoc,
  header,
  check,
  prepare,
  plan,
  rows: 'saved query',
  importNote: 'every saved query is a request of its own (POST, PATCH or DELETE)'
});

export const {export: exportQuery, diff: diffQuery, import: importQuery} = part;
export {toDoc, plan};
