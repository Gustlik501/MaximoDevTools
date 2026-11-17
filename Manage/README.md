# Maximo Manage configuration

The Maximo Manage changes a project makes, kept here so they can be diffed, reviewed
and repeated in the next environment.

| Folder | Contents | How to get / apply |
|---|---|---|
| `scripts/` | Automation scripts: the source exactly as in Maximo (`<NAME>.py`, `.js` for JavaScript/Nashorn), LF | `mdt manage export\|diff\|import scripts` |
| `launchpoints/` | One `<NAME>.yaml` per script: its settings, variables and launch points with their variables (type, object/attribute, events, condition, bindings) | `mdt manage export\|diff\|import scripts` |
| `apps/` | Application Designer exports (`<app>.xml`, lowercase app name) | Application Designer > Export / Import Application Definition |
| `system/` | Shared presentations (`LIBRARY.xml`, `LOOKUPS.xml`, ...) | Application Designer > Export / Import System XML |

Scripts: `mdt manage export scripts --target <name>` writes every script of that
environment. `mdt manage diff scripts` shows what differs, and what was changed in Maximo
after the last export. `mdt manage import scripts NAME --dry-run`, then the same without
`--dry-run`, sends a local change: only the fields that differ, nothing is deleted. A new
script needs both files, and `scriptlanguage` in its YAML. Details: `docs/internals.md`,
"Manage scripts".

Workflow: export the current definition from Maximo and commit it unchanged first.
The next commit then shows only the project's change. Some changes are made directly
in Maximo and have no export file, such as Database Configuration, domains,
relationships and security. Write those in [CHANGES.md](CHANGES.md) with their exact
values and a status per environment.
