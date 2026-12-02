// Galaxy key file, v2 (2 Dec, after the restart): checks the installed key file. NO RESTART is needed or wanted:
// the running backend reads data/galaxy-keys/gx-keystate.json on every use.
// READ ONLY: changes nothing, sends nothing to GHI or any insurer.
//
//   node galaxy-preflight-v2.mjs <backend folder> <backup folder> <user the backend runs as>
//   (run it AS the backend's user, e.g. devuser; or with sudo from another account)
//
// Prints PASS / FAIL / INFO lines and ends with READY or NOT READY. Never prints a key or a password.
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const EXPECT = {
  commit: '3f62c6ced1814fab03c1a242019c6ef5a7d9c2ad',
  keyFileSha256: 'f3351395be76a544f06b9fc2bb96703c6a10d8fa5f4bcca49050943b199b71d9',
  ghi: '7d270619abad',
  novacred: 'a3ef9eef3cab',
  settings: 'a39e01360f9c',
  appKey: '44 chars, 0e6a026aa4',
  baseUrl: 'https://uat-gxapi.galaxyhealth.com',
};
const [APP_ARG, BK_ARG, SERVICE_USER] = process.argv.slice(2);
if (!APP_ARG || !BK_ARG || !SERVICE_USER) {
  console.error('usage: node galaxy-preflight-v2.mjs <backend folder> <backup folder> <user the backend runs as>');
  process.exit(2);
}
const APP = fs.realpathSync(APP_ARG);
const BK = path.resolve(BK_ARG);
const KS = path.join(APP, 'data', 'galaxy-keys');
const linux = process.platform === 'linux';
let failed = 0;
const out = (tag, name, detail = '') => console.log(`${tag.padEnd(5)} ${name.padEnd(30)} ${detail}`);
const pass = (n, d) => out('PASS', n, d);
const fail = (n, d) => { failed += 1; out('FAIL', n, d); };
const info = (n, d) => out('INFO', n, d);
const check = (ok, n, good, bad) => (ok ? pass(n, good) : fail(n, bad ?? good));
const sha = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const sh = (cmd, args, opts = {}) => spawnSync(cmd, args, { encoding: 'utf8', timeout: 150000, ...opts });
// Run as the backend's user: directly when this check already runs as that user (no sudo needed), else via sudo.
const runningAsService = !linux || sh('id', ['-u', SERVICE_USER]).stdout.trim() === String(process.getuid());
const asUser = (args, opts) => (runningAsService ? sh(args[0], args.slice(1), opts) : sh('sudo', ['-u', SERVICE_USER, ...args], opts));

// ── 0. When ────────────────────────────────────────────────────────────────
const ist = new Date(Date.now() + 5.5 * 3600e3);
const istDate = ist.toISOString().slice(0, 10);
const istTime = ist.toISOString().slice(11, 16);
const window = istDate === '2026-12-02' || (istDate === '2026-12-03' && istTime < '04:50');
check(window, 'time', `IST ${istDate} ${istTime}`, `IST ${istDate} ${istTime}: this key file had to be in place before 04:50 IST on 3 Dec. Ask for a new one.`);

// ── 1. Code ────────────────────────────────────────────────────────────────
const git = (...a) => sh('git', ['-C', APP, ...a]).stdout.trim();
// The running backend was started from EXPECT.commit. A later pull that only adds files outside the
// application (this check and its steps sheet live in the repository too) changes nothing that runs.
const head = git('rev-parse', 'HEAD');
const want = EXPECT.commit.slice(0, 7);
const descends = head !== EXPECT.commit && sh('git', ['-C', APP, 'merge-base', '--is-ancestor', EXPECT.commit, head]).status === 0;
const appChanged = descends ? git('diff', '--name-only', EXPECT.commit, head, '--', 'src', 'package.json', 'package-lock.json') : '';
check(head === EXPECT.commit || (descends && appChanged === ''), 'code',
  head === EXPECT.commit ? `HEAD ${want}` : `HEAD ${head.slice(0, 7)}: ${want} plus files outside the application only`,
  descends ? `HEAD ${head.slice(0, 7)} changes application code since ${want}: ${appChanged.split('\n').join(', ')}` : `HEAD is ${head.slice(0, 7)}, expected ${want}`);
const dirty = git('status', '--porcelain', '--', 'src', 'scripts', 'package.json', 'package-lock.json');
check(dirty === '', 'code unchanged locally', 'no local edits in src, scripts, package files', `local edits:\n${dirty}`);
info('code before the pull', `${git('reflog', '-n', '4', '--format=%h %gs').split('\n').join(' | ')}`);

// ── 2. The running backend ─────────────────────────────────────────────────
if (linux) {
  const procs = [];
  for (const pid of fs.readdirSync('/proc').filter((p) => /^\d+$/.test(p) && Number(p) !== process.pid)) {
    try {
      if (fs.realpathSync(`/proc/${pid}/cwd`) !== APP) continue;
      const cmd = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').join(' ').trim();
      if (!/\bnode\b|nodejs|ProcessContainer|server\.js/.test(cmd) || /galaxy-preflight/.test(cmd)) continue;
      const uid = fs.readFileSync(`/proc/${pid}/status`, 'utf8').match(/^Uid:\s+(\d+)/m)[1];
      let envNames = [];
      try { envNames = fs.readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0').map((e) => e.split('=')[0]).filter((n) => /^(GX_|API_LOG_|MY_POLICIES_|HEALTH_POLICY_SECRET$|NODE_ENV$|PORT$|EL_PROD)/.test(n)); } catch { /* not readable */ }
      procs.push({ pid, uid, cmd: cmd.slice(0, 80), envNames });
    } catch { /* gone or not readable */ }
  }
  const userUid = sh('id', ['-u', SERVICE_USER]).stdout.trim();
  check(procs.length === 1, 'one backend process', procs.map((p) => `pid ${p.pid} uid ${p.uid}: ${p.cmd}`).join(' ; ') || 'none found in this folder',
    `${procs.length} processes run in ${APP}: ${procs.map((p) => p.pid).join(', ') || 'none'}`);
  for (const p of procs) {
    check(p.uid === userUid, `process ${p.pid} user`, `runs as ${SERVICE_USER}`, `runs as uid ${p.uid}, not ${SERVICE_USER} (${userUid})`);
    const risky = p.envNames.filter((n) => /^GX_KEY_STORE_DIR$|^GX_KEY_SCHEDULER$|^GX_BASE_URL$/.test(n));
    if (risky.length) fail(`process ${p.pid} overrides`, `the process manager sets ${risky.join(', ')} itself: send this line`);
    else info(`process ${p.pid} settings`, p.envNames.length ? `set by the process manager (names only): ${p.envNames.join(', ')}` : 'all from .env');
  }
} else info('running backend', 'not checked (not Linux)');

// ── 3. Backup of the server's own keys and settings ────────────────────────
const live = fs.readdirSync(KS).filter((f) => !/^gx-keystate\.json$|^gx-fetch\.lock|\.tmp$|^\.w$/.test(f));
const backedUp = path.join(BK, 'galaxy-keys');
const missing = live.filter((f) => !fs.existsSync(path.join(backedUp, f)) || sha(path.join(backedUp, f)) !== sha(path.join(KS, f)));
check(fs.existsSync(backedUp) && missing.length === 0 && live.length > 0, 'backup: key files', `${live.length} files, identical (sha256) in ${backedUp}`,
  `not backed up or different: ${missing.join(', ') || `(no ${backedUp})`}`);
for (const [name, copy] of [['.env', 'env.backup'], ['.env.local', 'env.local.backup']]) {
  const src = path.join(APP, name);
  if (!fs.existsSync(src)) { info(`backup: ${name}`, 'no such file'); continue; }
  const dst = path.join(BK, copy);
  check(fs.existsSync(dst) && sha(dst) === sha(src), `backup: ${name}`, `identical in ${copy}`, `${copy} missing or different from ${name}`);
}
if (linux) {
  const st = fs.statSync(BK);
  check((st.mode & 0o077) === 0, 'backup: who can read it', `mode ${(st.mode & 0o777).toString(8)}`, `mode ${(st.mode & 0o777).toString(8)}: others can read the backup. chmod 700 ${BK}`);
}

// ── 4. The new key file ────────────────────────────────────────────────────
const keyFile = path.join(KS, 'gx-keystate.json');
if (!fs.existsSync(keyFile)) fail('key file', `${keyFile} is not there`);
else {
  check(sha(keyFile) === EXPECT.keyFileSha256, 'key file: content', 'sha256 matches the file we sent', 'sha256 differs from the file we sent: do not continue');
  if (linux) {
    const st = fs.statSync(keyFile);
    const uid = sh('id', ['-u', SERVICE_USER]).stdout.trim();
    check((st.mode & 0o777) === 0o600 && String(st.uid) === uid, 'key file: owner and mode', `${SERVICE_USER}, 600`, `owner uid ${st.uid}, mode ${(st.mode & 0o777).toString(8)}; expected ${SERVICE_USER}, 600`);
  }
  const ignored = sh('git', ['-C', APP, 'check-ignore', '-q', 'data/galaxy-keys/gx-keystate.json']).status === 0;
  check(ignored, 'key file: kept out of git', 'git ignores it', 'git does NOT ignore it: never commit, send this line');
}
const writable = linux
  ? asUser(['test', '-w', KS]).status === 0 && asUser(['test', '-x', KS]).status === 0
  : (() => { try { fs.accessSync(KS, fs.constants.W_OK); return true; } catch { return false; } })();
check(writable, 'key folder writable', `${SERVICE_USER} can write ${KS}`, `${SERVICE_USER} cannot write ${KS}: no key can be stored`);

// ── 5. What the new code will do with it (read only) ───────────────────────
process.chdir(APP); // .env and GX_KEY_STORE_DIR are read relative to the backend folder, as the backend does
process.env.DOTENV_CONFIG_QUIET ||= 'true';
try {
  const { default: config } = await import(pathToFileURL(path.join(APP, 'src/config/env.js')));
  const { keyDiagnostics } = await import(pathToFileURL(path.join(APP, 'src/services/galaxyApi.service.js')));
  check(path.resolve(APP, config.galaxy.keyStoreDir) === KS, 'key folder in settings', config.galaxy.keyStoreDir, `GX_KEY_STORE_DIR is ${config.galaxy.keyStoreDir}, not data/galaxy-keys`);
  check(config.galaxy.keyScheduler === true, 'scheduler after restart', 'on: fetches by itself at 05:05 IST', 'GX_KEY_SCHEDULER is off: nothing would fetch the key. Set it to true');
  const d = keyDiagnostics();
  check(d.store.source === 'state', 'store in use', 'gx-keystate.json', `store source is ${d.store.source}`);
  check(d.ghi.current === EXPECT.ghi, 'GHI key', d.ghi.current);
  check(d.novacred.current?.fingerprint === EXPECT.novacred && d.novacred.current?.privateKeyMatches === true, 'our key pair', `${d.novacred.current?.fingerprint}, private key matches ${d.novacred.current?.privateKeyMatches}`);
  check(d.settings.GX_BASE_URL === EXPECT.baseUrl, 'GHI host', d.settings.GX_BASE_URL);
  check(d.settings.GX_APP_KEY === EXPECT.appKey, 'app key', d.settings.GX_APP_KEY, `${d.settings.GX_APP_KEY}: not the app key GHI pairs with`);
  check(d.settings.fingerprint === EXPECT.settings, 'Galaxy settings', d.settings.fingerprint,
    `${d.settings.fingerprint} differs from the machine that works (${EXPECT.settings}). Send: ${JSON.stringify({ ...d.settings, crypto: undefined })}`);
  const today = istDate === '2026-12-02';
  const planOk = today ? d.plan === 'exhausted' && d.fetches.today === 3 : d.plan.startsWith('wait') && d.fetches.today === 0;
  check(planOk, 'no key request tonight', `plan "${d.plan}", ${d.fetches.today} of 3 marked used today: first request 05:05 IST`, `plan "${d.plan}", fetches today ${d.fetches.today}: send this output`);
  info('running since the restart', `API call log ${config.apiLog?.enabled ? 'ON' : 'OFF'}; My Policies ${config.myPolicies?.intakeUrl && config.myPolicies?.secret ? 'ON' : 'OFF'}; env ${config.env}`);
} catch (error) {
  fail('read the key store', error.message);
}

// ── 6. The new code loads with this server's packages ──────────────────────
const t0 = Date.now();
const load = asUser([process.execPath, '--input-type=module', '-e', `process.env.DOTENV_CONFIG_QUIET='true'; await import(${JSON.stringify(pathToFileURL(path.join(APP, 'src/app.js')).href)}); process.exit(0)`], { cwd: APP });
check(load.status === 0, 'code loads', `in ${Date.now() - t0} ms, as ${SERVICE_USER}`, `does not load (exit ${load.status}): ${(load.stderr || '').split('\n').filter(Boolean).slice(-3).join(' | ').slice(0, 400)}`);

// ── 7. Disk (the API call log keeps up to 2 GB) ────────────────────────────
try {
  const s = fs.statfsSync(APP);
  const freeGb = (s.bavail * s.bsize) / 1024 ** 3;
  check(freeGb >= 3, 'disk space', `${freeGb.toFixed(1)} GB free`, `${freeGb.toFixed(1)} GB free: the API call log may need up to 2 GB`);
} catch { info('disk space', 'not checked'); }

console.log(failed ? `\nNOT READY: ${failed} check(s) failed. Do not restart. Change nothing more. Send this whole output.` : '\nREADY: all checks passed. The server uses this key file already: do NOT restart. Send this whole output.');
process.exit(failed ? 1 : 0);
