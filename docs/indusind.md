# IndusInd General — Health Infinity (2824), Health Gain (2888)

Built from IndusInd's integration kit (`IndusInd_Health_Integration.zip`, received December 2026). The kit documents IndusInd's "SmartZone" APIs behind Azure API Management on one host, `https://api.brobotinsurance.com`, which it calls UAT. The kit masks every credential (`XXXXXX`); the UAT set came separately. `npm run test:indusind` tests this service offline against a local mock in the kit's sample shapes; what has been checked against IndusInd's UAT is under [UAT results](#uat-results-9-dec-2026).

| Product | Code | Plans |
|---|---|---|
| Health Infinity | 2824 | 84 |
| Health Gain | 2888 | 100, 101, 102 |

## Routes

Every route is also served under the `/health` alias (`/health/indusind/...`).

| Route | IndusInd operation | Notes |
|---|---|---|
| `GET /indusind/config/test` | — | Configured? Names, host, pincode master and store status only. 503 until the five required values are set. |
| `GET /indusind/masters` | — | The kit's masters: products, plans and sums insured, relationships, occupations, states, genders, marital status, tenures. |
| `GET /indusind/pincode/:pin` | — | StateID / DistrictID / CityID for a pincode, from `INDUSIND_PINCODE_MASTER_FILE`. 503 without the file, 404 for an unknown pincode. |
| `POST /indusind/health-infinity/coverage` | CoverBenefitsForHealth | Infinity only. The method isn't documented; it's sent as a POST because the kit documents a request body. |
| `POST /indusind/health-infinity/premium` | PremiumCalulationForHealthInfinity | `IsQuickquote: "true"` for a quick quote. |
| `POST /indusind/health-gain/premium` | PremiumCalulationForHealth | Same. |
| `POST /indusind/health-infinity/proposal` | ProposalCreationForHealth (HealthInfinityAPIService) | Creates a proposal (`ProposalNo`). **Never retried.** |
| `POST /indusind/health-gain/proposal` | ProposalCreationForHealth (Services) | Same. |
| `POST /indusind/ckyc` | Verify_CKYC_Details | Returns the verdict and a `kycToken`. If KYC isn't verified, it also returns IndusInd's document-upload page (`Endpoint_2_URL`). |
| `ALL /indusind/kyc/return` | — | ⚠️ `INDUSIND_KYC_RETURN_URL`. IndusInd's document-upload page posts its result here with our `UNIQUEID`. Always answers with a 303 to the website. |
| `GET /indusind/kyc/result/:token` | — | VERIFIED / DOCUMENTS_NEEDED / DOCUMENTS_PENDING / REJECTED. |
| `POST /indusind/payment/session` | — | Builds IndusInd's payment page URL (a browser GET). Needs a remembered proposal and a VERIFIED `kycToken`. |
| `ALL /indusind/payment/return` | — | ⚠️ `INDUSIND_PAYMENT_RETURN_URL` (`Responseurl`). IndusInd append `?Output=…` and send the buyer here. Always a 303. |
| `GET /indusind/payment/result/:token` | ProposalStatusForEndorsement | What `/indusind-return` reads. It asks IndusInd for the proposal's status at most every `INDUSIND_RECHECK_MIN_SECONDS`. |
| `GET /indusind/payment/result/:token/document` | DownloadScheduleLink → DownloadLink | The policy schedule PDF, after issuance only (409 before). |

The four routes the kit documents are the quote, proposal, CKYC and schedule calls. The rest are this service's own.

**Envelope** (the same one the other insurer routers use):
- On success: `{ ok: true, provider: 'indusind', operation, data, meta: { traceId, correlationId } }`.
- On failure: `{ ok: false, error: { code, message, provider, details } }`. The codes:
  - 400 VALIDATION_ERROR: checked before anything is sent;
  - 404 NOT_FOUND;
  - 409: `KYC_NOT_VERIFIED`, `NOT_ISSUED`;
  - 422 INDUSIND_REJECTED: IndusInd's `ErrorMessages.ErrMessages`, with `details.errorCode`;
  - 502 UPSTREAM_ERROR / PARSE_ERROR;
  - 503 CONFIG_ERROR: names the missing variable;
  - 504 TIMEOUT_ERROR.

Credentials:
- The body's `UserID`, `SourceSystemID` and `AuthToken` are always this service's own; anything a caller sends there is overwritten.
- IndusInd echo those values back in their answers, and we strip them before replying.

## The customer journey

1. **Quote.** Premium (and coverage for Infinity) with `IsQuickquote: "true"`. Nothing is created at IndusInd.
2. **Proposal.** The full body: `ClientDetails`, `InsuredDetailsList`, `RiskDetails`, `NomineeDetails`, `Policy`. IndusInd answer with `Policy.ProposalNo` and `Premium.FinalPremium`; the service remembers both, and the payment amount is always this `FinalPremium`, never a value from the browser.
   - An NSTP answer has non-empty `ErrorMessages.ReferalMessages` and still carries a ProposalNo. It is a success: the buyer sees the referral text as `data.referral`.
3. **KYC.** `POST /indusind/ckyc` with PAN (or another ID), DOB, gender, pincode and name.
   - The service sets `UNIQUEID` (ours, `TF…`) and `ReturnURL`; the caller can't set either.
   - If KYC isn't verified, the buyer goes to `Endpoint_2_URL`, IndusInd's document-upload page. That page posts back to `/indusind/kyc/return`, and the website reads the outcome with its `kycToken`.
4. **Payment.** `POST /indusind/payment/session` with `{proposalNo, kycToken, panNo?, frontendReturnUrl?}` returns `paymentUrl`. The URL carries the parameters `payment_API_Online.docx` documents:
   - `ProposalNo`, `userID`, `ProposalAmount`, `PaymentType=1` and `Responseurl`;
   - `CKYC`: the CKYC number, or our UNIQUEID after a document upload, with `IsDocumentUpload` set accordingly;
   - `PanNo`, and `IsForm60` (true only with no PAN);
   - `subscription-key`.
5. **Return.** IndusInd send the buyer to `Responseurl?Output=Status|PolicyNumber|TransactionNumber|Optional|Gateway|ProposalNo|TxnStatus|`. The service records it and sends the buyer on (303) to `/indusind-return`, with nothing in the URL.
6. **Result.** `/indusind-return` calls `GET /indusind/payment/result/:token`.
   - The answer has a `status` of `pending`, `confirming`, `failed` or `issued`.
   - A payment counts as issued **only when ProposalStatus shows a PolicyNumber**. The `Output` string comes back through the buyer's browser, so it can be forged; it's shown only as `reported`.
7. **Policy schedule.** On first issuance the service calls DownloadScheduleLink in the background and fetches the PDF from the DownloadLink. It then stores the PDF encrypted in `health_policy_documents` and serves it at `/document`.
   - The DownloadLink must be https on a host in `INDUSIND_DOCUMENT_HOSTS`; nothing else is fetched.

### Why the website holds tokens, not ProposalNos

ProposalNos are sequential (`R` + 11 digits), so they are easy to guess. The website reads every outcome with the session token it was given. IndusInd never see that token, and only its SHA-256 is stored.

## Storage

- **Session files** in `INDUSIND_STORE_DIR` (`data/indusind`, gitignored): one small JSON file per proposal, KYC attempt and payment session. With them, the flow works on a deployment without the purchase tables.
  - The CKYC number and KYC person details are encrypted with `HEALTH_DATA_ENC_KEYS`. Without those keys the person details aren't kept at all.
- **Purchase store** (migration `015_create_health_indusind_tables.sql`, on top of 008–014):
  - `health_purchases` and the shared customer, member, payment, policy and document tables, with insurer `INDUSIND`;
  - IndusInd's own tables: `health_indusind_proposals`, `_kyc`, `_payments`, `_policies` and `_api_logs`.
  - It's written only when the store is enabled (`HEALTH_DATA_ENC_KEYS`, `HEALTH_DATA_HASH_KEY`, MySQL) **and** migration 015 is applied. Otherwise it is skipped with one warning, and the flow is unaffected.
  - **015 hasn't been applied to any database.**
- **API audit** (`api_transactions`): one row per call, credentials stripped and masked.
  - The CKYC exchange and the KYC return are recorded as a *description* (which fields were given, the verdict), never their values, because their field names (`PERM_LINE1`, `MOB_NUM`, `id_num`, …) escape key-based masking.
- **External API call log** (`logs/api-calls/<date>/indusind-general.ndjson`): every call, masked.
- **My Policies:** the buyer is sent after a successful proposal (`INDUSIND_PROPOSAL_BUYER`) and the policy number on issuance (`INDUSIND_POLICY_ISSUED`), through `services/policyAdapters.js`.
  - **The PDF in My Policies** needs `feature/health-policy-pdf` (c1c1bd8), which isn't merged. Once it is, add one FETCHER line to `policyDocument.service.js`:

    ```js
    indusind: ({ policyNumber }) => indusindApi.fetchPolicyPdf(policyNumber),
    ```

## UAT results (9 Dec 2026)

Checked live against IndusInd's UAT, through this service, with the website's own request bodies (made-up people):

| Call | Result |
|---|---|
| Health Infinity premium | Works, individual and floater. The website's body for the same person as IndusInd's own working request (Pune 411004, ₹10 lakh) priced identically: ₹5,356, basic ₹7,418, zone B. |
| Health Gain premium | Works for ₹10 lakh and above. ₹3 lakh is refused ("Please enter valid Sum Insured") and ₹5 lakh too ("Proposal cannot be completed Online for Sum insured 5 lakhs"), so the website quotes ₹10 lakh when no cover is picked. |
| Health Infinity proposal | Works: proposal R09122601976 created (₹7,083). |
| Health Gain proposal | Works: proposal R09122602007 created (₹8,941). |
| Verify_CKYC_Details | Answers. A made-up PAN isn't verified and comes back with IndusInd's document-upload page, which the website offers. |
| Payment page, ProposalStatus, DownloadScheduleLink | Not yet called: they need a proposal with verified KYC. |

What IndusInd's UAT turned out to need beyond the kit's mandatory-field sheets (the website sends all of it):
- **Every call:** `Policy.Branch_Code`. The website sends `ExternalSystemID` "1", as IndusInd's working request does; "0" (the kit's samples) also works.
- **Infinity premium:** `ClientDetails` `MaritalStatusID`, `Nationality`, `OccupationID` and `StateID`; `lstChargeableAddonsHI`; `PreviousInsuranceDetails`. The zone, and so the price, follows the **pincode**: the StateID must be there, but its value doesn't change the price (Mumbai priced zone A with Maharashtra's or Gujarat's ID; Pune zone B with the state alone or with its full IDs). So the website sends the PIN's India Post state until the pincode master arrives.
- **Gain premium:** `RiskDetails.HealtExtension` and `PolicyDiscount`. It prices from the pincode alone.
- **Both proposals:** IndusInd's `StateID`, `DistrictID` and `CityID` ("Communication CityID Mandatory", "Customer District is required"), which only the pincode master gives, and `ClientDetails.AnnualIncome` (Infinity: "Customer Annual Income is required"; the website asks for it). IndusInd also refuse a sequential mobile number such as 9876543210.
- **Gain proposal:** "IsChecked is mandatory" is satisfied by `PermanentAddress.IsPermanentSameasCommAddr` together with `NomineeAddress.IsNomineeSameasCommAddr` (present, whatever their value), then each insured's `Nationality` ("Nationality is mandatory at insured"). The website sends "true" for both flags, since both addresses are the communication address, and `Nationality` "1" with `CountryofResidence` "2", as every Gain sample does.

## Configuration

All names are in `.env.example`; `npm run verify` and the boot report describe them without printing values.

| Variable | Required | Notes |
|---|---|---|
| `INDUSIND_BASE_URL` | yes | `https://api.brobotinsurance.com` (UAT). Production host: not in the kit. |
| `INDUSIND_USER_ID`, `INDUSIND_SOURCE_SYSTEM_ID`, `INDUSIND_AUTH_TOKEN` | yes | In every body. `userID` is also on the payment URL. |
| `INDUSIND_SUBSCRIPTION_KEY` | yes | Sent as the `Ocp-Apim-Subscription-Key` header (`INDUSIND_SUBSCRIPTION_KEY_HEADER`), as `Subscription-Key` to Verify_CKYC_Details only (`INDUSIND_CKYC_SUBSCRIPTION_KEY_HEADER`), and as the `subscription-key` URL parameter (`INDUSIND_SUBSCRIPTION_KEY_PARAM`). IndusInd's UAT gateway answers any other header name 403, like no key (checked 3 Dec 2026). |
| `INDUSIND_SECURE_AUTH_TOKEN` | no | DownloadScheduleLink. Unset = AuthToken is sent. |
| `INDUSIND_PAYMENT_RETURN_URL`, `INDUSIND_KYC_RETURN_URL` | for payment / CKYC | `https://<host>/health/indusind/payment/return` and `…/kyc/return`, with no query string. |
| `INDUSIND_FRONTEND_RETURN_URL`, `INDUSIND_FRONTEND_KYC_RETURN_URL` | recommended | The website's `/indusind-return` and `/indusind-kyc-return` pages, used when a session named none. |
| `INDUSIND_FRONTEND_RETURN_ORIGINS` | no | Falls back to `NIVABUPA_FRONTEND_RETURN_ORIGINS`. |
| `INDUSIND_PINCODE_MASTER_FILE` | for proposals | See below. Quotes don't need it. Unset in UAT = the kit's PIN codes. |
| `INDUSIND_ENVIRONMENT` | no | `uat` (default) or `production`. Labels stored rows only. |
| `INDUSIND_DOCUMENT_HOSTS` | no | Default `reliancegeneral.co.in` (the sample DownloadLink's host) plus the API host. |
| `INDUSIND_PROPOSAL_TIMEOUT_MS` | no | Default 90000. ProposalCreation alone: IndusInd's UAT had not answered a proposal after 30 s on 19 Dec 2026, while quotes took 3-4 s. Never retried; keep it under the website's 100 s. |
| `INDUSIND_STORE_DIR`, `_SESSION_TTL_HOURS`, `_RECHECK_MIN_SECONDS`, `_API_TIMEOUT_MS`, `_DOCUMENT_TIMEOUT_MS`, `_MAX_RETRIES`, `_RETRY_BASE_DELAY_MS`, `_INBOUND_BODY_LIMIT`, `_MAX_DOCUMENT_BYTES`, `_DEBUG` | no | Defaults are in `src/config/defaults.js`. |

Retries cover only transport failures and 502/503/504. A proposal is never retried, because a retry could create a second one.

### Pincode master (`INDUSIND_PINCODE_MASTER_FILE`)

A proposal needs IndusInd's `StateID`, `DistrictID` and `CityID` (and possibly `AreaID`) in `ClientDetails.ClientAddress.CommunicationAddress`. The kit refers to a "Pin code Master" and a "City Master" but doesn't contain them; it has only the 40 states. Convert IndusInd's file to CSV with this header (case-insensitive, quoted fields allowed):

```
pincode,stateId,stateName,districtId,districtName,cityId,cityName
400013,21,Maharashtra,321,Mumbai,238881,Mumbai
```

One pincode may have several rows (cities); `GET /indusind/pincode/:pin` returns them all. Rows without a 6-digit pincode or with a non-numeric state, district or city ID are skipped, with one warning saying how many. The file is re-read when it changes.

**UAT without a file.** While `INDUSIND_PINCODE_MASTER_FILE` is unset and `INDUSIND_ENVIRONMENT` is `uat`, the service uses `src/constants/indusind/pincode-master-uat-kit.csv`. It holds only the PIN codes whose StateID, DistrictID and CityID IndusInd's own kit samples carry (the Infinity premium and proposal logs and the Gain proposal logs): 123401, 370001, 395004, 400001, 400013, 516293 and 560077. The state names come from the kit's state master; the samples give no district or city names, so those columns are empty. One Gain sample pairs 400013 with StateID 13 (Haryana); the file keeps 21 (Maharashtra), which every other 400013 sample uses. So a UAT proposal can be made for those PIN codes only; other PINs can still be quoted. Boot says so, and `config/test` shows `pincodeMaster.source: "uat-kit"`. In production an unset file still answers 503.

## Tests

`npm run test:indusind` runs 55 checks, offline:
- It drives every route through the real app, against a local mock of IndusInd in the kit's sample shapes, and serves the PDF from a local https server with a certificate made for the run (it needs `openssl`; the PDF checks are skipped without it).
- A socket block refuses every non-loopback connection, and the suite refuses to run if config was loaded before it set its environment.
- It also checks that no credential, PAN, mobile number, e-mail or CKYC number reaches a log or the browser, and that the other insurers' routers are still mounted.

## Open with IndusInd

Nothing below can be settled from the kit:

1. **Credentials:** the UAT set works since IndusInd fixed it (checked 9 Dec 2026: individual and floater premiums for both products, through this service). On 3 Dec the same set was refused with "Authentication failed SourceSystemID and AuthorityToken mismatch". Still to ask: what SecureAuthToken is for, and whether `Branch_Code` "9202" and `ExternalSystemID` "1" (from IndusInd's working request; the kit's samples send "0", which also works) are right for our channel.
2. **Production:** the host and credentials. The kit documents UAT only.
3. **IP whitelisting:** whether APIM restricts callers by IP, and which IPs to send.
4. **Pincode / district / city / area masters (blocking for every proposal outside the kit's PIN codes):** referred to but not supplied. Both proposals need IndusInd's District and City IDs. Quotes don't: Infinity's StateID can come from the PIN's India Post range (the price follows the pincode), and Gain needs none. Until the master arrives, UAT proposals work only for the 7 PIN codes of the kit's samples (see Pincode master).
5. **CoverBenefitsForHealth:** GET or POST, and whether `productcode`/`planId` belong in the query, the body or both.
6. **ProposalStatus:**
   - the full set of `ProposalStatus` / `PolicyStageStatus` / `SubReason` values, and which mean issued, declined or payment failed. Today, only a non-empty PolicyNumber counts as issued;
   - the request content type for its XML body (sent as `application/xml`).
7. **Payment:**
   - whether an NSTP (referred) proposal may be paid before underwriting, as the flow does now;
   - whether a server-to-server payment callback exists;
   - whether the `Output` string can be verified (signature or hash).
8. **Subscription key in the browser:** the documented payment URL carries `userID` and the subscription key as query parameters, so every buyer's browser sees them. Ask IndusInd whether a payment-only key, or a server-side session, is available.
9. **Document-upload return:** the KYC page's post-back format (method, field names) isn't specified beyond the sample fields. The return route accepts GET and POST, form or JSON.
10. **DownloadLink hosts:** the sample link is on `rgipartners.reliancegeneral.co.in`. Confirm the production host.
11. **Field contradictions in the kit:**
    - `ClientDetails.FirstName` (field catalogue) vs `ForeName` / `MidName` (JSON samples). Send both until IndusInd confirm;
    - `Email` vs `EmailID`;
    - the PED / medical-question fields differ between the Infinity and Gain sheets;
    - `Branch_Code` and `ExternalSystemID` values for our channel;
    - Gain's undocumented proposal fields: what `IsChecked` refers to (the two address flags satisfy it), and the codes behind the insured's `Nationality` "1" and `CountryofResidence` "2".
12. **Health Gain Plus (₹3 and ₹5 lakh):** refused online in UAT. Is that our channel's setting, or the product's?
13. **A UAT test identity for CKYC** (PAN, date of birth) that CKYC verifies, to test the proposal, payment and issuance through the website.
14. **Free add-on:** the website now sends "More Time" (1), as IndusInd's working request does; the kit's samples send "More Global" (3). Which one should a quote carry by default?
