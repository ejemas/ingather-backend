// Nomba Checkout (Dec 2026). Docs: developer.nomba.com
//   Token:    POST /v1/auth/token/issue   (header accountId; client_id, client_secret)
//   Checkout: POST /v1/checkout/order     -> data.checkoutLink
//   Verify:   GET  /v1/checkout/transaction?idType=ORDER_REFERENCE&id=<our reference>
// Settings (never in code): NOMBA_BASE_URL, NOMBA_CLIENT_ID, NOMBA_CLIENT_SECRET, NOMBA_ACCOUNT_ID,
// NOMBA_WEBHOOK_SECRET (the signature key set on Nomba's Webhook Setup page).
// Without keys, and only against the sandbox, calls go keyless (Nomba's "Try the API" mode) so the
// flow can be tested locally. Production always needs keys.
const crypto = require('crypto');

const SANDBOX_URL = 'https://sandbox.nomba.com';
const REQUEST_TIMEOUT_MS = 15000;

const baseUrl = () => String(process.env.NOMBA_BASE_URL || SANDBOX_URL).replace(/\/+$/, '');
const isSandbox = () => baseUrl().includes('sandbox');
const hasKeys = () => Boolean(process.env.NOMBA_CLIENT_ID && process.env.NOMBA_CLIENT_SECRET && process.env.NOMBA_ACCOUNT_ID);
const isKeyless = () => !hasKeys() && isSandbox();
const isConfigured = () => hasKeys() || isKeyless();

// Tickets are never sold on the live site with test keys: a test card would get a real ticket.
const isLiveServer = () => process.env.NODE_ENV === 'production' || Boolean(process.env.RENDER);
const canSellTickets = () => isConfigured() && !(isSandbox() && isLiveServer());

const nombaError = (message, details) => Object.assign(new Error(message), { isNombaError: true, details });

const request = async (method, path, { headers = {}, body } = {}) => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(`${baseUrl()}${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', ...headers },
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal
    });
    const text = await response.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { json = null; }
    return { status: response.status, json };
  } catch (error) {
    throw nombaError(error.name === 'AbortError' ? 'Nomba took too long to respond.' : 'Could not reach Nomba.', error.message);
  } finally {
    clearTimeout(timer);
  }
};

// Access tokens are short-lived; keep one until a minute before it expires.
let cachedToken = null;
const getAccessToken = async () => {
  if (cachedToken && cachedToken.expiresAt - 60000 > Date.now()) return cachedToken.value;
  const { status, json } = await request('POST', '/v1/auth/token/issue', {
    headers: { accountId: process.env.NOMBA_ACCOUNT_ID },
    body: {
      grant_type: 'client_credentials',
      client_id: process.env.NOMBA_CLIENT_ID,
      client_secret: process.env.NOMBA_CLIENT_SECRET
    }
  });
  const token = json?.data?.access_token;
  if (status !== 200 || !token) {
    throw nombaError('Nomba sign-in failed. Check the Nomba keys in the server settings.', { status, code: json?.code });
  }
  const expires = Date.parse(json.data.expiresAt);
  cachedToken = { value: token, expiresAt: Number.isFinite(expires) ? expires : Date.now() + 10 * 60000 };
  return token;
};

const authHeaders = async () => {
  if (isKeyless()) return {};
  if (!hasKeys()) throw nombaError('Payments are not set up on this server yet.');
  return { Authorization: `Bearer ${await getAccessToken()}`, accountId: process.env.NOMBA_ACCOUNT_ID };
};

// Returns { checkoutLink, nombaOrderReference }.
const createCheckoutOrder = async ({ reference, amount, customerEmail, callbackUrl, customerId, allowedPaymentMethods }) => {
  const order = {
    orderReference: reference,
    amount: Number(amount).toFixed(2),
    currency: 'NGN',
    callbackUrl
  };
  if (customerEmail) order.customerEmail = customerEmail;
  if (customerId) order.customerId = String(customerId);
  if (allowedPaymentMethods) order.allowedPaymentMethods = allowedPaymentMethods;
  if (hasKeys()) order.accountId = process.env.NOMBA_ACCOUNT_ID;

  const { status, json } = await request('POST', '/v1/checkout/order', { headers: await authHeaders(), body: { order } });
  const link = json?.data?.checkoutLink;
  if (status >= 400 || json?.code !== '00' || !link) {
    if (status === 401) cachedToken = null;
    throw nombaError('Nomba could not start the payment. Please try again.', { status, code: json?.code, description: json?.description });
  }
  return { checkoutLink: link, nombaOrderReference: json.data.orderReference || null };
};

// Asks Nomba what happened to the order with our reference (Fetch checkout transaction).
// Returns { found, success, failed, status, amount, transactionId, orderReference }.
// A payment counts only when data.success is true AND the status says it succeeded.
const verifyByReference = async (reference) => {
  const query = `idType=ORDER_REFERENCE&id=${encodeURIComponent(reference)}`;
  const { status, json } = await request('GET', `/v1/checkout/transaction?${query}`, { headers: await authHeaders() });
  if (status === 401) cachedToken = null;
  if (status >= 400 || !json || json.code !== '00') {
    if (status === 404) return { found: false, success: false, failed: false };
    throw nombaError('Could not check the payment with Nomba.', { status, code: json?.code });
  }
  const data = json.data || {};
  const order = data.order || null;
  const details = data.transactionDetails || {};
  if (!order) return { found: false, success: false, failed: false };
  const txStatus = String(details.status || '').toUpperCase();
  const amount = Number(order.amount);
  return {
    found: true,
    // Card payments report "PAYMENT SUCCESSFUL"; other methods may word it differently.
    success: data.success === true && /SUCCESS/.test(txStatus) && !/FAIL|REVERS|PENDING/.test(txStatus),
    failed: /FAIL|DECLIN/.test(txStatus),
    status: txStatus || 'PENDING',
    amount: Number.isFinite(amount) ? amount : null,
    transactionId: details.paymentReference || order.orderId || null,
    orderReference: order.orderReference || null
  };
};

// Bank list and account names, for organisers' payout accounts. Both can be refused by Nomba until the
// server's address is allowed there, so callers must cope with an error.
let cachedBanks = null;
const listBanks = async () => {
  if (cachedBanks && Date.now() - cachedBanks.at < 24 * 3600 * 1000) return cachedBanks.value;
  const { status, json } = await request('GET', '/v1/transfers/banks', { headers: await authHeaders() });
  const list = Array.isArray(json?.data) ? json.data : json?.data?.results;
  if (status >= 400 || !Array.isArray(list)) throw nombaError('Could not load the bank list.', { status, code: json?.code });
  const value = list
    .map((bank) => ({ code: String(bank?.code || '').trim(), name: String(bank?.name || '').trim() }))
    .filter((bank) => bank.code && bank.name)
    .sort((a, b) => a.name.localeCompare(b.name));
  if (value.length === 0) throw nombaError('Nomba returned no banks.');
  cachedBanks = { at: Date.now(), value };
  return value;
};

const lookupAccountName = async ({ bankCode, accountNumber }) => {
  const { status, json } = await request('POST', '/v1/transfers/bank/lookup', {
    headers: await authHeaders(), body: { accountNumber, bankCode }
  });
  const name = String(json?.data?.accountName || '').trim();
  if (status >= 400 || json?.code !== '00' || !name) {
    throw nombaError('Could not confirm this account.', { status, code: json?.code });
  }
  return name;
};

// Nomba signs webhooks: HMAC-SHA256 (Base64) over these values joined with ":".
const webhookSignatureBase = (payload, timestamp) => {
  const data = payload?.data || {};
  const merchant = data.merchant || {};
  const tx = data.transaction || {};
  const responseCode = tx.responseCode === 'null' || tx.responseCode == null ? '' : tx.responseCode;
  return [
    payload?.event_type, payload?.requestId,
    merchant.userId, merchant.walletId,
    tx.transactionId, tx.type, tx.time, responseCode,
    timestamp
  ].map(value => (value == null ? '' : String(value))).join(':');
};

const verifyWebhookSignature = (payload, headers) => {
  const secret = process.env.NOMBA_WEBHOOK_SECRET;
  if (!secret) return { checked: false, valid: false };
  const signature = String(headers['nomba-signature'] || headers['nomba-sig-value'] || '');
  const timestamp = String(headers['nomba-timestamp'] || '');
  if (!signature || !timestamp) return { checked: true, valid: false };
  const expected = crypto.createHmac('sha256', secret).update(webhookSignatureBase(payload, timestamp)).digest('base64');
  const a = Buffer.from(signature);
  const b = Buffer.from(expected);
  return { checked: true, valid: a.length === b.length && crypto.timingSafeEqual(a, b) };
};

module.exports = {
  isConfigured,
  canSellTickets,
  isKeyless,
  createCheckoutOrder,
  verifyByReference,
  listBanks,
  lookupAccountName,
  verifyWebhookSignature,
  webhookSignatureBase,
  _resetTokenForTests: () => { cachedToken = null; cachedBanks = null; }
};
