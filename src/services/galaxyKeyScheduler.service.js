import config from '../config/env.js';
import { GALAXY_KEY_FETCHES_PER_DAY } from '../constants/galaxy.constants.js';
import { isTransient, galaxyLog as logger } from '../helpers/galaxy.helper.js';
import { istDate, istTime } from '../helpers/galaxyKeyDay.helper.js';

export { isTransient };

// ─────────────────────────────────────────────────────────────────────────────
// The daily getCurrentPubKey job. GHI mail, 29 Oct 2026: schedule it "Non-PRD:
// 5:05 AM onwards, PRD: 12:05 AM onwards" (IST); a GHI key is valid only on its
// day, and the day's key must be fetched before any business call.
//
// Started by index.js only when GX_KEY_SCHEDULER is on. It is only the clock: what
// to do at each tick is decided from the key store (GxKeyStore.fetchPlan) while
// holding the store's lock (GxClient.ensureTodaysKey). So several schedulers on
// one store send ONE fetch between them, and a restart never repeats a fetch that
// cannot succeed:
//
//   * today's key missing and `at` (HH:MM, IST) has passed → fetch
//   * a timeout, network failure or 5xx → again after `retryMinutes`, also across
//     restarts, while the day's fetches last (GALAXY_KEY_FETCHES_PER_DAY)
//   * anything else GHI answered (a 401) → not again today, unless the settings or
//     the key it was sent with change. The remaining fetches stay for a manual one
//   * a store that cannot be read or written → nothing is sent or counted; tried
//     again every `retryMinutes`, so it recovers once the folder is fixed
//
// Run it on ONE key store per GHI environment: every fetch registers a new
// NovaCred key with GHI, which breaks business calls made from any other store.
// Its timer is unref'd, so it never holds the process open.
//
// @param {import('./galaxyClient.service.js').GxClient} client
// @returns {{ stop: () => void }}
// ─────────────────────────────────────────────────────────────────────────────
export function startGxKeyScheduler(client, { at = config.galaxy.keyRefreshAt, retryMinutes = config.galaxy.keyRetryMinutes } = {}) {
  istTime(at); // a bad GX_KEY_REFRESH_AT fails here, at start-up
  let timer = null;
  let stopped = false;
  let prepared = false;

  const wait = (ms, when) => {
    if (stopped) return;
    timer = setTimeout(tick, Math.max(ms, 1000));
    timer.unref?.();
    logger.info(`next getCurrentPubKey check: ${when}, in ${Math.round(ms / 60000)} min`);
  };
  const tomorrow = () => wait(istTime(at, new Date(), 1) - Date.now(), `tomorrow ${at} IST`);
  const retry = () => wait(retryMinutes * 60 * 1000, 'retry');

  async function run() {
    if (!prepared) {
      await client.keyStore.prepare();
      prepared = true;
    }
    const today = istDate();
    const result = await client.ensureTodaysKey({ at, retryMinutes });
    switch (result.action) {
      case 'fetched':
        logger.info(`GHI public key for ${today} fetched`);
        return tomorrow();
      case 'present':
        return tomorrow();
      case 'wait':
        return wait(result.until - Date.now(), result.why);
      case 'exhausted':
        logger.error(`no GHI key for ${today} and today's ${GALAXY_KEY_FETCHES_PER_DAY} getCurrentPubKey calls are used; business calls stay blocked until tomorrow`);
        return tomorrow();
      case 'blocked':
        logger.error(`no GHI key for ${today}: getCurrentPubKey was refused earlier today and nothing changed since, so it is not retried; ${GALAXY_KEY_FETCHES_PER_DAY - result.used} call(s) left today for a manual fetch after the fix`, {
          at: result.last.at, code: result.last.code, httpStatus: result.last.httpStatus, ghiStatusCode: result.last.ghiStatusCode, requestUID: result.last.requestUID,
        });
        return tomorrow();
      default: { // 'failed'
        const e = result.error;
        const left = GALAXY_KEY_FETCHES_PER_DAY - result.used;
        logger.error(`scheduled getCurrentPubKey failed: ${e.message}`, {
          code: e.code, httpStatus: e.details?.httpStatus, ghiStatusCode: e.details?.ghiStatusCode, requestUID: e.details?.requestUID, left,
        });
        if (isTransient(e)) return retry();
        logger.error(`not retried: the same request would fail again; ${left} call(s) left today for a manual fetch after the fix`);
        return tomorrow();
      }
    }
  }

  function tick() {
    run().catch((e) => {
      if (e.details?.busy) return wait(60 * 1000, 'another process is fetching');
      // The store itself (unreadable, or this process may not write it).
      logger.error(`scheduled getCurrentPubKey could not run: ${e.message}`, { code: e.code, errorCode: e.details?.errorCode });
      return retry();
    });
  }

  tick();
  return { stop() { stopped = true; clearTimeout(timer); } };
}
