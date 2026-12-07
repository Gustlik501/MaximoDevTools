// Manage part "query": saved queries of the applications (QUERY, object structure MXAPIQUERY)
//
//   Manage/query/<APP>.yaml   app and its query rows, by clausename and owner: public ones and
//                             the users' own (ispublic false)
//
// A query definition of type appclause (part oslcquery) takes its condition from here. Bela has
// 956 saved queries (204 public, 752 private); without NAMEs, export and diff work on every
// application that has one. A user's private queries change whenever the user saves a search.
// Import: not built yet. Import shows the differences and where to change them by hand, and sends
// nothing. REST writes need INSERT, SAVE, DELETE on MXAPIQUERY for the API key's user (with READ
// only: BMXAA0024E, ADD not allowed); POST, PATCH and DELETE worked on Bela.
import path from 'node:path';
import {P, fail} from '../util.mjs';
import {PAGE, distinctIds, fetchByIds, groupRows, itemsOf, manualImport, recordPart} from './manage-common.mjs';

const OS = 'os/mxapiquery';

const ORDER = ['ispublic', 'description', 'clause'];

/** the YAML document of one application's saved queries */
function toDoc(rec) {
  return {app: rec.app, query: itemsOf(rec.query, {key: ['clausename', 'owner'], order: ORDER, skip: new Set(['app'])})};
}

const header = id =>
  `# Saved queries of the application ${id} as in Maximo (QUERY, MXAPIQUERY): public and private (owner).\n` +
  `# Query definitions that use them: ../oslcquery/ (querytype appclause). Written by mdt manage export query;\n` +
  `# a comment after a value is Maximo's description of it (in the API key user's language).\n`;

function check(doc, file) {
  if (!Array.isArray(doc.query)) fail(`${file}: query must be a list`);
  for (const q of doc.query) if (!q || typeof q !== 'object' || !q.clausename) fail(`${file}: a query row without clausename`);
  for (const k of Object.keys(doc)) if (k !== 'app' && k !== 'query') fail(`${file}: ${k}: a query file has app and query only`);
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
  plan: () => fail('query: import is not built')
});

export const {export: exportQuery, diff: diffQuery} = part;
export const importQuery = manualImport(part.diff, {
  part: 'query',
  why: 'mdt does not write saved queries (MXAPIQUERY) yet',
  where: id => `${id} > Search > Manage My Queries (a private query: only its owner can change it)`
});
export {toDoc};
