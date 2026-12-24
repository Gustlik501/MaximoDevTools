---
name: mdt-test
description: Verify a Maximo Mobile change on the connected device (`mdt device`) or in a local Chrome/Edge preview (`mdt browser`, no device needed) - build and deploy a debug build, navigate with tap/type/key, read the screen with ui and screenshots, check app state (current page, datasources), console errors and network requests, and report pass/fail. Use when the user asks to test, try out, reproduce or check something on the device, tablet, or browser, or to make a change and confirm it works.
---

# Testing a change (device or browser)

**First `mdt policy`.** It decides what you may do without asking:
- On Android: `device` (push/deploy/reload), `device-ui` (tap/type/key/eval), `device-data` (saving records).
- In Chrome/Edge: `browser` (start/deploy/reload/stop), `browser-ui` (tap/type/key/eval), `browser-data` (saving records).
With `ask`, Claude Code prompts the user per call (the policy hook); with `off`/`read-only`/`never` the call is blocked. Then stop and tell the user which setting would allow it. Don't look for workarounds.

## Loop (replace `<ns>` with `device` or `browser`)

```
mdt mobile build <app> --debug            # ~70 s, run in background; debug builds carry the test hook
mdt device push <app>                     # device: backup, install, reload the app in Navigator
# OR without a device:
mdt browser start <app> --target <name>   # browser: opens Chrome on Manage URL; user logs in via LDAP/SAML
mdt browser start --target <name>         # browser: Manage itself (no app, no build); --path maximo/ui/... for a page
                                          # add --via device when only the device reaches the server (VPN)
mdt browser reload                        # browser: pick up a new build without losing the login session

mdt <ns> wait "<text on the page>"        # until the app has rendered
mdt <ns> ui                               # what's on screen: [ref] lines + page text
mdt <ns> tap <ref>                        # or: tap "Visible text" | --id <element id> | --selector css
mdt <ns> type <ref> "value" [--clear] [--enter]
mdt <ns> state                            # page name, page stack, datasources (items/total/loading/error)
mdt <ns> console --errors                 # JS errors/warnings, incl. ones logged before you attached
mdt browser network --errors              # browser only: failed/blocked Maximo API requests
mdt <ns> screenshot                       # PNG path: open it with the Read tool to look at it
```

1. Plan the check: which screen, which data, and what "works" looks like (text shown,
   datasource count, no console error, field value).
2. Build + deploy (`mdt device deploy <app> --debug` or `mdt browser deploy <app> --target <name> --debug`).
   In browser mode, if `mdt browser ui` shows the MAS login page, ask the user to log in via LDAP/SAML in Chrome, then continue.
3. After **every** tap: `mdt <ns> wait` for the expected text (or `--selector`), then `mdt <ns> ui`.
   Refs are renumbered on every `ui`; don't reuse old refs.
4. Verify with facts: `mdt <ns> state` for page/datasource state, `mdt <ns> ui` text, `mdt <ns> eval`
   for one specific value, `mdt <ns> console --errors` (and `mdt browser network --errors`) at the end.
5. Report: what you did (steps), what you saw (quotes from ui/state), screenshots,
   errors, pass/fail. On a device, say that it now runs a pushed debug build and that
   `mdt device restore <app>` brings back the server version.

## Targeting elements

- `mdt device ui` shows `[ref] kind "label" #element-id (in: card text)`. Graphite element
  ids come from app.xml and are stable across builds: prefer `--id` in repeatable
  steps (`mdt device tap --id "cardtemplate1[9]_chevron"`).
- Icon buttons have names like `carbon:filter` / `Razširi`; the `(in: ...)` context
  tells you which list row or card they belong to.
- Text matches are case-insensitive, exact before partial; several hits ask for
  `--nth N`.
- `--app navigator` targets the Navigator shell (app tiles, side menu); the default is
  the app that is open. `mdt device key back` = Android back button.
- If a click doesn't register: `mdt device tap ... --js` (element.click()), or `--xy x,y`
  in device pixels from a screenshot as a last resort.
- Long lists: `mdt device scroll down`, then `mdt device ui` again.

## Data safety (real Maximo server)

Without `device-data: auto` (or `browser-data: auto` in `mdt browser`), ask before taps
that save, submit, change status, approve, delete, start/stop timers, attach files or sync.
Opening records, searching, filtering, switching tabs and filling a form without saving are
fine under `device-ui` / `browser-ui`. Never log out, clear app data, uninstall or touch
the offline database on the device. Targets with `"readOnly": true` block non-GET Maximo
API calls automatically in `mdt browser`.

## State and eval

`window.__mdt.app` (debug builds only, added in the build container) is the running
`Application`. `mdt device state` summarizes it. For specifics:

```
mdt device eval "__mdt.app.currentPage.name"
mdt device eval "__mdt.app.findDatasource('woDetailResource').item?.wonum"
mdt device eval "__mdt.app.findDatasource('todaywoassignedDS').state.totalCount"
```

`eval` runs in the app window and is a `device-ui` action. Keep it to reading values
unless the user wants otherwise. Datasource names are in the app's `src/app.xml`.

## Maximo data over REST

For data the device user can't see (security, saved queries, inspection results) or
test data to set up (work orders, assignments, status changes), use `mdt rest`, not
`mdt device eval` with the app's REST client and not raw curl. It uses the API key of
`targets/<name>.json` and follows the policy key `rest` (GET = read, anything else =
write). A target with `"readOnly": true` allows GET only.

```
mdt rest GET whoami --target bela --via device       # who the key runs as
mdt rest GET "os/mxapiwodetail?oslc.where=wonum=\"1001\"&oslc.select=wonum,status,href"
mdt rest POST os/mxapiwodetail --data @wo.json --properties wonum,href
mdt rest PATCH <href> --action wsmethod:changeStatus --data '{"status":"APPR"}'
mdt rest PATCH <href> --data '{"description":"x"}' --dry-run   # show the request only
```

- `--via device` sends the same curl through the device (a relay on the device plus
  `adb forward`, only for that request) when the PC can't reach the server (no VPN);
  `"restVia": "device"` in the target makes it the default. It runs as the key's owner,
  not as the device user, and no app has to run. Pass `--serial` when several devices
  are connected.
- A TLS error (`SEC_E_UNTRUSTED_ROOT`) means the target needs `"cacert"` (or
  `"insecure": true`): ask the user, don't add `-k` yourself.
- Paths are relative to `/<context>/api/`; an `href` from a response works as is. Write
  JSON with quotes into a file and pass `--data @file.json`.
- Test data you create counts like saving in the app: report what you created (hrefs),
  and remove or close it when the user wants that.

## When things don't line up

| symptom | do |
|---|---|
| screen off (screenshots refused) | `mdt device key wake`; ui/state/console still work with the screen off |
| `app X is not open in Navigator` | `mdt device ui --app navigator`, tap the app tile |
| `no test hook` | the installed/served build isn't an mdt debug build: `mdt device deploy <app> --debug` or `mdt browser deploy <app> --debug` |
| wait times out | `mdt device screenshot` + `mdt device console --errors` to see why |
| element not found | refs changed: `mdt device ui` again; or the element is off screen: `mdt device scroll down` |
