-- ═══════════════════════════════════════════════════════════════════════════
-- Migration 015 — health purchase data model: IndusInd General tables
--
--   insurer_code             'INDUSIND' appended to the three common ENUMs
--                            (health_purchases, health_payments,
--                            health_policy_documents)
--   health_indusind_proposals  ProposalCreation: ProposalNo, QuoteNo, premium,
--                            the NSTP referral message
--   health_indusind_kyc      Verify_CKYC_Details and the document-upload KYC
--                            page's return, by our UNIQUEID
--   health_indusind_payments one per payment session, 1:1 with health_payments;
--                            what the payment page's Output said (untrusted) and
--                            whether ProposalStatus confirmed it
--   health_indusind_policies policy number and the stored schedule
--   health_indusind_api_logs every IndusInd call and inbound return
--
-- Requires 008.
--
-- Same conventions, guard and marker as 008–014. Rollback at the end of the
-- file. Additive: no existing row or column is changed; the three ENUMs only
-- gain a value at their end, which MySQL applies without rebuilding the table.
-- ═══════════════════════════════════════════════════════════════════════════

SET NAMES utf8mb4;

-- No USE: scripts/migrate.js runs this connected to the database named by
-- DB_DATABASE, whatever it is called on a given server.

-- ── Guard: stop if a name is taken by a table this migration did not create ─
SET @taken := (
  SELECT GROUP_CONCAT(TABLE_NAME) FROM information_schema.TABLES
  WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME IN ('health_indusind_proposals', 'health_indusind_kyc', 'health_indusind_payments',
                       'health_indusind_policies', 'health_indusind_api_logs')
    AND TABLE_COMMENT NOT LIKE '%[health-hybrid]%'
);
SET @sql := IF(@taken IS NULL, 'DO 0',
  'SELECT 1 FROM `migration_015_stopped_a_table_name_is_taken`');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- ── Guard: 008 must be applied (the common tables this one references) ─────
SET @common := (
  SELECT COUNT(*) FROM information_schema.TABLES
  WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME IN ('health_purchases', 'health_payments', 'health_policy_documents')
);
SET @sql := IF(@common = 3, 'DO 0', 'SELECT 1 FROM `migration_015_needs_migration_008_first`');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;


-- ───────────────────────────────────────────────────────────────────────────
-- 0. 'INDUSIND' in the common insurer_code ENUMs. Each ALTER runs only while
--    the value is missing, so a re-run is a no-op. The existing values keep
--    their order and their stored numbers.
-- ───────────────────────────────────────────────────────────────────────────
SET @enum_sql := 'ENUM(''NIVA_BUPA'',''IFFCO_TOKIO'',''FUTURE_GENERALI'',''ICICI_LOMBARD'',''CHOLA_MS'',''GALAXY'',''INDUSIND'') NOT NULL';

SET @needs := (SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'health_purchases' AND COLUMN_NAME = 'insurer_code'
    AND COLUMN_TYPE NOT LIKE '%''INDUSIND''%');
SET @sql := IF(@needs = 1, CONCAT('ALTER TABLE `health_purchases` MODIFY `insurer_code` ', @enum_sql), 'DO 0');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @needs := (SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'health_payments' AND COLUMN_NAME = 'insurer_code'
    AND COLUMN_TYPE NOT LIKE '%''INDUSIND''%');
SET @sql := IF(@needs = 1, CONCAT('ALTER TABLE `health_payments` MODIFY `insurer_code` ', @enum_sql), 'DO 0');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @needs := (SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'health_policy_documents' AND COLUMN_NAME = 'insurer_code'
    AND COLUMN_TYPE NOT LIKE '%''INDUSIND''%');
SET @sql := IF(@needs = 1, CONCAT('ALTER TABLE `health_policy_documents` MODIFY `insurer_code` ', @enum_sql), 'DO 0');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;


-- ───────────────────────────────────────────────────────────────────────────
-- 1. health_indusind_proposals — one per purchase; a resubmission updates it.
--    referral_message is ErrorMessages.ReferalMessages: the proposal exists
--    and is referred to IndusInd's tele-underwriting (NSTP).
-- ───────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS `health_indusind_proposals` (
  `id`                BIGINT UNSIGNED  NOT NULL AUTO_INCREMENT,
  `purchase_id`       BIGINT UNSIGNED  NOT NULL,
  `proposal_no`       VARCHAR(40)          NULL COMMENT 'Policy.ProposalNo, e.g. R18112503126',
  `quote_no`          VARCHAR(40)          NULL COMMENT 'Policy.QuoteNo',
  `product_code`      VARCHAR(10)          NULL COMMENT '2824 Health Infinity | 2888 Health Gain',
  `plan_id`           VARCHAR(10)          NULL,
  `cover_type_id`     VARCHAR(5)           NULL COMMENT '0 floater | 1 individual',
  `sum_insured`       DECIMAL(14,2)        NULL,
  `tenure`            TINYINT UNSIGNED     NULL,
  `member_count`      TINYINT UNSIGNED     NULL,
  `final_premium`     DECIMAL(12,2)        NULL COMMENT 'Premium.FinalPremium: the payment amount',
  `net_premium`       DECIMAL(12,2)        NULL,
  `tax_amount`        DECIMAL(12,2)        NULL,
  `trace_id`          VARCHAR(80)          NULL COMMENT 'IndusInd TraceID',
  `referred`          TINYINT(1)       NOT NULL DEFAULT 0,
  `referral_message`  VARCHAR(1000)        NULL,
  `status`            ENUM('SUBMITTED','REFERRED','FAILED') NOT NULL DEFAULT 'SUBMITTED',
  `status_message`    VARCHAR(500)         NULL,
  `created_at`        DATETIME(3)      NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updated_at`        DATETIME(3)      NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_hinp_purchase` (`purchase_id`),
  UNIQUE KEY `uk_hinp_proposal_no` (`proposal_no`),
  CONSTRAINT `fk_hinp_purchase`
    FOREIGN KEY (`purchase_id`) REFERENCES `health_purchases` (`id`)
    ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  COMMENT='[health-hybrid] IndusInd proposal; see migrations/015';


-- ───────────────────────────────────────────────────────────────────────────
-- 2. health_indusind_kyc — one row per KYC attempt, by our UNIQUEID. The CKYC
--    number is encrypted; identity documents are never stored. purchase_id is
--    set when a payment session names the attempt (KYC runs before there is a
--    proposal to attach it to).
-- ───────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS `health_indusind_kyc` (
  `id`                BIGINT UNSIGNED   NOT NULL AUTO_INCREMENT,
  `purchase_id`       BIGINT UNSIGNED       NULL,
  `unique_id`         VARCHAR(60)       NOT NULL COMMENT 'the UNIQUEID we sent',
  `method`            ENUM('CKYC','DOCUMENT_UPLOAD') NOT NULL DEFAULT 'CKYC',
  `status`            ENUM('PENDING','VERIFIED','REJECTED','FAILED') NOT NULL DEFAULT 'PENDING',
  `pan_verified`      TINYINT(1)            NULL,
  `ckyc_number_enc`   VARBINARY(512)        NULL,
  `id_type`           VARCHAR(40)           NULL COMMENT 'from the document-upload return',
  `status_message`    VARCHAR(500)          NULL,
  `return_count`      SMALLINT UNSIGNED NOT NULL DEFAULT 0,
  `verified_at`       DATETIME(3)           NULL,
  `enc_key_version`   SMALLINT UNSIGNED NOT NULL DEFAULT 1,
  `created_at`        DATETIME(3)       NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updated_at`        DATETIME(3)       NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_hink_unique_id` (`unique_id`),
  KEY `idx_hink_purchase` (`purchase_id`),
  CONSTRAINT `fk_hink_purchase`
    FOREIGN KEY (`purchase_id`) REFERENCES `health_purchases` (`id`)
    ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  COMMENT='[health-hybrid] IndusInd KYC attempts; see migrations/015';


-- ───────────────────────────────────────────────────────────────────────────
-- 3. health_indusind_payments — one per payment session, paired 1:1 with a
--    health_payments row of the same purchase. The output_* columns are what
--    the payment page's Output said on the buyer's browser: never trusted on
--    their own. confirmed_at is set when ProposalStatus showed the policy.
-- ───────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS `health_indusind_payments` (
  `id`                   BIGINT UNSIGNED   NOT NULL AUTO_INCREMENT,
  `purchase_id`          BIGINT UNSIGNED   NOT NULL,
  `health_payment_id`    BIGINT UNSIGNED   NOT NULL,
  `session_id`           VARCHAR(40)       NOT NULL COMMENT 'our payment session; health_payments.payment_ref',
  `proposal_no`          VARCHAR(40)       NOT NULL,
  `amount`               DECIMAL(12,2)     NOT NULL COMMENT 'ProposalAmount sent on the payment URL',
  `is_document_upload`   TINYINT(1)        NOT NULL DEFAULT 0,
  `is_form60`            TINYINT(1)        NOT NULL DEFAULT 0,
  `output_status`        VARCHAR(5)            NULL COMMENT '1 success | 0 failure, as the browser brought it',
  `output_txn_status`    VARCHAR(40)           NULL,
  `output_policy_no`     VARCHAR(40)           NULL,
  `transaction_number`   VARCHAR(60)           NULL,
  `gateway_name`         VARCHAR(40)           NULL,
  `return_count`         SMALLINT UNSIGNED NOT NULL DEFAULT 0,
  `status_check_count`   SMALLINT UNSIGNED NOT NULL DEFAULT 0,
  `last_status`          VARCHAR(80)           NULL COMMENT 'ProposalStatus / PolicyStageStatus, verbatim',
  `confirmed_at`         DATETIME(3)           NULL,
  `last_event_at`        DATETIME(3)           NULL,
  `created_at`           DATETIME(3)       NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updated_at`           DATETIME(3)       NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_hinpy_health_payment` (`health_payment_id`),
  UNIQUE KEY `uk_hinpy_session` (`session_id`),
  KEY `idx_hinpy_purchase` (`purchase_id`),
  KEY `idx_hinpy_proposal` (`proposal_no`),
  CONSTRAINT `fk_hinpy_purchase`
    FOREIGN KEY (`purchase_id`) REFERENCES `health_purchases` (`id`)
    ON DELETE RESTRICT,
  CONSTRAINT `fk_hinpy_health_payment`
    FOREIGN KEY (`health_payment_id`, `purchase_id`) REFERENCES `health_payments` (`id`, `purchase_id`)
    ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  COMMENT='[health-hybrid] IndusInd payment sessions and results; see migrations/015';


-- ───────────────────────────────────────────────────────────────────────────
-- 4. health_indusind_policies — one per purchase.
-- ───────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS `health_indusind_policies` (
  `id`                   BIGINT UNSIGNED  NOT NULL AUTO_INCREMENT,
  `purchase_id`          BIGINT UNSIGNED  NOT NULL,
  `policy_no`            VARCHAR(40)          NULL,
  `status`               ENUM('PENDING','ISSUED','REJECTED','CANCELLED') NOT NULL DEFAULT 'PENDING',
  `proposal_status`      VARCHAR(40)          NULL COMMENT 'ProposalStatus, verbatim',
  `policy_stage_status`  VARCHAR(40)          NULL COMMENT 'PolicyStageStatus, verbatim',
  `start_date`           DATE                 NULL,
  `end_date`             DATE                 NULL,
  `document_id`          BIGINT UNSIGNED      NULL,
  `created_at`           DATETIME(3)      NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updated_at`           DATETIME(3)      NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_hinpl_purchase` (`purchase_id`),
  UNIQUE KEY `uk_hinpl_policy_no` (`policy_no`),
  KEY `idx_hinpl_document` (`document_id`, `purchase_id`),
  CONSTRAINT `fk_hinpl_purchase`
    FOREIGN KEY (`purchase_id`) REFERENCES `health_purchases` (`id`)
    ON DELETE RESTRICT,
  CONSTRAINT `fk_hinpl_document`
    FOREIGN KEY (`document_id`, `purchase_id`) REFERENCES `health_policy_documents` (`id`, `purchase_id`)
    ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  COMMENT='[health-hybrid] IndusInd policy; see migrations/015';


-- ───────────────────────────────────────────────────────────────────────────
-- 5. health_indusind_api_logs — same shape as health_galaxy_api_logs (014).
--    The payment and KYC returns are INBOUND rows.
-- ───────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS `health_indusind_api_logs` (
  `id`               BIGINT UNSIGNED   NOT NULL AUTO_INCREMENT,
  `purchase_id`      BIGINT UNSIGNED       NULL,
  `api_name`         VARCHAR(60)       NOT NULL,
  `direction`        ENUM('OUTBOUND','INBOUND') NOT NULL,
  `insurer_env`      ENUM('UAT','PROD')   NOT NULL,
  `http_method`      VARCHAR(10)           NULL,
  `endpoint`         VARCHAR(300)          NULL COMMENT 'scheme, host and path; never the query string',
  `http_status`      SMALLINT UNSIGNED     NULL,
  `outcome`          ENUM('SUCCESS','FAILED','TIMEOUT') NOT NULL,
  `insurer_status`   VARCHAR(80)           NULL COMMENT 'the insurer verdict, verbatim',
  `correlation_type` VARCHAR(30)           NULL,
  `correlation_id`   VARCHAR(100)          NULL,
  `duration_ms`      INT UNSIGNED          NULL,
  `request_masked`   JSON                  NULL,
  `response_masked`  JSON                  NULL,
  `request_enc`      LONGBLOB              NULL COMMENT 'exact bytes, encrypted; purged after the retention period',
  `response_enc`     LONGBLOB              NULL,
  `payload_sha256`   CHAR(64)              NULL COMMENT 'spots a repeated return or an unchanged status poll',
  `error_code`       VARCHAR(60)           NULL,
  `error_message`    TEXT                  NULL,
  `is_test`          TINYINT(1)        NOT NULL DEFAULT 0,
  `legacy_source`    VARCHAR(40)           NULL,
  `legacy_id`        BIGINT UNSIGNED       NULL,
  `enc_key_version`  SMALLINT UNSIGNED NOT NULL DEFAULT 1,
  `created_at`       DATETIME(3)       NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_hinlg_legacy` (`legacy_source`, `legacy_id`),
  KEY `idx_hinlg_purchase` (`purchase_id`, `created_at`),
  KEY `idx_hinlg_api` (`api_name`, `created_at`),
  KEY `idx_hinlg_correlation` (`correlation_id`),
  KEY `idx_hinlg_payload` (`payload_sha256`),
  CONSTRAINT `fk_hinlg_purchase`
    FOREIGN KEY (`purchase_id`) REFERENCES `health_purchases` (`id`)
    ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  COMMENT='[health-hybrid] IndusInd API calls and inbound returns; see migrations/015';


-- ═══════════════════════════════════════════════════════════════════════════
-- ROLLBACK — manual; scripts/migrate.js never runs this (it is commented out).
--
-- Drops only the tables this migration created, and refuses while any of them
-- holds rows or any common row is an IndusInd one. The ENUMs are put back
-- without 'INDUSIND' last. To run it, remove the leading "-- " from each
-- statement line below, run it against the one database you mean, and then:
--   DELETE FROM nivabupa_schema_migrations WHERE filename = '015_create_health_indusind_tables.sql';
--
-- SET @rows := (SELECT COUNT(*) FROM `health_indusind_proposals`)
--            + (SELECT COUNT(*) FROM `health_indusind_kyc`)
--            + (SELECT COUNT(*) FROM `health_indusind_payments`)
--            + (SELECT COUNT(*) FROM `health_indusind_policies`)
--            + (SELECT COUNT(*) FROM `health_indusind_api_logs`)
--            + (SELECT COUNT(*) FROM `health_purchases` WHERE insurer_code = 'INDUSIND')
--            + (SELECT COUNT(*) FROM `health_payments` WHERE insurer_code = 'INDUSIND')
--            + (SELECT COUNT(*) FROM `health_policy_documents` WHERE insurer_code = 'INDUSIND');
-- SET @sql := IF(@rows = 0, 'DO 0', 'SELECT 1 FROM `rollback_015_refused_rows_exist`');
-- PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;
-- DROP TABLE IF EXISTS `health_indusind_api_logs`;
-- DROP TABLE IF EXISTS `health_indusind_policies`;
-- DROP TABLE IF EXISTS `health_indusind_payments`;
-- DROP TABLE IF EXISTS `health_indusind_kyc`;
-- DROP TABLE IF EXISTS `health_indusind_proposals`;
-- ALTER TABLE `health_policy_documents` MODIFY `insurer_code` ENUM('NIVA_BUPA','IFFCO_TOKIO','FUTURE_GENERALI','ICICI_LOMBARD','CHOLA_MS','GALAXY') NOT NULL;
-- ALTER TABLE `health_payments` MODIFY `insurer_code` ENUM('NIVA_BUPA','IFFCO_TOKIO','FUTURE_GENERALI','ICICI_LOMBARD','CHOLA_MS','GALAXY') NOT NULL;
-- ALTER TABLE `health_purchases` MODIFY `insurer_code` ENUM('NIVA_BUPA','IFFCO_TOKIO','FUTURE_GENERALI','ICICI_LOMBARD','CHOLA_MS','GALAXY') NOT NULL;
-- ═══════════════════════════════════════════════════════════════════════════
