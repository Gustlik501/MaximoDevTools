# How it works: image, build, device, upload, Manage

Findings from taking apart `mas/graphite-configuration` 2.5.15-29871 and a
debuggable Maximo Mobile 1.0.14 on Android 16, and from Maximo Manage 9.x
(MXAPIAUTOSCRIPT). Versions move with every MAS update; the structure has been stable.

## mdt itself

```
mdt/mdt.mjs            entry: namespaces (mobile, device, browser, manage, rest), general commands, help
mdt/lib/util.mjs       paths (P), logging, processes, mdt.json, app discovery
mdt/lib/policy.mjs     agent policy: keys, AGENTS.md / AGENTS.local.md, command and path classes
mdt/lib/container.mjs  Podman/Docker
mdt/lib/comm/          communicators, they move data and know nothing about its content:
                       adb.mjs, device.mjs (push, reload, backup), browser.mjs + browser-daemon.mjs
                       (Chrome/Edge preview + CDP Fetch bundle override), device-proxy.mjs (the
                       browser's network via the device), drive.mjs (shared CDP: ui, tap, ...),
                       rest.mjs (Maximo REST, local or via the device), target.mjs, upload.mjs
mdt/lib/config/        configuration parts, folders in git: mobile.mjs (OOTB imports, diff,
                       upgrade, image), manage-autoscript.mjs, manage-common.mjs (the record
                       engine), manage-maxgroup.mjs, manage-groupuser.mjs, manage-maxdomain.mjs,
                       manage-persongroup.mjs, manage-persongroupteam.mjs, manage-crontaskdef.mjs,
                       manage-maxintobject.mjs, manage-oslcquery.mjs, manage-query.mjs, yaml.mjs
mdt/agent/             policy-hook.mjs (Claude Code PreToolUse hook), claude-settings.json
mdt/container/         scripts that run inside the graphite-configuration container
```

- Commands are `mdt <namespace> <command>`. The old top-level forms (`mdt push`, ...) and
  moved forms (`mdt mobile push`, ...) fail with `moved: use mdt device push` and are not
  classified by the policy.
- The policy keys follow the same split. Communicators: `device`, `device-ui`,
  `device-data`, `browser`, `browser-ui`, `browser-data`, `rest`. Parts: `mobile-framework`,
  `mobile-apps`, `mobile-publish`, `manage`, `manage-import` and `manage-import-<part>` (one line in `MANAGE_PARTS`,
  `lib/policy.mjs`, per part). A write to a server is decided by both the part and the
  communicator, the stricter wins. The old names `framework`, `apps`, `uploads` are read
  as aliases.
- `classifyMdt` maps a command line to a class (`device-write`, `rest-read`,
  `manage-import:<part>`, ...), `decide` maps a class to allow/ask/deny with the policy,
  `classifyPathAll` does the same for paths (`Mobile/Framework/OOTB` = ootb-write,
  `Mobile/Framework/CUSTOMIZED` = mobile-framework, `Mobile/Apps/CUSTOMIZED` = mobile-apps,
  `Manage/` = manage). The hook and mdt's own non-interactive check use the same functions.

## The graphite-configuration image

`docker save` tar, UBI8, Node 20, runs as user `wiotp`, port 9443. It's the backend
of the MAS **Configuration** app (app configuration / mobile deploy):

| path | what |
|---|---|
| `/graphite/packages/config-server/src` | Express server (minified). `BaseService.js`, `MASService.js` hold the build/publish logic |
| `/graphite/packages/config-server/client/build` | the Configuration app UI |
| `/graphite/scripts/graphite-tools.js` | CLI the server shells out to: `download`, `build`, `build:production`, `package`, `upload`, `diff`, `apply` |
| `/graphite/node_modules` | the whole toolchain (1.6 GB layer) |
| `/graphite/.workspace/<user>/<app>` | where the server keeps downloaded app sources |
| `/usr/local/bin/graphite-configuration-start.sh` | entrypoint (supervisor); copies config into writable overlays on read-only filesystems, injects `window.IBM_MAS_CONFIG` |

Framework and tools in `/graphite/node_modules/@maximo/` (2.5.15):
`maximo-js-api` 3.2.825, `react-components` 3.2.825, `maximo-library` 3.2.825,
`map-component` 3.2.48, `app-processor` 3.2.825, `maxdev-cli` 4.1.10,
`graphite-cli` 4.0.19 (Vite 8 + rolldown).

### How the config tool builds an app

```
cd /graphite/.workspace/<user>/<app>
yarn labels                                   # maxdev-cli localize -> src/i18n/labels.json
node graphite-tools.js build:production       # env CI=true GRAPHITE_RELEASE=true PUBLIC_URL=./
   maxdev-cli build --in ./src/app.xml --out ./build/app/src/ --update-ids --copy   # app.xml -> React
   cd build/app && graphite-cli build                                              # Vite -> build/app/build
node graphite-tools.js upload ...             # maxdev-cli upload-app (re-runs package-app -v <app.xml version>)
```

- No `yarn install`: apps resolve everything from the image's `/graphite/node_modules`.
  Versions pinned in an app's `package.json` are ignored.
- `CI`/`GRAPHITE_RELEASE` = minified, no source maps, and no `__graphite_preview` block
  in index.html. Without them: `GRAPHITE_SOURCEMAP=true GRAPHITE_MINIFY=false` give a
  debuggable bundle.
- `VITE_*`, `REACT_APP_*`, `GRAPHITE_APP_*` env vars are baked into
  `assets/process-polyfill-*.js` as `process.env`. The MAS pod sets
  `VITE_ROUTING_MODE`, `VITE_MAS_DOMAIN`, `VITE_ROOT_PATH`; the image sets
  `REACT_APP_CONFIG_VERSION/RELEASE`. `maximo-js-api` reads `VITE_ROOT_PATH` and
  `window.IBM_MAS_CONFIG`.
- `graphite-cli` loads `<project>/graphite.dev.config.mjs` (if present) and calls its
  `defineConfig(viteCfg)`: a supported hook to change the Vite config.
- `package-app` zips `build/app/build` + `app-source.zip` (the project minus
  build/, node_modules/, .git, *.md, tests, credentials; see `.graphiteignore`) into
  `<app>__ver-<version>.zip`, and writes `ibm-config/src/app-build-manifest.json`.

### Framework sources

Every `build/ejs/**/*.js` of `maximo-js-api`, `react-components` and `map-component`
ships a `.js.map` with **one source and its full `sourcesContent`** (IBM's original
file, LF, modern JS + JSX in `.js`, class fields, no TypeScript, no decorators).
IBM compiled them with Babel: preset-env (ES5 classes, inlined helpers) +
preset-react automatic runtime (`react/jsx-runtime`), ES modules, inline maps. Babel
only added helper imports; it didn't rewrite imports. Non-JS assets (`.json`,
`.png`, `.css`) sit next to the JS in `build/ejs`.

`maximo-js-api` has an `exports` map (`.` plus `./build/LookupManager`,
`./build/Constants`, `./build/util/Factory`, `./build/test/MockWindow`, `./build/*.json`).
Generated app code deep-imports `@maximo/react-components/build/ejs/...`. This is
why mdt **overlays compiled files in place** instead of aliasing packages: every
importer keeps resolving the same paths, so there's one framework instance.

The image also has `@babel/core`, `@babel/preset-env`, `@babel/preset-react`, which
`compile-framework.cjs` uses (target Chromium 90: native classes/async, which
interoperate with IBM's ES5 classes).

## Maximo Mobile on the device

- Package `com.ibm.iot.maximo.mobile` (MAS) or `com.ibm.iot.maximo.mobileeam` (EAM).
  Cordova shell, WebView (Chromium), pages served from
  `https://com.ibm.iot.maximo.mobile/__cdvfile_files__/www/apps/<app>/index.html`.
- App bundles: `/data/data/<pkg>/files/www/apps/<app>/` = the unzipped
  `<app>__ver-x.zip` (index.html, assets/, js/, data/, i18n/, build.json,
  manifest.json, app-source.zip) **plus** the shell's `cordova.js`,
  `cordova_plugins.js`, `plugins/` (not in the zip).
- New versions are unzipped **over** the old folder (old hashed assets stay). The
  shell only downloads when the server version changes, so locally pushed files
  survive until the next server deploy.
- `navigator` is the shell app; it shows the other apps in
  `<iframe id="navigator_Iframe">`. Each app bundles its **own copy of the
  framework**. Apps on one device can come from different toolchains
  (`build.json` → `appProcessorVersion`).
- Offline data: `databases/<hash>.db` (large, encrypted JSONStore); left alone.
- A **debuggable** APK (`dumpsys package` → `pkgFlags=[ DEBUGGABLE ...]`) allows
  `run-as <pkg>` (read/write the sandbox) and exposes `webview_devtools_remote_<pid>`
  (`chrome://inspect`, or CDP via `adb forward`). Play Store builds allow neither.
- `adb exec-out run-as <pkg> cat|tar ...` is binary-safe for pulls; `adb exec-in
  run-as <pkg> sh -c 'cat > cache/x'` streams files in. Device has toybox `unzip`,
  `tar`, `sha256sum`.
- Navigator also ships `js/preview-client.js`: `preview.preview(url, appId, {full})`
  fetches a zip from `<url>/preview?clientId&appId&mode=full|minimal` (ContentSync
  merge into `www/apps/<appId>`) and reloads. maxdev-cli's server side
  (`preview-middleware.js`) still expects the old CRA layout and isn't wired into
  graphite-cli 4. mdt uses run-as instead.

## Driving the app (`mdt device` & `mdt browser`)

- Both `mdt device` and `mdt browser` share the same CDP driver (`mdt/lib/comm/drive.mjs`)
  through pluggable connectors (`deviceConnector` via `adb forward` on `webview_devtools_remote_<pid>`,
  `browserConnector` directly on Chrome/Edge's `--remote-debugging-port`).
- On the device, everything runs against the Navigator page target and reaches the app
  document through `#navigator_Iframe`'s `contentDocument` (same origin). In the browser,
  there is no iframe and `__ctx` targets the top-level `window` directly.
- Clicks are CDP `Input.dispatchMouseEvent` at the element's centre (iframe offset added on
  device), text goes in via `Input.insertText`, Android back/wake via `adb shell input keyevent`
  (browser `back` uses `history.back()`).
- Graphite renders app.xml ids as DOM ids (`cardtemplate1[9]_chevron`,
  `<ds>_searchbuttongroup_...`): stable targets. Button text often sits in a
  non-standard `label=""` attribute; icons are `<svg aria-label>` or class
  `Carbon:<name>`. WO cards are `role=tabpanel` elements whose id is the WO id.
- The app instance isn't global (`appContext.currentApp` is never set in 3.2.825).
  `AppSwitcher.get().currentApp` holds it; debug builds append
  `mdt/container/test-hook.js` to the compiled `app/AppSwitcher.js` in the build
  container, which exposes it as `window.__mdt.app` (`currentPage`, `findDatasource()`,
  `datasource.state.{itemCount,totalCount,loading,error}`).
- `Runtime.enable` replays earlier console messages, so `console` also shows errors from
  app start.
- On the device, `screencap` is black while the screen is off (`dumpsys power` → `mWakefulness`),
  and `Page.captureScreenshot` hangs then. DOM, state and console work regardless.

## Local browser preview (`mdt browser`)

- `mdt browser start <app> --target <name>` spawns a detached background daemon
  (`mdt/lib/comm/browser-daemon.mjs`) that starts Chrome or Edge with
  `--remote-debugging-port` and an isolated persistent profile (`.mdt/browser/profiles/<target>[-<profile>]`)
  and writes session metadata to `.mdt/browser/session.json`.
- Rather than running a localhost reverse proxy (which breaks MAS OIDC/SAML `redirect_uri`
  validation and domain-scoped SSO cookies), Chrome navigates directly to the **real Manage
  Graphite URL**: `<origin>/<context>/oslc/graphite/<app>/index.html` (overridable via
  `graphitePath` in `targets/<name>.json` or `--path`).
- The daemon attaches CDP `Fetch.enable` + `Network.setBypassServiceWorker({bypass: true})` +
  `Network.setCacheDisabled({cacheDisabled: true})`:
  - **App entry Document (`Response` stage)**: lets `3xx` redirects (MAS `auth.<mas-domain>`,
    SAML IdP), `401` challenges, and HTML login/SAML auto-POST pages pass through untouched so
    MAS LDAP/SAML/MFA login works natively. Once authenticated (including `404` for apps not yet
    uploaded to Manage), the daemon fulfills the response with local `out/<app>/www/index.html`.
  - **App subresources (`Request` stage)**: serves files under `/<context>/oslc/graphite/<app>/`
    straight from `out/<app>/www/` with `Cache-Control: no-store`; missing files fall through to
    Manage.
  - **`readOnly: true` targets**: blocks non-GET requests (and `?action=wsmethod:`) under
    `/<context>/(oslc|api)/` with HTTP 403 while still allowing auth endpoints.
- Chromium allows multiple simultaneous CDP clients on one page, so you can click manually and
  use `F12` DevTools in the opened browser window while `mdt browser ui|tap|state|console|network`
  drives and inspects the same tab.
- TLS: uses the OS trust store by default; `target.cacert` passes its PEM SPKI hashes via
  `--ignore-certificate-errors-spki-list`; `target.insecure` passes `--ignore-certificate-errors`.
- Without an app, the session opens Manage itself (`/<context>/`, or `--path`): no `Fetch`
  patterns, nothing served locally. Refused on `readOnly` targets (Manage's pages save through
  `/<context>/ui/`, which the block above doesn't cover).
- `loginUrl` in the target replaces MAS's default identity provider: when the top page leaves the
  Manage origin for a login, the daemon navigates to `loginUrl`, once per login (reaching Manage
  arms it again). A login page opened directly ends on the MAS home page (`home.<mas domain>`);
  from there the daemon goes on to the page the session started with.
- `via device` (`--via device`, or the target's `restVia`): `mdt/lib/comm/device-proxy.mjs`, an
  HTTP proxy in the daemon (127.0.0.1, random port), passed to Chrome as `--proxy-server`. Chrome
  then resolves no names itself and has no fallback to the PC's network.
  - One relay on the device for every host: `toybox nc -L -s 127.0.0.1 -p <dp> sh -c 'read -r t h p;
    ...; echo ok; ...; exec toybox nc "$h" "$p"'` plus one `adb forward`. The proxy opens a
    connection per `CONNECT`, sends `<token> <host> <port>`, waits for `ok`, then copies bytes.
    `mdt rest`'s relay (below) has one fixed destination; a MAS login already needs two hosts.
  - The relay says `ok` before it connects, so a name that doesn't resolve or a refused connection
    shows in Chrome as a closed connection. `mdt browser status` counts these and
    `.mdt/browser/daemon.log` has `nc`'s message.
  - A lost relay (device replugged) is replaced on the next request. It ends with the session, or
    by `timeout` after 12 h if the daemon was killed. The random token keeps other apps on the
    device from using it. The proxy port on the PC has no login: while the session runs, programs
    on this PC could use it too.
  - USB tethering is no substitute: Android doesn't route tethered clients into the device's VPN.
- Limitations vs a real device: no Cordova plugins (camera/barcode/GPS) and no encrypted offline
  JSONStore SQLite DB (`maximo-js-api` runs in online browser mode, like Manage Role-Based Apps).

## mdt rest

- `via local`: curl with URL and headers in a temporary config file (`-K`, deleted
  afterwards), the key in the `apikey` header. PATCH/DELETE are POST with
  `x-method-override` (+ `patchtype: MERGE` for PATCH).
- `via device`: the same curl, with the device as a network path only. Per request:
  1. pick a device port nothing listens on (`/proc/net/tcp`, `/proc/net/tcp6`);
  2. `adb shell "timeout 150 toybox nc -L -s 127.0.0.1 -p <dp> toybox nc <domain> <port>"`
     as a child process: `-L` forks one `nc <domain> <port>` per incoming connection,
     bound to the device's loopback only; mdt waits until the port shows up as listening.
     `timeout` ends the relay even when mdt is killed without cleaning up (on Windows a
     killed node leaves its adb child running);
  3. `adb forward tcp:0 tcp:<dp>` (adb picks the local port);
  4. curl with `--connect-to <domain>:<port>:127.0.0.1:<local port>`: the URL, SNI,
     certificate name and Host header stay the server's, so TLS is end to end;
  5. `adb forward --remove`, kill the adb shell (adbd ends the relay with it), then
     `pkill -f` on the relay's command line in case it survived. Also on Ctrl+C.
  `<port>` is the target's `port`, else 443/80. No app or session is involved: Maximo
  sees the API key only (`whoami` = the key owner; without a key 403 BMXAA7901E).
  Needs `toybox nc` (Android 14/15: toybox 0.8.12) and a device on the server's
  network. Policy: `rest` by method, plus `device` not `off` (mdt checks it).
- The first `via device` (2026-11-17) ran the request in the Navigator WebView over CDP.
  `window.defaultFetch` (native, no CORS) always sends the WebView's session cookies,
  and Maximo answered the `apikey` header as the logged-in device user, so writes were
  refused. Replaced by the tunnel the same day.
- TLS: `cacert` -> `--cacert <file>`, else `insecure` -> `-k`. Windows `curl.exe` 8.x
  (Schannel) verifies against a `--cacert` PEM, revocation included (tested with
  curl 8.21 on Bela: an internal CA, the server sends leaf + intermediate, the PEM holds
  the root, its CRL is public). Without either: `SEC_E_UNTRUSTED_ROOT` (curl exit 60),
  and mdt says to set `cacert` or `insecure`.

## Upload endpoints (maxdev-cli upload-app)

- API key / user+password (Manage >= 7.6.1.3): `PUT
  <proto>://<host>:<port>/<context>/{api|oslc}/os/OSLCMAFAPPDATA?appid=<app>&action=wsmethod:uploadFile&version=<v>`
  (`&apikey=` or header `maxauth: base64(user:pass)`), body = zip.
- MAS access token: `POST <proto>://<host>[:port]/graphite/configtool/packages/<app>/binary?workspaceId=..&appid=<mas-id>&appDesc=<title>&version=<v>`,
  header `x-access-token`. `<mas-id>` is the `mas-id` attribute of app.xml (`manage`).
- `<v>` is the raw app.xml version (`9.2.71.0`), which also names the zip.
- `upload-app --skip-zip` doesn't work: its argument check only looks at the first
  CLI argument, so it always re-packages. `mdt mobile upload` sends the packaged zip itself.
- The Configuration app's own upload accepts single source files or `<APP>.zip`
  containing `<APP>/...` (the project; the name must equal the pod's app name, the
  upper-case app id as in its downloads: `TECHMOBILE.zip`). It unzips into
  `<workspace>/<user>/temp-upload/`. If a previous upload left that folder undeletable
  (restrictive folder permissions in the zip), every later zip upload fails with "Could not
  remove temp-upload directory after multiple attempts". Renaming the folder from the pod
  terminal clears it. mdt builds this zip with normal permissions and no owner ids (`zip -X`). It replaces files in its workspace copy; the
  pod then builds with **its** framework.

## Upgrades: OOTB / CUSTOMIZED merge

- `mdt mobile upgrade` merges per file with base = `git show <base>:<OOTB path>` (default HEAD),
  theirs = OOTB in the working tree, ours = CUSTOMIZED, using
  `git merge-file -p --diff3`. Text is compared and merged with CRLF normalized to LF.
  An OOTB tree with no files at the base counts as a first import, not an upgrade.
- IBM's XML merge engine is in the image:
  `/graphite/graphite-app-diff-tools/bin/graphite-app-diff-tools diff -b<orig> -m<modified> -t<delta>`
  and `apply -t<delta> -i<new base> -o<out> -f` (Java; `graphite-tools.js diff|apply`
  wraps it; `*.delta.xml` in Configuration-app sources come from it). It works per Graphite
  element/attribute. Round trip on TECHMOBILE's app.xml (IBM base -> customized ->
  re-applied) is semantically identical (4614 elements), but it drops XML comments
  here and there and **rewrites attribute order and formatting** (about 4,000 of 6,555
  lines differ textually). So mdt uses it only as a second opinion for conflicting XML.
  In a test, it correctly combined an IBM attribute and a customer attribute added to
  the same element, where the text merge conflicted.
- Guards: `mdt mobile build` refuses while OOTB differs from HEAD without a recorded merge
  (`.mdt/upgrade/state.json` holds a hash of the merged OOTB), and while
  `<<<<<<<`/`>>>>>>>` markers exist in CUSTOMIZED.
- maxdev-cli loads `@maximo/maximo-js-api` in Node (`build/commonjs`) while generating the
  app, and mdt compiles customized framework files into that build too. Module-level
  `window` access throws there, and the failure surfaces as
  `No Transformer for maximo-datasource` (the transformer's import chain fails).

## Manage: autoscript (MXAPIAUTOSCRIPT)

- Export: `GET os/mxapiautoscript?oslc.select=*&oslc.pageSize=500&oslc.orderBy=+autoscript`
  (pages followed through `responseInfo.nextPage`; with NAMEs `oslc.where=autoscript in [...]`).
  `oslc.select=*` returns everything in one go: the script, `autoscriptvars` and
  `scriptlaunchpoint` with their `launchpointvars`. 218 scripts are about 1.7 MB.
- Files: `Manage/autoscript/<NAME>.<ext>` (`python`/`jython` = py, `javascript`/`nashorn` = js,
  else txt) is `source` with CRLF turned into LF and a final newline; Maximo keeps CRLF in
  about a third of the sources, so this normalization is applied on both sides of every
  comparison. `Manage/autoscript/<NAME>.yaml` holds every other non-empty field in a fixed
  key order, `autoscriptvars` and `scriptlaunchpoint` (with `launchpointvars`) sorted by
  name, `*_description` as a comment after its value. Left out: `href`, `localref`,
  `_rowstamp`, `*_collectionref`, numeric `*id`, `statusdate`, `binaryscriptsource`.
- The part was called `scripts` until 2026-11, with `Manage/scripts/` + `Manage/launchpoints/`
  and the YAML keys `variables`/`launchpoints`. Every `autoscript` command first runs
  `migrate()`: it converts all old YAML files (keys and header; nothing moves if one of them
  fails), moves the files with `git mv -k` (a plain rename for untracked ones), removes the
  emptied folders, and moves the drift baselines of all targets (`scripts.json` to
  `autoscript.json`, `base/scripts` + `base/launchpoints` to `base/autoscript`). It lists
  lines in `Manage/README.md` and `Manage/CHANGES.md` that still name the old folders.
  `mdt manage ... scripts` fails with "renamed"; the policy key `manage-import-scripts` is
  read as `manage-import-autoscript`.
- YAML: `lib/config/yaml.mjs` writes and reads the subset used (mappings, lists, scalars,
  quoted strings, `|` block literals for multi-line conditions). Strings that look like
  numbers, booleans, null or dates are quoted (`version: '1.0'`, `eventtype: '4'`), so the
  types survive. Hand-written variants (lists at the key's indent, comments) parse too;
  flow collections, anchors and folded `>` scalars are refused.
- Drift baseline: `.mdt/manage/<target>/autoscript.json` holds per script the `_rowstamp` and
  `changedate` of the script, the rowstamps of its launch points and of its variables
  (`<launch point>/<var>` for launch point variables), and sha256 of the exported files;
  `base/autoscript/` keeps the exported files. A script whose stamps differ was changed in Maximo
  after the export.
- Import compares the parsed local YAML with the server record rendered the same way and
  sends only the differences: `PATCH os/mxapiautoscript/<id>` (`x-method-override: PATCH`,
  `patchtype: MERGE`) with the changed fields, `autoscriptvars` matched by `varname`,
  `scriptlaunchpoint` by `launchpointname` with their `launchpointvars` by `varname` (the
  object structure's keys are `autoscript`+`varname`, `autoscript`+`launchpointname` and
  `autoscript`+`launchpointname`+`varname`). A field removed from the YAML is sent as an
  empty string when it is a string, otherwise left alone. New scripts are one
  `POST os/mxapiautoscript`. Fields Maximo sets (`createdby`, `createddate`, `changeby`,
  `changedate`, `userdefined`, owner/creator e-mail and phone) are shown, never sent.
- Hrefs can come back with another host name than the target's (a `-ui` route, for
  example): mdt sends their path, not the URL.
- ACTION launch points: `actionname` is a non-persistent field of `SCRIPTLAUNCHPOINT` in
  MXAPIAUTOSCRIPT ("the action is named after the launch point unless you name an existing
  one; it is created with the launch point"). Maximo reads it only when it creates a launch
  point and never returns it, so exported YAML has no action name. For a new ACTION launch
  point, `actionname: <ACTION>` in the YAML reuses an existing action; without it Maximo
  creates one named after the launch point. On existing launch points `actionname` is
  ignored. `add`, `update`, `delete`, `eventtype`, `evcontext`, `attributeevent` are also
  non-persistent (the UI's helper fields); `objectevent` is what is stored.
- Import makes the script match its files: variables, launch points and launch point
  variables that exist only in Maximo go as `{varname|launchpointname, "_action": "Delete"}`
  in the same PATCH. `--no-prune` keeps them and lists them. Scripts themselves are never
  deleted. `--dry-run` prints the request body.

## Manage: the record engine, maxgroup, groupuser, maxdomain, persongroup, persongroupteam, crontaskdef, maxintobject, oslcquery, query

- `lib/config/manage-common.mjs`, `recordPart(spec)`: export, diff and import for parts that
  keep one YAML file per record. A part gives its object structure, key field, a cheap id
  list, how to fetch records (chunks of 40 ids, `oslc.where=<key> in [...]`), how a record
  becomes the YAML document, and the requests an import sends. NAMEs match
  case-insensitively and may be `*`/`?` patterns. Group names keep their case
  (`mxeladmin`).
- Drift baseline: content based. `.mdt/manage/<target>/<part>.json` holds sha256 of each
  exported file, `base/<part>/` the files. A record whose rendering differs from that was
  changed in Maximo after the export.
- Child rows are matched by their keys (table below). New rows go with all their fields,
  changed rows with their keys and the changed fields, rows only in Maximo as
  `{<keys>, "_action": "Delete"}` (unless `--no-prune`). A field removed from the file is sent
  as an empty string when it was a string. Records are never deleted.
- `--dry-run` prints every request (`would send: PATCH <path> <json>`). After sending, the
  part re-exports what it sent, so the files show what Maximo made of it.

| rows | key |
|---|---|
| synonymdomain | maxvalue, value, orgid, siteid |
| alndomain, numericdomain | value, orgid, siteid |
| numrangedomain | rangesegment, orgid, siteid |
| maxtabledomain | orgid, siteid |
| crossoverdomain (in maxtabledomain) | sourcefield, destfield |
| maxdomvalcond | valueid, objectname, conditionnum (objectname may be empty) |
| applicationauth | app, optionname |
| groupuser | userid |
| persongroupteam | resppartygroup, respparty, usefororg, useforsite |
| crontaskinstance | instancename |
| crontaskparam (in crontaskinstance) | parameter (values only: rows are never added or deleted) |

### maxgroup (MXAPIGROUP)

- `oslc.select=*` on MXAPIGROUP returns every application with every option and an
  `authorized` flag: 497 apps and 8,545 options per group on Bela, 5 to 9 MB. A right with a
  condition shows up there as a plain `authorized: true`, and a right on an option that
  SIGOPTION no longer lists doesn't show up at all (7 of them in MXELEAMDN). Export reads the
  granted rows instead, through the MAXGROUP relationships in the same endpoint:
  `rel.applicationauth{app,optionname,conditionnum}`, `rel.siteauth{*}`, `rel.locauth{*}`,
  `rel.glauth{*}`, `rel.laborauth{*}`, `rel.repfacauth{*}`, `rel.collectionauth{*}`,
  `rel.securityrestrict{*}`, `rel.limittolerance{*}`. Bela's 80 groups take about 6 s and 3.3 MB.
- `applicationauth` is grouped by app (`WOTRACK: [READ, SAVE]`), an option with a condition
  is `{optionname, conditionnum}`. As rows, Bela's 34,493 rights would take three lines each.
- Group fields: the MAXGROUP settings without ids, create/change stamps (the MAS user sync
  changes them) and SCIM/MAS ids (`sctemplateid`, `groupprofileid`, `groupexternalid`,
  `masissuer`). Not kept: GROUPUSER (part groupuser), GRPREASSIGNAUTH, CTRLGROUP,
  DASHBOARDAUTH.
- Import: one `PATCH os/mxapigroup/<id>` with the changed fields and
  `maxapps: [{app, sigoption: [{app, optionname, authorized: true|false}]}]`. A new group is a
  POST of its fields, then that PATCH on the returned location. MXAPIGROUP holds MAXGROUP,
  MAXAPPS/SIGOPTION, GROUPUSER, MAXUSER and DASHBOARDAUTH only, so conditional rights and the
  other tables are compared and reported, not sent. OOTB object structures that hold them:
  MASAPIGROUP (SITEAUTH, SECURITYRESTRICT), MXAPIDATARESTRICTION (SECURITYRESTRICT),
  MXAPICOLLECTAUTH (COLLECTIONAUTH). None holds LOCAUTH or LIMITTOLERANCE. DMMAXGROUP
  (Migration Manager) has most of them, but REST refuses it (BMXAA1283E, usewith MIGRATIONMGR).
- Maximo checks an option's prerequisite (SIGOPTION `prerequisite`: INSERT and DELETE need SAVE,
  report options need CREATEREPT, "READ, SAVE", chains) option by option, in the order sent:
  DELETE before SAVE fails with BMXAA3853E (Bela, 2026-12-03). Import reads the prerequisites once
  (`prepare`: `maxapps{app,sigoption{optionname,prerequisite}}` of one group, 3.5 MB) and sends
  per app the grants after their prerequisites and the revokes before them.
- A user's new rights count only after Maximo reloads the user's cached profile; until then REST
  answers as before. `GET permission/allowedappoptions?app=<APP>` shows the options in use.

### groupuser (GROUPUSER through MXAPIGROUP)

- One file per group: `groupname` and `groupuser`, a sorted list of userids. Export reads
  `rel.groupuser{userid}`.
- Import: `PATCH os/mxapigroup/<id>` with `{"groupuser": [{"userid": "X"}, {"userid": "Y",
  "_action": "Delete"}]}`. Tested on Bela on 2026-11-27 with the LDAP group MXELEAMVODIZV
  (`masissuer: default-ldap`): add and remove both returned 204, and MAXGROUP's changedate
  stayed. An issuer doesn't block member writes. A directory sync may change the members
  again later.
- Maximo lets a user change a group's members only with a GRPREASSIGNAUTH row for that user
  and group (Users > Authorize Group Reassignment). Without it the PATCH fails with
  BMXAA0028E, even for a MAXADMIN member. Import reads `whoami` (`loginUserName`) and
  `rel.grpreassignauth{userid}` of the groups first, and doesn't send for groups the API key's
  user may not change. Users to add are checked through `os/masapiuser` (`userid in [...]`);
  unknown ones are listed and left out.

### maxdomain (MXAPIDOMAIN)

- `oslc.select=*` returns the domain with synonymdomain, alndomain, numericdomain,
  numrangedomain, maxtabledomain (with crossoverdomain) and maxdomvalcond. Bela has 2,256
  domains (1,673 ALN, 377 synonym, 138 table, 35 numeric, 30 crossover, 3 range).
- Without NAMEs, export and diff work on the domains that have a file; NAMEs, patterns and
  `--all` add more.
- `valueid` is left out of synonym, ALN and numeric rows (Maximo derives it as
  `<DOMAINID>|<value>`) and kept in maxdomvalcond, where it is the key.
- A new domain is one POST with its rows. A domain's type can't change.
- Descriptions come in the API key user's language (Slovenian on Bela).

### persongroup, persongroupteam (PERSONGROUP, PERSONGROUPTEAM through MXAPIPERSONGROUP)

- Two tables, two parts, like maxgroup and groupuser: `Manage/persongroup/<PERSONGROUP>.yaml`
  holds the group's own fields, `Manage/persongroupteam/<PERSONGROUP>.yaml` its members. A
  script or a user that changes members in Maximo then never collides with an import of the
  group's settings. Bela has 170 person groups with 373 member rows (one group has none).
- A PERSONGROUPTEAM row is a member (`resppartygroup`) and the person who answers for it
  (`respparty`): the member itself, or an alternate of that member (1 alternate row on Bela).
  `resppartygroupseq` orders the members, `resppartyseq` the alternates of one member.
  `groupdefault`, `orgdefault` and `sitedefault` (with `usefororg`, `useforsite`) mark the
  defaults. Rows are matched by resppartygroup, respparty, usefororg and useforsite.
- MXAPIPERSONGROUP reads the members through the relationship PERSONGROUPTEAM_NONCNSLTNT.
- persongroupteam import checks the persons of new rows through `os/mxapiperson`
  (`personid in [...]`); unknown ones are listed and their rows left out. A file for a group
  that isn't on the target is not sent: import persongroup first.
- REST writes need INSERT, SAVE and DELETE on MXAPIPERSONGROUP (Bela's MAXADMIN had READ only).
- Tested on Bela on 2026-12-07: export, diff and import dry runs. The import requests were not
  sent yet: the API key user's new rights were not active (Maximo applies a group's new rights
  only after the sessions of its users end).
- A member import to a group that was just created has no export baseline; the engine's
  `fresh` lets it through while the group has no members (groupuser does the same).

### crontaskdef (CRONTASKDEF, CRONTASKINSTANCE, CRONTASKPARAM through MXAPICRONTASKDEF)

- One file per cron task: its fields, `crontaskinstance` by `instancename`, and in each
  instance `crontaskparam` by `parameter`. Bela has 129 cron tasks, 208 instances and 265
  parameter rows (0.5 MB). Cron task names keep their case (`MobileDbGeneration`).
- Not in the file: `reloadreq` (not persistent) and `reloadreqtime`, which Maximo sets, and
  the run history. The values of parameters whose name looks like a password (`pass`, `pwd`,
  `credential`, `secret`, `token`, `apikey`) are neither exported nor sent; a value for one in
  a file is reported. Other values are exported as they are, account names included
  (`Principal` of LDAPSYNC and VMMSYNC on Bela).
- Maximo creates the parameter rows of a new instance itself, from the cron task's class, with
  its defaults. Import therefore sends two requests: a PATCH with the cron task's changed
  fields and its instance rows (new ones with all their fields, changed ones with the changed
  fields, instances only in Maximo as `{instancename, "_action": "Delete"}` unless
  `--no-prune`), then a PATCH with `{instancename, reloadreq: true, crontaskparam: [{parameter,
  value}]}` for the values that differ. A new instance keeps Maximo's default where the file
  has no value; for an existing one, a value that the file no longer has is cleared (`""`).
  A parameter the cron task doesn't have is reported, not sent.
- Reload: Maximo sets `reloadreqtime` itself when an instance's own fields change, but not
  when only parameter values do. `reloadreq: true` in the same request does it (the Reload
  Request action of Cron Task Setup).
- Tested on Bela on 2026-12-07 with an inactive instance of MobileDbGeneration: added (Maximo
  created its 5 parameter rows), fields and values changed, a value cleared, removed.
- `active`, `schedule` and `runasuserid` are in the file like every other field: an import
  of a file from another environment sets them too.

### maxintobject, oslcquery, query (object structures and queries)

Three tables, three parts, as Maximo keeps them:

| part | table | read through | file | rows by |
|---|---|---|---|---|
| `maxintobject` | MAXINTOBJECT | MXINTOBJECT | `<INTOBJECTNAME>.yaml` | maxintobjdetail: hierarchypath; in it maxintobjcols: name, intobjfldtype, maxintobjalias: name; maxintobjapp: app, usewith |
| `oslcquery` | OSLCQUERY | MXAPIOSLCQUERY | `<INTOBJECTNAME>.yaml` | clausename, querytype, app |
| `query` | QUERY | MXAPIQUERY | `<APP>.yaml` | clausename, owner |

"Rows by" is what import matches a file's row to Maximo's by. Maximo's own keys
(MAXATTRIBUTE.PRIMARYKEYCOLSEQ): OSLCQUERY intobjectname, app, querytype, clausename; QUERY app,
owner, clausename; MAXINTOBJDETAIL intobjectname, objectid; MAXINTOBJCOLS intobjectname,
objectname, name, intobjfldtype; MAXINTOBJALIAS maxintobjaliasid; MAXINTOBJAPP app,
intobjectname, usewith.

- MXINTOBJECT (`oslc.select=*`) returns the object structure with maxintobjdetail (each with
  maxintobjcols and maxintobjalias) and maxintobjapp. MXAPIINTOBJECT has the settings only.
  Bela has 806 object structures, 293 of them user-defined; MXAPIWODETAIL is 160 KB of JSON
  and 1,400 lines of YAML. A detail's maxintobjcols are those of its object, so an object
  that is in a structure twice (DOCLINKS under WORKORDER and under WOACTIVITY) lists them twice.
  Rows leave out intobjectname, and maxintobjcols/maxintobjalias also objectname (their detail
  has it). Numeric ids (maxintobjectid, objectid, ...) are left out.
- Maximo fails on some object structures: on Bela DMEXPGROUP (HTTP 500, `Cannot read field
  "parentInfo"`) and MXAPIPREGENEXECLOG (HTTP 404, BMXAA4187E: relationship PREGENTASKNODE
  missing). `fetchByIdsSkipping` fetches a chunk that fails id by id and skips those ids with a
  warning; export leaves their files as they are, diff doesn't list them. A full export of Bela
  (804 object structures, 5.6 MB of YAML) takes about 47 s through the device.
- OSLCQUERY is not a child of MAXINTOBJECT in any OOTB object structure: the Query Definition
  dialog of Object Structures shows the rows of one intobjectname. The part reads all rows
  (`intobjectname in [...]`) and keeps one file per object structure. Bela has 254 rows in 96
  object structures: 230 osclause (the SQL is in `clause`), 19 appclause (the condition is the
  saved query `clausename` of the application `app`, part query), 5 method (`method`, a Java
  method of the object).
- QUERY: Bela has 956 saved queries, 204 public and 752 private (`ispublic: false`, `owner`).
  One file per application. Private queries are kept too, so a diff shows a user's saved
  searches as they change.
- The ids of oslcquery and query are the distinct intobjectname / app values of the table
  (`distinctIds`), and fetch groups the rows into one record per id (`groupRows`), so the
  record engine (export, diff, drift baseline) works unchanged.
- REST writes need the rights of the object structures' apps: with READ only, PATCH on
  MXAPIOSLCQUERY fails with `BMXAA0031E` (read only) and POST on MXAPIQUERY or MXINTOBJECT with
  `BMXAA0024E` (ADD not allowed). On Bela (2026-12-03), after granting MAXADMIN SAVE on
  MXAPIOSLCQUERY, MXAPIQUERY and MXINTOBJECT, a PATCH of `description` worked on all three.
  INSERT and DELETE need SAVE first (SIGOPTION prerequisite), and Maximo uses a user's new
  rights only after the sessions of the group's users have ended
  (`permission/allowedappoptions?app=X` shows what it uses; on Bela INSERT and DELETE arrived
  the next day). With all four rights, on Bela (2026-12-04) with raw requests: POST, PATCH and
  DELETE of a private saved query (without `owner` it becomes the API key's user), of an
  OSLCQUERY row and of an object structure, plus adding a maxintobjcols row by PATCH (MERGE)
  and removing it with `_action: Delete`. DELETE of an object structure deletes it but answers
  HTTP 400 `iface#oslcloaderr` (Maximo reloads the deleted record); a GET then gives 404.
- Import of `oslcquery` and `query` (`rowRequests` in manage-common.mjs): a file's rows are
  Maximo records of their own, so the plan is a request per row: POST to the object structure
  with the file's key (`intobjectname` / `app`) and the row's fields, PATCH the row's href with
  the changed fields (a field removed from the file is sent as `''`), DELETE the href of a row
  that is only in Maximo. Removals go last, so nothing is deleted when an earlier request
  fails. A row whose `querytype` or `app` (oslcquery) or `owner` (query) changes is another
  record: it is added and the old one removed. When the file has drifted (its rows changed in
  Maximo after the last export), rows that are only in Maximo are not deleted, with or without
  `--force`: they may be a user's new search or someone's new query definition. Import says so
  per row; export, remove the row from the file again and import. When the last row of a file
  is removed, Maximo has nothing left under that id: import drops its baseline entry and says
  the file can be deleted.
- `oslcquery` import on Bela (2026-12-07, a test row MDTTEST on MXEL-PERGRP, removed again):
  POST of a first row (an `owner` in the file is kept; without one Maximo sets the API key's
  user), PATCH of `clause` and `description`, clearing `description`, a second row, DELETE of
  a row (also one owned by MAXADMIN), `--no-prune` (kept and listed), and removing the last row.
- `query` import on Bela (2026-12-07, test queries MDTTEST in PERSONGR, removed again): POST
  for the API key's user and for other owners (MAXADMIN, a person's user id), PATCH of
  `clause` and `description` (also on another owner's query) and of `ispublic`, DELETE of the
  API key user's own query, and removing the last row. What Maximo refuses:
  - DELETE of another owner's query: `BMXAA3897E` (only the creator can delete it). Import
    asks `whoami` (`prepare`), sends no DELETE for such a row and reports it with where to
    delete it (the application, Manage Queries, as the owner). A PATCH of `owner` to the API
    key's user works and makes the row deletable; import doesn't do that on its own.
  - a second public query with the same name in an application (`ispublic: true` while
    another owner's public query has that clausename): HTTP 400 `signature#notunique`.
- Import of `maxintobject`: one PATCH with the changed settings, `maxintobjdetail` rows (new:
  all fields with their `maxintobjcols` / `maxintobjalias`; changed: `hierarchypath`,
  `objectname` and Maximo's `objectid` with the changed fields and rows; removed:
  `_action: Delete`) and `maxintobjapp` rows; a new object structure is one POST with
  everything. New objects are sent parent first (`parentobjname` and `relation` place them),
  removed ones last and child first. An alias row is sent with its `maxintobjaliasid`.
  Neither compared nor sent, because Maximo sets them: `changeby`, `changedate`,
  `userdefined`, `aliasconflict`, and on objects `relationjoinrequired` and
  `relationcardinality`.
- `maxintobject` import on Bela (2026-12-07, a test object structure MDTTEST on ASSET, deleted
  again with `mdt rest DELETE`): POST of a new one with an object and an excluded attribute;
  then PATCHes: `description` and `queryonly`, an attribute row added and one removed, a child
  object (ASSETSPEC, `parentobjname` ASSET, `relation` ASSETSPEC: Maximo sets its
  `hierarchypath`, `deleteoncreate` and `excludeparentkey`), `excludeparentkey` of the child,
  an alias added and renamed, a `maxintobjapp` row, and the removal of the child, the alias
  and the application in one request; `--no-prune` kept and listed them. Maximo numbers
  `processorder` itself: a 3 sent for the second of two objects came back as 2. Not tested:
  removing an object that has child objects, and a changed object in a structure that has the
  same object twice.
- On Bela on 2026-12-07 every insert failed for a while with `BMXAA4209E` (sequence QUERYSEQ,
  then OSLCQUERYSEQ, "does not exist"; seen from about 12:15 to 12:22), although the same
  requests had worked minutes before and worked again at 12:44, when the first two writes took
  30 s each. A state of that environment, not of the requests.
- A failed request stops the import of that file: the engine says how many of its requests
  were sent before the error (Maximo then holds part of the change; `diff` shows it, and
  `import --force` sends the rest) and re-exports the files that were finished.

## Gotchas

- Windows bind mounts reject chmod/utime: unzip inside the container, then `cp`.
- Git Bash rewrites `/paths` passed to native tools (MSYS); mdt spawns podman
  directly from Node. GNU tar from Git Bash can't open `C:\` paths; use
  `%SystemRoot%\System32\tar.exe`.
- Line endings: `.gitattributes` keeps everything LF in the repo; mdt normalizes CRLF
  when importing OOTB apps and when comparing/merging, so a CRLF checkout of a file
  doesn't count as a customization. On Windows, git ignores letter case: an ignore
  rule `framework/` also hides `Framework/`.
- Debug bundles are about 45 MB of JS + a 105 MB map. Fine for adb, too big to publish.
- MAS references the graphite-configuration image by digest and the operator
  reconciles its deployment. Running a patched image needs an override mechanism on
  the cluster.
