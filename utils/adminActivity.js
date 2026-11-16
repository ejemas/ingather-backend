// Writes one line to the admin activity log. Never throws: logging must not break a sign-in.
const pool = require('../config/database');

const clip = (value, max) => (value == null ? null : String(value).slice(0, max));

const logAdminActivity = async ({ req, admin, kind, action, detail }) => {
  try {
    await pool.query(
      `INSERT INTO admin_activity_log (admin_id, admin_name, admin_email, kind, action, detail, ip, user_agent)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        admin?.id || null,
        clip(admin?.name, 120),
        clip(admin?.email, 255),
        kind,
        clip(action, 60),
        clip(detail, 1000),
        clip(req?.ip, 80),
        clip(req?.get?.('user-agent'), 300)
      ]
    );
  } catch (error) {
    console.warn('Could not write admin activity log:', error.message);
  }
};

module.exports = { logAdminActivity };
