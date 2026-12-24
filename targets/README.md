# targets/

Maximo environments for `mdt mobile upload` / `mdt mobile publish`, `mdt browser`, `mdt rest` and
`mdt manage`: one JSON file per environment, `targets/<name>.json`. They hold
credentials and are git-ignored (only `example.json` and this README are tracked). mdt
masks secrets in everything it prints; don't paste a key into chat or a commit either.

Auth, pick one:
- `apikey`: Maximo API key, uploads to `/<context>/api/os/OSLCMAFAPPDATA`
- `userName` + `password`: `maxauth`, uploads to `/<context>/oslc/os/OSLCMAFAPPDATA`
- `accessToken`: MAS access token, uploads through `/graphite/configtool/packages/<app>/binary`
  (needs `workspaceid`), like the Configuration app does

`mdt rest` and `mdt manage` need `apikey` (preferred, `/<context>/api/`) or `userName` + `password`
(`/<context>/oslc/`); an `accessToken` alone is not enough.

TLS (curl, uploads and `mdt rest`):
- `cacert`: a PEM file with the CA that issued the server's certificate (relative to the
  repo or absolute), for servers with an internal CA the PC doesn't trust. The file can
  live next to the target (`targets/<name>-ca.pem`, git-ignored too). Windows `curl.exe`
  (Schannel) verifies with it, revocation included, when the CA's CRL is reachable from
  the PC.
- `insecure: true` skips TLS verification (self-signed test clusters only). `cacert` wins
  when both are set.

For `mdt browser`:
- No credentials are needed in the target file: Chrome opens the real Manage Graphite URL
  (`/<context>/oslc/graphite/<app>/index.html`) so MAS LDAP/SAML login works natively in the
  browser as any test user.
- `loginUrl` (optional): the login page to use when the environment's default identity provider
  isn't the one you want, e.g. `https://auth.<mas domain>/login/?id=default-ldap#/ldap` where MAS
  goes to SAML by default. mdt opens it whenever Manage asks for a login, and goes on to Manage after it.
- `graphitePath` (optional): override the default `/<context>/oslc/graphite` base path.
- `readOnly: true` also applies to `mdt browser`: non-GET requests to `/<context>/(oslc|api)/`
  are blocked in Chrome with HTTP 403. `mdt browser start` without an app (Manage itself) is
  refused, because Manage's own pages save through `/<context>/ui/`.
- `restVia: "device"` (or `--via device`) gives the browser the connected device's network, for
  every host it opens (Manage, the MAS login, an identity provider).

For `mdt rest` and `mdt manage`:
- `readOnly: true`: mdt refuses everything but GET on this target (no imports either),
  whatever the agent policy. Use it for production and production-like environments.
- `restVia` (also for `mdt browser`, see above): `"local"` (default) sends from the PC with curl; `"device"` sends the same
  curl through the connected device (a TCP relay on the device plus `adb forward`), for
  when only the device reaches the server (VPN). `--via` overrides it. `mdt mobile upload`
  uses the same setting (API key or userName + password targets).
