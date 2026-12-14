// ─────────────────────────────────────────────────────────────────────────────
// What policyRecorder.service.js keeps between an insurer's calls: who is
// buying (until the policy number arrives) and any policy insuranceapi has not
// accepted yet. One encrypted file per insurer + reference, so it survives a
// restart and works without MySQL. The key is derived from HEALTH_POLICY_SECRET:
// changing that secret makes the files unreadable, and they are then ignored.
//
// Synchronous on purpose: a proposal and its payment return can arrive close
// together, and a read-change-write must not interleave.
// ─────────────────────────────────────────────────────────────────────────────
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import config from '../config/env.js';

const key = () => crypto.createHash('sha256').update(`my-policies-store|${config.myPolicies.secret}`).digest();

function seal(value) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key(), iv);
  const data = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), data]);
}

function open(buffer) {
  const decipher = crypto.createDecipheriv('aes-256-gcm', key(), buffer.subarray(0, 12));
  decipher.setAuthTag(buffer.subarray(12, 28));
  return JSON.parse(Buffer.concat([decipher.update(buffer.subarray(28)), decipher.final()]).toString('utf8'));
}

function readFile(file) {
  try {
    return open(fs.readFileSync(file));
  } catch {
    return null;
  }
}

export const idOf = (insurer, ref) => `${insurer}:${ref}`;

/**
 * The same kind of store in another folder: `dirOf()` gives the folder (read on
 * every call, so tests can move it). policyPdf.service.js keeps its queue in one.
 */
export function createStore(dirOf) {
  const fileOf = (id) => path.join(dirOf(), `${crypto.createHash('sha256').update(id).digest('hex').slice(0, 40)}.bin`);
  return {
    load: (id) => readFile(fileOf(id)),
    save(record) {
      fs.mkdirSync(dirOf(), { recursive: true, mode: 0o700 });
      const file = fileOf(record.id);
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, seal({ ...record, updatedAt: new Date().toISOString() }), { mode: 0o600 });
      fs.renameSync(tmp, file);
    },
    remove: (id) => fs.rmSync(fileOf(id), { force: true }),
    all() {
      let files = [];
      try {
        files = fs.readdirSync(dirOf()).filter((f) => f.endsWith('.bin'));
      } catch {
        return [];
      }
      return files.map((f) => readFile(path.join(dirOf(), f))).filter(Boolean);
    },
  };
}

const policies = createStore(() => config.myPolicies.storeDir);

export const { load, save, remove, all } = policies;
