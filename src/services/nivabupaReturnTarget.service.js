import config from '../config/env.js';
import { createReturnTargetStore } from './returnTargetStore.js';

// The frontend return page each Niva Bupa payment asked for, kept between
// POST /nivabupa/payment/initiate and the gateway callback.
//
// The callback carries nothing of ours except the unqPolicyNumber the gateway
// echoes back as uniqueReferenceId, so the page the initiating frontend named
// has to be stored against that number until the callback arrives. Why on disk,
// and what happens when a write or read fails: services/returnTargetStore.js.

// Every file this store writes ends in this, and pruning touches nothing else,
// so a directory shared with other files (a misconfigured
// NIVABUPA_RETURN_TARGET_DIR) never loses anything that is not ours.
const FILE_SUFFIX = '.nivabupa-return.json';

const store = createReturnTargetStore({
  label: 'Niva Bupa',
  suffix: FILE_SUFFIX,
  dir: () => config.nivabupa.payment.returnTargets.dir,
  ttlMs: () => config.nivabupa.payment.returnTargets.ttlHours * 60 * 60 * 1000,
});

// True once the page is on disk.
function rememberReturnTarget(referenceId, url) {
  return store.remember(referenceId, url);
}

// The page kept for this reference, or null.
function findReturnTarget(referenceId) {
  return store.find(referenceId);
}

function returnTargetDir() {
  return store.dir();
}

export {
  rememberReturnTarget,
  findReturnTarget,
  returnTargetDir,
  FILE_SUFFIX as RETURN_TARGET_FILE_SUFFIX,
};
