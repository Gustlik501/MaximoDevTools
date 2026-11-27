// Manage part "maxdomain": Maximo domains (MAXDOMAIN, object structure MXAPIDOMAIN)
//
//   Manage/maxdomain/<DOMAINID>.yaml   the domain's settings and its rows: synonymdomain (statuses
//                                      such as WOSTATUS), alndomain, numericdomain, numrangedomain,
//                                      maxtabledomain with crossoverdomain, maxdomvalcond
//
// Bela has about 2,300 domains: without NAMEs, export and diff work on the domains that have a
// file here; NAMEs, 'PREFIX*' patterns or --all add more.
// Import: one PATCH with the changed fields and rows (matched by their keys), rows only in
// Maximo as {<keys>, _action: Delete} unless --no-prune; a new domain is one POST. Domains
// themselves are never deleted, and a domain's type can't change.
import path from 'node:path';
import {P, fail} from '../util.mjs';
import {PAGE, childChanges, fetchAll, fetchByIds, fieldChanges, fieldsOf, itemsOf, pathOf, recordPart} from './manage-common.mjs';

const OS = 'os/mxapidomain';

const HEAD = ['domainid', 'description', 'domaintype', 'maxtype', 'length', 'scale', 'internal', 'nevercache'];

// the row tables of a domain, the domain types that have them, their keys; valueid is derived by Maximo
const TABLES = [
  {name: 'synonymdomain', types: ['SYNONYM'], key: ['maxvalue', 'value', 'orgid', 'siteid'], order: ['description', 'defaults'], skip: ['valueid']},
  {name: 'alndomain', types: ['ALN'], key: ['value', 'orgid', 'siteid'], order: ['description'], skip: ['valueid']},
  {name: 'numericdomain', types: ['NUMERIC'], key: ['value', 'orgid', 'siteid'], order: ['description'], skip: ['valueid']},
  {name: 'numrangedomain', types: ['NUMRANGE'], key: ['rangesegment', 'orgid', 'siteid'], order: ['rangeminimum', 'rangemaximum', 'rangeinterval']},
  {
    name: 'maxtabledomain',
    types: ['TABLE', 'CROSSOVER'],
    key: ['orgid', 'siteid'],
    order: ['objectname', 'validtnwhereclause', 'listwhereclause', 'errorresourcbundle', 'erroraccesskey'],
    nested: {crossoverdomain: {key: ['sourcefield', 'destfield']}}
  },
  // objectname may be empty in a value condition
  {name: 'maxdomvalcond', types: null, key: ['valueid', 'objectname', 'conditionnum'], required: ['valueid', 'conditionnum']}
];
const KEYS = new Set([...HEAD, ...TABLES.map(x => x.name)]);

const typeOf = d => String(d?.domaintype || '').toUpperCase();
const tablesOf = type => TABLES.filter(x => !x.types || x.types.includes(type));

/** the YAML document of one domain */
function toDoc(rec) {
  const doc = fieldsOf(rec, {order: HEAD, only: HEAD});
  for (const x of tablesOf(typeOf(rec))) {
    const skip = new Set(['domainid', ...(x.skip || [])]);
    const nested = x.nested ? Object.fromEntries(Object.entries(x.nested).map(([k, n]) => [k, r => itemsOf(r[k], {key: n.key, skip})])) : undefined;
    const rows = itemsOf(rec[x.name], {key: x.key, order: x.order, skip, nested});
    if (rows.length) doc[x.name] = rows;
  }
  return doc;
}

const header = id =>
  `# Domain ${id} as in Maximo (MAXDOMAIN, MXAPIDOMAIN): settings and rows. Written by mdt manage export maxdomain;\n` +
  `# a comment after a value is Maximo's description of it (in the API key user's language).\n`;

function check(doc, file) {
  const type = typeOf(doc);
  if (!type) fail(`${file}: domaintype is missing (SYNONYM, ALN, NUMERIC, NUMRANGE, TABLE, CROSSOVER)`);
  for (const x of TABLES) {
    if (doc[x.name] === undefined || doc[x.name] === null) continue;
    if (!Array.isArray(doc[x.name])) fail(`${file}: ${x.name} must be a list`);
    if (x.types && !x.types.includes(type)) fail(`${file}: a ${type} domain has no ${x.name}`);
  }
}

/** what import sends for one domain */
function plan(srvRec, doc, {prune}) {
  const srv = srvRec ? toDoc(srvRec) : null;
  const type = typeOf(doc);
  const notSent = [];
  const serverOnly = [];
  for (const k of Object.keys(doc)) if (!KEYS.has(k)) notSent.push(`${k}: not a MAXDOMAIN field or table mdt knows`);
  if (srv && typeOf(srv) !== type) {
    notSent.push(`domaintype ${typeOf(srv)} -> ${type}: Maximo can't change a domain's type`);
    return {kind: 'change', what: [], notSent, serverOnly, requests: []};
  }
  const body = fieldChanges(srv || {}, doc, HEAD.filter(k => k !== 'domainid' && (!srv || k !== 'domaintype')));
  const what = srv ? Object.keys(body) : [`new ${type} domain`];
  for (const x of tablesOf(type)) {
    const nested = Object.fromEntries(Object.entries(x.nested || {}).map(([k, n]) => [k, {json: k, key: n.key}]));
    const r = childChanges(srv?.[x.name], doc[x.name], {key: x.key, required: x.required, kind: x.name, prune: prune && !!srv, nested});
    if (r.bodies.length) body[x.name] = r.bodies;
    what.push(...r.what);
    serverOnly.push(...r.serverOnly);
  }
  if (!srvRec) return {kind: 'new', what, notSent, serverOnly, requests: [{method: 'POST', path: OS, data: {domainid: doc.domainid, domaintype: type, ...body}}]};
  return {kind: 'change', what, notSent, serverOnly, requests: [{method: 'PATCH', path: pathOf(srvRec.href), data: body}]};
}

const part = recordPart({
  part: 'maxdomain',
  noun: 'domain',
  os: OS,
  key: 'domainid',
  dir: path.join(P.manage, 'maxdomain'),
  defaultAll: false,
  listIds: async s => (await fetchAll(s, `${OS}?oslc.select=domainid&oslc.pageSize=${PAGE * 4}`, 'domains')).map(r => String(r.domainid)),
  fetch: (s, ids) => fetchByIds(s, ids, 'domainid', where => `${OS}?oslc.select=*&oslc.pageSize=${PAGE}&oslc.where=${where}`, 'domains'),
  toDoc,
  header,
  check,
  plan
});

export const {export: exportMaxdomain, diff: diffMaxdomain, import: importMaxdomain, keepCase} = part;
export {toDoc, plan};
