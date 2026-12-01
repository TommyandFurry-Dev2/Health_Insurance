// ─────────────────────────────────────────────────────────────────────────────
// A stand-in for GHI's gateway that ENFORCES "GHI Public key steps - NovaCred"
// instead of accepting anything, for scripts/test-galaxy-keys.js. Loopback only.
//
//   X  GHI's key of the previous day (the last one it RETURNED: GHI mail, 29 Oct
//      2026)                  Y  GHI's key of the current day
//   A  the NovaCred key GHI held when the day began
//   B  the NovaCred key of the latest accepted getCurrentPubKey
//
//   getCurrentPubKey   step 9    apiKey must be wrapped with X, else 401
//                      step 6    3 calls a day, counted whatever the outcome
//                      step 13   B is stored
//                      step 14   the reply's apiKey is wrapped with A (GHI UAT,
//                                28 Oct 2026), or with B when replyWith is 'B'
//                      note 19   the same rules on a repeat the same day
//   business calls     step 18   apiKey must be wrapped with Y, else 401; the
//                                reply's apiKey is wrapped with B
// ─────────────────────────────────────────────────────────────────────────────
import http from 'node:http';
import nodeCrypto from 'node:crypto';

export const rsaPair = () => nodeCrypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});
const bare = (pem) => nodeCrypto.createPublicKey(pem).export({ type: 'spki', format: 'der' }).toString('base64');
const toPem = (body) => `-----BEGIN PUBLIC KEY-----\n${body.match(/.{1,64}/g).join('\n')}\n-----END PUBLIC KEY-----\n`;

/** @param {object} gx a GxCrypto: the wire scheme itself is not what is under test here */
export async function startGhi(gx) {
  const ghi = {
    X: rsaPair(), Y: rsaPair(), A: null, B: null,
    lastReturned: null,
    fetches: 0, accepted: 0, refused: 0, quotes: 0,
    log: [], // { op, outcome }
    delayMs: 0, // how long getCurrentPubKey takes
    replyWith: 'A',
    fault: null, // the next getCurrentPubKey: '503' | '500' | 'lost-reply' | 'hang' | 'garbage'
    limit: 3,
  };

  /** 05:00 IST: GHI's scheduler makes a new Y. A missed day leaves X as it was. */
  ghi.newDay = () => {
    if (ghi.lastReturned) ghi.X = ghi.lastReturned;
    ghi.Y = rsaPair();
    if (ghi.B) ghi.A = ghi.B;
    ghi.fetches = 0;
  };
  ghi.outcomes = (op) => ghi.log.filter((l) => l.op === op).map((l) => l.outcome);

  const open = (req, raw, key) => {
    const enc = JSON.parse(raw).requestData.encryptedData;
    const apiKey = gx.rsaDecryptApiKey(req.headers.apikey, key.privateKey); // throws when wrapped with another key
    if (!gx.verifyChecksum(apiKey, enc, req.headers.checksum)) throw new Error('checkSum');
    return gx.aesDecrypt(enc, apiKey);
  };
  const seal = (plaintext, ncPublicKey) => {
    const apiKey = gx.generateApiKey();
    const enc = gx.aesEncrypt(plaintext, apiKey);
    return {
      headers: { apiKey: gx.rsaEncryptApiKey(apiKey, ncPublicKey), checkSum: gx.checksum(apiKey, enc) },
      body: { results: [{ encryptedData: enc }] }, // GHI UAT: no statusCode on success
    };
  };
  const refuse = (res) => {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ statusCode: 'CBOS-GXSEC-401', statusDescription: 'Unauthorized', results: [{ errorDesc: 'Unauthorized' }] }));
  };
  const answer = (res, { headers, body }) => {
    res.writeHead(200, { 'Content-Type': 'application/json', ...headers });
    res.end(JSON.stringify(body));
  };
  const note = (op, outcome) => ghi.log.push({ op, outcome });

  async function keyFetch(req, res, raw) {
    const op = req.url.split('/').pop();
    ghi.fetches += 1;
    const { fault } = ghi;
    ghi.fault = null;
    if (ghi.delayMs) await new Promise((r) => { setTimeout(r, ghi.delayMs); });
    if (fault === '503' || fault === '500') { note(op, fault); res.writeHead(Number(fault), { 'Content-Type': 'application/json' }); res.end('{}'); return; }
    if (fault === 'hang') { note(op, 'hang'); return; }
    if (ghi.fetches > ghi.limit) { ghi.refused += 1; note(op, '401 (daily limit)'); refuse(res); return; }
    let sent;
    try { sent = open(req, raw, ghi.X); } catch {
      ghi.refused += 1;
      note(op, '401 (apiKey not wrapped with X)');
      refuse(res);
      return;
    }
    if (fault === 'garbage') { note(op, 'garbage'); answer(res, seal('not a key', ghi.A)); return; }
    const b = toPem(sent);
    nodeCrypto.createPublicKey(b);
    ghi.accepted += 1;
    ghi.B = b;
    ghi.lastReturned = ghi.Y;
    if (fault === 'lost-reply') { note(op, 'accepted, reply lost'); req.socket.destroy(); return; }
    note(op, 'accepted');
    answer(res, seal(bare(ghi.Y.publicKey), ghi.replyWith === 'B' ? b : ghi.A));
  }

  function business(req, res, raw) {
    ghi.quotes += 1;
    try { open(req, raw, ghi.Y); } catch { note('quote', '401 (apiKey not wrapped with Y)'); refuse(res); return; }
    note('quote', 'ok');
    answer(res, seal(JSON.stringify({ premium: 4055 }), ghi.B));
  }

  const server = http.createServer((req, res) => {
    // One connection per request: a kept-alive one can be closed just as the next
    // request reuses it, which is a network failure the tests did not ask for.
    res.setHeader('Connection', 'close');
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const isFetch = /\/get(Current|Next)PubKey$/.test(req.url);
      Promise.resolve(isFetch ? keyFetch(req, res, raw) : business(req, res, raw)).catch((e) => {
        note('simulator', e.message);
        if (!res.headersSent) { res.writeHead(599); res.end(); }
      });
    });
  });
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  ghi.url = `http://127.0.0.1:${server.address().port}`;
  ghi.close = () => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve); });
  return ghi;
}
