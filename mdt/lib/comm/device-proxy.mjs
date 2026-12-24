// The connected device as the browser's network (mdt browser start --via device): an HTTP
// proxy on the PC's loopback whose connections leave from the device, for when only the
// device reaches the servers (customer VPN; USB tethering doesn't share the device's VPN).
//
//   Chrome --proxy-server -> this proxy -> adb forward -> relay on the device -> host:port
//
// mdt rest's tunnel (rest.mjs) has one fixed destination. A browser needs several (Manage,
// the MAS login, an identity provider), so this relay reads the destination from the first
// line of each connection: "<token> <host> <port>". It answers "ok" before it connects, and
// only then the browser's bytes follow (`read` can't swallow any of them). Names are
// resolved on the device. TLS stays end to end: device and proxy only copy bytes.
// The relay listens on the device's loopback only, and the token keeps other apps on the
// device from using it. Nothing on the device changes but the relay and the forward.
import crypto from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import {execFile, spawn} from 'node:child_process';

const RELAY_LIFETIME_S = 12 * 3600; // the relay ends by itself even if the daemon is killed without cleanup
const READY_MS = 6000; // until a new relay answers
const HANDSHAKE_MS = 5000;
const RETRY_MS = 3000; // after a failed start (device unplugged), don't call adb for every request
const HOST_RE = /^[a-z0-9._:-]+$/i; // names, IPv4, IPv6: goes to a shell `read` on the device

const sleep = ms => new Promise(res => setTimeout(res, ms));

const relayCmd = (dp, token) =>
  `timeout ${RELAY_LIFETIME_S} toybox nc -L -s 127.0.0.1 -p ${dp} sh -c 'read -r t h p; [ "$t" = ${token} ] || exit 1; echo ok; [ "$h" = ping ] && exit 0; exec toybox nc "$h" "$p"'`;
/** a pkill pattern for the relay that doesn't match the pkill's own shell */
const relayPattern = dp => `nc -L -s 127.0.0.1 -p ${String(dp).slice(0, -1)}[${String(dp).slice(-1)}] `;

export class DeviceProxy {
  constructor({adb, serial, log = () => {}}) {
    this.adbExe = adb;
    this.serial = serial;
    this.log = log;
    this.token = crypto.randomBytes(16).toString('hex');
    this.relay = null; // {dp, lp}
    this.children = new Set(); // adb shells; an old one may still carry open connections
    this.sockets = new Set();
    this.opening = null;
    this.retryAt = 0;
    this.lastError = null;
    this.closed = false;
    this.port = null;
    this.stats = {connections: 0, failed: 0, lastFailure: null};
  }

  args(a) {
    return ['-s', this.serial, ...a];
  }

  /** adb command -> stdout; rejects with adb's message */
  adb(a) {
    return new Promise((res, rej) =>
      execFile(this.adbExe, this.args(a), {encoding: 'utf8', windowsHide: true, timeout: 15000}, (e, stdout, stderr) =>
        e ? rej(new Error(String(stderr || stdout || e.message).trim())) : res(stdout)
      )
    );
  }

  // ---------------------------------------------------------------- the relay on the device

  /** the running relay, or a new one (shared by concurrent callers) */
  async ensureRelay() {
    if (this.closed) throw new Error('proxy closed');
    if (this.relay) return this.relay;
    if (!this.opening) {
      if (Date.now() < this.retryAt) throw this.lastError;
      this.opening = this.openRelay()
        .then(r => (this.relay = r))
        .catch(e => {
          this.lastError = e;
          this.retryAt = Date.now() + RETRY_MS;
          this.log(`device relay failed: ${e.message}`);
          throw e;
        })
        .finally(() => (this.opening = null));
    }
    return this.opening;
  }

  async openRelay() {
    const dp = 20000 + Math.floor(Math.random() * 10000);
    const child = spawn(this.adbExe, this.args(['shell', relayCmd(dp, this.token)]), {stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true});
    this.children.add(child);
    let stderr = '';
    let exited = null;
    child.stderr.on('data', d => {
      stderr = (stderr + d).slice(-500);
      this.log(`device: ${String(d).trim()}`); // toybox nc says here why it got no connection
    });
    child.on('exit', code => {
      exited = code ?? 'killed';
      this.children.delete(child);
    });
    child.on('error', e => {
      exited = e.message;
      this.children.delete(child);
    });
    const relay = {dp, lp: null};
    try {
      relay.lp = Number((await this.adb(['forward', 'tcp:0', `tcp:${dp}`])).trim());
      if (!relay.lp) throw new Error('adb forward gave no port');
      const t0 = Date.now();
      for (;;) {
        if (this.closed) throw new Error('proxy closed');
        if (exited !== null) throw new Error(`the relay on the device stopped: ${stderr.trim() || `exit ${exited}`}`);
        try {
          (await this.dial(relay, 'ping 0')).destroy();
          break;
        } catch (e) {
          if (Date.now() - t0 > READY_MS) throw new Error(`the relay on the device does not answer (${e.message})${stderr.trim() ? `: ${stderr.trim()}` : ''}`);
          await sleep(150);
        }
      }
      this.log(`device relay ready: 127.0.0.1:${relay.lp} -> ${this.serial} port ${dp}`);
      return relay;
    } catch (e) {
      child.kill();
      await this.dropRelay(relay);
      throw e;
    }
  }

  async dropRelay({dp, lp}) {
    if (lp) await this.adb(['forward', '--remove', `tcp:${lp}`]).catch(() => {});
    await this.adb(['shell', `pkill -f '${relayPattern(dp)}'`]).catch(() => {});
  }

  /** one connection to the relay with its first line answered: a paused socket to the destination */
  dial(relay, line) {
    return new Promise((res, rej) => {
      const s = net.connect({port: relay.lp, host: '127.0.0.1', allowHalfOpen: true});
      this.sockets.add(s);
      let buf = Buffer.alloc(0);
      const done = err => {
        clearTimeout(timer);
        s.off('data', onData);
        s.off('end', onEnd);
        s.off('error', done);
        if (err) {
          s.on('error', () => {});
          s.destroy();
          return rej(err);
        }
        res(s);
      };
      const timer = setTimeout(() => done(new Error('no answer from the relay')), HANDSHAKE_MS);
      const onEnd = () => done(new Error('connection closed by the relay'));
      const onData = d => {
        buf = Buffer.concat([buf, d]);
        const i = buf.indexOf(10);
        if (i < 0) return;
        s.pause();
        if (buf.subarray(0, i).toString() !== 'ok') return done(new Error('unexpected answer from the relay'));
        done();
        if (buf.length > i + 1) s.unshift(buf.subarray(i + 1));
      };
      s.on('close', () => this.sockets.delete(s));
      s.on('data', onData);
      s.on('end', onEnd);
      s.on('error', done);
      s.write(`${this.token} ${line}\n`);
    });
  }

  /** a socket to host:port that leaves from the device. A dead relay (device replugged, lifetime over) is replaced once. */
  async connect(host, port) {
    const p = Number(port);
    if (!HOST_RE.test(host) || !(p > 0 && p < 65536)) throw new Error(`bad destination ${host}:${port}`);
    const relay = await this.ensureRelay();
    const line = `${host} ${p}`;
    let s;
    try {
      s = await this.dial(relay, line);
    } catch (e) {
      if (this.relay === relay) {
        this.log(`device relay lost (${e.message}), starting a new one`);
        this.relay = null;
        this.dropRelay(relay);
      }
      s = await this.dial(await this.ensureRelay(), line);
    }
    this.stats.connections++;
    // The relay connects after its "ok": a name that doesn't resolve or a refused
    // connection shows as a socket that closes without a single byte.
    let answered = false;
    let abandoned = false;
    s.prependOnceListener('data', () => (answered = true));
    s.pause(); // the listener must not start the flow
    s.on('end', () => {
      // (unless the browser hung up first, as it does with connections it opened in advance)
      if (!answered && !abandoned && !s.writableEnded) this.failure(`${host}:${p}`, 'no connection from the device');
    });
    s.abandon = () => {
      abandoned = true;
      s.destroy();
    };
    return s;
  }

  failure(dest, why) {
    this.stats.failed++;
    this.stats.lastFailure = `${dest}: ${why}`;
    this.log(`via device: ${dest}: ${why}`);
  }

  // ---------------------------------------------------------------- the proxy on the PC

  async start() {
    await this.ensureRelay();
    this.server = http.createServer((req, res) => this.onRequest(req, res));
    this.server.on('connect', (req, client, head) => this.onConnect(req, client, head));
    this.server.on('clientError', (_e, sock) => sock.destroy());
    await new Promise((res, rej) => {
      this.server.once('error', rej);
      this.server.listen(0, '127.0.0.1', res);
    });
    this.port = this.server.address().port;
    return this.port;
  }

  /** https and websockets */
  async onConnect(req, client, head) {
    client.on('error', () => {});
    this.sockets.add(client);
    client.on('close', () => this.sockets.delete(client));
    const m = String(req.url).match(/^\[?([^\]]+?)\]?:(\d+)$/);
    let up;
    try {
      if (!m) throw new Error('bad CONNECT');
      up = await this.connect(m[1], m[2]);
    } catch (e) {
      this.failure(req.url, e.message);
      return client.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
    }
    if (client.destroyed) return up.abandon();
    up.on('error', () => client.destroy());
    up.on('close', () => client.end());
    client.on('close', () => up.abandon());
    client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (head.length) up.write(head);
    up.pipe(client);
    client.pipe(up);
  }

  /** plain http:// (absolute request URL) */
  async onRequest(req, res) {
    const bad = (code, why) => {
      if (!res.headersSent) res.writeHead(code, {'Content-Type': 'text/plain; charset=utf-8'});
      res.end(`mdt browser, via device: ${why}\n`);
    };
    let u;
    try {
      u = new URL(req.url);
    } catch {
      return bad(400, 'this is a proxy');
    }
    if (u.protocol !== 'http:') return bad(400, `unsupported ${u.protocol}`);
    let up;
    try {
      up = await this.connect(u.hostname.replace(/^\[|\]$/g, ''), u.port || 80);
    } catch (e) {
      this.failure(u.host, e.message);
      return bad(502, `${u.host}: ${e.message}`);
    }
    const headers = {...req.headers, connection: 'close'};
    for (const h of ['proxy-connection', 'proxy-authorization']) delete headers[h];
    const out = http.request({createConnection: () => up, method: req.method, path: u.pathname + u.search, headers}, r => {
      res.writeHead(r.statusCode, r.statusMessage, r.rawHeaders);
      r.pipe(res);
    });
    out.on('socket', () => up.resume());
    out.on('error', e => bad(502, `${u.host}: ${e.message}`));
    res.on('close', () => up.abandon());
    req.pipe(out);
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    this.server?.close();
    for (const s of this.sockets) s.destroy();
    const relay = this.relay;
    this.relay = null;
    if (relay) await this.dropRelay(relay);
    for (const c of this.children) c.kill();
  }
}
