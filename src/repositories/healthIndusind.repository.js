import { setClause, insertSql } from './healthPurchase.repository.js';

// ─────────────────────────────────────────────────────────────────────────────
// IndusInd General tables of the health purchase store (migration 015):
// health_indusind_proposals, _kyc, _payments, _policies. (_api_logs goes
// through healthPurchase.repository.js insertApiLog, shared by every insurer.)
//
// IndusInd's ProposalNo is the key from proposal to policy: the payment page,
// its return and ProposalStatus all carry it. Plain SQL; every function takes
// `run` (db.runner(connection)); nothing here swallows errors.
// ─────────────────────────────────────────────────────────────────────────────

const TABLES = ['health_indusind_proposals', 'health_indusind_kyc', 'health_indusind_payments', 'health_indusind_policies', 'health_indusind_api_logs'];

/** How many of migration 015's tables exist here (5 when it is applied). */
export async function countOwnTables(run) {
  const row = await run.queryOne(
    `SELECT COUNT(*) AS n FROM information_schema.TABLES
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN (${TABLES.map(() => '?').join(',')})`,
    TABLES
  );
  return Number(row?.n) || 0;
}

/** The purchase an IndusInd ProposalNo already belongs to, or null. */
export async function findPurchaseIdByProposalNo(run, proposalNo) {
  if (!proposalNo) return null;
  const row = await run.queryOne(
    `SELECT purchase_id FROM (
       SELECT purchase_id, 1 AS rank_ FROM health_indusind_proposals WHERE proposal_no = ?
       UNION ALL
       SELECT purchase_id, 2 AS rank_ FROM health_indusind_payments WHERE proposal_no = ?
     ) found ORDER BY rank_ LIMIT 1`,
    [proposalNo, proposalNo]
  );
  return row?.purchase_id ?? null;
}

/** The ProposalNo a purchase is already tied to, if any (to refuse a mismatched X-Purchase-Id). */
export async function proposalNoOfPurchase(run, purchaseId) {
  const row = await run.queryOne('SELECT proposal_no FROM health_indusind_proposals WHERE purchase_id = ?', [purchaseId]);
  return row?.proposal_no ?? null;
}

// ── health_indusind_proposals ───────────────────────────────────────────────

export async function findProposal(run, purchaseId) {
  return run.queryOne(
    `SELECT id, purchase_id, proposal_no, final_premium, status
       FROM health_indusind_proposals WHERE purchase_id = ?`,
    [purchaseId]
  );
}

/** One proposal row per purchase: created on the first proposal, updated by a resubmission. */
export async function saveProposal(run, purchaseId, columns) {
  const existing = await findProposal(run, purchaseId);
  if (existing) {
    const { sql, params } = setClause(columns, { keepExisting: true });
    if (sql) await run.query(`UPDATE health_indusind_proposals SET ${sql} WHERE id = ?`, [...params, existing.id]);
    return existing.id;
  }
  const { sql, params } = insertSql('health_indusind_proposals', { purchase_id: purchaseId, ...columns });
  return run.insert(sql, params);
}

// ── health_indusind_kyc ─────────────────────────────────────────────────────

export async function findKyc(run, uniqueId, { forUpdate = false } = {}) {
  return run.queryOne(
    `SELECT id, purchase_id, unique_id, method, status, return_count
       FROM health_indusind_kyc WHERE unique_id = ?${forUpdate ? ' FOR UPDATE' : ''}`,
    [uniqueId]
  );
}

/** One row per UNIQUEID: inserted on the CKYC call, updated by the document-upload return. */
export async function saveKyc(run, uniqueId, columns) {
  const existing = await findKyc(run, uniqueId, { forUpdate: true });
  if (existing) {
    const { sql, params } = setClause(columns, { keepExisting: true });
    if (sql) await run.query(`UPDATE health_indusind_kyc SET ${sql} WHERE id = ?`, [...params, existing.id]);
    return existing.id;
  }
  const { sql, params } = insertSql('health_indusind_kyc', { unique_id: uniqueId, ...columns });
  return run.insert(sql, params);
}

export async function countKycReturn(run, uniqueId) {
  await run.query('UPDATE health_indusind_kyc SET return_count = return_count + 1 WHERE unique_id = ?', [uniqueId]);
}

/** Ties a KYC attempt made before the proposal to the purchase it paid for. */
export async function linkKyc(run, uniqueId, purchaseId) {
  await run.query('UPDATE health_indusind_kyc SET purchase_id = ? WHERE unique_id = ? AND purchase_id IS NULL', [purchaseId, uniqueId]);
}

// ── health_indusind_payments ────────────────────────────────────────────────

export async function findIndusindPayment(run, sessionId, { forUpdate = false } = {}) {
  return run.queryOne(
    `SELECT id, purchase_id, health_payment_id, session_id, proposal_no, amount, return_count, status_check_count, confirmed_at
       FROM health_indusind_payments WHERE session_id = ?${forUpdate ? ' FOR UPDATE' : ''}`,
    [sessionId]
  );
}

export async function insertIndusindPayment(run, columns) {
  const { sql, params } = insertSql('health_indusind_payments', columns);
  return run.insert(sql, params);
}

/** What the browser brought back from the payment page, counted. */
export async function recordReturn(run, id, columns) {
  const { sql, params } = setClause(columns, { keepExisting: true });
  await run.query(
    `UPDATE health_indusind_payments
        SET ${sql ? `${sql}, ` : ''}return_count = return_count + 1, last_event_at = CURRENT_TIMESTAMP(3)
      WHERE id = ?`,
    [...params, id]
  );
}

/** One ProposalStatus answer, counted. */
export async function recordStatusCheck(run, id, { lastStatus = null, confirmed = false }) {
  await run.query(
    `UPDATE health_indusind_payments
        SET last_status = COALESCE(?, last_status),
            status_check_count = status_check_count + 1,
            confirmed_at = ${confirmed ? 'COALESCE(confirmed_at, CURRENT_TIMESTAMP(3))' : 'confirmed_at'},
            last_event_at = CURRENT_TIMESTAMP(3)
      WHERE id = ?`,
    [lastStatus, id]
  );
}

// ── health_indusind_policies ────────────────────────────────────────────────

export async function findPolicy(run, purchaseId) {
  return run.queryOne(
    `SELECT id, purchase_id, policy_no, status, document_id
       FROM health_indusind_policies WHERE purchase_id = ?`,
    [purchaseId]
  );
}

/** One policy row per purchase. Values given replace; NULLs keep. */
export async function savePolicy(run, purchaseId, columns) {
  const existing = await findPolicy(run, purchaseId);
  if (existing) {
    const { sql, params } = setClause(columns, { keepExisting: true });
    if (sql) await run.query(`UPDATE health_indusind_policies SET ${sql} WHERE id = ?`, [...params, existing.id]);
    return existing.id;
  }
  const { sql, params } = insertSql('health_indusind_policies', { purchase_id: purchaseId, ...columns });
  return run.insert(sql, params);
}

/** The stored, encrypted schedule of an issued policy, or null. */
export async function findStoredSchedule(run, policyNo) {
  return run.queryOne(
    `SELECT d.id, d.content_enc, d.mime_type, d.size_bytes
       FROM health_indusind_policies p
       JOIN health_policy_documents d ON d.id = p.document_id AND d.purchase_id = p.purchase_id
      WHERE p.policy_no = ? AND d.status = 'STORED'
      LIMIT 1`,
    [policyNo]
  );
}
