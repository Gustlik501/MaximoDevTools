// Manage part "persongroupteam": the members of person groups (PERSONGROUPTEAM, through
// MXAPIPERSONGROUP)
//
//   Manage/persongroupteam/<PERSONGROUP>.yaml   persongroup and its persongroupteam rows
//
// PERSONGROUPTEAM is a table of its own. A row is a member (resppartygroup) and the person who
// answers for that member (respparty): the member itself, or an alternate. Rows are matched by
// resppartygroup, respparty, usefororg and useforsite. The group's settings: part persongroup.
// Bela has 373 rows in 170 groups; without NAMEs, export and diff work on all of them.
// Import: one PATCH with the new and changed rows, and rows only in Maximo as
// {<keys>, _action: Delete} unless --no-prune. Persons that don't exist on the target are
// reported before anything is sent (MXAPIPERSON).
import path from 'node:path';
import {P, fail, warn} from '../util.mjs';
import {PAGE, blank, childChanges, fetchByIds, itemsOf, pathOf, recordPart} from './manage-common.mjs';
import {OS, fetch, listIds} from './manage-persongroup.mjs';

const KEY = ['resppartygroup', 'respparty', 'usefororg', 'useforsite'];
const REQUIRED = ['resppartygroup', 'respparty'];
const ORDER = ['resppartygroupseq', 'resppartyseq', 'groupdefault', 'orgdefault', 'sitedefault'];

/** the YAML document of one person group's members */
function toDoc(rec) {
  return {persongroup: rec.persongroup, persongroupteam: itemsOf(rec.persongroupteam, {key: KEY, order: ORDER, skip: new Set(['persongroup'])})};
}

const header = id =>
  `# Members of the person group ${id} as in Maximo (PERSONGROUPTEAM): resppartygroup is the member, respparty the\n` +
  `# person who answers for it (the member itself, or an alternate). Settings: ../persongroup/.\n` +
  `# Written by mdt manage export persongroupteam.\n`;

function check(doc, file) {
  if (!Array.isArray(doc.persongroupteam ?? [])) fail(`${file}: persongroupteam must be a list`);
  for (const r of doc.persongroupteam || []) {
    if (!r || typeof r !== 'object' || Array.isArray(r) || REQUIRED.some(k => blank(r[k]))) fail(`${file}: a persongroupteam row without ${REQUIRED.join(', ')}`);
  }
  for (const k of Object.keys(doc)) if (k !== 'persongroup' && k !== 'persongroupteam') fail(`${file}: ${k}: a persongroupteam file has persongroup and persongroupteam only`);
}

const persons = r => REQUIRED.map(k => String(r[k]));

/** the persons to add that don't exist on the target */
async function prepare(s, pairs) {
  const toAdd = new Set();
  for (const {doc, srv} of pairs) {
    const have = new Set((srv?.persongroupteam || []).flatMap(persons));
    for (const r of doc.persongroupteam || []) for (const p of persons(r)) if (!have.has(p)) toAdd.add(p);
  }
  let missing = new Set();
  if (toAdd.size) {
    try {
      const found = await fetchByIds(s, [...toAdd], 'personid', where => `os/mxapiperson?oslc.select=personid&oslc.pageSize=${PAGE}&oslc.where=${where}`, 'persons');
      const exist = new Set(found.map(p => String(p.personid)));
      missing = new Set([...toAdd].filter(p => !exist.has(p)));
    } catch (e) {
      warn(`can't check that the persons exist (MXAPIPERSON: ${e.message}): Maximo will refuse unknown ones`);
    }
  }
  return {missing};
}

/** what import sends for one person group's members */
function plan(srvRec, doc, {prune, ctx}) {
  const notSent = [];
  if (!srvRec) {
    notSent.push(`no such person group on the target: import persongroup ${doc.persongroup} first`);
    return {kind: 'change', what: [], notSent, serverOnly: [], requests: []};
  }
  const rows = (doc.persongroupteam || []).filter(r => {
    const gone = [...new Set(persons(r))].filter(p => ctx?.missing.has(p));
    for (const p of gone) notSent.push(`member ${r.resppartygroup}: person ${p} doesn't exist on the target`);
    return !gone.length;
  });
  const r = childChanges(toDoc(srvRec).persongroupteam, rows, {key: KEY, required: REQUIRED, kind: 'member', prune});
  return {
    kind: 'change',
    what: r.what,
    notSent,
    serverOnly: r.serverOnly,
    requests: r.bodies.length ? [{method: 'PATCH', path: pathOf(srvRec.href), data: {persongroupteam: r.bodies}}] : []
  };
}

const part = recordPart({
  part: 'persongroupteam',
  noun: 'person group',
  os: OS,
  key: 'persongroup',
  dir: path.join(P.manage, 'persongroupteam'),
  defaultAll: true,
  listIds,
  fetch,
  toDoc,
  header,
  check,
  prepare,
  fresh: rec => !(rec.persongroupteam || []).length,
  plan
});

export const {export: exportPersongroupteam, diff: diffPersongroupteam, import: importPersongroupteam} = part;
export {toDoc, plan};
