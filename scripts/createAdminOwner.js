#!/usr/bin/env node
// Creates the first owner of the admin dashboard. Run it once from the backend folder:
//
//   node scripts/createAdminOwner.js you@example.com "Your Name"
//
// It asks for a password (typed, not shown). On first sign-in you set up the authenticator app.
// If the email already exists, nothing is changed.
require('dotenv').config();
const readline = require('readline');
const bcrypt = require('bcryptjs');
const pool = require('../config/database');
const { getPasswordProblem } = require('../utils/passwordPolicy');

const askHidden = (question) => new Promise((resolve) => {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  rl.stdoutMuted = true;
  rl._writeToOutput = function writeToOutput(text) {
    if (rl.stdoutMuted && !text.startsWith(question)) rl.output.write('*');
    else rl.output.write(text);
  };
  rl.question(question, (answer) => {
    rl.close();
    process.stdout.write('\n');
    resolve(answer);
  });
});

const main = async () => {
  const [emailArg, ...nameParts] = process.argv.slice(2);
  const email = String(emailArg || '').trim().toLowerCase();
  const fullName = nameParts.join(' ').trim();
  if (!email.includes('@') || !fullName) {
    console.log('Usage: node scripts/createAdminOwner.js you@example.com "Your Name"');
    process.exit(1);
  }

  const existing = await pool.query('SELECT id, role FROM admin_users WHERE LOWER(email) = $1', [email]);
  if (existing.rows.length) {
    console.log(`${email} is already on the admin team (${existing.rows[0].role}). Nothing changed.`);
    await pool.end();
    return;
  }

  const password = process.env.ADMIN_OWNER_PASSWORD || await askHidden('Choose a password (at least 12 characters): ');
  if (password.length < 12) {
    console.log('That password is too short. Use at least 12 characters.');
    process.exit(1);
  }
  const problem = getPasswordProblem(password);
  if (problem) {
    console.log(problem);
    process.exit(1);
  }
  const confirm = process.env.ADMIN_OWNER_PASSWORD || await askHidden('Type it again: ');
  if (confirm !== password) {
    console.log('The two passwords did not match. Nothing changed.');
    process.exit(1);
  }

  const hash = await bcrypt.hash(password, 12);
  const created = await pool.query(
    `INSERT INTO admin_users (email, full_name, role, password_hash) VALUES ($1, $2, 'owner', $3) RETURNING id`,
    [email, fullName, hash]
  );
  await pool.query(
    `INSERT INTO admin_activity_log (admin_id, admin_name, admin_email, kind, action, detail)
     VALUES ($1, $2, $3, 'change', 'Owner created', 'Created from the server with scripts/createAdminOwner.js')`,
    [created.rows[0].id, fullName, email]
  );
  console.log(`Done. ${fullName} (${email}) is the owner. Sign in at /admin and set up your authenticator app.`);
  await pool.end();
};

main().catch(async (error) => {
  console.error('Could not create the owner:', error.message);
  if (/admin_users/.test(error.message)) {
    console.error('Run backend/sql/2026-11-12-admin-dashboard.sql in Supabase first.');
  }
  try { await pool.end(); } catch (e) { /* ignore */ }
  process.exit(1);
});
