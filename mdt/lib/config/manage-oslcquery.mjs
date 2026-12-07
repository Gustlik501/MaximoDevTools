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
// Import: not built yet. Import shows the differences and where to change them by hand, and sends
// nothing. REST writes need INSERT, SAVE, DELETE on MXAPIOSLCQUERY for the API key's user (with
// READ only: BMXAA0031E, read only); POST, PATCH and DELETE worked on Bela.
import path from 'node:path';
import {P, fail} from '../util.mjs';
import {PAGE, distinctIds, fetchByIds, groupRows, itemsOf, manualImport, recordPart} from './manage-common.mjs';

const OS = 'os/mxapioslcquery';

const ORDER = ['querytype', 'description', 'app', 'method', 'ispublic', 'filter', 'owner', 'usage', 'clause', 'qbeclause'];

/** the YAML document of one object structure's query definitions */
function toDoc(rec) {
  return {intobjectname: rec.intobjectname, oslcquery: itemsOf(rec.oslcquery, {key: ['clausename'], order: ORDER, skip: new Set(['intobjectname'])})};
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
  plan: () => fail('oslcquery: import is not built')
});

export const {export: exportOslcquery, diff: diffOslcquery} = part;
export const importOslcquery = manualImport(part.diff, {
  part: 'oslcquery',
  why: 'mdt does not write query definitions (MXAPIOSLCQUERY) yet',
  where: id => `Integration > Object Structures > ${id} > Select Action > Query Definition`
});
export {toDoc};
