# Agent instructions: MaximoDevTools

This repo keeps a Maximo project's configuration in git (Maximo Dev Tools: Mobile +
Manage), driven by the `mdt` CLI (`mdt.cmd` on Windows, `./mdt.sh` elsewhere):
`mdt mobile ...` (apps and framework; builds run inside IBM's graphite-configuration
image), `mdt device ...` (the connected Android device), `mdt browser ...` (local Chrome/Edge
preview connected to a target), `mdt manage ...` (Manage configuration),
`mdt rest ...` (Maximo REST). Usage: README.md, `mdt help <namespace>`. How the image,
build, device, browser, upload and Manage export/import work: docs/internals.md. Run `mdt status`
and `mdt policy` before you start.

## Permission policy (the user decides)

What an agent may do without asking is set here. Defaults are below;
**`AGENTS.local.md` (git-ignored) overrides them for one clone**. The user writes
it with `mdt policy set key=value` in their own terminal. Agents never change
either file; asking the user to change it is fine.

```mdt-policy
device: ask             # off | read-only | ask | auto   push, deploy, reload, restore, restart on the device
device-ui: ask          # off | read-only | ask | auto   driving the app on the device: tap, type, key, eval
device-data: ask        # ask | auto                     saving/submitting/syncing records while driving the device
browser: ask            # off | read-only | ask | auto   start, deploy, reload, stop local browser preview
browser-ui: ask         # off | read-only | ask | auto   driving the app in the browser: tap, type, key, eval
browser-data: ask       # ask | auto                     saving/submitting records while driving the browser
rest: read-only         # off | read-only | ask | auto   Maximo REST (GET = read, rest = write)
mobile-framework: ask   # read-only | ask | auto         editing Mobile/Framework/CUSTOMIZED   (was: framework)
mobile-apps: auto       # read-only | ask | auto         editing Mobile/Apps/CUSTOMIZED        (was: apps)
mobile-publish: ask     # never | ask                    mdt mobile upload/publish, image push (was: uploads)
manage: auto            # read-only | ask | auto         editing files under Manage/
manage-import: ask      # never | ask | auto             global: writing any Manage part to a server
manage-import-scripts:  # never | ask | auto             optional override for scripts; unset = manage-import
```

| level | meaning |
|---|---|
| `off` | don't touch the device / browser / Maximo at all, not even to read |
| `read-only` | look only (`mdt device status`, `ui`, `screenshot`, `console`, `state`, `logcat`, `backup`; `mdt browser status`, `ui`, `screenshot`, `console`, `state`, `network`; for `rest`: GET, `mdt manage export`/`diff`); no changes |
| `ask` | ask the user before each action of that kind and wait for an explicit yes |
| `auto` | go ahead without asking, then report what you did |
| `never` | not allowed; tell the user what they would have to do themselves |

- `device`, `device-ui`, `device-data`, `browser`, `browser-ui`, `browser-data`, `rest` are communicators (moving data to and from
  an environment); `mobile-*` and `manage*` are the configuration parts (folders in git).
- **Writing to a server needs both**: `mdt manage import` follows `manage-import-<part>`
  (or `manage-import` when that is unset) **and** `rest` (`ask` or `auto`); the stricter
  one decides. `mdt manage export` needs `rest` other than `off` and `manage` (it writes
  `Manage/`); `mdt manage diff` only `rest` other than `off`.
- Old key names (`framework`, `apps`, `uploads`) still work; `mdt policy` says to rename them.

**Reading files is never restricted.** `read-only` means "no changes": read, grep,
diff and compare anything (OOTB, CUSTOMIZED, framework, apps, Manage) without asking.
Only `device: off` stops *reading the device*, `browser: off` *reading the browser*, and
`rest: off` *reading Maximo*.

Always free: reading files, `mdt mobile build`, `mdt mobile package`, `mdt mobile diff`,
`mdt status`, dry runs (`--dry-run`, incl. `mdt mobile upgrade --dry-run` and
`mdt manage import ... --dry-run`, which only reads Maximo). `mdt mobile upgrade` writes
CUSTOMIZED and follows `mobile-framework`/`mobile-apps`. Changing OOTB, this policy,
`.claude/settings*.json` or the hook always needs the user's explicit approval.

**Enforcement.** In Claude Code, `mdt/agent/policy-hook.mjs` (a PreToolUse hook in
`.claude/settings.json`) applies this block to every edit and shell command: `ask`
opens an approval prompt, `off`/`read-only`/`never` block the call. mdt itself
also refuses blocked actions when it runs non-interactively. Other agents must
follow this section themselves: for `ask`, ask in chat and wait.

## Testing on the device or in the browser

Both the connected phone/tablet and the local browser preview talk to a real Maximo
server (UAT or prod data).

- **Device loop**: change, `mdt mobile build <app> --debug`, `mdt device push <app>` (or
  `mdt device deploy <app> --debug`), then `mdt device wait`, `ui`, `tap`/`type`, `state`,
  `console --errors`, `screenshot`, then report. The `mdt-test` skill has the details.
- **Browser loop (no device needed)**: change, `mdt mobile build <app> --debug`,
  `mdt browser start <app> --target <name>` (or `mdt browser deploy <app> --debug`), let
  the user log in with LDAP/SAML in Chrome, then `mdt browser wait`, `ui`, `tap`/`type`,
  `state`, `console --errors`, `network --errors`, `screenshot`. `mdt browser reload` picks
  up a new build without losing the login session.
- Without `device-data: auto` (or `browser-data: auto` in the browser), ask before anything
  that saves, submits, changes status, deletes, starts/stops timers or syncs. Navigating,
  opening, searching, scrolling and filling a form without saving are fine under
  `device-ui` / `browser-ui`.
- Never on the device: uninstall the app, clear its data (`pm clear`), log out, delete the
  offline database, change device settings. Unsynced offline transactions would be lost.
- Prefer mdt for device and browser work. Raw `adb` follows the same keys as mdt (reads:
  `device`, `shell input`: `device-ui`, anything else: `device`); uninstall, `pm clear`,
  `rm`, `settings put` and reboot always need approval.
- Maximo data (records the test user can't see, creating test data): `mdt rest` with
  the target's API key; `--via device` (tunneled through the device, runs as the key's
  owner) when the PC has no VPN to the server. It follows
  `rest` (GET = read, POST/PATCH/DELETE/`--action` = write).
- Maximo REST only through `mdt rest` and `mdt manage`: no raw `curl`/`Invoke-WebRequest`
  to Maximo and no REST calls in `mdt device eval` / `mdt browser eval`. The hook can't
  classify those.
- `mdt device push` backs up first; `mdt device restore <app>` puts the server version back.
  Tell the user when the device runs a pushed (non-server) build.

## Code rules

- Layout: `Mobile/Framework/OOTB` + `Mobile/Apps/OOTB/<APP>` are IBM's pristine sources;
  `Mobile/Framework/CUSTOMIZED` + `Mobile/Apps/CUSTOMIZED/<APP>` are the project's. Builds
  use CUSTOMIZED.
- `Manage/` tracks Maximo Manage configuration (`Manage/README.md`). The parts are named after
  Maximo's tables (`mdt manage export|diff|import <part>`): `autoscript/` (automation
  scripts), `maxgroup/` (security groups), `groupuser/` (their members), `maxdomain/`
  (domains), `persongroup/` (person groups), `persongroupteam/` (their members),
  `crontaskdef/` (cron tasks with instances and parameters),
  `maxintobject/` (object structures), `oslcquery/` (their query definitions, the
  saved-query names of Mobile datasources) and `query/` (the applications' saved queries,
  the users' private ones included).
  Application Designer exports are in `apps/` and `system/`. Edit
  `Manage/CHANGES.md` only when the user asks for it. Before an import: `mdt manage diff
  <part>`, then `import --dry-run`, and name the target. Import makes Maximo match the files,
  so it also removes rows that are only in Maximo (rights, members, domain values, launch
  points, query definitions, saved queries). The dry run lists them; `--no-prune` keeps them.
  Without a terminal, import needs `--yes`: pass it only when the policy allows the import
  (under `ask` the user's approval is that yes). Don't use `--force` (it overwrites changes
  made in Maximo since the export) unless the user said so.
- `workspace/` holds the user's local files (specs, test docs, notes). It is git-ignored,
  and agents may read it and write scratch output there.
- **Never edit OOTB by hand.** It only changes through `mdt mobile ootb framework|app` during a
  Maximo update, followed by `mdt mobile upgrade` (the `mdt-upgrade` skill).
- Framework edits go in `Mobile/Framework/CUSTOMIZED/<package>/`: minimal, LF, IBM's formatting
  (keeps upgrades mergeable). With `mobile-framework: read-only`, show the change as a diff and
  don't apply it.
- `maximo-js-api` is also loaded in Node at build time (`build/commonjs`): no module-level
  `window`/`document` access in framework code. Guard it with `typeof window !== 'undefined'`.
- The framework is bundled into each app: rebuild every app that should get a change.
- `mdt mobile diff` shows everything customized vs OOTB (`patches/*.patch`).
- Never commit `images/`, `out/`, `dist/`, `.mdt/`, `mdt.json`, `AGENTS.local.md`,
  `targets/*.json`. Never print target credentials. The repo contains IBM code: it
  must stay private.
- Commits are the user's: no AI attribution in commit messages or PR descriptions
  (no `Co-Authored-By:` agent trailer, no "Generated with ..." line, no agent name).
- Uploads: `--dry-run` first, name the target environment, never a debug build.
- Production (or production-like) targets get `"readOnly": true` in `targets/<name>.json`:
  mdt then refuses everything but GET on them (no imports either), whatever the policy.
