#!/usr/bin/env bash
# Galaxy UAT: READ-ONLY check, run ON THE SERVER.   bash galaxy-server-check.sh <backend folder>
#
# Fetches and rotates no key, restarts nothing, writes nothing, changes nothing. Its only network calls are
# a "what is my IP" lookup and one plain GET of GHI's home page (no credentials, not a key fetch).
# Secrets are shown only as a length and a short fingerprint; private keys are never printed.
APP="${1:?usage: bash galaxy-server-check.sh <backend folder>}"
KS="$APP/data/galaxy-keys"
cd "$APP" 2>/dev/null || { echo "folder not found: $APP"; exit 1; }
[ -f src/services/galaxyKeyStore.service.js ] || { echo "no Galaxy code in $APP: is this the backend's folder?"; exit 1; }
h() { echo; echo "===== $*"; }

h "1. WHEN AND WHO"
echo "run as $(id -un), server time $(date '+%F %T %Z'), UTC $(date -u '+%F %T')"
echo "commit: $(git log -1 --format='%h %ci %s' 2>/dev/null)"

h "2. OUTGOING IP AND REACHING GHI"
echo "outgoing IP: $(curl -s --max-time 15 https://api.ipify.org || echo 'lookup failed')"
curl -sS -o /dev/null -w 'GHI home page: HTTP %{http_code}, connect %{time_connect}s, total %{time_total}s, address %{remote_ip}\n' --max-time 20 https://uat-gxapi.galaxyhealth.com/ 2>&1
env | grep -iE '^(https?|no)_proxy=' | sed -E 's#//[^@/]*@#//***@#' || true

h "3. THE RUNNING BACKEND (more than one process means several schedulers)"
PIDS="$(pgrep -f 'src/server\.js' 2>/dev/null)"
[ -n "$PIDS" ] || echo "no process found with src/server.js in its command line"
for p in $PIDS; do
  echo "pid $p  user $(ps -o user= -p "$p" 2>/dev/null)  started $(ps -o lstart= -p "$p" 2>/dev/null)"
  echo "   runs in: $(readlink "/proc/$p/cwd" 2>/dev/null || echo 'not readable as this user')"
  echo "   GX_ names set by the process manager itself (these override .env): $(tr '\0' '\n' < "/proc/$p/environ" 2>/dev/null | grep -oE '^GX_[A-Z_]+' | tr '\n' ' ')"
done
[ -S "${PM2_HOME:-$HOME/.pm2}/rpc.sock" ] && command -v pm2 >/dev/null 2>&1 && pm2 list --no-color 2>/dev/null   # only if pm2 already runs: never starts it

h "4. KEY FILES: owner, permission, last change (the backend's user must be able to WRITE them)"
ls -ld --time-style=full-iso "$KS" 2>/dev/null
ls -l --time-style=full-iso "$KS" 2>/dev/null
echo "ghi-current.json: $(cat "$KS/ghi-current.json" 2>&1)"
echo "key-fetches.json: $(cat "$KS/key-fetches.json" 2>&1)"
echo "git: $(git --no-optional-locks status --short -- data/galaxy-keys 2>/dev/null | tr '\n' ';')"
node -e '
const fs=require("fs"),c=require("crypto"),d=process.argv[1]+"/";
const fp=(n)=>{try{return c.createHash("sha256").update(c.createPublicKey(fs.readFileSync(d+n)).export({type:"spki",format:"der"})).digest("hex").slice(0,12)}catch(e){return e.code||"unreadable"}};
console.log("GHI key "+fp("ghi-current.pem"));
for(const n of ["nc-current","nc-prev","nc-next"]){const a=fp(n+".pem"),b=fp(n+".key");console.log(n.padEnd(11)+a+"  private key matches: "+(a===b));}' "$KS"

h "5. SETTINGS THE BACKEND LOADS (.env.local first, then .env)"
node -e '
const fs=require("fs"),c=require("crypto"),e={},src={};
for(const f of [".env.local",".env"]){let t;try{t=fs.readFileSync(f,"utf8")}catch(x){console.log(f+": "+x.code);continue}
 for(const l of t.split(/\r?\n/)){const m=/^\s*(GX_[A-Z_]+)\s*=(.*)$/.exec(l);if(!m)continue;if(m[1] in e){console.log("DUPLICATE "+m[1]+" in "+f+" (ignored, or overriding within the same file)");continue}
 e[m[1]]=m[2].trim().replace(/^(["\x27])(.*)\1$/,"$2");src[m[1]]=f;}}
for(const k of ["GX_BASE_URL","GX_CHANNEL_ID","GX_USER_AGENT","GX_SRC_SYSTEM_NAME","GX_SRC_CLIENT_ID","GX_CLIENT_IP","GX_KEY_STORE_DIR","GX_KEY_SCHEDULER","GX_KEY_REFRESH_AT","GX_RSA_PADDING","GX_OAEP_HASH","GX_AES_MODE","GX_AES_IV_LENGTH","GX_AES_TAG_LENGTH"])console.log(k+" = "+(e[k]===undefined?"(not set, default)":JSON.stringify(e[k])+"  from "+src[k]));

for(const k of ["GX_APP_KEY","GX_GHI_STATIC_PUBLIC_KEY"]){const v=e[k];const got=v===undefined?"NOT SET":v.length+" chars, fp "+c.createHash("sha256").update(v).digest("hex").slice(0,10);console.log(k+": "+got);}'

h "6. WHAT THE KEY FETCH LOGGED (no secrets in these lines)"
LOGS="$(ls "$HOME"/.pm2/logs/*.log /root/.pm2/logs/*.log /home/*/.pm2/logs/*.log /var/log/pm2/*.log 2>/dev/null | sort -u)"
[ -n "$LOGS" ] && grep -HnE '\[galaxy\].*(getCurrentPubKey|GHI public key|no GHI key|not retried|key scheduler|transport error)' $LOGS 2>/dev/null | tail -60
command -v journalctl >/dev/null 2>&1 && journalctl --since '-6 days' --no-pager 2>/dev/null | grep -E '\[galaxy\].*(getCurrentPubKey|no GHI key|not retried|key scheduler|transport error)' | tail -60
for f in logs/api-calls/*/galaxy-health.ndjson; do
  [ -f "$f" ] && grep -h '"getCurrentPubKey"' "$f" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>s.split("\n").filter(Boolean).forEach(l=>{try{const o=JSON.parse(l);console.log(o.timestamp,o.outcome,Math.round(o.durationMs||0)+"ms",JSON.stringify(o.error&&{type:o.error.type,code:o.error.code,httpStatus:o.error.httpStatus,message:o.error.message}))}catch{}}))'
done
echo; echo "END (nothing was changed)"
