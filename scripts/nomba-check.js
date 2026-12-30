// Checks the Nomba keys in .env WITHOUT printing them. Run from the backend folder:
//   node scripts/nomba-check.js
//   node scripts/nomba-check.js ING-XXXXXXXXXXXX    (also shows what Nomba reports for that payment)
// It shows whether each setting is present and well-formed, then asks Nomba for a sign-in token
// and prints only Nomba's status code and message.
require('dotenv').config();

const NAMES = ['NOMBA_BASE_URL', 'NOMBA_CLIENT_ID', 'NOMBA_CLIENT_SECRET', 'NOMBA_ACCOUNT_ID', 'NOMBA_WEBHOOK_SECRET'];

const describe = (name) => {
  const raw = process.env[name];
  if (raw === undefined) return 'MISSING';
  if (raw === '') return 'EMPTY';
  const notes = [`${raw.length} characters`];
  if (raw !== raw.trim()) notes.push('has spaces at the start or end');
  if (/^["'].*["']$/.test(raw.trim())) notes.push('wrapped in quotes');
  if (/\s/.test(raw.trim())) notes.push('has a space inside');
  if (name === 'NOMBA_BASE_URL') notes.push(`value: ${raw}`);
  if (name === 'NOMBA_ACCOUNT_ID' || name === 'NOMBA_CLIENT_ID') {
    notes.push(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(raw.trim()) ? 'standard ID format' : 'not the usual ID format (check you copied the right value)');
  }
  return notes.join(', ');
};

const tryToken = async (baseUrl, swap = false) => {
  const clientId = (swap ? process.env.NOMBA_ACCOUNT_ID : process.env.NOMBA_CLIENT_ID) || '';
  const accountId = (swap ? process.env.NOMBA_CLIENT_ID : process.env.NOMBA_ACCOUNT_ID) || '';
  try {
    const response = await fetch(`${baseUrl.replace(/\/+$/, '')}/v1/auth/token/issue`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', accountId: accountId.trim() },
      body: JSON.stringify({
        grant_type: 'client_credentials',
        client_id: clientId.trim(),
        client_secret: (process.env.NOMBA_CLIENT_SECRET || '').trim()
      })
    });
    const json = await response.json().catch(() => null);
    const ok = response.status === 200 && Boolean(json?.data?.access_token);
    return `HTTP ${response.status}, code ${json?.code ?? '-'}, "${json?.description ?? json?.message ?? ''}"${ok ? '  -> SIGN-IN WORKS' : ''}`;
  } catch (error) {
    return `could not reach Nomba (${error.message})`;
  }
};

(async () => {
  console.log('\nSettings in .env (values are never shown):');
  NAMES.forEach((name) => console.log(`  ${name}: ${describe(name)}`));
  console.log('\nAsking Nomba for a sign-in token:');
  console.log(`  Sandbox (https://sandbox.nomba.com): ${await tryToken('https://sandbox.nomba.com')}`);
  console.log(`  Live    (https://api.nomba.com):     ${await tryToken('https://api.nomba.com')}`);
  console.log('\nSame keys with Client ID and Account ID swapped (in case they were pasted the wrong way round):');
  console.log(`  Sandbox: ${await tryToken('https://sandbox.nomba.com', true)}`);
  console.log(`  Live:    ${await tryToken('https://api.nomba.com', true)}`);
  const reference = (process.argv[2] || '').trim();
  if (/^ING-[A-Z0-9]{12}$/.test(reference)) {
    console.log(`\nWhat Nomba reports for ${reference}:`);
    try {
      const base = (process.env.NOMBA_BASE_URL || 'https://sandbox.nomba.com').replace(/\/+$/, '');
      const tokenRes = await fetch(`${base}/v1/auth/token/issue`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', accountId: (process.env.NOMBA_ACCOUNT_ID || '').trim() },
        body: JSON.stringify({ grant_type: 'client_credentials', client_id: (process.env.NOMBA_CLIENT_ID || '').trim(), client_secret: (process.env.NOMBA_CLIENT_SECRET || '').trim() })
      });
      const token = (await tokenRes.json().catch(() => null))?.data?.access_token;
      if (!token) {
        console.log('  could not sign in to Nomba');
      } else {
        const res = await fetch(`${base}/v1/checkout/transaction?idType=ORDER_REFERENCE&id=${encodeURIComponent(reference)}`, {
          headers: { Authorization: `Bearer ${token}`, accountId: (process.env.NOMBA_ACCOUNT_ID || '').trim() }
        });
        const json = await res.json().catch(() => null);
        console.log(`  HTTP ${res.status}`);
        console.log(JSON.stringify(json, null, 2).split('\n').map((line) => `  ${line}`).join('\n'));
      }
    } catch (error) {
      console.log(`  could not reach Nomba (${error.message})`);
    }
  }
  console.log('\nCopy everything above into the chat. It contains no keys.\n');
})();
