# MaximoDevTools

Maximo Dev Tools: a project template that keeps a Maximo project's configuration in git,
part by part. Two parts so far:

- **Mobile**: Maximo Mobile work where both the **apps** (TECHMOBILE, NAVIGATOR, ...) and
  the **framework** (`@maximo/maximo-js-api`, `@maximo/react-components`, ...) are
  customized. Each project repo holds IBM's pristine sources (**OOTB**) next to yours
  (**CUSTOMIZED**), so every Maximo update becomes a three-way merge instead of re-doing
  customizations by hand. Builds run inside IBM's own `mas/graphite-configuration` image,
  so the toolchain is exactly what MAS uses. You can test on a device over adb and ship to
  Maximo.
- **Manage**: Maximo Manage configuration as files, part by part and named after Maximo's
  tables (`mdt manage export|diff|import <part>`): automation scripts (`autoscript`),
  security groups (`maxgroup`) and their members (`groupuser`), domains (`maxdomain`),
  person groups (`persongroup`) and their members (`persongroupteam`), cron tasks
  (`crontaskdef`), object structures (`maxintobject`), their query definitions
  (`oslcquery`) and the applications' saved queries (`query`). Also Application Designer
  exports, and a change log for what has no export.

```
mdt.cmd <namespace> <command>     PowerShell / cmd          ./mdt.sh <namespace> <command>    Git Bash / macOS / Linux
```

| namespace | what |
|---|---|
| `mdt mobile` | `build`, `package`, `upload`, `publish`, `ootb`, `upgrade`, `diff`, `app import`, `image build`, `env` |
| `mdt device` | `push`, `deploy`, `reload`, `backup`, `restore`, `status`, `adb`, `ui`, `tap`, `type`, `key`, `scroll`, `wait`, `state`, `eval`, `console`, `screenshot`, `logcat` |
| `mdt browser` | `start`, `deploy`, `reload`, `stop`, `status`, `ui`, `tap`, `type`, `key`, `scroll`, `wait`, `state`, `eval`, `console`, `screenshot`, `network` |
| `mdt manage` | `export`, `diff`, `import` + a part (`autoscript`, `maxgroup`, `groupuser`, `maxdomain`, `persongroup`, `persongroupteam`, `crontaskdef`, `maxintobject`, `oslcquery`, `query`) |
| `mdt rest` | `GET\|POST\|PATCH\|DELETE <path>`: Maximo REST with a target's API key |
| general | `init`, `doctor`, `status`, `policy`, `help` |

`mdt help` lists the namespaces, `mdt help <namespace>` their commands. The old
top-level forms (`mdt build`, `mdt tap`, ...) only answer `moved: use mdt mobile build`.

## Layout

```
Mobile/
  Framework/
    OOTB/              IBM framework sources, rebuilt from the image's source maps   (mdt mobile ootb framework)
    CUSTOMIZED/        your framework; builds use it                                  (you)
    ootb.json          which image OOTB came from; builds use that image
  Apps/
    OOTB/TECHMOBILE/   IBM app sources as shipped (MAF Configuration download)        (mdt mobile ootb app)
    CUSTOMIZED/TECHMOBILE/   your app; builds, pushes and publishes use it            (you)
Manage/                Maximo Manage configuration: autoscript/ maxgroup/ groupuser/ maxdomain/ persongroup/ persongroupteam/ crontaskdef/ maxintobject/ oslcquery/ query/ (mdt manage), apps/, system/, CHANGES.md
images/                IBM image tars (local only, 3.5 GB each)
patches/               mdt mobile diff output: what you changed vs OOTB, per tree (review)
targets/               Maximo environments (local only: credentials)
workspace/             your scratch files: specs, test docs, notes (local only, never committed)
AGENTS.md              agent rules + permission policy        mdt/  the tool
```

OOTB **and** CUSTOMIZED are committed. That means IBM's code is in the repo:
**every project repo must be private.** This template contains no IBM code. Git stores
identical files once, so CUSTOMIZED costs only the files you actually changed.

## Prerequisites

Node 22+, git, curl (built into Windows 10+), **Podman** (Podman Desktop with a machine)
or Docker (`"container": {"engine": "docker"}` in `mdt.json`). For device work: a
**debuggable** Maximo Mobile APK. `mdt doctor` checks all of it.

**adb ships with mdt**: Google's platform-tools adb for Windows, in `mdt/platform-tools/windows/`.
`mdt device adb update` replaces it with the newest stable release (checked against the SHA-1 in
Google's SDK index); on macOS/Linux it fetches the adb for that system, `--os all` every
platform. mdt uses `device.adb` from `mdt.json` if set, else the bundled adb, else an
installed one (`mdt device adb` shows which). One adb server serves the whole machine, and an adb
client of a different version can restart it, which drops scrcpy's connection and port
forwards. Use one adb for everything: start scrcpy with `ADB=<mdt's adb.exe>`, or point
`device.adb` at scrcpy's adb.

## New project

1. **Make the repo.** Create a new **private** repo from this template (GitHub: "Use
   this template"), clone it.
2. **Framework.** Copy the environment's graphite-configuration `.tar` into `images/`,
   then run `mdt init`: it fills `Mobile/Framework/OOTB` from the image and copies it to
   `Mobile/Framework/CUSTOMIZED`.
3. **Apps.** For each app, download the **pristine** app from the MAS Configuration app,
   then run `mdt mobile ootb app <download.zip> --as TECHMOBILE`. That fills
   `Mobile/Apps/OOTB/TECHMOBILE` and copies it to CUSTOMIZED.
   - Already have a customized version? Replace `Mobile/Apps/CUSTOMIZED/TECHMOBILE`
     with it.
   - mdt warns if a download isn't really pristine (`*.delta.xml` files, or `src/`
     differs from `ibm-config/src/`).
4. **Manage.** With a target in `targets/<name>.json`: `mdt manage export autoscript --target <name>`
   writes every automation script into `Manage/autoscript/`. `export maxgroup`, `export groupuser`
   and `export maxdomain WOSTATUS 'PREFIX*'` (or `--all`) write the security groups, members and domains,
   `export persongroup`, `export persongroupteam` and `export crontaskdef` the person groups, their
   members and the cron tasks,
   `export maxintobject`, `export oslcquery` and `export query` the object structures, their query
   definitions and the saved queries.
5. **Commit the starting point.** Run `git add -A && git commit -m "Baseline"`, then
   `git tag ootb-<version>`.

Also: `mdt mobile app import <id>` copies an app from the connected device, and `mdt mobile env detect`
copies the build env (`VITE_MAS_DOMAIN`, ...) from the device. Without a device, use
`mdt mobile env set ...`.

## Daily work

- Edit `Mobile/Framework/CUSTOMIZED/...` and `Mobile/Apps/CUSTOMIZED/<APP>/...`, and commit as
  usual. Never edit OOTB by hand.
- `mdt mobile build techmobile --debug` builds unminified with source maps. Release builds
  (without `--debug`) use the same steps and tools as the Configuration app.
- **On a device**: `mdt device deploy techmobile --debug` builds, backs up, pushes to the
  device and reloads the app.
- **Without a device (local Chrome/Edge)**: `mdt browser deploy techmobile --target uat --debug`
  builds and opens Chrome on the real Manage URL (`/maximo/oslc/graphite/techmobile/index.html`)
  while serving your local `out/techmobile/www` bundle over CDP. Log in manually with MAS
  LDAP/SAML as any test user; rebuilds + `mdt browser reload` (or `F5`) keep your session.
- **Manage itself, no app or build**: `mdt browser start --target uat` opens Manage in the same
  managed browser (`--path maximo/ui/...` or a full URL for another page), to be driven with
  `mdt browser ui|tap|type|...`. Refused on `"readOnly": true` targets: Manage's pages save
  through `/ui/`, which mdt can't tell from reading.
- **Only the device reaches the server (VPN)?** `mdt browser start ... --via device`: the
  browser gets its whole network, name lookups included, from the connected device. USB
  tethering alone doesn't do that, Android doesn't share its VPN with tethered computers.
  `"restVia": "device"` in the target makes it the default. Any app or APK will do, only USB
  debugging must be on.
- `mdt mobile diff` shows what you changed vs IBM and writes `patches/framework.patch`,
  `patches/techmobile.patch`.

Builds compile only the framework files where CUSTOMIZED differs from OOTB (with
the image's Babel) and overlay them on IBM's compiled package. The framework is bundled
into every app, so rebuild every app that should carry a framework change.

## Maximo update

1. **Drop in the new OOTB.** Don't commit yet.
   - `mdt mobile ootb framework images/<new>.tar` replaces Mobile/Framework/OOTB.
   - `mdt mobile ootb app <new download>.zip` replaces Mobile/Apps/OOTB/<APP>, once per app.
2. **Merge.** Run `mdt mobile upgrade --dry-run` to see what will happen, then `mdt mobile upgrade` to
   merge into CUSTOMIZED. The base of the merge is OOTB at the last commit.
3. **Resolve conflicts.** Search for `<<<<<<<`: three sections show CUSTOMIZED, the old
   OOTB and the new OOTB. For conflicting `app.xml` files, the report also points to a
   merge by IBM's own XML-aware tool, a useful second opinion.
4. **Build and test.** `mdt mobile build` refuses while conflict markers remain, or while OOTB
   changed but wasn't merged.
5. **Commit and tag.** `git add -A && git commit -m "Upgrade to ..."`, then
   `git tag ootb-<version>`.

What `mdt mobile upgrade` does with each file IBM changed:

| your side | result |
|---|---|
| you never changed it | IBM's new version |
| IBM's change is already in yours, or IBM didn't change it | yours |
| both changed, different places | merged (`git merge-file`) |
| both changed the same lines | conflict markers |
| IBM added / deleted it | added / deleted (kept and flagged if you customized a deleted file) |

The report goes to `.mdt/upgrade/<time>/REPORT.md`. IBM's XML tool isn't used for the
result itself, because it rewrites every attribute's order (thousands of changed lines in
a diff).

## Driving the app (device or browser)

Device (`mdt device`) and local Chrome/Edge preview (`mdt browser`) share the same CDP driver:

```powershell
# device (connected Android tablet/phone)
mdt device ui                          # visible controls as [ref] "label" #id (in: card text) + page text
mdt device tap 4                       # or tap "Razširi" | --id "cardtemplate1[9]_chevron" | --selector css
mdt device type 7 "pump" --enter       # key back | wake | enter ...    scroll down
mdt device wait "Delovni nalog"        # until text (or --selector) shows up, --gone for the reverse
mdt device state                       # current page, page stack, datasources (debug builds)
mdt device console --errors            # JS errors, including ones logged before attaching
mdt device screenshot                  # PNG (screen must be on)

# browser (no device needed; click manually and use F12 DevTools in the same Chrome window)
mdt browser start techmobile --target uat [--viewport phone|tablet] [--headless]
mdt browser start --target uat --via device   # Manage itself, through the device's network (VPN)
mdt browser ui | tap | type | wait | state | console --errors | screenshot
mdt browser network --errors           # captured Maximo/app HTTP requests and readOnly blocks
mdt browser reload                     # pick up a new build without losing your MAS login session
mdt browser stop                       # close Chrome and stop the background interceptor
```

Debugging by hand: on a device, open `chrome://inspect` in Chrome and inspect *Navigator*
(app runs in `navigator_Iframe`). In `mdt browser`, just press `F12` directly in the opened
Chrome window.

## Manage: scripts, security groups, domains

The parts are named after Maximo's tables. Each has `export`, `diff` and `import`:

| part | files | without NAMEs |
|---|---|---|
| `autoscript` | `Manage/autoscript/<NAME>.py\|js` (the source) + `<NAME>.yaml` (fields, `autoscriptvars`, `scriptlaunchpoint` with `launchpointvars`) | every script |
| `maxgroup` | `Manage/maxgroup/<GROUP>.yaml`: settings, `applicationauth` (app: [options]), `siteauth`, `locauth`, `securityrestrict`, `limittolerance`, ... | every group |
| `groupuser` | `Manage/groupuser/<GROUP>.yaml`: the group's userids | every group |
| `maxdomain` | `Manage/maxdomain/<DOMAINID>.yaml`: settings, `synonymdomain`, `alndomain`, `numericdomain`, `numrangedomain`, `maxtabledomain`, `maxdomvalcond` | the domains that have a file (`--all`: every domain) |
| `persongroup` | `Manage/persongroup/<GROUP>.yaml`: the person group's settings | every person group |
| `persongroupteam` | `Manage/persongroupteam/<GROUP>.yaml`: the group's members (`persongroupteam` rows: `resppartygroup` is the member, `respparty` the member itself or an alternate) | every person group |
| `crontaskdef` | `Manage/crontaskdef/<CRONTASK>.yaml`: the cron task's fields, `crontaskinstance` (by `instancename`) with `crontaskparam` | every cron task |
| `maxintobject` | `Manage/maxintobject/<OS>.yaml`: settings, `maxintobjdetail` (objects by `hierarchypath`) with `maxintobjcols` and `maxintobjalias`, `maxintobjapp` | every object structure |
| `oslcquery` | `Manage/oslcquery/<OS>.yaml`: the object structure's query definitions (`oslcquery` rows by `clausename`), the saved-query names of REST and Mobile datasources | every object structure that has one |
| `query` | `Manage/query/<APP>.yaml`: the application's saved queries (`query` rows by `clausename` and `owner`, public and private) | every application that has one |

```sh
mdt manage export autoscript --target uat             # every script
mdt manage export maxdomain WOSTATUS 'MXEL*' --target uat   # NAMEs and patterns
mdt manage diff maxgroup --target uat                 # Maximo vs the files, and what changed in Maximo since the export
mdt manage import maxgroup MXEL_MOBILE --target uat --dry-run   # the exact requests an import would send
mdt manage import maxgroup MXEL_MOBILE --target uat   # send them, then re-export
```

- Keys and field names are Maximo's. A comment after a value is Maximo's description of
  it, in the API key user's language. Hand-edit a file and import it.
- Import makes Maximo match the file. It adds and changes what differs, and removes rows
  that exist only in Maximo: rights, members, domain values, script variables and launch
  points, query definitions, saved queries. `--no-prune` keeps those rows and lists them.
  Records (scripts, groups, domains, object structures) are never deleted. Import asks
  before sending (`--yes` for non-interactive callers).
  A target with `"readOnly": true` refuses imports.
- Export also writes a drift baseline to `.mdt/manage/<target>/` (local only). `diff`
  reports records changed in Maximo after the last export, and `import` stops for them
  and shows both sides; `--force` overrides.
- `maxgroup` import sends the group's fields and its rights (MXAPIGROUP). It compares
  conditional rights, sites, storerooms, data restrictions and limits too, but MXAPIGROUP
  can't write them, so it reports them for Security Groups.
- `groupuser` import needs the API key's user to have Authorize Group Reassignment
  (GRPREASSIGNAUTH) for each group it changes. The dry run lists the groups it may not change.
- `autoscript` was called `scripts`. Its first run moves `Manage/scripts/` and
  `Manage/launchpoints/` to `Manage/autoscript/` with `git mv`.
- `persongroupteam` import reports the persons that don't exist on the target and leaves
  them out. Import the group itself (`persongroup`) first.
- `crontaskdef` import adds, changes and removes instances and sets parameter values.
  Maximo creates an instance's parameter rows itself, so the values go in a second request,
  together with a reload request. The values of password-like parameters (`Credential`,
  `Password`, ...) are neither exported nor sent. `active`, `schedule` and `runasuserid` are
  in the file like every other field: check them before importing a file that came from
  another environment.
- `oslcquery` and `query` files hold rows that are Maximo records of their own. Import sends
  a request per row: POST for a new row, PATCH with the changed fields, DELETE for a row that
  is only in Maximo (`--no-prune` keeps it). A query definition of type `appclause` takes its
  condition from a saved query in `query/<APP>.yaml`. Private saved queries
  (`ispublic: false`) change whenever their owner saves a search: such a file then stops as
  changed in Maximo, and the rows that are only in Maximo stay until the next export.
  Maximo lets only a saved query's owner delete it (BMXAA3897E): import deletes the queries
  of the API key's user and reports the others.
- `maxintobject` import sends the changed settings and the added, changed and removed rows
  (objects, their attribute rows and aliases, applications) in one request. An object
  structure itself is never deleted.
- REST writes to these three tables need INSERT, SAVE and DELETE on the object structures
  MXINTOBJECT, MXAPIOSLCQUERY and MXAPIQUERY (Security Groups) for the API key's user; with
  only READ, Maximo answers BMXAA0031E (read only) or BMXAA0024E (ADD not allowed).

## Maximo data over REST

`mdt rest` calls Maximo's REST API with the API key of a target (`targets/<name>.json`):
records the device user can't see, test data, status changes. Quoting below is Git Bash;
from PowerShell, put JSON into a file and pass `--data @file.json`.

```sh
mdt rest GET whoami --target uat
mdt rest GET "os/mxapiwodetail?oslc.where=wonum=\"1001\"&oslc.select=wonum,status"
mdt rest POST os/mxapiwodetail --data @wo.json --properties wonum,href
mdt rest PATCH os/mxapiwodetail/_V09SSy8xMDAx --data '{"description":"test"}'
mdt rest PATCH os/mxapiwodetail/_V09SSy8xMDAx --action wsmethod:changeStatus --data '{"status":"APPR"}'
mdt rest DELETE os/mxapiwodetail/_V09SSy8xMDAx
```

- The path is relative to `/<context>/api/`; a leading `/maximo/api/`, `oslc/` or a full
  `href` from a response works too. `lean=1` is added. PATCH and DELETE go out as POST with
  `x-method-override`. The response is printed as JSON; `HTTP <status>` goes to stderr, and
  the exit code is non-zero from 400 on. `--dry-run` shows the request (secrets masked).
- `--via local` (default) sends it from the PC with curl. `--via device` sends the same
  curl through the connected device, for when only the device reaches the server (VPN):
  a TCP relay on the device (`toybox nc`) plus `adb forward`, only for that request. TLS
  stays end to end and the request runs as the key's owner, as from the PC; no app has to
  run. `"restVia": "device"` makes it the default. A server with an internal CA needs
  `"cacert"` (or `"insecure": true`) in the target, see `targets/README.md`.
- `--target` can be left out when there is only one target. `"readOnly": true` in a target
  allows GET only.

## Agent permissions

`AGENTS.md` holds the default policy; `mdt policy set key=value` (in your own terminal)
writes your per-clone choice to `AGENTS.local.md`. Communicators move data to and from an
environment; configuration parts are folders in git.

| key | levels | covers |
|---|---|---|
| `device` | off / read-only / **ask** / auto | push, deploy, restore, reload, restart on the device |
| `device-ui` | off / read-only / **ask** / auto | tap, type, key, eval on the device |
| `device-data` | **ask** / auto | saving, submitting, syncing records while testing on the device |
| `browser` | off / read-only / **ask** / auto | start, deploy, reload, stop local Chrome/Edge preview |
| `browser-ui` | off / read-only / **ask** / auto | tap, type, key, eval in the browser preview |
| `browser-data` | **ask** / auto | saving, submitting records while testing in the browser |
| `rest` | off / **read-only** / ask / auto | Maximo REST: GET = read; POST, PATCH, DELETE, `--action` = write |
| `mobile-framework` | read-only / **ask** / auto | edits in `Mobile/Framework/CUSTOMIZED` (was `framework`) |
| `mobile-apps` | read-only / ask / **auto** | edits in `Mobile/Apps/CUSTOMIZED` (was `apps`) |
| `mobile-publish` | never / **ask** | `mdt mobile upload`/`publish`, image pushes (was `uploads`) |
| `manage` | read-only / ask / **auto** | edits under `Manage/`, `mdt manage export` |
| `manage-import` | never / **ask** / auto | writing any Manage part to a server |
| `manage-import-<part>` | never / ask / auto, unset | overrides `manage-import` for one part (`manage-import-autoscript`, `-maxgroup`, `-groupuser`, `-maxdomain`, `-persongroup`, `-persongroupteam`, `-crontaskdef`, `-maxintobject`, `-oslcquery`, `-query`; `manage-import-scripts` is read as `manage-import-autoscript`) |

Writing to a server needs both keys: `mdt manage import` follows `manage-import[-<part>]`
**and** `rest` (`ask` or `auto`), and the stricter one decides. Exporting and diffing need
`rest` other than `off`. Dry runs are free. The old key names (`framework`, `apps`,
`uploads`) still work; `mdt policy` says to rename them.

OOTB edits and policy changes always need your approval. In Claude Code a PreToolUse
hook enforces this (`mdt/agent/policy-hook.mjs`; `.claude/settings.json` registers it).
mdt also refuses blocked actions when run non-interactively.

## Shipping to production

`mdt mobile package techmobile` writes `dist/techmobile/<version>-<time>/`:

| file | what | how it gets to Maximo |
|---|---|---|
| `techmobile__ver-<v>.zip` | the app binary devices download, framework compiled in | `mdt mobile upload techmobile --target uat` (or any REST client: `--dry-run` prints the request) |
| `TECHMOBILE.zip` | sources in the MAS Configuration app's upload layout (`TECHMOBILE/...`; the name must be the upper-case app id) | Configuration app, Upload. The pod rebuilds it with **its** framework |
| `app-source.zip` | raw source archive (also inside the binary) | archive |
| `release.json` | versions, image, commit, sha256 | |

Test the exact release first: `mdt device push techmobile --release` (or
`mdt browser start techmobile --release --target uat`). Uploads go to the Maximo
**server** (`targets/<name>.json`, see `targets/example.json`); devices pick the
new version up on their next update check.

Framework changes inside MAS itself (when people also publish from the Configuration app):
`mdt mobile image build --save` bakes Mobile/Framework/CUSTOMIZED into a copy of the IBM image (verified
by sha256, saved as a docker-archive tar). Running it on the cluster needs an image
override that MAS's operator accepts. IBM support won't cover a modified framework.

## More

- `docs/internals.md`: how the image, the build, the device, the upload and the Manage
  export/import work.
- `CLAUDE.md`, `.claude/skills/`: `mdt-setup`, `mdt-upgrade`, `mdt-framework`,
  `mdt-device`, `mdt-test`, `mdt-release`.
- `mdt help`: every command.
