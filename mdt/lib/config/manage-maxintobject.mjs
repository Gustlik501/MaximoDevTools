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
// Import: not built yet. Import shows the differences and where to change them by hand, and sends
// nothing. REST writes need INSERT, SAVE, DELETE on MXINTOBJECT for the API key's user (with READ
// only: BMXAA0024E, ADD not allowed); POST, PATCH and DELETE worked on Bela.
import path from 'node:path';
import {P, fail} from '../util.mjs';
import {PAGE, distinctIds, fetchByIdsSkipping, fieldsOf, itemsOf, manualImport, recordPart} from './manage-common.mjs';

const OS = 'os/mxintobject';

const HEAD = ['intobjectname', 'description', 'module', 'usewith', 'usewithproduct', 'authapp', 'userdefined', 'queryonly', 'configurable', 'primaryapi', 'loadqueryfromapp'];
const DETAIL = ['objectname', 'parentobjname', 'relation', 'objectorder', 'processorder'];
const TABLES = ['maxintobjdetail', 'maxintobjapp'];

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
  for (const d of doc.maxintobjdetail || []) if (!d || typeof d !== 'object' || !d.hierarchypath) fail(`${file}: a maxintobjdetail row without hierarchypath`);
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
  plan: () => fail('maxintobject: import is not built')
});

export const {export: exportMaxintobject, diff: diffMaxintobject} = part;
export const importMaxintobject = manualImport(part.diff, {
  part: 'maxintobject',
  why: 'mdt does not write object structures (MXINTOBJECT) yet',
  where: id => `Integration > Object Structures > ${id}`
});
export {toDoc};
