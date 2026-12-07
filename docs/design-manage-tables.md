# Design: Maximo tables as Manage parts (draft, 2026-11-27)

Status: built on 2026-11-27 as designed here (`mdt manage ... autoscript|maxgroup|groupuser|maxdomain`).
The reference is docs/internals.md, "Manage"; this file keeps the reasons. Earlier discussion took place on 2026-11-18
(engine, domains, security groups, person groups later; properties and cron tasks left out).
The REST facts below were read from Bela (MAS 9, GET only) on 2026-11-27.

## Goal

Keep security groups, their members and domains in git the way `mdt manage ... scripts`
already does: export, diff, import. After an import, Maximo holds what the files say.

## Names follow Maximo

A part is named after its main table, in lower case. The folder has the part's name, and
the keys in a file are Maximo's table and attribute names, the same ones the REST JSON uses.

| part | file | main table | child tables in the file | object structure |
|---|---|---|---|---|
| `maxgroup` | `Manage/maxgroup/<GROUPNAME>.yaml` | MAXGROUP | applicationauth, siteauth, locauth, glauth, laborauth, repfacauth, collectionauth, securityrestrict, limittolerance | MXAPIGROUP |
| `groupuser` | `Manage/groupuser/<GROUPNAME>.yaml` | GROUPUSER | none (one row per user) | MXAPIGROUP, child groupuser |
| `maxdomain` | `Manage/maxdomain/<DOMAINID>.yaml` | MAXDOMAIN | synonymdomain, alndomain, numericdomain, numrangedomain, maxtabledomain with crossoverdomain, maxdomvalcond | MXAPIDOMAIN |
| `persongroup`, `persongroupteam` (built 2026-12-07 as two parts, see the end of this file) | `Manage/persongroup/<PERSONGROUP>.yaml`, `Manage/persongroupteam/<PERSONGROUP>.yaml` | PERSONGROUP, PERSONGROUPTEAM | none | MXAPIPERSONGROUP |

Commands follow: `mdt manage export maxgroup`, `mdt manage diff maxdomain WOSTATUS`, and so on.
Policy keys `manage-import-maxgroup`, `manage-import-groupuser` and `manage-import-maxdomain`
come from `MANAGE_PARTS`. All keys stay in AGENTS.md. Per-target policy, including the
device keys, can come later.

GROUPUSER is a table of its own (userid + groupname). Security Groups shows it on the Users
tab and Users shows it on the Groups tab, so members get their own part and the group file
stays the same in every environment.

The existing part `scripts` becomes `autoscript` (decided 2026-11-27):

- Files: `Manage/autoscript/<NAME>.py|js` next to `Manage/autoscript/<NAME>.yaml`, instead of
  `scripts/` and `launchpoints/`. The YAML keys become the table names: `autoscriptvars`, and
  `scriptlaunchpoint` with `launchpointvars`, instead of `variables` and `launchpoints`.
- Migration: the first `mdt manage export autoscript` in a project moves the old files with
  `git mv`, so history stays, and rewrites the keys, as export did when it replaced
  `launchpoints/*.txt` with `.yaml`. Links in `Manage/CHANGES.md` and `Manage/README.md`
  that point to the old folders have to be fixed by hand. Export lists them.
- `mdt manage ... scripts` fails with `renamed: use mdt manage ... autoscript`. The policy key
  `manage-import-scripts` is read as an alias of `manage-import-autoscript`, the same way
  `framework` is read as `mobile-framework`.

## Files

`Manage/maxgroup/MXEL_MOBILE.yaml` (shortened; MXELWOTRACKINV and the securityrestrict row are
taken from other groups for the example):

```yaml
groupname: MXEL_MOBILE
description: Troia  - Varnostna skupina Maximo Mobile
independent: false
authallsites: true
passwordduration: 90
applicationauth:
  ASSETMOBILE:
    - MOBILE
    - READ
  MXELWOTRACKINV:
    - optionname: DYNAMIC
      conditionnum: DYNAMIC
securityrestrict:
  - objectname: MAXUSER
    app: CHANGEPSWD
    type: ROW  # Omejitev vrstic
    restriction: QUALIFIED
    conditionnum: CURRUSER
```

`applicationauth` is the one place that doesn't list rows. It groups options by app, and an
option granted under a condition is a mapping. As rows, Bela's 32,732 plain and 1,761
conditional rights would take three lines each. Grouped, the largest group (MAXADMIN) is
about 7,300 lines and MXEL_MOBILE about 250. Object structure rights (MXAPIINSPECTIONRES
READ, ...) are APPLICATIONAUTH rows too, so they are in the same list.

`Manage/groupuser/MXEL_MOBILE.yaml`:

```yaml
groupname: MXEL_MOBILE
groupuser:
  - EL3253
  - ISV0091
```

`Manage/maxdomain/WOSTATUS.yaml` (shortened):

```yaml
domainid: WOSTATUS
description: Status DN-ja
domaintype: SYNONYM  # Domena vrednosti sinonimov
maxtype: UPPER
length: 16
synonymdomain:
  - maxvalue: APPR
    value: APPR
    description: Odobreno
    defaults: true
  - maxvalue: INPRG
    value: WFIN
    defaults: false
maxdomvalcond:
  - valueid: WOSTATUS|PVDN
    objectname: WORKORDER
    conditionnum: MXELVDNSTAT
```

Common rules for all three:

- Keys in a fixed order, child rows sorted by their keys, empty values left out.
- A comment after a value is Maximo's `*_description` of it, in the language of the API
  key's user (Slovenian on Bela). Comments never take part in a comparison.
- Left out: `href`, `_rowstamp`, numeric `*id`, and fields Maximo derives (`valueid` in
  synonym/ALN/numeric rows).
- Left out of maxgroup: create/change stamps (SCIM changes them on Bela), ids that differ per
  environment (`sctemplateid`, `groupprofileid`, `groupexternalid`, DASHBOARDAUTH view ids),
  GRPREASSIGNAUTH and CTRLGROUP.

## Export

- `maxgroup` and `groupuser`: all groups without NAMEs. `oslc.select=*` on MXAPIGROUP returns
  every application with every option and an `authorized` flag, 5 to 9 MB per group. Export
  reads only the granted rows through the MAXGROUP relationships instead:
  `rel.applicationauth{app,optionname,conditionnum}`, `rel.siteauth{*}`, `rel.locauth{*}`,
  `rel.securityrestrict{*}`, `rel.limittolerance{*}`, and so on. That read takes about 6 s and
  3.3 MB for Bela's 80 groups.
- `maxdomain`: Bela has 2,256 domains (1,673 ALN, 377 synonym, 138 table, 35 numeric, 30
  crossover, 3 range). Without NAMEs, export refreshes the domains that already have a file.
  NAMEs, `'MXEL*'` patterns and `--all` add more.
- Export writes a drift baseline to `.mdt/manage/<target>/<part>.json`: sha256 of each
  exported file, with a copy in `base/<part>/`. A record whose rendering differs from that
  was changed in Maximo after the export.

## Import: the file is the state

After an import, the record in Maximo matches its file. Import adds and changes what differs,
and it also removes what the file doesn't have: it revokes rights, deletes domain values and
removes members. `--no-prune` limits a run to adding and changing.

- Import never deletes a whole record. A group or domain without a file stays untouched.
- Safety stays as it is for scripts. The dry run lists every request it would send, removals
  one by one. Import stops for records changed in Maximo since the export (`--force`
  overrides), asks before sending (`--yes`) and re-exports what it sent.
- maxgroup: one `PATCH os/mxapigroup/<id>` with the changed fields and
  `maxapps: [{app, sigoption: [{app, optionname, authorized: true|false}]}]`. A new group is a
  POST of its fields, then that PATCH. MXAPIGROUP contains only MAXGROUP, MAXAPPS/SIGOPTION,
  GROUPUSER and DASHBOARDAUTH. For the other tables, see "Tables MXAPIGROUP can't write".
- groupuser: rows added or removed through MXAPIGROUP `groupuser`. The dry run lists users
  that don't exist on the target and skips them. Maximo only lets a user change the members
  of a group if GRPREASSIGNAUTH (Users > Authorize Group Reassignment) has a row for that
  user and group. Otherwise the PATCH fails with BMXAA0028E. On Bela, ADMINTROIA may
  reassign 9 of the 80 groups. The dry run reads these rows for the API key's user and lists
  the groups it can't change before anything is sent. Every group is treated the same, including
  groups the MAS user sync manages (see below).
- maxdomain: one PATCH of MXAPIDOMAIN with the changed fields and child rows. Removed rows go
  as `{<keys>, "_action": "Delete"}`. A new domain is one POST. A domain's type can't change.
  Maximo may refuse a delete, and import then reports Maximo's error.

Child rows are matched by these keys:

| rows | key |
|---|---|
| synonymdomain | maxvalue, value, orgid, siteid |
| alndomain, numericdomain | value, orgid, siteid |
| numrangedomain | rangesegment, orgid, siteid |
| maxtabledomain | orgid, siteid |
| crossoverdomain | sourcefield, destfield |
| maxdomvalcond | valueid, objectname, conditionnum (objectname may be empty) |
| applicationauth | app, optionname |
| groupuser | userid |

Not tested yet. Writes were never sent. Before the first real import, a test on Bela has to
show that MERGE matches `maxapps` by app and `sigoption` by optionname, and that
`_action: Delete` works for synonymdomain rows. The test also has to show whether siteauth and
securityrestrict can be written through MASAPIGROUP or MXAPIDATARESTRICTION. The plan is a
test group and a test domain value that the test removes again. Members are tested already:
adding a groupuser row and removing it with `_action: Delete` both work (see "Members and the
MAS user sync").

## What MXAPIGROUP reads and writes

MXAPIGROUP can be read in two ways:

- Its own content: MAXGROUP, MAXAPPS with SIGOPTION, GROUPUSER, MAXUSER and DASHBOARDAUTH.
  This is what it can also write. SIGOPTION lists every app with every option and an
  `authorized` flag: 497 apps and 8,545 options per group on Bela, 5 to 9 MB. A right with a
  condition shows up there as a plain `authorized: true`. All 26 conditional rights of
  MXELEAMDN look like that. 7 rights of MXELEAMDN don't show up at all, e.g. WOTRACK
  MXELCREAVDN and PLUSDASSET DRILLDOWN, because SIGOPTION doesn't list these options. They are
  probably rights left over from options that no longer exist.
- `rel.<relationship>{...}` in `oslc.select`, through the same endpoint: any table related to
  MAXGROUP, read only. This includes applicationauth with conditionnum, siteauth, locauth,
  securityrestrict and limittolerance.

| | read | write |
|---|---|---|
| group fields | yes | yes |
| rights (applicationauth) | yes | yes, `sigoption.authorized` |
| rights with a condition | yes, through rel. | no |
| members (groupuser) | yes | yes |
| dashboards (dashboardauth) | yes | yes, but the ids differ per environment |
| sites, storerooms, data restrictions, limits, GL, labor, collections | yes, through rel. | no |

So the export is complete with MXAPIGROUP alone. Import with MXAPIGROUP alone writes the group
fields, rights and members, and reports the rest.

## Tables MXAPIGROUP can't write

These are the Security Groups tabs other than Applications. Bela numbers are from 2026-11-27:

| table | tab in Security Groups | on Bela | OOTB object structure that holds it |
|---|---|---|---|
| siteauth | Sites: sites the group's users may work in, unless "all sites" is set | 0 rows (30 groups have authallsites) | MASAPIGROUP |
| locauth | Storerooms: storerooms the users may work with | 253 rows in 11 groups | none usable over REST |
| securityrestrict | Data Restrictions: hide, read-only, required or a "qualified" filter on an object or attribute, under a condition | 42 rows in 31 groups, mostly `SYNONYMDOMAIN` QUALIFIED `MXELSTATUSWO` for WOTRACK | MASAPIGROUP, MXAPIDATARESTRICTION |
| limittolerance | Limits and Tolerances: approval limits per organization (PO, PR, invoice, MR) | 13 rows, e.g. MXELEAMSKRPOD mrlimit 2,000,000 | none usable over REST |
| glauth, laborauth, repfacauth | GL components, labor, repair facilities | 0 rows | none usable over REST |
| collectionauth | Collections | 0 rows | MXAPICOLLECTAUTH |
| applicationauth with a condition | an option granted only while a condition holds | 1,761 rows (481 in MXEL groups), e.g. ISOPENMAP, HASMOBILE | none OOTB over REST (MXELAPPAUTH is EL's own) |

DMMAXGROUP has most of them, but it belongs to Migration Manager, and REST refuses it
(BMXAA1283E, "usewith MIGRATIONMGR"). REP_SECURITY has all of them, but it is a report
structure. Proposal for the first version: MXAPIGROUP only. Export and diff all of the tables
above. Import reports their differences, and you set them in Security Groups. Writing
siteauth and securityrestrict through MASAPIGROUP or MXAPIDATARESTRICTION can come later,
after a test on Bela.

## Members and the MAS user sync

On Bela, 33 of the 80 groups were created by `SCIMSYNCAGENT`, the MAS user sync. They come
from the company directory: MXELEAM*, MXELPOTRJEVALEC*, mxeladmin and others. MXELEAMDN has
440 members and was last changed by the sync on 2026-11-17. The directory decides who is in
these groups. A member that mdt adds or removes would probably be changed back by the next
sync, and with removal as the default, mdt and the sync would undo each other's changes. The
other groups were made in Maximo, such as MXEL_MOBILE (ADMINTROIA, 8 members) and the OOTB
groups.

These 33 groups carry `masissuer: default-ldap`. That is the identity provider whose id is in
the LDAP login URL (`id=default-ldap`). Maximo describes MAXGROUP.MASISSUER as the group's MAS
issuer. The other 47 groups have no issuer.

mdt has no special case for this, because it is meant for every environment. Every group gets
a `groupuser` file, and in an environment with a sync, the sync may overwrite what mdt sets.
Tested on Bela on 2026-11-27 with the LDAP group MXELEAMVODIZV (`masissuer: default-ldap`,
210 members). `PATCH os/mxapigroup/<id>` with `{"groupuser":[{"userid":"ADMINTROIA"}]}`
returned HTTP 204 and the group had 211 members. The same PATCH with
`{"groupuser":[{"userid":"ADMINTROIA","_action":"Delete"}]}` returned 204, and the group
was back at 210 members. MAXGROUP's changedate didn't change. So MXAPIGROUP adds and removes
members by userid, and an issuer doesn't block it. The same PATCH on MXELEAMPVODIZV, which
ADMINTROIA may not reassign, failed with BMXAA0028E (see groupuser above).

## Engine

`mdt/lib/config/manage-common.mjs`, `recordPart(spec)`: export, diff and import for parts with
one YAML file per record. A part is a short module that says:

- the object structure and the key field (`os/mxapidomain`, `domainid`);
- how to list ids cheaply and how to fetch full records (in chunks of 40 ids);
- how a record becomes the YAML document (fields, child rows, their keys and order);
- the requests an import sends for the difference between Maximo and the file.

The engine handles everything else: NAMEs and patterns (case-insensitive, group names keep
their case, e.g. `mxeladmin`), files, the baseline, the unified diff, the drift stop, the dry
run with the exact requests, the confirmation and the re-export. `scripts` keeps its own
module (source in a separate file, ACTION launch points) and shares only the helpers
(`udiff`, `writeIfChanged`, `pathOf`). A draft of the engine exists from 2026-11-27 (outside
git). It reads all 80 Bela groups and 250 domains without differences on diff.

## Where it is built

In MaximoDevTools first: commit it here, then copy the commits into the projects
(MobileDeployAgent, ESOMDT), as with map-component. The template has no Bela target, so the
tests against Bela run in MobileDeployAgent after the copy, or with a git-ignored
`targets/bela.json` here.

## Decided (2026-11-27)

- `--no-prune` is the flag that only adds and changes.
- `scripts` is renamed to `autoscript`, with a migration.
- `applicationauth` stays grouped by app.
- groupuser has no special case for groups the MAS user sync manages: every group gets a
  file, and the sync may overwrite what mdt sets.

- The first version uses MXAPIGROUP only. Export covers everything. Import writes the fields,
  rights and members and reports the rest. An object structure of mdt's own for the other
  tables (modelled on DMMAXGROUP) can come later.

## Object structures and queries (2026-12-03)

Three more parts, as Maximo keeps the tables: `maxintobject` (MAXINTOBJECT through MXINTOBJECT,
one file per object structure with maxintobjdetail, maxintobjcols, maxintobjalias and
maxintobjapp), `oslcquery` (OSLCQUERY through MXAPIOSLCQUERY, one file per object structure)
and `query` (QUERY through MXAPIQUERY, one file per application). The reference is
docs/internals.md, "maxintobject, oslcquery, query".

Decided with the user:

- Follow IBM's structure exactly: OSLCQUERY is a table of its own (linked by intobjectname),
  not part of the object structure file, and QUERY is a part of its own that appclause rows
  point to.
- Export everything: every object structure, every query definition, every saved query,
  private ones included.
- Export and diff first. REST writes to all three tables need INSERT, SAVE and DELETE on their
  object structures (with READ only: BMXAA0031E, BMXAA0024E); with all four rights, POST, PATCH,
  DELETE and child rows (`_action: Delete`) worked on all three on Bela (2026-12-04).
- Import (2026-12-07, when the user wanted to send a changed query definition and import
  answered "nothing sent"): a request per row for `oslcquery` and `query`, because their rows
  are records of their own; one request per object structure for `maxintobject`. A row that is
  only in Maximo is deleted like every other pruned row (`--no-prune` keeps it), with one
  exception: after drift (`--force`) such rows stay, since a user's new saved search looks the
  same as a row removed from the file. The three parts have `manage-import-<part>` keys.

## Person groups and cron tasks (2026-12-07)

Three more parts with import: `persongroup` (PERSONGROUP), `persongroupteam` (PERSONGROUPTEAM,
both through MXAPIPERSONGROUP) and `crontaskdef` (CRONTASKDEF with CRONTASKINSTANCE and
CRONTASKPARAM, through MXAPICRONTASKDEF). The reference is docs/internals.md, "persongroup,
persongroupteam" and "crontaskdef".

Why now: a project needed a person group and a cron task instance per cost center, made the
same way in every environment, with a script in Maximo that keeps the members.

Decided with the user:

- Person groups are two parts, like maxgroup and groupuser, although the plan of 2026-11-27
  had the members in the group's file. The members change in Maximo (a script, the users); an
  import of the group's settings must not remove them.
- Cron tasks get an import. On 2026-11-18 they were left read-only because of the reload:
  Maximo sets reloadreqtime itself when an instance's fields change, and `reloadreq: true`
  covers a change of parameter values only, so import needs no separate reload step.
- Export everything, as for the other parts: every person group, every member row, every cron
  task with `active`, `schedule` and `runasuserid`. Only the values of password-like
  parameters stay out of the files.
- Import follows the engine's rules: Maximo holds what the file says, so an instance that is
  only in Maximo is removed (unless `--no-prune`), and the drift check stops an import when
  the cron task changed in Maximo after the last export. Parameter rows are Maximo's: import
  sets values, never adds or deletes rows.
