import config from '../config/env.js';
import { createReturnTargetStore } from './returnTargetStore.js';

// The frontend return page each Future Generali payment asked for, kept between
// POST /future-generali/payment/session and FG's gateway callback.
//
// FG's callback carries nothing of ours except the TransactionID we put on the
// payment form, which their gateway echoes back as TID. So the page the
// initiating frontend named is stored against that TransactionID until the
// callback arrives. Why on disk, and what happens when a write or read fails:
// services/returnTargetStore.js.

const FILE_SUFFIX = '.fg-return.json';

const store = createReturnTargetStore({
  label: 'Future Generali',
  suffix: FILE_SUFFIX,
  dir: () => config.fg.returnTargets.dir,
  ttlMs: () => config.fg.returnTargets.ttlHours * 60 * 60 * 1000,
});

// True once the page is on disk.
function rememberFgReturnTarget(transactionId, url) {
  return store.remember(transactionId, url);
}

// The page kept for this TransactionID, or null.
function findFgReturnTarget(transactionId) {
  return store.find(transactionId);
}

function fgReturnTargetDir() {
  return store.dir();
}

export {
  rememberFgReturnTarget,
  findFgReturnTarget,
  fgReturnTargetDir,
  FILE_SUFFIX as FG_RETURN_TARGET_FILE_SUFFIX,
};
