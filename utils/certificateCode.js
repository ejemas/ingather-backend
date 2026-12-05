// Certificate IDs, e.g. ING-7KQ4-X9M2. Eight random characters from an alphabet without the
// look-alikes 0/O, 1/I/L, so an ID read off a printed certificate is easy to type.
const crypto = require('crypto');

const ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
const BODY_LENGTH = 8;

const generateCertificateCode = () => {
  let body = '';
  while (body.length < BODY_LENGTH) {
    // Rejection sampling keeps every character equally likely.
    const byte = crypto.randomBytes(1)[0];
    if (byte < 248) body += ALPHABET[byte % ALPHABET.length];
  }
  return `ING-${body.slice(0, 4)}-${body.slice(4)}`;
};

// Turns what someone typed ("ing 7kq4 x9m2", "7KQ4-X9M2") into ING-7KQ4-X9M2, or null if it can't be an ID.
const normalizeCertificateCode = (value) => {
  let text = String(value || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (text.length === BODY_LENGTH + 3 && text.startsWith('ING')) text = text.slice(3);
  if (text.length !== BODY_LENGTH) return null;
  for (const ch of text) {
    if (!ALPHABET.includes(ch)) return null;
  }
  return `ING-${text.slice(0, 4)}-${text.slice(4)}`;
};

// The certificate file must really be what it says: checked from its first bytes, not its name.
const FILE_SIGNATURES = {
  'image/png': [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
  'image/jpeg': [0xff, 0xd8, 0xff],
  'application/pdf': [0x25, 0x50, 0x44, 0x46, 0x2d]
};
const MAX_CERTIFICATE_BYTES = 5 * 1024 * 1024;

const detectCertificateType = (buffer) => {
  if (!Buffer.isBuffer(buffer)) return null;
  for (const [type, signature] of Object.entries(FILE_SIGNATURES)) {
    if (buffer.length >= signature.length && signature.every((byte, i) => buffer[i] === byte)) return type;
  }
  return null;
};

module.exports = {
  ALPHABET,
  MAX_CERTIFICATE_BYTES,
  generateCertificateCode,
  normalizeCertificateCode,
  detectCertificateType
};
