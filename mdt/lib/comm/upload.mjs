// Upload an already-built app zip to Maximo, the same two ways
// maxdev-cli upload-app does (we can't use it directly: it always re-zips,
// its --skip-zip check only looks at the first CLI argument).
//
//   apikey / userName+password -> PUT  <host>/<context>/<api|oslc>/os/OSLCMAFAPPDATA?appid=..&action=wsmethod:uploadFile&version=..
//   accessToken (MAS)          -> POST <host>/graphite/configtool/packages/<app>/binary?workspaceId=..&appid=<mas-id>&appDesc=..&version=..
//
// Targets live in targets/<name>.json (git-ignored, see targets/example.json; lib/target.mjs).
import fs from 'node:fs';
import path from 'node:path';
import {fail, info, ok} from '../util.mjs';
import {curlK, masker, maxauthOf, maximoBase, secretsOf, tlsArgs} from './target.mjs';

export {describeTarget, loadTarget} from './target.mjs';

function request(t, {appId, masId, version, description}) {
  if (t.accessToken) {
    const host = t.routingMode === 'path' || !t.port ? t.domain : `${t.domain}:${t.port}`;
    const q = `workspaceId=${t.workspaceid}&appid=${masId || ''}&appDesc=${description || ''}&version=${version}${t.isMobile ? '&isMobile=true' : ''}`;
    return {
      method: 'POST',
      url: encodeURI(`${t.protocol}://${host}/graphite/configtool/packages/${appId}/binary?${q}`),
      headers: [`x-access-token: ${t.accessToken}`]
    };
  }
  let url = `${maximoBase(t)}/${t.apikey ? 'api' : 'oslc'}/os/OSLCMAFAPPDATA?appid=${appId}&action=wsmethod:uploadFile&version=${version}`;
  if (t.apikey) {
    url += `&apikey=${t.apikey}`;
    return {method: 'PUT', url, headers: []};
  }
  return {method: 'PUT', url, headers: [`maxauth: ${maxauthOf(t)}`]};
}

/** tunnel: {lp, port} from openTunnel (rest.mjs) when the upload goes through the device (--via device) */
export function uploadZip(t, meta, zipFile, {dryRun = false, tunnel = null} = {}) {
  const req = request(t, meta);
  const mask = masker(secretsOf(t));
  info(`${req.method} ${mask(req.url)}`);
  info(`  file ${path.basename(zipFile)} (${(fs.statSync(zipFile).size / 1e6).toFixed(1)} MB)`);
  if (dryRun) return info('dry run: nothing sent');
  const args = ['-sS', '--fail-with-body', '-T', zipFile, '-w', '\nHTTP %{http_code}\n'];
  if (tunnel) args.push('--connect-to', `${t.domain}:${tunnel.port}:127.0.0.1:${tunnel.lp}`);
  const r = curlK(req, args, tlsArgs(t));
  const out = mask(`${r.stdout || ''}${r.stderr || ''}`).trim();
  if (r.status !== 0) fail(`upload failed (curl exit ${r.status}):\n${out.slice(-2000)}`);
  console.log(out.slice(-2000));
  ok(`uploaded ${path.basename(zipFile)} to ${t.name}`);
}
