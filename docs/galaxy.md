# Galaxy Health Insurance (GHI) — Marvel, CBOS-GX V2

Moved here on 25 Nov 2026 from `novacred-insurance-integrations` (port 4002), which was never deployed. The encryption, key store, key rotation and scheduler logic moved unchanged; only the module syntax, the routes and the configuration files changed. The `GX_*` variable names are the same, so the old `.env` block copies across.

## Routes

Every route is also served under the `/health` alias (`/health/galaxy-health/...`).

| Route | GHI operation | Notes |
|---|---|---|
| `GET /galaxy-health/config/test` | — | Configured? Today's GHI key fetched? Names, host, dates and counts only. 503 until both hold. |
| `POST /galaxy-health/quickQuote` (`/quote`) | quickQuote | productCode defaults to `GXGLXYMRVL`; `GX_PRODUCER_CODE` fills `basicDetails.producerCode` when empty. |
| `POST /galaxy-health/saveFullProposal` (`/proposal`) | saveFullProposal | Creates a DRAFT proposal. The SPA sends productCode `GALMARVEL` (GHI UAT rejects `GXGLXYMRVL` here). |
| `POST /galaxy-health/createOrder` (`/issue`) | createOrder | Returns GHI's payment page (`returnUrl`) and `orderId`. txnAmount in paise. |
| `POST /galaxy-health/{upload,download,search}Document` | utils | Bodies passed through. |
| `POST /galaxy-health/ops/getCurrentPubKey` | getCurrentPubKey | `X-Ops-Key: <GX_OPS_KEY>`. One of GHI's 3 a day. Off (503) while `GX_OPS_KEY` is unset. |
| `POST /galaxy-health/ops/getNextPubKey`, `/ops/rotateKeys` | — | Same guard. |
| `GET /galaxy-health/ops/keys` | — | Same guard. Read only: key fingerprints, settings and the last fetch's outcome, to compare two machines. Sends nothing. |

Envelope (unchanged from port 4002, read by the SPA's `services/health/galaxy`):

- success `{ ok: true, provider: 'galaxy', operation, data, meta: { requestUID, statusCode, statusDescription } }`
- failure `{ ok: false, error: { code, message, provider, details } }`. 400 VALIDATION_ERROR, 401 UNAUTHORIZED (ops key), 503 CONFIG_ERROR (not configured, today's key missing, 3 fetches used), 502 UPSTREAM_ERROR / PARSE_ERROR, 504 TIMEOUT_ERROR, 500 CRYPTO_ERROR. For a GHI refusal, `details` carries GHI's `statusCode`, `statusDescription`, `requestUID` and, when GHI encrypted one, its decrypted answer `ghiResponse`, masked.

`meta.requestUID` is the id GHI support asks for. GHI's UAT success bodies carry none, so the one we sent is used.

## Payment result (after createOrder)

GHI asked (Ragul D, 25 Nov 2026) for our redirect URL, callback URL and token API. All three are this service's routes, reached through `/health` on the deployed host:

| What GHI configure | URL | Notes |
|---|---|---|
| Redirect (buyer's browser) | `https://healthinsurance.tommyandfurry.com/health/galaxy-health/payment/return` | GET or POST. 303 to the order's `/galaxy-return` page with `?ref=<orderId>` (or `GX_PAYMENT_FRONTEND_RETURN_URL`). |
| Callback (server to server) | `https://healthinsurance.tommyandfurry.com/health/galaxy-health/payment/callback` | `Authorization: Bearer <token>`; answers 200 `{"responseCode":"200","responseMessage":"Success"}`, 401 without a valid token. |
| Token API | `POST https://healthinsurance.tommyandfurry.com/health/galaxy-health/payment/token` | `{clientId, clientSecret}` or `{email, password}` (or Basic, or a form) → `{access_token, token_type:"Bearer", expires_in:3600}`. Each value may be sent plain or B64(ROT47(B64(value))) encoded, GHI's GH-CLIENT-CONTEXT transform. The credentials are `GX_PAYMENT_CLIENT_ID` / `GX_PAYMENT_CLIENT_SECRET`; since 27 Nov 2026 they are the UAT pair GHI gave us. |

- The SPA sends `frontendReturnUrl` (its `/galaxy-return` page) with createOrder. It's checked against the allowed origins, kept with the order in `data/galaxy-payments/orders` (git-ignored) and never sent to GHI.
- GHI haven't documented the callback's parameter names, method or encryption, so every redirect and callback is **captured as received** in `data/galaxy-payments/captures`. Credential values aren't kept; only the last 500 captures are. Each one is opened with four schemes in turn:
  1. GHI's API envelope (`encryptedData` + `apiKey` wrapped with our public key + `checkSum`);
  2. a static AES key, if GHI issue one (`GX_PAYMENT_AES_KEY`);
  3. GHI's redirect cipher (`GX_PAYMENT_REDIRECT_SALT` / `_IV`, GHI's mail of 7 Dec 2026). Fixed key and IV, so replayable: on a redirect it routes the buyer and sets no status;
  4. plain fields.
- A status is applied only when the result was decrypted with a verifiable scheme (1, 2) or arrived on the token-authenticated callback. A redirect's plain or redirect-cipher fields only route the buyer.
- Spec-format results (createOrder's field names): only GHI's four statuses are applied, CHARGED, PENDING_VBV, AUTHENTICATION_FAILED, AUTHORIZATION_FAILED. Any other value is recorded and changes nothing.
- GHI's own callback format (`functionCode: "Collection"`, below): only `SUCCESS` is applied, as CHARGED, and only when all of these hold. Otherwise it is recorded with the reason as its `note`, logged as a warning (`payment SUCCESS not applied: <note>`), and changes nothing:
  - it came on the token-authenticated callback (or a replay of one, below). On the redirect it is `unverified`, and a redirect never sets CHARGED;
  - `orderId` is the order's id (`order id missing` / `order id mismatch`);
  - `refNo` is the order's proposal number, createOrder's `referenceNo` (`proposal number missing` / `proposal number mismatch`);
  - `amount` is digits only and equals the order's createOrder `txnAmount` in paise (`amount missing` / `amount mismatch`). "3369.00" is a mismatch for a 336900 order;
  - `currency` is INR (`currency missing` / `currency mismatch`).

  Every other Collection status (FAILED, PENDING, even CHARGED) is `unknown status`: GHI haven't listed them, so none is guessed (open item 5). The order's `payment` keeps GHI's word as `ghiStatus: "SUCCESS"`, with `amountUnit: "paise"`, `paymentType`, `pgName`, `functionCode` and `channelId`; the event says `appliedAs: "CHARGED"`.
- A result is matched to an order by its order id. Only a result with **no** order id is matched by proposal number (the newest order for it). An order id this server never created matches nothing: it is captured and logged as "not matched", and no other order of the same proposal changes.
- Every matched result is recorded on the order (`events`, the last 50) with `applied` and, when it changed nothing, a `note`: `unverified`, `no status`, `unknown status`, `not a callback`, a Collection check above, `duplicate` (the status the order already has: the first result's payment details are kept) or `already CHARGED` (a later result never overwrites a payment; logged as a warning, as is a second CHARGED with a different payment id). Repeated callbacks are therefore safe.
- Refused callbacks (401, 400, 415) are logged with their capture file.
- **Bodies are read raw.** On the callback and redirect, every body is read as raw bytes first, so it is captured byte for byte before anything is decided about it. It is then decoded by its declared Content-Type: `application/json`, `application/x-www-form-urlencoded` or `text/*`.
- **The callback answers:**

  | Case | Answer | Stored? |
  |---|---|---|
  | Authenticated, readable body | 200 `{"responseCode":"200","responseMessage":"Success"}` | yes |
  | No valid Bearer token | 401 `UNAUTHORIZED` | yes |
  | No body and no query | 400 `EMPTY_PAYLOAD` | yes |
  | Declared JSON but invalid | 400 `MALFORMED_JSON` | yes |
  | Any other Content-Type, or none | 415 `UNSUPPORTED_CONTENT_TYPE` | yes |
  | Over `GX_JSON_BODY_LIMIT` | 413 `PAYLOAD_TOO_LARGE` | no |
  | Body cut off | 400 `BODY_NOT_READ` | no |
  | Capture could not be written | 500 `NOT_STORED` | no |

  The 200 body is exactly GHI's, nothing added: GHI asked for it on 16 Dec 2026 (Ragul D, "as per the specification document"; GHI's API kit has no Collection callback spec, and until then we answered `{"status":"SUCCESS","message":"Received"}`). Refusals use the same keys: `{responseCode, responseMessage, errorCode, reference}`, `responseCode` being the HTTP status as a string and `reference` the capture's name when the callback was stored. A 200 means stored and readable, not that the status was applied: an unmatched result is logged as a warning.
- **The redirect never refuses.** Any body sends the buyer on (303). With no `/galaxy-return` page known, the buyer gets a neutral page that claims no payment outcome. That happens when the order wasn't matched and `GX_PAYMENT_FRONTEND_RETURN_URL` is unset, or isn't an allowed origin's `/galaxy-return` page.
- `GET /galaxy-health/payment/status/:orderId` is what `/galaxy-return` reads, by GHI's order id (the page's `?ref=`). No personal data, no login.
  - 400 `INVALID_ORDER_ID`: not letters, digits, `-` or `_` (1–80 characters). 404 `NOT_FOUND`: no such order on this server.
  - 200 `data`: `orderId`, `proposalNumber`, `status` (CREATED until a verified result, then GHI's own), `amount` (the order's own amount in rupees, from createOrder's paise), `payment` (the result that set the status, as GHI sent it, or null), `policy` (see below), `createdAt`, `expireDateTime`, `lastEventAt` (last callback, payment or policy, or redirect), `lastCallbackAt` (last payment callback).
  - `policy` is null until GHI's policy callback records one on the order ([Policy number](#policy-number-ghis-policy-callback)), then `{policyNumber, startDate, endDate, receivedAt}`. GHI's callback carries no dates, so `startDate` / `endDate` are null. It is never derived from the payment. Until it comes, a CHARGED order is "paid, policy issuance pending", and My Policies holds it as paid without sending it (it lists only policies with a number). The SPA's `/galaxy-return` page shows the policy as issued once `status` is CHARGED and `policy.policyNumber` is set.
### GHI's callback, as sent (UAT, 7–9 Dec 2026)

Not in GHI's spec. Every UAT payment of 7–9 Dec 2026 produced the same request, about 20 s after GHI's redirect:

- `POST`, `Content-Type: application/json`, `User-Agent: Java-http-client/21.0.4`, with a valid Bearer token from our token API.
- A plain JSON body (not encrypted), in this shape (ids replaced here):

  ```json
  {"functionCode":"Collection","channelId":"2522","orderId":"<our createOrder orderId>","amount":336900,"currency":"INR","status":"SUCCESS","paymentDate":"2026-12-09 15:22:36","paymentType":"DEBITCARD","pgName":"GHI_UAT_BILLDESK","refNo":"<proposal number>","bankReferenceNo":"ABC123"}
  ```

- `amount` is a JSON number in **paise**: 336900 for a ₹3,369 order. `paymentDate` is IST. There's no payment id and no policy number.

Before this format was read, those callbacks were recorded as `unknown status` and their orders stayed CREATED, although GHI's redirect for each one said CHARGED. The exact body is a fixture in `scripts/test-galaxy.js` (section R).

### Replaying stored callbacks

`scripts/galaxy-reapply-callbacks.js` re-reads callbacks GHI already sent, from `captures/`, under today's rules. It's for orders whose authenticated callback came before the service understood it. It never contacts GHI.

- Only a callback the order's own event shows was **authenticated** (`via: "callback"`, `trusted: true`) is considered. A capture keeps no token, so that event is the proof. A refused (401) callback, a redirect or another order's capture is refused.
- It runs the same checks as the live callback, so a mismatch is reported as `not applied: <reason>`.
- It's a **dry run** unless `--apply` is given, and then it writes only what the dry run said "would apply".
- An applied replay writes the order as the live callback would, except for three things:
  - `via` is `"replay"`;
  - `payment.receivedAt` is when GHI's callback really came, and `payment.appliedAt` is when it was applied;
  - `lastCallbackAt` / `lastEventAt` still show GHI's times.

  My Policies is told of the payment as from a live callback. Running it again changes nothing (`duplicate`).

On the server, run it from the app folder as the service's user:

```sh
node scripts/galaxy-reapply-callbacks.js                       # dry run: every order not CHARGED with an authenticated callback
node scripts/galaxy-reapply-callbacks.js --order <orderId>     # dry run for one order
node scripts/galaxy-reapply-callbacks.js --order <orderId> --apply
```

Other options: `--store <dir>` uses another payment store (default `GX_PAYMENT_STORE_DIR`, else `data/galaxy-payments`), and `--json` prints the report as JSON. Exit 0 = ran; 2 = bad arguments.

## Policy number (GHI's policy callback)

GHI's "Proposal Consumer Callback" spec (DRAFT, received 14 Dec 2026): once a paid proposal is converted to a policy, GHI call us with the policy number. On UAT GHI convert proposals by hand (GHI mail, 12 Dec 2026), so the callback comes whenever they do.

| What GHI configure | URL | Notes |
|---|---|---|
| Policy callback | `POST https://healthinsurance.tommyandfurry.com/health/galaxy-health/policy/callback` | `Authorization: Bearer <token>`, JSON `{referenceNo, policyNo, orderId?, refId?}` → 200 `{"statusCode":"200","statusDescription":"OK"}`. |
| Its token API | `POST https://healthinsurance.tommyandfurry.com/health/galaxy-health/policy/token` | The payment token API (same credentials, same tokens) answering in the spec's shape: `{"statusCode":"200","statusDescription":"OK","access_token":"…","expires_in":3600,"token_type":"Bearer"}`. GHI send `{email, pwd}`, each B64(ROT47(B64(value))). |

- **One token API.** A token from `/policy/token` or `/payment/token` is accepted by both callbacks. `/payment/token`'s reply is unchanged, because GHI's payment callback already reads it.
- **The fields.** `referenceNo` is the reference passed to createOrder: our proposal number (`Q…`). `policyNo` is GHI's policy number. Both are required: letters, digits, `/ . _ -`, at most 50 characters. `orderId` and `refId` are optional. Names are read in any case, and `refNo` / `proposalNo` / `policyNumber` are read too (GHI's payment callback used `refNo` where its spec said otherwise).
- **Which order.**
  - With `orderId`: that order, which must be for `referenceNo`.
  - Without it: the proposal's CHARGED order (the newest), else its newest order.
  - `refId`, when both sides have one, must be the order's.
- **What it does.** Captures the request first, like the payment callback (`…-policy-….json` in `captures/`). Then it records `policy` on the order and an event (`via: "policy-callback"`), and sends the policy to My Policies as issued (`GALAXY_POLICY_ISSUED`, under the order id, with the buyer from createOrder). A policy for an order not marked paid is still recorded, because GHI issued it, and is logged as a warning: check the payment with GHI.
- **Once recorded it is kept.** The same number again is a `duplicate` (200, nothing changes, not sent again). A different number for that order is refused (409) and logged, for a person to check with GHI.
- **The answers**, all in GHI's shape `{statusCode, statusDescription, errorCode, reference}`. `statusCode` is the HTTP status as a string; `reference` is the capture's name.

  | Case | HTTP | `errorCode` | Stored? |
  |---|---|---|---|
  | Recorded, or the same number again | 200 | — | yes |
  | No valid Bearer token | 401 | `UNAUTHORIZED` | yes |
  | `referenceNo` / `policyNo` missing or malformed | 400 | `INVALID_FIELDS` | yes |
  | Empty body / invalid JSON | 400 | `EMPTY_PAYLOAD` / `MALFORMED_JSON` | yes |
  | Another Content-Type | 415 | `UNSUPPORTED_CONTENT_TYPE` | yes |
  | No order for that `referenceNo` (or `orderId`) on this server | 404 | `NOT_FOUND` | yes |
  | `orderId` of another proposal, another `refId`, or another policy number already recorded | 409 | `CONFLICT` | yes, plus an event on the order |
  | Over `GX_JSON_BODY_LIMIT` / body cut off | 413 / 400 | `PAYLOAD_TOO_LARGE` / `BODY_NOT_READ` | no |
  | Capture could not be written | 500 | `NOT_STORED` | no |

## The daily key (read before running anything)

- GHI issues a new public key every IST day (05:00 UAT, 00:00 production). It may be fetched from 05:05 / 00:05, at most **3 times a day**. Business calls are refused (503) until today's key is in the store.
- Every `getCurrentPubKey` also registers a **new NovaCred key with GHI**, which breaks every other key store. So: **one key store and one scheduler per GHI environment**. Never run two processes with `GX_KEY_SCHEDULER=true` against the same GHI environment, and never copy a store and then fetch from both.
- The store is `GX_KEY_STORE_DIR` (default `./data/galaxy-keys`, git-ignored). It holds NovaCred's RSA **private** keys: keep it on disk a deploy does not overwrite, and back it up like a secret.
- Everything is in one file, `gx-keystate.json`, replaced whole on every change. The user the service runs as must be able to write the **folder**. The separate `.pem`/`.key` files of the first version are read until the state file exists, then never again, and are never written. After that, rolling back to a version before this one brings back their old keys: only do it with `GX_KEY_SCHEDULER=false`.
- `GX_KEY_SCHEDULER=true` fetches at `GX_KEY_REFRESH_AT` (IST) each day, and at start-up when today's key is missing and that time has passed. Several processes on the same store send one fetch between them (`gx-fetch.lock`).

### Which key a fetch uses ("GHI Public key steps")

| | apiKey wrapped with | GHI wraps the reply with |
|---|---|---|
| First fetch of a day | the last key GHI returned (the static key before the first ever) | our key of the previous day (A) |
| **Repeat** the same day | **that same key again (X), never the one just received** | A again, not the key sent in the first fetch |
| Business calls | today's key (Y) | the key sent in the latest successful fetch (B) |

Until 30 Nov 2026 a repeat used Y, and GHI refused it with `CBOS-GXSEC-401`.

### When a fetch fails

| What happened | Sent again by the scheduler? |
|---|---|
| Timeout, network failure, 5xx, or the process died while waiting | after `GX_KEY_RETRY_MINUTES`, also across restarts, while the day's 3 last |
| GHI refused it (401), or its answer could not be used | not that day, also not after a restart, unless a setting or the key it was sent with changed. By hand: `POST /ops/getCurrentPubKey` |
| The key store cannot be read or written | nothing was sent or counted; tried again every `GX_KEY_RETRY_MINUTES` |

`config/test` shows the last outcome (`keys.lastFetch`) and whether the folder is writable (`keys.storeWritable`).

## Local and deployed ownership

On 25 Nov 2026 the GHI UAT key store was copied from port 4002 (`certs/galaxy`) into this service's `data/galaxy-keys`. Port 4002 was stopped and its `GX_KEY_SCHEDULER` set to `false`. From then on, this service (on the machine that has the store) owns the GHI UAT keys.

Moving ownership to another machine: switch the scheduler off here, `npm run galaxy:keys -- export <file>`, stop the other service, place the file there as `gx-keystate.json` in its key store folder (SFTP/SCP only: it holds private keys; owner = the service's user, mode 600), turn the scheduler on there, start it, and delete the copies. Do it right after a successful fetch, not around 05:05 IST. `npm run galaxy:keys -- status` on both machines shows whether they match.

## GHI's data dictionary

`src/constants/galaxy/GALMARVEL_Data_Dictionary.json` is GHI's `GALMARVEL_Data_Dictionary.ods` (sheet `DATA_GXGLXYMRVL`) transcribed verbatim, with the .ods sha256 recorded. `helpers/galaxyDictionary.helper.js` indexes it. Before each quickQuote, `checkQuickQuote` logs:

- the mandatory fields that are empty, including `deductibleOptions` / `deductiblePerClaim`, which the spec marks optional but GHI UAT needs;
- the codes the dictionary does not list.

It is information only: nothing is refused on it.

## Tests

`npm run test:galaxy-keys` tests the key exchange against a simulator that enforces GHI's rules, with real separate processes. `npm run test:galaxy` refuses to run unless it is really on its own mock and temporary folders (never preload anything that loads `src/config/env.js`: on 30 Nov 2026 that sent the suite to real GHI UAT and rotated the real keys). It runs offline against a mock GHI gateway that speaks the real wire format (RSA-OAEP-SHA256 key wrap, AES-256-GCM with a 32-byte IV, SHA-256 checkSum). No request leaves the machine. `npm run verify` checks that the routes are registered.

## Open with GHI

1. Confirm `GALMARVEL` as saveFullProposal's product code.
2. Our own branch and fulfiller codes. UAT accepts GHI's samples, 33501 / TRICHY3 / GHI00567.
3. The benefits-list size limit.
4. Member-level premium 4,785 against policy-level 4,055.
5. The payment **callback**. GHI's callback has been seen (above), so these questions are about what hasn't been seen yet:
   - every `status` value of the Collection format besides `SUCCESS` (failed, pending, cancelled, refunded), so they can be applied rather than only recorded;
   - every `functionCode` value besides `Collection`;
   - whether a payment id will be sent;
   - whether GHI retry a callback that doesn't get a 200, and how often;
   - whether GHI can resend the callback for an order whose first one was refused with 401 before our token API accepted their credentials (7 Dec 2026; order id shared with GHI directly).

   The redirect is solved: since 7 Dec it decrypts to our order id. It's never trusted for a status.
6. The **policy callback** (spec received 14 Dec 2026, handled above). Still open:
   - the token response: the spec's list says `token` / `tokenExpiry` (minutes), its sample `access_token` / `expires_in`. We answer as the sample;
   - whether GHI retry a policy callback that doesn't get a 200 (404 / 409), and how often;
   - whether a policy's start and end dates, or the policy PDF (`searchDocument` / `downloadDocument`), can be had once it is issued.
7. Whether `amount` is always in paise. On the Collection callback it was paise on every UAT payment (336900 for ₹3,369) and is now checked against the order. On the spec-format result (the redirect) the unit is unknown, so it's shown as received and not compared.
