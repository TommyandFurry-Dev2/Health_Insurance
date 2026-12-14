import axios from 'axios';

import config from '../config/env.js';
import { indusindLog as logger, timeoutError, upstreamError } from '../helpers/indusind.helper.js';

// ─────────────────────────────────────────────────────────────────────────────
// The one HTTP primitive every IndusInd call goes through, on the same terms as
// galaxyHttp.service.js:
//
//   * per-attempt timeout             config.timeouts.indusind (INDUSIND_API_TIMEOUT_MS)
//   * retried                         network/timeout failures and HTTP 502/503/504,
//                                     nothing else
//   * backoff                         INDUSIND_RETRY_BASE_DELAY_MS × 2^(attempt-1)
//   * never throws on an HTTP status  the caller classifies it; only an EXHAUSTED
//                                     502/503/504 or a transport failure is raised
//   * maxRetries 0                    ProposalCreation: a retried proposal could
//                                     create a second proposal at IndusInd
//
// Nothing about the request is logged here but the operation, the status and
// the timing: bodies carry the channel's AuthToken and the buyer's KYC, and the
// subscription key travels in a header.
// ─────────────────────────────────────────────────────────────────────────────

const RETRYABLE_STATUSES = new Set([502, 503, 504]);
const RETRYABLE_CODES = new Set(['ECONNABORTED', 'ETIMEDOUT', 'ECONNRESET', 'ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED']);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let seq = 0;
function nextCorrelationId() {
  seq = (seq + 1) % 1e6;
  return `indusind-${Date.now().toString(36)}-${seq}`;
}

function isRetryable(error) {
  if (!error) return false;
  if (RETRYABLE_CODES.has(error.code)) return true;
  return Boolean(error.response && RETRYABLE_STATUSES.has(error.response.status));
}

/**
 * @param {{ opName: string, method?: string, url: string, headers?: object, data?: any,
 *           timeoutMs?: number, maxRetries?: number, responseType?: string,
 *           maxContentLength?: number }} options
 * @returns {Promise<import('axios').AxiosResponse & { correlationId: string, durationMs: number }>}
 */
export async function indusindRequest({
  opName = 'call',
  timeoutMs = config.timeouts.indusind,
  maxRetries = config.indusind.maxRetries,
  ...axiosOptions
}) {
  const correlationId = nextCorrelationId();
  const attemptsAllowed = Math.max(0, Number(maxRetries) || 0) + 1;
  const startedAll = Date.now();
  let lastError;

  const backoff = async (attempt) => {
    const delay = config.indusind.retryBaseDelayMs * 2 ** (attempt - 1);
    logger.debug(`${opName} retrying in ${delay}ms`, { correlationId, attempt });
    await sleep(delay);
  };

  for (let attempt = 1; attempt <= attemptsAllowed; attempt += 1) {
    const startedAt = Date.now();
    try {
      const response = await axios({
        timeout: timeoutMs,
        validateStatus: () => true,
        // Our own redirects only: a DownloadLink that redirects elsewhere is
        // refused by the caller's host check, not followed blindly.
        maxRedirects: 0,
        ...axiosOptions,
      });

      logger.info(`${opName} ← ${response.status}`, { correlationId, attempt, durationMs: Date.now() - startedAt });

      if (RETRYABLE_STATUSES.has(response.status)) {
        lastError = upstreamError(`IndusInd ${opName} answered HTTP ${response.status}`, {
          details: { httpStatus: response.status },
        });
        if (attempt < attemptsAllowed) {
          await backoff(attempt);
          continue;
        }
        break;
      }

      response.correlationId = correlationId;
      response.durationMs = Date.now() - startedAll;
      return response;
    } catch (err) {
      lastError = err;
      logger.warn(`${opName} ✕ transport error`, {
        correlationId, attempt, durationMs: Date.now() - startedAt, errorCode: err.code,
      });
      if (isRetryable(err) && attempt < attemptsAllowed) {
        await backoff(attempt);
        continue;
      }
      break;
    }
  }

  if (lastError && (lastError.code === 'ECONNABORTED' || lastError.code === 'ETIMEDOUT')) {
    throw timeoutError(`IndusInd ${opName} timed out after ${timeoutMs}ms`, {
      details: { errorCode: lastError.code, correlationId }, cause: lastError,
    });
  }
  if (lastError?.indusind) {
    lastError.details = { ...(lastError.details || {}), correlationId };
    throw lastError;
  }
  throw upstreamError(`IndusInd ${opName} could not be reached: ${lastError?.code || lastError?.message || 'unknown error'}`, {
    details: { errorCode: lastError?.code || null, correlationId },
    cause: lastError,
  });
}
