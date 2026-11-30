import { normalizeField } from '../constants/apiLog.constants.js';

// ─────────────────────────────────────────────────────────────────────────────
// Which fields of an API payload are sensitive, decided from the field NAME, for
// every insurer at once. The names are the insurers' own (ITGI's nomineeAdress1,
// Chola's Aadhar_No, FG's EmailAddr, Niva Bupa's PAN_NUMBER), so the rules match
// spellings and misspellings rather than one convention.
//
// Kinds, and what helpers/apiLogMask.helper.js leaves of each:
//   secret      nothing                      passwords, tokens, keys, OTPs
//   credential  the first 4 characters       logins and client ids
//   dob         the year                     the rest is needed by no one
//   pincode     the first 3 digits           the rating zone
//   ip          the first two parts
//   name, contact, govid, address, bank, income, medical
//               the shape only (letters → X/x, digits → #)
//
// A field that is not sensitive is null and is logged as it is, except for what
// the value patterns in apiLogMask.helper.js recognise on their own.
// ─────────────────────────────────────────────────────────────────────────────

// Names that contain a sensitive word but carry nothing sensitive.
const SAFE = new Set([
  'tokentype', 'tokenexpiry', 'tokenexpiresin', 'expiresin', 'expiry',
  'ckycconsent', 'ckycconsentdate', 'idname', 'idtype', 'filetype', 'fileextension',
  'nameofinsurancerepository', 'nameofthebankandbranch', 'bankname',
]);

// "panValidation", "isMobileVerified", "addressType": about a field, not the field.
const ABOUT_A_FIELD = /(type|status|flag|verified|verification|validation|valid|available|required|same|sameas[a-z]*|masterflag|consent|format|length|count|source)$/;

// Split a name into lower-case words: customerPANNo → customer, pan, no.
function wordsOf(name) {
  return String(name ?? '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((word) => word.toLowerCase());
}

const PERSON = '(first|middle|last|sur|full|maiden|given|family|father|mother|spouse|husband|wife|guardian'
  + '|nominee|appointee|proposer|insured|member|customer|client|holder|person|applicant|payer|payee'
  + '|contact|doctor|physician|buyer|beneficiary|assignee|owner|relative|patient|officer|pos)';
const PERSON_NAME = new RegExp(`${PERSON}s?(first|middle|last|full)?name`);

const SECRET = /passw|passwd|^pwd|pwd$|secret|token|apikey|appkey|accesskey|privatekey|encryptionkey|decryptionkey|enckey|deckey|aeskey|aesiv|cryptokey|cryptoiv|subscriptionkey|clientkey|consumerkey|signature|^sign$|hmac|checksum|cookie|credential|jwt|bearer|sessionid|cvv|^pin$|^mpin$|^otp$|^(new|old|mobile|email|aadhaar)?otp(code|value|no|number)?$/;
const CREDENTIAL = /^(login|loginid|user|username|userid|clientid|xclientid|authorizationcode|authcode)$/;

const RULES = [
  ['secret', (n) => SECRET.test(n) || /authori[sz]ation$/.test(n)],
  ['credential', (n) => CREDENTIAL.test(n)],
  ['ip', (n) => /ipaddress$|^clientip$|^xforwardedfor$|^xrealip$|^remoteaddr/.test(n)],
  ['dob', (n) => /dob$|^dob|dateofbirth|birthdate|^dobdoi$/.test(n)],
  ['pincode', (n) => /pincode$|pin_?code|zipcode$|postalcode$|^zip$/.test(n)],
  ['contact', (n, w) => /mobile|phone|telephone|telno|faxno|whatsapp|contactno|contactnumber|contactnum|email|mailid/.test(n)
    || w.includes('mob')],
  // Before the document numbers: NameAsPerAadhaar is a name.
  ['name', (n) => n === 'name' || n === 'holder' || n === 'fname' || n === 'lname' || n === 'mname' || n === 'filename'
    || PERSON_NAME.test(n)
    || /nameof(the)?(appointee|nominee|account|insured|proposer|customer|member)|nameasper/.test(n)],
  // Aadhaar in all its spellings, the CERSAI CKYC number, and the document numbers.
  ['govid', (n, w) => w.includes('pan') || n === 'pan' || /pan(no|num|number|card|cardno|cardnumber)$/.test(n)
    || /aad?haa?r|adhaar|adhar/.test(n)
    || /passport|voter|driving?licen[cs]e|^dlno|^dlnumber|udid|abha(no|id|number)|^abha$/.test(n)
    || /^ckyc(no|number|id)$|kycnumber$/.test(n)
    || /^gstin$|^gst(no|number)$|gstin$/.test(n)
    || /^id(no|num|number|value)$|(document|doc|proof)(no|num|number)$|^ovdid$/.test(n)],
  ['bank', (n) => /account(no|num|number)$|^acc(t)?(no|num|number)$|bankacc(ount)?no$|accountnumber|ifsc|micr|^iban$|^vpa$|upiid|^upi$|card(no|num|number)$|^eiano$/.test(n)],
  ['income', (n) => /income$|^salary|salary$|networth$/.test(n)],
  ['address', (n, w) => /address|adress|addr(ess)?(line)?\d*$|emailaddr|landmark|locality/.test(n)
    || ['street', 'house', 'flat', 'building', 'area'].some((word) => w.length <= 2 && w.includes(word))],
  ['medical', (n, w) => !/loading|premium|amount|cover|tenure|buyback|waiting|discount|question|unit$|limit|benefit/.test(n)
    && (/^answers?$|^height|height(cm|in|s)|height$|^weight|weight(kg)?$|^bmi$|disease|medical|preexist|illness|ailment|surgery|diagnos|treatment|medicine|medication|hospitali[sz]ation|^smok|^tobacco|^alcohol|cigarette|pregnan|disabilit|goodhealth|adversehistory|doctor/.test(n)
      || (w.includes('ped') && w.length <= 3))],
];

const cache = new Map();
const CACHE_LIMIT = 5000;
const fieldOf = normalizeField;

/** The kind of sensitive value a field name carries, or null. */
export function sensitivityOf(name) {
  if (name === null || name === undefined || name === '') return null;
  const key = String(name);
  if (cache.has(key)) return cache.get(key);

  const n = normalizeField(key);
  const w = wordsOf(key);
  let kind = null;
  if (!SAFE.has(n)) {
    const match = RULES.find(([, test]) => test(n, w));
    kind = match ? match[0] : null;
    if (kind && kind !== 'secret' && kind !== 'medical' && ABOUT_A_FIELD.test(n)) kind = null;
  }
  if (cache.size >= CACHE_LIMIT) cache.clear();
  cache.set(key, kind);
  return kind;
}

// Inside a sensitive container (an `address` object, a `name` object, a disease
// list) every value is sensitive, except the parts that identify no one and that
// a rejection is usually about.
const PLAIN_PART = /^(city|state|country|district|taluka|type|code|id|qid|questionid|question|index|recordindex|unit|category|relationship|relation)$|(city|state|country|district|type)(code|name)?$/;

export function inheritedSensitivity(name, inherited) {
  if (!inherited) return null;
  if (inherited === 'secret') return 'secret';
  return PLAIN_PART.test(fieldOf(name)) ? null : inherited;
}

// Attribute-style pairs: { "name": "mobileNo", "value": "98…" }.
const PAIR_NAME = new Set(['name', 'key', 'field', 'fieldname', 'attributename', 'parametername', 'paramname']);
const PAIR_VALUE = new Set(['value', 'val', 'fieldvalue', 'attributevalue', 'parametervalue', 'paramvalue']);

export const isPairName = (name) => PAIR_NAME.has(fieldOf(name));
export const isPairValue = (name) => PAIR_VALUE.has(fieldOf(name));
