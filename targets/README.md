# targets/

Maximo environments for `mdt mobile upload` / `mdt mobile publish` and `mdt rest`: one JSON file per
environment, `targets/<name>.json`. They hold credentials and are git-ignored
(only `example.json` and this README are tracked). mdt masks secrets in everything it
prints; don't paste a key into chat or a commit either.

Auth, pick one:
- `apikey`: Maximo API key, uploads to `/<context>/api/os/OSLCMAFAPPDATA`
- `userName` + `password`: `maxauth`, uploads to `/<context>/oslc/os/OSLCMAFAPPDATA`
- `accessToken`: MAS access token, uploads through `/graphite/configtool/packages/<app>/binary`
  (needs `workspaceid`), like the Configuration app does

`mdt rest` needs `apikey` (preferred, `/<context>/api/`) or `userName` + `password`
(`/<context>/oslc/`); an `accessToken` alone is not enough.

TLS (curl, uploads and `mdt rest`):
- `cacert`: a PEM file with the CA that issued the server's certificate (relative to the
  repo or absolute), for servers with an internal CA the PC doesn't trust. The file can
  live next to the target (`targets/<name>-ca.pem`, git-ignored too). Windows `curl.exe`
  (Schannel) verifies with it, revocation included, when the CA's CRL is reachable from
  the PC.
- `insecure: true` skips TLS verification (self-signed test clusters only). `cacert` wins
  when both are set.

For `mdt rest`:
- `readOnly: true`: mdt refuses everything but GET on this target, whatever the agent
  policy. Use it for production and production-like environments.
- `restVia`: `"local"` (default) sends from the PC with curl; `"device"` sends the same
  curl through the connected device (a TCP relay on the device plus `adb forward`), for
  when only the device reaches the server (VPN). `--via` overrides it.
