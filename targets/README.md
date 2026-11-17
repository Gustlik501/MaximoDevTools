# targets/

Maximo environments for `mdt upload` / `mdt publish` and `mdt rest`: one JSON file per
environment, `targets/<name>.json`. They hold credentials and are git-ignored
(only `example.json` and this README are tracked). mdt masks secrets in everything it
prints; don't paste a key into chat or a commit either.

Auth, pick one:
- `apikey`: Maximo API key, uploads to `/<context>/api/os/OSLCMAFAPPDATA`
- `userName` + `password`: `maxauth`, uploads to `/<context>/oslc/os/OSLCMAFAPPDATA`
- `accessToken`: MAS access token, uploads through `/graphite/configtool/packages/<app>/binary`
  (needs `workspaceid`), like the Configuration app does

`mdt rest` needs `apikey` (preferred, `/<context>/api/`) or `userName` + `password`
(`/<context>/oslc/`, `--via local` only); an `accessToken` alone is not enough.

`insecure: true` skips TLS verification (self-signed test clusters only).

For `mdt rest`:
- `readOnly: true`: mdt refuses everything but GET on this target, whatever the agent
  policy. Use it for production and production-like environments.
- `restVia`: `"local"` (default) sends from the PC with curl; `"device"` sends from the
  Navigator WebView on the connected device, for when only the device reaches the server
  (VPN). `--via` overrides it.
