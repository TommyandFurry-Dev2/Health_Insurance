import { mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

// The frontend return page a payment asked for, kept between the request that
// starts the payment and the gateway callback that ends it. One store per
// insurer (services/nivabupaReturnTarget.service.js, services/fgReturnTarget.service.js).
//
// A gateway callback carries nothing of ours except the reference we sent the
// gateway, which it echoes back (Niva Bupa: uniqueReferenceId; Future Generali:
// TID). So the page the initiating frontend named has to be stored against that
// reference until the callback arrives.
//
// On disk, one small file per payment, and deliberately not:
//   * in memory: a restart between the payment starting and the callback, or a
//     second worker answering the callback, would send the buyer to the wrong
//     frontend;
//   * in MySQL: the journey tables are not there on every deployment. On UAT
//     (checked 2026-10-31) the schema has no nivabupa_journeys, so
//     nivabupa_api_transactions, which references it, was never created either,
//     and every write to it is dropped by safeSave.
// This process already writes into its working directory (captureCiphertext in
// controllers/payment.controller.js), and the directories are gitignored.
//
// Never throws. A failed write or read only means the buyer returns to the
// insurer's default return page, which is where every buyer went before
// frontends could choose.

// The file name is the reference, so only a value that cannot climb out of the
// directory is accepted. Niva Bupa application numbers are digits; our Future
// Generali TransactionIDs are letters and digits.
const SAFE_REFERENCE = /^[A-Za-z0-9_-]{1,80}$/;
const PRUNE_EVERY_MS = 60 * 60 * 1000;

/**
 * @param {object} options
 * @param {string} options.label   insurer name for log lines ("Niva Bupa")
 * @param {string} options.suffix  every file this store writes ends in it, and
 *   pruning touches nothing else, so a directory shared with other files (a
 *   misconfigured *_RETURN_TARGET_DIR) never loses anything that is not ours
 * @param {() => string} options.dir     read on every call, so config changes and tests apply
 * @param {() => number} options.ttlMs   how long a kept page counts
 */
function createReturnTargetStore({ label, suffix, dir, ttlMs }) {
  let lastPruneAt = 0;

  const returnTargetDir = () => resolve(dir());

  function fileFor(referenceId) {
    const reference = String(referenceId ?? '');
    return SAFE_REFERENCE.test(reference) ? join(returnTargetDir(), `${reference}${suffix}`) : null;
  }

  function isOurs(name) {
    return name.endsWith(suffix) || (name.includes(`${suffix}.`) && name.endsWith('.tmp'));
  }

  // Old files go once they can no longer be honoured, at most once an hour.
  // Leftover .tmp files from an interrupted write age out the same way.
  function pruneExpired(now = Date.now()) {
    if (now - lastPruneAt < PRUNE_EVERY_MS) return;
    lastPruneAt = now;
    try {
      for (const name of readdirSync(returnTargetDir())) {
        if (!isOurs(name)) continue;
        const file = join(returnTargetDir(), name);
        try {
          if (now - statSync(file).mtimeMs > ttlMs()) unlinkSync(file);
        } catch {
          // Gone already, or being replaced right now: either way not ours to keep.
        }
      }
    } catch (error) {
      console.error(`   ⚠️ could not prune old ${label} return pages: ${error.message}`);
    }
  }

  // True once the page is on disk. Written to a temporary file and renamed into
  // place, so a callback reading at the same moment never sees half a record,
  // and a repeated request for the same reference simply replaces it.
  function remember(referenceId, url) {
    const file = fileFor(referenceId);
    if (!file) {
      console.warn(`   ⚠️ return page not kept: "${referenceId}" is not a usable reference`);
      return false;
    }
    try {
      mkdirSync(returnTargetDir(), { recursive: true });
      const temp = `${file}.${process.pid}.tmp`;
      writeFileSync(temp, JSON.stringify({ referenceId: String(referenceId), url, savedAt: new Date().toISOString() }), 'utf8');
      renameSync(temp, file);
    } catch (error) {
      console.error(`   ⚠️ could not keep the return page for ${referenceId}: ${error.message}`);
      return false;
    }
    pruneExpired();
    return true;
  }

  // The page kept for this reference, or null: none kept, unreadable, or older
  // than the TTL. Not deleted on use, so a callback the browser re-submits
  // lands in the same place.
  function find(referenceId) {
    const file = fileFor(referenceId);
    if (!file) return null;
    try {
      const record = JSON.parse(readFileSync(file, 'utf8'));
      const savedAt = Date.parse(record?.savedAt);
      if (!Number.isFinite(savedAt) || Date.now() - savedAt > ttlMs()) return null;
      return typeof record.url === 'string' ? record.url : null;
    } catch (error) {
      if (error.code !== 'ENOENT') {
        console.error(`   ⚠️ could not read the return page for ${referenceId}: ${error.message}`);
      }
      return null;
    }
  }

  return { remember, find, dir: returnTargetDir, suffix };
}

export { createReturnTargetStore };
