// Manage part "maxgroup": Maximo security groups (MAXGROUP, object structure MXAPIGROUP)
//
//   Manage/maxgroup/<GROUPNAME>.yaml   the group's settings, applicationauth (app: [options],
//                                      an option with a condition as {optionname, conditionnum}),
//                                      and the rows of siteauth, locauth, glauth, laborauth,
//                                      repfacauth, collectionauth, securityrestrict, limittolerance
//
// Export reads the granted rows through the MAXGROUP relationships (rel.applicationauth{...},
// rel.siteauth{*}, ...): oslc.select=* would return every app with every option (5-9 MB a group).
// Members are the part groupuser. Not kept: GRPREASSIGNAUTH, CTRLGROUP, DASHBOARDAUTH and the
// start center (ids per environment), create/change stamps (the MAS user sync changes them).
//
// Import sends what MXAPIGROUP can write: the group's fields, and rights granted or revoked
// through maxapps.sigoption.authorized. Conditional rights and the other tables are compared
// and reported, not sent: MXAPIGROUP doesn't hold them.
import path from 'node:path';
import {P, fail} from '../util.mjs';
import {PAGE, blank, fetchAll, fetchByIds, fieldChanges, fieldsOf, itemsOf, pathOf, recordPart} from './manage-common.mjs';
import {equal} from './yaml.mjs';

const OS = 'os/mxapigroup';

// MAXGROUP fields kept
const FIELDS = [
  'description',
  'independent',
  'authallsites',
  'authallstorerooms',
  'authallgls',
  'authallrepfacs',
  'nullrepfac',
  'authlaborall',
  'authlaborcrew',
  'authlaborsuper',
  'authlaborself',
  'authpersongroup',
  'passwordduration',
  'passwordwarning',
  'dfltapp',
  'sidenav',
  'workcenter',
  'maxschedreport',
  'adhoccreatelimit',
  'reportstoplimit'
];

// child tables kept as rows: read through rel.<table>{*}, not writable through MXAPIGROUP
const TABLES = [
  {name: 'siteauth', key: ['siteid'], tab: 'Sites'},
  {name: 'locauth', key: ['location', 'siteid'], tab: 'Storerooms'},
  {name: 'glauth', key: ['glcomp', 'glorder'], tab: 'GL Components'},
  {name: 'laborauth', key: ['laborcode', 'orgid'], tab: 'Labor'},
  {name: 'repfacauth', key: ['repairfacility', 'siteid'], tab: 'Repair Facilities'},
  {name: 'collectionauth', key: ['collectionnum'], tab: 'Collections'},
  {name: 'securityrestrict', key: ['objectname', 'attributename', 'app', 'type'], tab: 'Data Restrictions'},
  {name: 'limittolerance', key: ['orgid'], tab: 'Limits and Tolerances'}
];

const SELECT = ['groupname', ...FIELDS, 'rel.applicationauth{app,optionname,conditionnum}', ...TABLES.map(x => `rel.${x.name}{*}`)].join(',');
const KEYS = new Set(['groupname', ...FIELDS, 'applicationauth', ...TABLES.map(x => x.name)]);
const SKIP = new Set(['groupname']);

/** the YAML document of one group */
function toDoc(rec) {
  const doc = fieldsOf(rec, {order: ['groupname', ...FIELDS], only: ['groupname', ...FIELDS]});
  const apps = {};
  for (const a of rec.applicationauth || []) {
    const opts = (apps[a.app] ||= new Map());
    opts.set(a.optionname, blank(a.conditionnum) ? a.optionname : {optionname: a.optionname, conditionnum: a.conditionnum});
  }
  doc.applicationauth = Object.fromEntries(
    Object.keys(apps)
      .sort()
      .map(app => [app, [...apps[app].keys()].sort().map(o => apps[app].get(o))])
  );
  for (const x of TABLES) {
    const rows = itemsOf(rec[x.name], {key: x.key, skip: SKIP});
    if (rows.length) doc[x.name] = rows;
  }
  return doc;
}

const header = name =>
  `# Security group ${name} as in Maximo (MAXGROUP, MXAPIGROUP): settings, applicationauth (app: options;\n` +
  `# an option with a condition as optionname + conditionnum) and its other tables. Members: ../groupuser/.\n` +
  `# Written by mdt manage export maxgroup; a comment after a value is Maximo's description of it.\n`;

/** applicationauth of a document as Map "app\toption" -> conditionnum|null */
function rights(doc, file) {
  const out = new Map();
  const apps = doc.applicationauth ?? {};
  if (typeof apps !== 'object' || Array.isArray(apps)) fail(`${file}: applicationauth must be a mapping (app: [options])`);
  for (const [app, opts] of Object.entries(apps)) {
    if (!Array.isArray(opts)) fail(`${file}: applicationauth.${app} must be a list of options`);
    for (const o of opts) {
      const name = typeof o === 'string' ? o : o?.optionname;
      if (blank(name) || (typeof o !== 'string' && (typeof o !== 'object' || Array.isArray(o)))) {
        fail(`${file}: applicationauth.${app}: an option is a name, or optionname + conditionnum`);
      }
      out.set(`${app}\t${name}`, typeof o === 'string' || blank(o.conditionnum) ? null : o.conditionnum);
    }
  }
  return out;
}

function check(doc, file) {
  rights(doc, file);
  for (const x of TABLES) if (doc[x.name] !== undefined && doc[x.name] !== null && !Array.isArray(doc[x.name])) fail(`${file}: ${x.name} must be a list`);
}

const show = p => p.replace('\t', ' ');

/** by app: "grant WOTRACK: READ, SAVE" */
function summary(list, verb) {
  const m = new Map();
  for (const p of list) {
    const [app, o] = p.split('\t');
    m.set(app, [...(m.get(app) || []), o]);
  }
  return [...m.keys()].sort().map(app => `${verb} ${app}: ${m.get(app).sort().join(', ')}`);
}

/** what import sends for one group */
function plan(srvRec, doc, {prune}) {
  const srv = srvRec ? toDoc(srvRec) : null;
  const notSent = [];
  const serverOnly = [];
  for (const k of Object.keys(doc)) if (!KEYS.has(k)) notSent.push(`${k}: not a MAXGROUP field or table mdt knows`);
  const fields = fieldChanges(srv || {}, doc, FIELDS);

  const have = srv ? rights(srv, 'Maximo') : new Map();
  const want = rights(doc, 'file');
  const grant = [];
  const revoke = [];
  for (const [p, cond] of want) {
    if (!have.has(p)) {
      if (cond) notSent.push(`${show(p)} with condition ${cond}: MXAPIGROUP can't set a condition, grant it in Security Groups`);
      else grant.push(p);
    } else if (have.get(p) !== cond) {
      notSent.push(`${show(p)}: condition ${have.get(p) || 'none'} in Maximo, ${cond || 'none'} in the file: change it in Security Groups`);
    }
  }
  for (const [p, cond] of have) {
    if (want.has(p)) continue;
    if (prune) revoke.push(p);
    else serverOnly.push(`right ${show(p)}${cond ? ` (condition ${cond})` : ''}`);
  }
  for (const x of TABLES) {
    if (!equal(srv?.[x.name] || [], doc[x.name] || [])) notSent.push(`${x.name} differs: MXAPIGROUP can't write it, change it in Security Groups > ${x.tab}`);
  }

  const byApp = new Map();
  for (const [list, authorized] of [
    [grant, true],
    [revoke, false]
  ]) {
    for (const p of list) {
      const [app, optionname] = p.split('\t');
      if (!byApp.has(app)) byApp.set(app, []);
      byApp.get(app).push({app, optionname, authorized});
    }
  }
  const maxapps = [...byApp.keys()].sort().map(app => ({app, sigoption: byApp.get(app)}));
  const what = [...(srvRec ? Object.keys(fields) : [`new group (${Object.keys(fields).length} field(s))`]), ...summary(grant, 'grant'), ...summary(revoke, 'revoke')];
  const rightsBody = maxapps.length ? {maxapps} : {};
  const requests = srvRec
    ? [{method: 'PATCH', path: pathOf(srvRec.href), data: {...fields, ...rightsBody}}]
    : [{method: 'POST', path: OS, data: {groupname: doc.groupname, ...fields}}, ...(maxapps.length ? [{method: 'PATCH', path: null, data: rightsBody}] : [])];
  return {kind: srvRec ? 'change' : 'new', what: srvRec && !Object.keys(fields).length && !maxapps.length ? [] : what, notSent, serverOnly, requests};
}

const part = recordPart({
  part: 'maxgroup',
  noun: 'security group',
  os: OS,
  key: 'groupname',
  dir: path.join(P.manage, 'maxgroup'),
  keepCase: true,
  defaultAll: true,
  listIds: async s => (await fetchAll(s, `${OS}?oslc.select=groupname&oslc.pageSize=${PAGE}`, 'groups')).map(r => String(r.groupname)),
  fetch: (s, ids) => fetchByIds(s, ids, 'groupname', where => `${OS}?oslc.select=${SELECT}&oslc.pageSize=${PAGE}&oslc.where=${where}`, 'groups'),
  toDoc,
  header,
  check,
  plan,
  importNote: 'rights go as maxapps.sigoption.authorized (MXAPIGROUP); Maximo may grant or revoke dependent options with them, the re-export shows it'
});

export const {export: exportMaxgroup, diff: diffMaxgroup, import: importMaxgroup, keepCase} = part;
export {toDoc, plan};
