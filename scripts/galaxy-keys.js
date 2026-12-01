// ─────────────────────────────────────────────────────────────────────────────
// The Galaxy (GHI) key store, by hand. Sends nothing to GHI, in any mode.
//
//   npm run galaxy:keys -- status
//       What a key fetch here depends on, as fingerprints: run it on two machines
//       and compare. Writes nothing. No private key and no credential is printed.
//
//   npm run galaxy:keys -- export <file>
//       Writes this machine's whole store as one gx-keystate.json, to hand the
//       pairing with GHI over to another machine. It CONTAINS PRIVATE KEYS: move
//       it over SFTP/SCP only, never by git, mail or chat, and delete it after.
//       Only one machine may use the pairing: switch this one off first.
//
//   npm run galaxy:keys -- init
//       Only when GHI resets the pairing: starts an EMPTY store with a new key
//       pair made here, and prints the PUBLIC key to give GHI. Refuses when the
//       store holds anything.
// ─────────────────────────────────────────────────────────────────────────────
import fs from 'node:fs';
import path from 'node:path';

process.env.DOTENV_CONFIG_QUIET ||= 'true';
const { galaxyClient } = await import('../src/services/galaxyClient.service.js');
const { keyDiagnostics } = await import('../src/services/galaxyApi.service.js');
const { pemBody } = await import('../src/services/galaxyKeyStore.service.js');

const [mode, target] = process.argv.slice(2);
const store = galaxyClient().keyStore;
const fail = (message) => { console.error(message); process.exit(1); };

try {
  if (mode === 'status') {
    console.log(JSON.stringify({ folder: path.resolve(store.dir), ...keyDiagnostics() }, null, 2));
  } else if (mode === 'export') {
    if (!target) fail('usage: npm run galaxy:keys -- export <file>');
    const { source, ...state } = store.snapshot();
    if (source === 'empty') fail('This key store is empty: there is nothing to export.');
    if (couldBePushed(path.dirname(path.resolve(target)))) fail('Refused: that folder is inside a git repository that has a remote. Choose a folder outside it.');
    fs.writeFileSync(target, `${JSON.stringify(state, null, 1)}\n`, { flag: 'wx', mode: 0o600 });
    console.log(`Written: ${path.resolve(target)}\nIt contains PRIVATE KEYS. Move it over SFTP/SCP only, then delete it here.`);
  } else if (mode === 'init') {
    if (fs.existsSync(store.dir) && fs.readdirSync(store.dir).length > 0) fail('Refused: the key store folder is not empty. Move it away (keep it) first.');
    const pair = await store.withFetchLock(() => store.ncCurrent());
    console.log(`New key store started in ${path.resolve(store.dir)}.\nThe PUBLIC key to give GHI (base64 SPKI):\n\n${pemBody(pair.publicKey)}\n`);
  } else {
    fail('usage: npm run galaxy:keys -- status | export <file> | init');
  }
} catch (error) {
  fail(`${error.code || 'ERROR'}: ${error.message}`);
}

// Inside a git work tree with a remote (a linked work tree's .git is a file).
function couldBePushed(dir) {
  for (let d = dir; ; d = path.dirname(d)) {
    const git = path.join(d, '.git');
    if (fs.existsSync(git)) {
      if (fs.statSync(git).isFile()) return true;
      try { if (fs.readFileSync(path.join(git, 'config'), 'utf8').includes('[remote ')) return true; } catch { return true; }
    }
    if (path.dirname(d) === d) return false;
  }
}
