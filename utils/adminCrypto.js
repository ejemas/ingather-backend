// Small crypto helpers for the admin dashboard: authenticator codes (TOTP),
// encrypting the authenticator secret, hashing tokens and backup codes.
// Uses only Node's built-in crypto, so no new packages are needed.
const crypto = require('crypto');

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const TOTP_STEP_SECONDS = 30;
const TOTP_DIGITS = 6;

const base32Encode = (buffer) => {
  let bits = 0;
  let value = 0;
  let output = '';
  for (const byte of buffer) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return output;
};

const base32Decode = (input) => {
  const clean = String(input || '').toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = 0;
  let value = 0;
  const bytes = [];
  for (const char of clean) {
    value = (value << 5) | BASE32_ALPHABET.indexOf(char);
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
};

const generateTotpSecret = () => base32Encode(crypto.randomBytes(20));

const totpAt = (secret, counter) => {
  const key = base32Decode(secret);
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(counter));
  const hmac = crypto.createHmac('sha1', key).update(buf).digest();
  const offset = hmac[hmac.length - 1] & 0xf;
  const code = (hmac.readUInt32BE(offset) & 0x7fffffff) % 10 ** TOTP_DIGITS;
  return String(code).padStart(TOTP_DIGITS, '0');
};

const currentCounter = (now = Date.now()) => Math.floor(now / 1000 / TOTP_STEP_SECONDS);

// Accepts the code for now, 30 seconds ago and 30 seconds ahead (phone clocks drift).
const verifyTotp = (secret, code, now = Date.now()) => {
  const clean = String(code || '').replace(/\s/g, '');
  if (!/^\d{6}$/.test(clean) || !secret) return false;
  const counter = currentCounter(now);
  for (const drift of [-1, 0, 1]) {
    const expected = totpAt(secret, counter + drift);
    if (crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(clean))) return true;
  }
  return false;
};

const otpauthUrl = ({ secret, email, issuer = 'Ingather Admin' }) => (
  `otpauth://totp/${encodeURIComponent(issuer)}:${encodeURIComponent(email)}`
  + `?secret=${secret}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`
);

const formatSecretForPeople = (secret) => String(secret).match(/.{1,4}/g).join(' ');

// The encryption key comes from ADMIN_ENCRYPTION_KEY when set,
// otherwise it is derived from JWT_SECRET so local testing works with no new settings.
const getEncryptionKey = () => {
  const raw = process.env.ADMIN_ENCRYPTION_KEY || process.env.JWT_SECRET;
  if (!raw) {
    throw new Error('ADMIN_ENCRYPTION_KEY or JWT_SECRET must be set for the admin dashboard');
  }
  return Buffer.from(crypto.hkdfSync('sha256', Buffer.from(raw), Buffer.from('ingather-admin'), Buffer.from('totp-secret'), 32));
};

const encryptSecret = (plain) => {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', getEncryptionKey(), iv);
  const encrypted = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return ['v1', iv.toString('base64'), tag.toString('base64'), encrypted.toString('base64')].join(':');
};

const decryptSecret = (stored) => {
  if (!stored) return null;
  const [version, iv, tag, data] = String(stored).split(':');
  if (version !== 'v1') return null;
  const decipher = crypto.createDecipheriv('aes-256-gcm', getEncryptionKey(), Buffer.from(iv, 'base64'));
  decipher.setAuthTag(Buffer.from(tag, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(data, 'base64')), decipher.final()]).toString('utf8');
};

const sha256 = (value) => crypto.createHash('sha256').update(String(value)).digest('hex');

const randomToken = (bytes = 32) => crypto.randomBytes(bytes).toString('base64url');

// Backup codes look like 7KQ2-M9XD. No 0/O or 1/I so they are easy to read back.
const BACKUP_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const generateBackupCode = () => {
  const bytes = crypto.randomBytes(8);
  const chars = Array.from(bytes, (b) => BACKUP_ALPHABET[b % BACKUP_ALPHABET.length]).join('');
  return `${chars.slice(0, 4)}-${chars.slice(4)}`;
};
const normaliseBackupCode = (code) => String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const hashBackupCode = (code) => sha256(`backup:${normaliseBackupCode(code)}`);

const generateEmailCode = () => String(crypto.randomInt(0, 1000000)).padStart(6, '0');

const safeEqualHex = (a, b) => {
  if (!a || !b || a.length !== b.length) return false;
  return crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
};

module.exports = {
  base32Encode,
  base32Decode,
  generateTotpSecret,
  totpAt,
  currentCounter,
  verifyTotp,
  otpauthUrl,
  formatSecretForPeople,
  encryptSecret,
  decryptSecret,
  sha256,
  randomToken,
  generateBackupCode,
  normaliseBackupCode,
  hashBackupCode,
  generateEmailCode,
  safeEqualHex
};
