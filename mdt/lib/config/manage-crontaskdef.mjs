// Manage part "crontaskdef": cron tasks (CRONTASKDEF with CRONTASKINSTANCE and CRONTASKPARAM,
// object structure MXAPICRONTASKDEF)
//
//   Manage/crontaskdef/<CRONTASKNAME>.yaml   the cron task's fields and its crontaskinstance rows
//                                            (by instancename), each with its crontaskparam rows
//
// Bela has 129 cron tasks with 208 instances; without NAMEs, export and diff work on all of them.
// Not in the file: the run history, and reloadreq/reloadreqtime (Maximo sets them).
// Import: a PATCH with the changed fields, the new and changed instances and, unless --no-prune,
// the instances only in Maximo as {instancename, _action: Delete}; then a PATCH with the
// parameter values and reloadreq (Reload Request: Maximo sets reloadreqtime itself when an
// instance's fields change, but not for parameter values). Maximo creates the parameter rows of
// an instance itself (from the cron task's class), so import only sets values: a value removed
// from the file is cleared, rows are never added or deleted. The values of password-like
// parameters are neither exported nor sent.
// Cron tasks themselves are never deleted.
import path from 'node:path';
import {P, fail} from '../util.mjs';
import {PAGE, blank, fetchAll, fetchByIds, fieldChanges, fieldsOf, itemsOf, pathOf, recordPart} from './manage-common.mjs';

const OS = 'os/mxapicrontaskdef';

const HEAD = ['crontaskname', 'description', 'classname', 'accesslevel'];
const INSTANCE = ['description', 'schedule', 'active', 'runasuserid', 'keephistory', 'maxhistory', 'autoremoval'];
// set by Maximo when an instance changes or a reload is requested
const NOT_KEPT = new Set(['crontaskname', 'reloadreq', 'reloadreqtime']);
const PARAM_SKIP = new Set(['crontaskname', 'instancename']);
/** parameters whose value is a secret: never written to a file, never sent */
const SECRET = /pass(word|wd)?|pwd|credential|secret|token|api[_-]?key/i;

const paramsOf = inst =>
  itemsOf(inst.crontaskparam, {key: ['parameter'], order: ['value'], skip: PARAM_SKIP}).map(p => {
    if (SECRET.test(String(p.parameter))) delete p.value;
    return p;
  });

/** the YAML document of one cron task */
function toDoc(rec) {
  const doc = fieldsOf(rec, {order: HEAD});
  const instances = itemsOf(rec.crontaskinstance, {key: ['instancename'], order: INSTANCE, skip: NOT_KEPT, nested: {crontaskparam: paramsOf}});
  if (instances.length) doc.crontaskinstance = instances;
  return doc;
}

const header = id =>
  `# Cron task ${id} as in Maximo (CRONTASKDEF, MXAPICRONTASKDEF): fields, crontaskinstance with crontaskparam.\n` +
  `# The values of password-like parameters are not exported. Written by mdt manage export crontaskdef;\n` +
  `# a comment after a value is Maximo's description of it (in the API key user's language).\n`;

const isList = v => v === undefined || v === null || Array.isArray(v);
const isRow = r => r && typeof r === 'object' && !Array.isArray(r);

function check(doc, file) {
  if (!isList(doc.crontaskinstance)) fail(`${file}: crontaskinstance must be a list`);
  const names = new Set();
  for (const i of doc.crontaskinstance || []) {
    if (!isRow(i) || blank(i.instancename)) fail(`${file}: a crontaskinstance row without instancename`);
    if (names.has(String(i.instancename))) fail(`${file}: instance ${i.instancename} twice`);
    names.add(String(i.instancename));
    if (!isList(i.crontaskparam)) fail(`${file}: instance ${i.instancename}: crontaskparam must be a list`);
    const params = new Set();
    for (const p of i.crontaskparam || []) {
      if (!isRow(p) || blank(p.parameter)) fail(`${file}: instance ${i.instancename}: a crontaskparam row without parameter`);
      if (params.has(String(p.parameter))) fail(`${file}: instance ${i.instancename}: parameter ${p.parameter} twice`);
      params.add(String(p.parameter));
    }
  }
}

const text = v => (blank(v) ? null : String(v));
const fieldsBut = (a, b, drop) => [...new Set([...Object.keys(a || {}), ...Object.keys(b || {})])].filter(k => !drop.includes(k));

/** what import sends for one cron task */
function plan(srvRec, doc, {prune}) {
  const srv = srvRec ? toDoc(srvRec) : null;
  const notSent = [];
  const serverOnly = [];
  const head = fieldChanges(srv || {}, doc, fieldsBut(srv, doc, ['crontaskname', 'crontaskinstance']));
  const what = srv ? Object.keys(head) : ['new cron task'];
  const instances = []; // instance rows: fields, deletes
  const values = []; // instance rows with parameter values, sent after the instances exist
  const srvBy = new Map((srv?.crontaskinstance || []).map(i => [String(i.instancename), i]));
  // the parameters this cron task's class has, as far as the target's instances show them
  const known = new Set((srv?.crontaskinstance || []).flatMap(i => (i.crontaskparam || []).map(p => String(p.parameter))));
  const seen = new Set();
  for (const i of doc.crontaskinstance || []) {
    const name = String(i.instancename);
    seen.add(name);
    const si = srvBy.get(name);
    const out = fieldChanges(si || {}, i, fieldsBut(si, i, ['instancename', 'crontaskparam']));
    if (!si) what.push(`instance ${name} (new)`);
    else if (Object.keys(out).length) what.push(`instance ${name}: ${Object.keys(out).join(', ')}`);
    if (!si || Object.keys(out).length) instances.push({instancename: name, ...out});

    const sp = new Map((si?.crontaskparam || []).map(p => [String(p.parameter), p]));
    const params = [];
    const listed = new Set();
    for (const p of i.crontaskparam || []) {
      const pn = String(p.parameter);
      listed.add(pn);
      if (SECRET.test(pn)) {
        if (!blank(p.value)) notSent.push(`instance ${name} parameter ${pn}: a password-like value, set it in Cron Task Setup`);
        continue;
      }
      if (si ? !sp.has(pn) : known.size && !known.has(pn)) {
        notSent.push(`instance ${name} parameter ${pn}: the cron task has no such parameter`);
        continue;
      }
      const a = text(sp.get(pn)?.value);
      const b = text(p.value);
      if (a === b || (!si && b === null)) continue; // a new instance keeps Maximo's default where the file has no value
      params.push({parameter: pn, value: b ?? ''});
      what.push(`instance ${name} parameter ${pn}${b === null ? ' (clear)' : ''}`);
    }
    for (const [pn, p] of sp) {
      if (listed.has(pn) || blank(p.value) || SECRET.test(pn)) continue;
      if (prune) {
        params.push({parameter: pn, value: ''});
        what.push(`instance ${name} parameter ${pn} (clear)`);
      } else serverOnly.push(`instance ${name} parameter ${pn}`);
    }
    // Maximo marks an instance for reload when its own fields change, not when only parameter values do
    if (params.length) values.push({instancename: name, reloadreq: true, crontaskparam: params});
  }
  for (const name of srvBy.keys()) {
    if (seen.has(name)) continue;
    if (prune) {
      instances.push({instancename: name, _action: 'Delete'});
      what.push(`instance ${name} (remove)`);
    } else serverOnly.push(`instance ${name}`);
  }

  const first = {...head, ...(instances.length ? {crontaskinstance: instances} : {})};
  const requests = [];
  if (!srvRec) requests.push({method: 'POST', path: OS, data: {crontaskname: doc.crontaskname, ...first}});
  else if (Object.keys(first).length) requests.push({method: 'PATCH', path: pathOf(srvRec.href), data: first});
  if (values.length) requests.push({method: 'PATCH', path: srvRec ? pathOf(srvRec.href) : null, data: {crontaskinstance: values}});
  return {kind: srvRec ? 'change' : 'new', what, notSent, serverOnly, requests};
}

const part = recordPart({
  part: 'crontaskdef',
  noun: 'cron task',
  os: OS,
  key: 'crontaskname',
  dir: path.join(P.manage, 'crontaskdef'),
  keepCase: true,
  defaultAll: true,
  listIds: async s => (await fetchAll(s, `${OS}?oslc.select=crontaskname&oslc.pageSize=${PAGE * 4}`, 'cron tasks')).map(r => String(r.crontaskname)),
  fetch: (s, ids) => fetchByIds(s, ids, 'crontaskname', where => `${OS}?oslc.select=*&oslc.pageSize=${PAGE}&oslc.where=${where}`, 'cron tasks'),
  toDoc,
  header,
  check,
  plan,
  importNote: 'parameter values go in a second request with a reload request (Maximo creates the parameter rows of a new instance itself)'
});

export const {export: exportCrontaskdef, diff: diffCrontaskdef, import: importCrontaskdef, keepCase} = part;
export {toDoc, plan};
