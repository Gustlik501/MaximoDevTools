// Manage part "groupuser": the members of Maximo security groups (GROUPUSER, through MXAPIGROUP)
//
//   Manage/groupuser/<GROUPNAME>.yaml   groupname and the userids in it
//
// GROUPUSER is a table of its own (userid + groupname): Security Groups shows it on the Users
// tab, Users on the Groups tab. Import adds the users the file has and (unless --no-prune)
// removes the others: PATCH os/mxapigroup/<id> {groupuser: [{userid}, {userid, _action: Delete}]}.
// Maximo lets a user change the members of a group only with a GRPREASSIGNAUTH row for that
// group (Users > Authorize Group Reassignment), otherwise BMXAA0028E: import checks the rows of
// the API key's user and users that don't exist (MASAPIUSER) before it sends anything.
// Groups that a directory sync manages (masissuer) are treated like any other: the sync may
// change their members again.
import path from 'node:path';
import {P, fail, warn} from '../util.mjs';
import {PAGE, blank, fetchAll, fetchByIds, pathOf, recordPart} from './manage-common.mjs';

const OS = 'os/mxapigroup';

function toDoc(rec) {
  return {groupname: rec.groupname, groupuser: [...new Set((rec.groupuser || []).map(u => String(u.userid)))].sort()};
}

const header = name =>
  `# Members of the security group ${name} (GROUPUSER): userids. Settings and rights: ../maxgroup/.\n` +
  `# Written by mdt manage export groupuser.\n`;

function users(doc, file) {
  const list = doc.groupuser ?? [];
  if (!Array.isArray(list) || list.some(u => blank(u) || typeof u === 'object')) fail(`${file}: groupuser must be a list of userids`);
  const seen = new Set();
  for (const u of list.map(String)) {
    if (seen.has(u)) fail(`${file}: ${u} twice in groupuser`);
    seen.add(u);
  }
  return seen;
}

function check(doc, file) {
  users(doc, file);
  for (const k of Object.keys(doc)) if (k !== 'groupname' && k !== 'groupuser') fail(`${file}: ${k}: a groupuser file has groupname and groupuser only`);
}

/** the API key's user, the groups it may reassign, and the users to add that don't exist */
async function prepare(s, pairs) {
  const who = (await s.request('GET', 'whoami')).json || {};
  const apiUser = String(who.loginUserName || who.userId || who.personId || '').toUpperCase();
  const groups = pairs.filter(p => p.srv).map(p => String(p.srv.groupname));
  const rows = groups.length
    ? await fetchByIds(s, groups, 'groupname', where => `${OS}?oslc.select=groupname,rel.grpreassignauth{userid}&oslc.pageSize=${PAGE}&oslc.where=${where}`, 'groups')
    : [];
  const mayReassign = new Set(rows.filter(g => (g.grpreassignauth || []).some(r => String(r.userid).toUpperCase() === apiUser)).map(g => String(g.groupname)));
  const toAdd = new Set();
  for (const {doc, srv} of pairs) {
    const have = new Set((srv?.groupuser || []).map(u => String(u.userid)));
    for (const u of users(doc, doc.groupname)) if (!have.has(u)) toAdd.add(u);
  }
  let missing = new Set();
  if (toAdd.size) {
    try {
      const found = await fetchByIds(s, [...toAdd], 'userid', where => `os/masapiuser?oslc.select=userid&oslc.pageSize=${PAGE}&oslc.where=${where}`, 'users');
      const exist = new Set(found.map(u => String(u.userid)));
      missing = new Set([...toAdd].filter(u => !exist.has(u)));
    } catch (e) {
      warn(`can't check that the users exist (MASAPIUSER: ${e.message}): Maximo will refuse unknown ones`);
    }
  }
  return {apiUser, mayReassign, missing};
}

/** what import sends for one group's members */
function plan(srvRec, doc, {prune, ctx}) {
  const notSent = [];
  const serverOnly = [];
  if (!srvRec) {
    notSent.push(`no such group on the target: import maxgroup ${doc.groupname} first`);
    return {kind: 'change', what: [], notSent, serverOnly, requests: []};
  }
  const have = new Set((srvRec.groupuser || []).map(u => String(u.userid)));
  const want = users(doc, doc.groupname);
  const add = [...want].filter(u => !have.has(u) && !ctx.missing.has(u)).sort();
  for (const u of [...want].filter(u => ctx.missing.has(u)).sort()) notSent.push(`user ${u} doesn't exist on the target`);
  const remove = [];
  for (const u of [...have].sort()) {
    if (want.has(u)) continue;
    if (prune) remove.push(u);
    else serverOnly.push(`member ${u}`);
  }
  if ((add.length || remove.length) && !ctx.mayReassign.has(String(srvRec.groupname))) {
    notSent.push(
      `${ctx.apiUser} (the API key's user) may not change the members of ${srvRec.groupname}: add a row for it in Users > Authorize Group Reassignment (GRPREASSIGNAUTH), Maximo refuses it otherwise (BMXAA0028E)`
    );
    return {kind: 'change', what: [], notSent, serverOnly, requests: []};
  }
  const what = [...(add.length ? [`add ${add.join(', ')}`] : []), ...(remove.length ? [`remove ${remove.join(', ')}`] : [])];
  const body = {groupuser: [...add.map(userid => ({userid})), ...remove.map(userid => ({userid, _action: 'Delete'}))]};
  return {kind: 'change', what, notSent, serverOnly, requests: what.length ? [{method: 'PATCH', path: pathOf(srvRec.href), data: body}] : []};
}

const part = recordPart({
  part: 'groupuser',
  noun: 'group',
  os: OS,
  key: 'groupname',
  dir: path.join(P.manage, 'groupuser'),
  keepCase: true,
  defaultAll: true,
  listIds: async s => (await fetchAll(s, `${OS}?oslc.select=groupname&oslc.pageSize=${PAGE}`, 'groups')).map(r => String(r.groupname)),
  fetch: (s, ids) => fetchByIds(s, ids, 'groupname', where => `${OS}?oslc.select=groupname,rel.groupuser{userid}&oslc.pageSize=${PAGE}&oslc.where=${where}`, 'groups'),
  toDoc,
  header,
  check,
  prepare,
  fresh: rec => !(rec.groupuser || []).length,
  plan
});

export const {export: exportGroupuser, diff: diffGroupuser, import: importGroupuser, keepCase} = part;
export {toDoc, plan};
