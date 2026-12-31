// Emails the admin dashboard sends: sign-in codes and owner alerts.
// Uses the same ZeptoMail sender as the rest of Ingather; emailService.js is not changed.
const pool = require('../config/database');
const { sendZeptoMailEmail } = require('./emailService');

const escapeHtml = (value) => String(value ?? '')
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;');

const wrap = (title, bodyHtml) => `
<div style="font-family: Inter, Arial, sans-serif; background: #F4F4F3; padding: 32px 16px;">
  <div style="max-width: 480px; margin: 0 auto; background: #FFFFFF; border-radius: 20px; padding: 28px;">
    <p style="margin: 0 0 18px; font-size: 13px; font-weight: 600; color: #C84B07;">Ingather Admin</p>
    <h1 style="margin: 0 0 12px; font-size: 22px; letter-spacing: -0.02em; color: #111111;">${escapeHtml(title)}</h1>
    ${bodyHtml}
    <p style="margin: 24px 0 0; font-size: 12px; line-height: 1.5; color: #8A8A8A;">This email is about the Ingather admin dashboard. Organiser accounts are not affected.</p>
  </div>
</div>`;

const p = (text) => `<p style="margin: 0 0 12px; font-size: 14px; line-height: 1.6; color: #3F3F3F;">${text}</p>`;

const send = async ({ to, name, subject, title, body }) => {
  try {
    const result = await sendZeptoMailEmail({ to, recipientName: name, subject, html: wrap(title, body) });
    if (!result?.sent) {
      console.warn(`Admin email not sent (${subject}): ${result?.reason || 'unknown reason'}`);
    }
    return result;
  } catch (error) {
    console.warn(`Admin email failed (${subject}): ${error.message}`);
    return { sent: false, reason: error.message };
  }
};

const sendAdminEmailCode = ({ to, name, code }) => send({
  to,
  name,
  subject: `Your Ingather admin sign-in code: ${code}`,
  title: 'Your sign-in code',
  body: p(`Use this code to finish signing in. It works for 10 minutes.`)
    + `<p style="margin: 8px 0 16px; font-size: 30px; font-weight: 700; letter-spacing: 0.18em; color: #111111;">${escapeHtml(code)}</p>`
    + p('If you did not try to sign in, change your password and tell the owner.')
});

// Every owner gets these alerts.
const alertOwners = async ({ subject, title, lines }) => {
  try {
    const owners = await pool.query(
      `SELECT email, full_name FROM admin_users WHERE role = 'owner' AND disabled_at IS NULL`
    );
    const body = lines.map((line) => p(escapeHtml(line))).join('');
    await Promise.all(owners.rows.map((owner) => send({
      to: owner.email,
      name: owner.full_name,
      subject,
      title,
      body
    })));
  } catch (error) {
    console.warn('Could not send owner alert:', error.message);
  }
};

const alertAccountPaused = ({ email, name }) => alertOwners({
  subject: 'Ingather admin: an account was paused',
  title: 'An admin account was paused',
  lines: [
    `${name || email} (${email}) typed a wrong password or code 5 times.`,
    'The account is paused for 15 minutes. If this was not them, remove them from the Team page.'
  ]
});

const alertNewDevice = ({ email, name, userAgent, ip }) => alertOwners({
  subject: 'Ingather admin: sign-in from a new device',
  title: 'New device signed in',
  lines: [
    `${name || email} signed in to the admin dashboard from a device we have not seen before.`,
    `Device: ${userAgent || 'unknown'}${ip ? `, IP ${ip}` : ''}.`
  ]
});

// Test mode for broadcasts: the broadcast exactly as organisers will read it, sent only to you.
const sendBroadcastTest = ({ to, name, title, message }) => send({
  to,
  name,
  subject: `Test broadcast: ${title}`,
  title: 'Test broadcast, only you got this',
  body: p('This is how organisers will see it in their notifications. Nothing has been sent to them yet.')
    + `<div style="margin: 14px 0 6px; padding: 16px; border: 1px solid #ECECEA; border-radius: 14px; background: #FAFAF9;">`
    + `<p style="margin: 0 0 6px; font-size: 15px; font-weight: 600; color: #111111;">${escapeHtml(title)}</p>`
    + `<p style="margin: 0; font-size: 14px; line-height: 1.6; color: #3F3F3F; white-space: pre-wrap;">${escapeHtml(message)}</p></div>`
});

// Every owner is told about every broadcast. `group` names the chosen group, or is empty for everyone.
const alertBroadcastSent = ({ title, adminName, reached, when, group = '' }) => alertOwners({
  subject: `Ingather admin: a broadcast went to ${reached} ${reached === 1 ? 'organisation' : 'organisations'}`,
  title: group ? 'A broadcast went to some organisers' : 'A broadcast went to every organiser',
  lines: [
    `"${title}" now shows in the notifications of ${reached} ${reached === 1 ? 'organisation' : 'organisations'}${group ? ` (${group})` : ''}.`,
    `Sent by ${adminName} on ${when}, confirmed with their authenticator code.`,
    'Broadcasts cannot be unsent. If this was not them, remove their access from the Team page.'
  ]
});

const nairaWords = (value) => `\u20A6${Number(value || 0).toLocaleString('en-NG')}`;
const row = (label, value, strong) => `<tr><td style="padding: 9px 0; border-top: 1px solid ${strong ? '#111111' : '#ECECEA'}; font-size: 14px; color: ${strong ? '#111111' : '#5A5A5A'}; font-weight: ${strong ? 600 : 400};">${escapeHtml(label)}</td><td style="padding: 9px 0; border-top: 1px solid ${strong ? '#111111' : '#ECECEA'}; font-size: 14px; font-weight: 600; color: #111111; text-align: right;">${escapeHtml(value)}</td></tr>`;

// Monday morning: who to pay today. Sent to one owner at a time.
const sendOwnerPayoutReminder = ({ to, name, organisers, total, refunds, refundsTotal, link }) => {
  const count = organisers.length;
  const title = count ? `Pay ${count} ${count === 1 ? 'organiser' : 'organisers'} today` : `Send ${refunds} ${refunds === 1 ? 'refund' : 'refunds'}`;
  const first = organisers.filter((item) => item.firstPayout).map((item) => item.name);
  const noBank = organisers.filter((item) => !item.hasBank).map((item) => item.name);
  return send({
    to, name,
    subject: `${title}${count ? `: ${nairaWords(total)}` : ''}`,
    title,
    body: p(`Good morning${name ? `, ${escapeHtml(String(name).split(/\s+/)[0])}` : ''}. ${count ? 'These are ready to pay from Nomba.' : 'Nobody is waiting for a payout today.'}`)
      + `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse: collapse; margin: 0 0 14px;">`
      + organisers.map((item) => row(item.name, nairaWords(item.amount))).join('')
      + (count ? row('Total', nairaWords(total), true) : '')
      + (refunds ? row(`Refunds to send (${refunds})`, nairaWords(refundsTotal)) : '')
      + '</table>'
      + (first.length ? p(`First payout: ${escapeHtml(first.join(', '))}. Call to confirm the account before you pay.`) : '')
      + (noBank.length ? p(`No bank account yet: ${escapeHtml(noBank.join(', '))}. You can't pay them until they add one.`) : '')
      + `<p style="margin: 18px 0 0;"><a href="${escapeHtml(link)}" style="display: inline-block; padding: 12px 20px; border-radius: 999px; background: #C84B07; color: #FFFFFF; font-size: 14px; font-weight: 600; text-decoration: none;">Open payouts</a></p>`
  });
};

const alertOrganiserSuspended = ({ name, email, reason, by, lifted }) => alertOwners({
  subject: `Ingather admin: ${name} was ${lifted ? 'allowed back' : 'suspended'}`,
  title: lifted ? `${name} can use Ingather again` : `${name} was suspended`,
  lines: lifted
    ? [`${by} lifted the suspension on ${name} (${email}). Their pages are open again and their payouts are back on the list.`]
    : [`${by} suspended ${name} (${email}). Reason: ${reason}.`, 'They are signed out, their event pages take nobody new and their payouts are held. You can undo it from Organisations.']
});

const ROLE_WORDS = { owner: 'Owner', admin: 'Admin', viewer: 'Viewer' };
const ROLE_CAN = {
  owner: 'can do everything, including adding and removing people and reading the activity log',
  admin: 'can invite people from the waitlist, answer help tickets and send broadcasts',
  viewer: 'can see every number and list, but cannot invite, reply or send anything'
};

// Invite for a new team member: a link to set their own password.
const sendTeamInvite = ({ to, name, inviterName, role, link, hours }) => send({
  to,
  name,
  subject: `${inviterName} added you to Ingather Admin`,
  title: `You have been added as ${role === 'admin' ? 'an' : 'a'} ${ROLE_WORDS[role]}`,
  body: p(`${escapeHtml(inviterName)} added you to the Ingather admin dashboard. As ${role === 'admin' ? 'an' : 'a'} ${ROLE_WORDS[role]}, you ${ROLE_CAN[role]}.`)
    + p(`Set your password with the button below. The link works for ${hours} hours, once. After that you set up an authenticator app on your phone; every sign-in asks for a code from it.`)
    + `<p style="margin: 18px 0;"><a href="${escapeHtml(link)}" style="display: inline-block; padding: 12px 20px; border-radius: 999px; background: #C84B07; color: #FFFFFF; font-size: 14px; font-weight: 600; text-decoration: none;">Set my password</a></p>`
    + p('If you were not expecting this, ignore this email.')
});

const alertPersonAdded = ({ name, email, role, by }) => alertOwners({
  subject: `Ingather admin: ${name} was added as ${ROLE_WORDS[role]}`,
  title: `${name} was added to the team`,
  lines: [
    `${by} added ${name} (${email}) as ${ROLE_WORDS[role]}. They ${ROLE_CAN[role]}.`,
    'They can sign in once they set a password from their email and turn on two-step sign-in.',
    'If you did not expect this, open Team and remove them.'
  ]
});

const alertRoleChanged = ({ name, from, to, by }) => alertOwners({
  subject: `Ingather admin: ${name} is now ${to === 'admin' || to === 'owner' ? 'an' : 'a'} ${ROLE_WORDS[to]}`,
  title: `${name} is now ${to === 'admin' || to === 'owner' ? 'an' : 'a'} ${ROLE_WORDS[to]}`,
  lines: [
    `${by} changed ${name} from ${ROLE_WORDS[from]} to ${ROLE_WORDS[to]}. They now ${ROLE_CAN[to]}.`,
    `If you did not make this change, open Team, set ${name.split(' ')[0]} back to ${ROLE_WORDS[from]} and change your password.`
  ]
});

const alertPersonRemoved = ({ name, email, by }) => alertOwners({
  subject: `Ingather admin: ${name} was removed`,
  title: `${name} can no longer open the admin dashboard`,
  lines: [`${by} removed ${name} (${email}). They were signed out straight away.`]
});

module.exports = {
  sendOwnerPayoutReminder,
  alertOrganiserSuspended,
  sendTeamInvite,
  alertPersonAdded,
  alertRoleChanged,
  alertPersonRemoved,
  sendBroadcastTest,
  alertBroadcastSent,
  sendAdminEmailCode,
  alertOwners,
  alertAccountPaused,
  alertNewDevice
};
