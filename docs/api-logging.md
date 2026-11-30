# External API call log

Every HTTP call this service makes to an insurer (or to anything else) is
recorded: request, response, error, timing, identifiers and a cURL command. No
integration has any logging code of its own for this, and a new one needs none.

- [Finding a call](#finding-a-call)
- [What a record holds](#what-a-record-holds)
- [Where it is stored](#where-it-is-stored)
- [What is masked](#what-is-masked)
- [Replaying a call](#replaying-a-call)
- [How it works](#how-it-works)
- [What it does not see](#what-it-does-not-see)
- [Tests](#tests)

## Finding a call

```bash
npm run logs:api -- --insurer iffco                          # today's IFFCO calls
npm run logs:api -- --insurer iffco --api proposal --failed
npm run logs:api -- --proposal FHP20261130U7                 # any day
npm run logs:api -- --transaction 087610
npm run logs:api -- --correlation NOVA-20261130-000117
npm run logs:api -- --date 2026-11-30 --error TIMEOUT
npm run logs:api -- --log 3f2a91c4 --full                    # everything about one call
npm run logs:api -- --log 3f2a91c4 --curl
npm run logs:api -- --help
```

`--insurer` and `--api` match part of a name. `--transaction`, `--proposal`,
`--correlation`, `--policy` and `--ref` (any of them) match a whole identifier
and search every day; without one, the search is today's (IST) unless `--date`,
`--from`/`--to`, `--days` or `--all` says otherwise. `--json` prints raw records
for `jq`.

The list shows one line per call: its log id (for `--log`), time, outcome,
insurer, API, HTTP status and duration, then the identifiers and the error.

## What a record holds

| Field | |
| --- | --- |
| `id`, `timestamp`, `timestampIst`, `durationMs` | |
| `service`, `serviceName`, `api`, `apiName`, `environment` | `iffco-tokio`, `IFFCO Tokio`, `proposal`, `Proposal` |
| `outcome` | `SUCCESS` or `FAILED` |
| `method`, `url` | |
| `request.headers`, `request.body`, `request.bodyBytes` | headers as they went out, the client's own included |
| `request.bodyText`, `response.bodyText` | the exact text, only when re-serialising `body` would not give it back (`1.10`, whitespace) |
| `request.maskedFields` | the path of every masked value |
| `request.decryptedBody` | Niva Bupa KYC only: what was inside the encrypted envelope |
| `response.status`, `.headers`, `.body`, `.finalUrl` | `response` is `null` when none arrived |
| `error` | `type`, `code`, `message`, `details`, `stack`, `cause`, `httpStatus` |
| `curl` | |
| `ids` | `transactionId`, `proposalId`, `correlationId`, `policyId`, `quoteId`, `kycId`, each a list |
| `origin` | our own request it was made for: `requestId`, `method`, `path`, `journeyId` |
| `callSite` | file and line in this codebase, caller first |
| `client`, `instance` | `axios` / `fetch` / `http`; host and pid |

`error.type` is one of `TIMEOUT`, `CONNECTION_ERROR`, `DNS_ERROR`, `TLS_ERROR`,
`NETWORK_ERROR`, `ABORTED`, `HTTP_ERROR` (status 400 and up), `BUSINESS_ERROR`
(the insurer rejected it inside an HTTP 200, as IFFCO Tokio, Chola, ICICI and FG
do) or `INTERRUPTED` (the process exited while waiting).

Each attempt of a retry is its own record. Attempts made for the same request of
ours share `origin.requestId`.

## Where it is stored

```
logs/api-calls/<YYYY-MM-DD, IST>/<insurer>.ndjson       one JSON record per line
logs/api-calls/<YYYY-MM-DD, IST>/<insurer>.1.ndjson     after 50 MB
```

Files, because this service runs without MySQL on purpose and a call made while
the database is down must be recorded too. `logs/` is gitignored; files are
created readable by the service's user only (on Linux).

| Variable | Default | |
| --- | --- | --- |
| `API_LOG_ENABLED` | `true` | |
| `API_LOG_DIR` | `logs/api-calls` | relative to the project |
| `API_LOG_RETENTION_DAYS` | `30` | older days are deleted |
| `API_LOG_MAX_FILE_MB` | `50` | |
| `API_LOG_MAX_TOTAL_MB` | `2048` | past it the oldest days go first, never today's |
| `API_LOG_MAX_BODY_KB` | `2048` | per body, after documents are left out |

`nivabupa_api_transactions` is unchanged and separate: one row per operation,
written by the controllers.

## What is masked

Before anything is written. Nothing turns it off.

| | Kept |
| --- | --- |
| Passwords, tokens, keys, OTPs, `Authorization`, cookies, every credential in the configuration | nothing (the scheme of `Authorization`, the names of cookies) |
| Logins, user and client ids | first 4 characters |
| Names, mobile, e-mail, PAN, Aadhaar and other ids, address, bank account, IFSC, income | the shape: `ABCDE1234F` → `XXXXX####X`, `Rahul  Shah` → `Xxxxx  Xxxx` |
| Date of birth | the year: `##/##/1988` |
| Pincode | first 3 digits |
| Height, weight, lifestyle and medical answers | the shape, or `[boolean]` |
| Policy PDFs, KYC scans (base64 or binary) | type, size and hash |

The shape shows what a rejection is usually about: a wrong format or length, a
stray space, a lower-case PAN, a number sent as text (`[number] ###`). A missing
value stays visibly missing. Product and partner codes, sums insured, premiums,
dates, city, state, relationship and every identifier are never masked.

Values are found by field name (`src/helpers/apiLogFields.helper.js`), by being
the same as one found elsewhere in the call or as a name in a recent call, and by
form. **A new insurer's sensitive field with an unusual name belongs in that
file**, with a line in the test.

## Replaying a call

`curl` holds the masked request, so before running it:

1. set the credential: `export AUTHORIZATION=…` (any masked header becomes a
   shell variable of its name)
2. fill in the values listed in `request.maskedFields`

## How it works

`src/apiLogRegister.js` is the first import of `src/server.js`. It installs the
hooks in `src/services/apiLogCapture.service.js`:

- **axios**, at its adapter: the body as serialised, the answer before parsing,
  each attempt. The client's own promise is returned untouched.
- **fetch** and **node:http / node:https**, for code that does not use axios. A
  call axios is already recording is not recorded again.

A hook only keeps references. `apiLog.service.js` builds the record after the
caller has its answer, one per event-loop turn, and `apiLogStore.service.js`
appends it asynchronously. If any of it fails, a warning is printed and the call
is unaffected. On exit, what is queued or still waiting is written synchronously.

Measured on a development PC: 0.1 ms added to a call; about 1 ms afterwards for a
proposal, 25 ms for a 200 KB answer, 50 ms for a 5 MB KYC upload.

The live scripts (`smoke:fg`, `smoke:icici`, `smoke:chola`, `smoke:premium`,
`uat:chola:apd`, `verify:live`, `replay:decresp`) preload it with `--import`.

> ⚠️ **Nothing `apiLogRegister.js` imports may read the configuration.** A program
> that sets a variable before loading it (a suite pointing at its mock,
> `uat-chola-apd.js` choosing APD) would silently get the value in `.env`, and the
> real insurers with it. It is read on the first call instead.
> `npm run test:api-log` checks this, and the register refuses any `test-*.js`.

## What it does not see

- **Galaxy Health bodies** are recorded as sent, which is encrypted: each request
  uses a one-off key this service does not keep. Headers, status, ids, error text
  and timing are readable. Niva Bupa KYC is decrypted.
- **Inbound calls**: payment returns and callbacks. They are requests to us.
- **What the buyer's browser does**: the insurers' hosted payment pages.
- **Streams**: `responseType: 'stream'`, server-sent events, a `Request` object's
  own body. The call is recorded, its body is not.
- **Redirects** are one record, with the last URL in `response.finalUrl`.
- `http2`, raw sockets, child processes. Nothing in `src/` uses them, and
  `npm run test:api-log` fails if something starts to.
- A process killed outright (`kill -9`, power) loses what was queued.

## Tests

`npm run test:api-log`: offline, against a local mock. It fails if an axios call
site in `src/services` produced no record, if `src/` starts using a client the
hooks do not see, or if any personal value or credential of any call it makes is
found on disk.
