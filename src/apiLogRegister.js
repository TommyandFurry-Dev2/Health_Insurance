// ─────────────────────────────────────────────────────────────────────────────
// Switches the external API call log on for this process. See docs/api-logging.md.
//
// Must be the FIRST import of an entrypoint (server.js), or be preloaded
// (`node --import ./src/apiLogRegister.js scripts/…`, as the live scripts in
// package.json are), so the hooks are in place before anything can make a call.
// Importing app.js alone does not load it: the offline test suites run without
// the log, exactly as they did before it existed.
//
// ⚠️ Nothing imported here may read the configuration, directly or through
// another module. config/env.js reads the environment ONCE, on first import, and
// a program that sets a variable first (a suite pointing itself at its mock,
// uat-chola-apd.js choosing APD) must still be the one to trigger that. On
// 2026-11-30 an earlier version did not respect this and test suites called the
// real insurers. So the configuration is read in load(), which runs on the first
// outbound call, or when the server asks for it.
//
// Never stops the process: if the log cannot be set up, that is reported and
// calls go out unlogged.
// ─────────────────────────────────────────────────────────────────────────────
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import axios from 'axios';

import { createApiLog } from './services/apiLog.service.js';
import { createApiLogStore } from './services/apiLogStore.service.js';
import { hookAxios, hookFetch, hookHttp } from './services/apiLogCapture.service.js';

// A suite's traffic with its mocks does not belong in the real log.
if (/^test-.+\.[mc]?js$/.test(path.basename(process.argv[1] || ''))) {
  throw new Error('apiLogRegister.js must not be preloaded into a test suite. See docs/api-logging.md.');
}

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PRUNE_INTERVAL_MS = 6 * 60 * 60 * 1000;

async function load() {
  const { default: config } = await import('./config/env.js');
  if (!config.apiLog.enabled) return { enabled: false };

  const services = await import('./helpers/apiLogServices.helper.js');
  const store = createApiLogStore({
    // Against the project, not the working directory pm2 happened to start in.
    dir: path.resolve(PROJECT_ROOT, config.apiLog.dir),
    maxFileBytes: config.apiLog.maxFileMb * 1024 * 1024,
    maxTotalBytes: config.apiLog.maxTotalMb * 1024 * 1024,
    retentionDays: config.apiLog.retentionDays,
  });
  void store.prune();
  setInterval(() => { void store.prune(); }, PRUNE_INTERVAL_MS).unref();

  console.log(`📒 External API call log → ${store.dir} (kept ${config.apiLog.retentionDays} days)`);
  return { services, store, maxBodyBytes: config.apiLog.maxBodyKb * 1024 };
}

const log = createApiLog({ load });
hookAxios(axios, log);
hookFetch(log);
hookHttp(log);
process.on('exit', () => log.flushSync());

/** For an entrypoint whose configuration is already loaded: no need to wait for the first call. */
export const startApiLog = () => log.start();

/** Waits until everything captured so far is on disk. */
export const flushApiLog = () => log.flush();
