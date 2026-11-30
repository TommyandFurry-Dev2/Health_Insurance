import crypto from 'node:crypto';

import { runWithApiLogOrigin } from '../helpers/apiLogContext.helper.js';

// Marks every outbound call made while serving this request with the request it
// was made for, so the external API call log can list a proposal's calls
// together (token, then proposal, then its retry). Reads the request, changes
// nothing in it, and adds no response header.
//
// The path only, never the query string: payment callbacks carry the outcome
// there.
export function apiLogContext(req, res, next) {
  const journeyId = req.headers['x-journey-id'];
  return runWithApiLogOrigin({
    requestId: crypto.randomUUID(),
    method: req.method,
    path: String(req.originalUrl || req.url || '').split('?')[0],
    ...(journeyId ? { journeyId: String(journeyId).slice(0, 80) } : {}),
  }, next);
}
