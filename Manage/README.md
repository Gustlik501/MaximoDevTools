# Maximo Manage configuration

The Maximo Manage changes a project makes, kept here so they can be diffed, reviewed
and repeated in the next environment.

| Folder | Contents | How to get / apply |
|---|---|---|
| `autoscript/` | Automation scripts: the source exactly as in Maximo (`<NAME>.py`, `.js` for JavaScript/Nashorn), LF, and `<NAME>.yaml` with its fields, `autoscriptvars` and `scriptlaunchpoint` with their `launchpointvars` | `mdt manage export\|diff\|import autoscript` |
| `maxgroup/` | Security groups: one `<GROUP>.yaml` each with settings, `applicationauth` (app: [options]; a conditional option as optionname + conditionnum), `siteauth`, `locauth`, `securityrestrict`, `limittolerance`, ... | `mdt manage export\|diff\|import maxgroup` |
| `groupuser/` | Members of security groups: one `<GROUP>.yaml` each with the userids | `mdt manage export\|diff\|import groupuser` |
| `maxdomain/` | Domains: one `<DOMAINID>.yaml` each with settings and rows (`synonymdomain` for statuses such as WOSTATUS, `alndomain`, `numericdomain`, `numrangedomain`, `maxtabledomain`, `maxdomvalcond`) | `mdt manage export\|diff\|import maxdomain` |
| `persongroup/` | Person groups: one `<GROUP>.yaml` each with the group's settings | `mdt manage export\|diff\|import persongroup` |
| `persongroupteam/` | Members of person groups: one `<GROUP>.yaml` each with its `persongroupteam` rows (`resppartygroup` is the member, `respparty` the member itself or an alternate) | `mdt manage export\|diff\|import persongroupteam` |
| `crontaskdef/` | Cron tasks: one `<CRONTASK>.yaml` each with its fields, `crontaskinstance` (by `instancename`) and their `crontaskparam` | `mdt manage export\|diff\|import crontaskdef` |
| `maxintobject/` | Object structures: one `<OS>.yaml` each with settings, `maxintobjdetail` (objects by `hierarchypath`) with `maxintobjcols` and `maxintobjalias`, `maxintobjapp` | `mdt manage export\|diff\|import maxintobject` |
| `oslcquery/` | Query definitions of object structures (Object Structures > Query Definition): one `<OS>.yaml` each with its `oslcquery` rows; the saved-query names of REST and Mobile datasources | `mdt manage export\|diff\|import oslcquery` |
| `query/` | Saved queries of the applications: one `<APP>.yaml` each with its `query` rows, public and private (`owner`); a query definition of type `appclause` takes its condition from here | `mdt manage export\|diff\|import query` |
| `apps/` | Application Designer exports (`<app>.xml`, lowercase app name) | Application Designer > Export / Import Application Definition |
| `system/` | Shared presentations (`LIBRARY.xml`, `LOOKUPS.xml`, ...) | Application Designer > Export / Import System XML |

`mdt manage export <part> --target <name>` writes that environment's records: every
script, group and member list, and the domains you name (`WOSTATUS`, `'MXEL*'`, `--all`).
`mdt manage diff <part>` shows what differs, and what was changed in Maximo after the last
export. `mdt manage import <part> NAME --dry-run` shows the exact requests. The same
without `--dry-run` sends them. Maximo then holds what the file says, including removals
(`--no-prune` keeps rows that exist only in Maximo). A new script needs both files, and
`scriptlanguage` in its YAML. For security groups, MXAPIGROUP can't write conditional
rights, sites, storerooms, data restrictions and limits; import reports them for Security
Groups. The rows of `oslcquery/` and `query/` are Maximo records of their own: import
sends a request per row, and a row removed from a file is deleted in Maximo. Details:
`docs/internals.md`, "Manage".

Workflow: export the current definition from Maximo and commit it unchanged first.
The next commit then shows only the project's change. Some changes are made directly
in Maximo and have no export file, such as Database Configuration and relationships.
Write those in [CHANGES.md](CHANGES.md) with their exact values and a status per
environment.
