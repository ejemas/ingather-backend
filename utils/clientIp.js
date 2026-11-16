// Works out the visitor's real IP address, so rate limits count people, not proxies.
//
// On the live server, requests pass through Cloudflare and then Render before reaching us,
// so Express's own req.ip gives one of their addresses, which changes from request to request.
// Cloudflare puts the visitor's address in the CF-Connecting-IP header and overwrites any value
// a visitor sends, so it can be trusted there. Locally there is no Cloudflare, so we keep req.ip
// (never X-Forwarded-For directly: a visitor can type anything into that header).
//
// TRUST_CF_CONNECTING_IP=true turns this on outside production (for testing); =false turns it off.
const net = require('net');

const trustCloudflare = () => {
  const setting = String(process.env.TRUST_CF_CONNECTING_IP || '').toLowerCase();
  if (setting === 'true') return true;
  if (setting === 'false') return false;
  return process.env.NODE_ENV === 'production';
};

const getClientIp = (req) => {
  if (trustCloudflare()) {
    const fromCloudflare = String(req.headers['cf-connecting-ip'] || '').trim();
    if (fromCloudflare && net.isIP(fromCloudflare)) return fromCloudflare;
  }
  return req.ip || req.socket?.remoteAddress || 'unknown';
};

// Replaces req.ip for everything after it (rate limits, logs, the admin activity log).
const useClientIp = (req, res, next) => {
  const ip = getClientIp(req);
  Object.defineProperty(req, 'ip', { value: ip, configurable: true, enumerable: true, writable: false });
  next();
};

module.exports = { getClientIp, useClientIp, trustCloudflare };
