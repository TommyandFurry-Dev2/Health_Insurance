import fs from 'node:fs';
import path from 'node:path';

import config from '../config/env.js';
import { configError, notFoundError, validationError, indusindLog as logger } from '../helpers/indusind.helper.js';

// ─────────────────────────────────────────────────────────────────────────────
// Pincode → IndusInd StateID / DistrictID / CityID.
//
// Both proposal APIs need CommunicationAddress.StateID, DistrictID and CityID
// (and Pincode). The kit's masters give the 40 states but no district or city
// list and no pincode mapping, so these IDs cannot be derived here. Until
// IndusInd send their pincode master, UAT falls back to the few PIN codes their
// kit samples carry (INDUSIND_DEFAULTS.uatPincodeMasterFile); production
// answers 503 and the website cannot build a proposal — the honest outcome.
//
// The file: INDUSIND_PINCODE_MASTER_FILE, a CSV with a header row. Our own
// layout, so that IndusInd's master can be exported into it unchanged in
// meaning; the column names are matched case-insensitively:
//
//   pincode,stateId,stateName,districtId,districtName,cityId,cityName
//
// pincode, stateId, districtId and cityId are required on every row; a
// pincode on several rows (several cities) answers every row.
// Read on first use and again whenever the file's mtime changes.
// ─────────────────────────────────────────────────────────────────────────────

const REQUIRED = ['pincode', 'stateid', 'districtid', 'cityid'];

let cache = null; // { file, mtimeMs, byPin: Map<string, object[]>, rows }

/** One CSV line → fields. Handles "quoted, fields" and "" escapes. */
function splitCsvLine(line) {
  const out = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const c = line[i];
    if (quoted) {
      if (c === '"' && line[i + 1] === '"') { field += '"'; i += 1; } else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') { out.push(field.trim()); field = ''; } else field += c;
  }
  out.push(field.trim());
  return out;
}

function load() {
  const file = config.indusind.pincodeMasterFile;
  if (!file) {
    throw configError('IndusInd pincode master is not configured: INDUSIND_PINCODE_MASTER_FILE is not set.', {
      details: { missing: ['INDUSIND_PINCODE_MASTER_FILE'] },
    });
  }
  const resolved = path.resolve(file);
  let stat;
  try {
    stat = fs.statSync(resolved);
  } catch {
    throw configError('IndusInd pincode master file cannot be read.', { details: { missing: ['INDUSIND_PINCODE_MASTER_FILE'] } });
  }
  if (cache && cache.file === resolved && cache.mtimeMs === stat.mtimeMs) return cache;

  const lines = fs.readFileSync(resolved, 'utf8').replace(/^﻿/, '').split(/\r?\n/).filter((l) => l.trim());
  if (!lines.length) throw configError('IndusInd pincode master file is empty.');
  const header = splitCsvLine(lines[0]).map((h) => h.toLowerCase().replace(/[\s_]/g, ''));
  const missing = REQUIRED.filter((h) => !header.includes(h));
  if (missing.length) throw configError(`IndusInd pincode master file has no ${missing.join(', ')} column.`);
  const col = (name) => header.indexOf(name);

  const byPin = new Map();
  let skipped = 0;
  for (const line of lines.slice(1)) {
    const f = splitCsvLine(line);
    const row = {
      pincode: f[col('pincode')],
      stateId: Number(f[col('stateid')]),
      stateName: col('statename') >= 0 ? f[col('statename')] || null : null,
      districtId: Number(f[col('districtid')]),
      districtName: col('districtname') >= 0 ? f[col('districtname')] || null : null,
      cityId: Number(f[col('cityid')]),
      cityName: col('cityname') >= 0 ? f[col('cityname')] || null : null,
    };
    if (!/^\d{6}$/.test(row.pincode || '') || ![row.stateId, row.districtId, row.cityId].every(Number.isInteger)) {
      skipped += 1;
      continue;
    }
    if (!byPin.has(row.pincode)) byPin.set(row.pincode, []);
    byPin.get(row.pincode).push(row);
  }
  if (skipped) logger.warn(`pincode master: ${skipped} row(s) skipped (bad pincode or non-numeric id)`);
  cache = { file: resolved, mtimeMs: stat.mtimeMs, byPin, rows: lines.length - 1 - skipped };
  return cache;
}

/** Every row for a 6-digit pincode. 400 malformed, 503 no master, 404 unknown. */
export function lookupPincode(pin) {
  const pincode = String(pin ?? '').trim();
  if (!/^\d{6}$/.test(pincode)) throw validationError('pincode must be 6 digits.');
  const { byPin } = load();
  const rows = byPin.get(pincode);
  if (!rows?.length) throw notFoundError(`Pincode ${pincode} is not in IndusInd's pincode master.`);
  return rows;
}

/** For GET /indusind/config/test: is a master loaded, and how many rows. Never throws. */
export function pincodeMasterStatus() {
  if (!config.indusind.pincodeMasterFile) return { configured: false, rows: 0 };
  try {
    const { rows, byPin } = load();
    // 'uat-kit': INDUSIND_PINCODE_MASTER_FILE is unset and IndusInd is UAT, so only
    // the PIN codes of IndusInd's kit samples can be proposed.
    return { configured: true, rows, pincodes: byPin.size, source: config.indusind.pincodeMasterIsUatKit ? 'uat-kit' : 'file' };
  } catch (error) {
    return { configured: false, rows: 0, problem: error.message };
  }
}
