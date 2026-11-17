# Maximo Manage configuration

The Maximo Manage changes a project makes, kept here so they can be diffed, reviewed
and repeated in the next environment.

| Folder | Contents | How to get / apply |
|---|---|---|
| `apps/` | Application Designer exports (`<app>.xml`, lowercase app name) | Application Designer > Export / Import Application Definition |
| `system/` | Shared presentations (`LIBRARY.xml`, `LOOKUPS.xml`, ...) | Application Designer > Export / Import System XML |
| `scripts/` | Automation scripts (`<SCRIPT>.py`), launch point in the header comment | Automation Scripts: copy the source in / out |

Workflow: export the current definition from Maximo and commit it unchanged first.
The next commit then shows only the project's change. Some changes are made directly
in Maximo and have no export file, such as Database Configuration, domains,
relationships and security. Write those in [CHANGES.md](CHANGES.md) with their exact
values and a status per environment.
