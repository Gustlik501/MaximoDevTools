// Manage part "persongroup": person groups (PERSONGROUP, object structure MXAPIPERSONGROUP)
//
//   Manage/persongroup/<PERSONGROUP>.yaml   the group's settings
//
// The members are a table of their own, PERSONGROUPTEAM: part persongroupteam. Bela has 170
// person groups; without NAMEs, export and diff work on all of them.
// Import: one PATCH with the changed fields; a new group is one POST (a group may have no
// members). Person groups are never deleted. REST writes need INSERT, SAVE and DELETE on
// MXAPIPERSONGROUP for the API key's user.
import path from 'node:path';
import {P, fail} from '../util.mjs';
import {PAGE, fetchAll, fetchByIds, fieldChanges, fieldsOf, pathOf, recordPart} from './manage-common.mjs';

export const OS = 'os/mxapipersongroup';

const HEAD = ['persongroup', 'description'];

/** the YAML document of one person group: its own fields, without the members */
function toDoc(rec) {
  return fieldsOf(rec, {order: HEAD});
}

const header = id =>
  `# Person group ${id} as in Maximo (PERSONGROUP, MXAPIPERSONGROUP): settings. Members: ../persongroupteam/.\n` +
  `# Written by mdt manage export persongroup; a comment after a value is Maximo's description of it.\n`;

function check(doc, file) {
  if (doc.persongroupteam !== undefined) fail(`${file}: persongroupteam: the members of a person group are in Manage/persongroupteam/`);
  for (const [k, v] of Object.entries(doc)) if (v !== null && typeof v === 'object') fail(`${file}: ${k}: a persongroup file has plain fields only`);
}

/** what import sends for one person group */
function plan(srvRec, doc) {
  const srv = srvRec ? toDoc(srvRec) : null;
  const fields = [...new Set([...Object.keys(srv || {}), ...Object.keys(doc)])].filter(k => k !== 'persongroup');
  const body = fieldChanges(srv || {}, doc, fields);
  if (!srvRec) return {kind: 'new', what: ['new person group'], notSent: [], serverOnly: [], requests: [{method: 'POST', path: OS, data: {persongroup: doc.persongroup, ...body}}]};
  const what = Object.keys(body);
  return {kind: 'change', what, notSent: [], serverOnly: [], requests: what.length ? [{method: 'PATCH', path: pathOf(srvRec.href), data: body}] : []};
}

export const listIds = async s => (await fetchAll(s, `${OS}?oslc.select=persongroup&oslc.pageSize=${PAGE * 4}`, 'person groups')).map(r => String(r.persongroup));
export const fetch = (s, ids) => fetchByIds(s, ids, 'persongroup', where => `${OS}?oslc.select=*&oslc.pageSize=${PAGE}&oslc.where=${where}`, 'person groups');

const part = recordPart({
  part: 'persongroup',
  noun: 'person group',
  os: OS,
  key: 'persongroup',
  dir: path.join(P.manage, 'persongroup'),
  defaultAll: true,
  listIds,
  fetch,
  toDoc,
  header,
  check,
  plan
});

export const {export: exportPersongroup, diff: diffPersongroup, import: importPersongroup} = part;
export {toDoc, plan};
