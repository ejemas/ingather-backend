// Admin Interns: certificates for Ingather's interns. Each one gets an ID (e.g. ING-7KQ4-X9M2)
// that employers check on the hidden page ingather.app/verify. Everyone on the team who can open
// this section can look; only owners can add, change, revoke or delete.
const pool = require('../config/database');
const { logAdminActivity } = require('../utils/adminActivity');
const {
  MAX_CERTIFICATE_BYTES,
  generateCertificateCode,
  detectCertificateType
} = require('../utils/certificateCode');

const NAME_MAX = 160;
const ROLE_MAX = 160;
const SETUP_MESSAGE = 'Interns are not switched on yet. Run the intern certificates SQL in Supabase first.';

const isMissingTable = (error) => error && (error.code === '42P01' || error.code === '42703');

// Everything except the file itself, with dates as plain YYYY-MM-DD (no time zone shifts).
const COLUMNS = `id, code, full_name, role,
  to_char(start_date, 'YYYY-MM-DD') AS start_date,
  to_char(end_date, 'YYYY-MM-DD') AS end_date,
  to_char(issued_on, 'YYYY-MM-DD') AS issued_on,
  file_type, file_name, file_size, revoked_at, verify_count, last_verified_at, created_at, updated_at`;

const toIntern = (row) => ({
  id: row.id,
  code: row.code,
  fullName: row.full_name,
  role: row.role,
  startDate: row.start_date,
  endDate: row.end_date,
  issuedOn: row.issued_on,
  file: row.file_type ? { type: row.file_type, name: row.file_name, size: row.file_size } : null,
  revoked: Boolean(row.revoked_at),
  revokedAt: row.revoked_at,
  verifyCount: row.verify_count,
  lastVerifiedAt: row.last_verified_at,
  createdAt: row.created_at
});

const cleanText = (value) => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '');

// "2026-11-25" -> the same string if it is a real date, '' if empty, null if not a date.
const cleanDate = (value) => {
  if (value === undefined || value === null || value === '') return '';
  const text = String(value).trim();
  const match = text.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return null;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
  if (year < 2000 || year > 2100) return null;
  return text;
};

const readInput = (body = {}) => {
  const fullName = cleanText(body.fullName);
  const role = cleanText(body.role);
  const startDate = cleanDate(body.startDate);
  const endDate = cleanDate(body.endDate);
  const issuedOn = cleanDate(body.issuedOn);
  if (fullName.length < 2) return { error: "Add the intern's full name." };
  if (fullName.length > NAME_MAX) return { error: `Keep the name under ${NAME_MAX} characters.` };
  if (role.length < 2) return { error: 'Add their role, for example Social Media Manager Intern.' };
  if (role.length > ROLE_MAX) return { error: `Keep the role under ${ROLE_MAX} characters.` };
  if (startDate === null || endDate === null || issuedOn === null) return { error: 'One of the dates is not a real date.' };
  if (startDate && endDate && endDate < startDate) return { error: 'The end date is before the start date.' };
  return { fullName, role, startDate: startDate || null, endDate: endDate || null, issuedOn: issuedOn || null };
};

const readId = (req) => {
  const id = Number(req.params.id);
  return Number.isInteger(id) && id > 0 ? id : null;
};

// GET /api/admin/interns?q=
const listInterns = async (req, res) => {
  const q = cleanText(req.query.q).slice(0, 80);
  try {
    const params = [];
    let where = '';
    if (q) {
      params.push(`%${q.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`);
      where = 'WHERE full_name ILIKE $1 OR role ILIKE $1 OR code ILIKE $1';
    }
    const [rows, totals] = await Promise.all([
      pool.query(`SELECT ${COLUMNS} FROM intern_certificates ${where} ORDER BY created_at DESC, id DESC LIMIT 500`, params),
      pool.query(`SELECT COUNT(*)::int AS total,
          COUNT(*) FILTER (WHERE revoked_at IS NULL)::int AS valid,
          COUNT(*) FILTER (WHERE revoked_at IS NOT NULL)::int AS revoked,
          COALESCE(SUM(verify_count), 0)::int AS checks
        FROM intern_certificates`)
    ]);
    return res.json({ interns: rows.rows.map(toIntern), totals: totals.rows[0] });
  } catch (error) {
    if (isMissingTable(error)) return res.json({ setupNeeded: true, interns: [], totals: { total: 0, valid: 0, revoked: 0, checks: 0 } });
    console.error('Admin interns list failed:', error.message);
    return res.status(500).json({ error: 'Could not load interns. Please try again.' });
  }
};

// POST /api/admin/interns { fullName, role, startDate, endDate, issuedOn }
const createIntern = async (req, res) => {
  const input = readInput(req.body);
  if (input.error) return res.status(400).json({ error: input.error });
  try {
    // A clash between two random IDs is very unlikely; try again a few times if it happens.
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const code = generateCertificateCode();
      try {
        const { rows } = await pool.query(
          `INSERT INTO intern_certificates (code, full_name, role, start_date, end_date, issued_on, created_by)
           VALUES ($1, $2, $3, $4, $5, COALESCE($6::date, CURRENT_DATE), $7)
           RETURNING ${COLUMNS}`,
          [code, input.fullName, input.role, input.startDate, input.endDate, input.issuedOn, req.admin.id]
        );
        await logAdminActivity({ req, admin: req.admin, kind: 'change', action: 'Added an intern certificate', detail: `${input.fullName}, ${input.role} (${code})` });
        return res.status(201).json({ intern: toIntern(rows[0]) });
      } catch (error) {
        if (error.code !== '23505') throw error;
      }
    }
    return res.status(500).json({ error: 'Could not make a new certificate ID. Please try again.' });
  } catch (error) {
    if (isMissingTable(error)) return res.status(503).json({ error: SETUP_MESSAGE, setupNeeded: true });
    if (error.code === '23503') return res.status(400).json({ error: 'Your admin account was not found. Sign in again.' });
    console.error('Admin intern create failed:', error.message);
    return res.status(500).json({ error: 'Could not add this intern. Please try again.' });
  }
};

// POST /api/admin/interns/:id { fullName, role, startDate, endDate, issuedOn }
// The ID never changes, so certificates that are already printed keep working.
const updateIntern = async (req, res) => {
  const id = readId(req);
  if (!id) return res.status(404).json({ error: 'Intern not found.' });
  const input = readInput(req.body);
  if (input.error) return res.status(400).json({ error: input.error });
  try {
    const { rows } = await pool.query(
      `UPDATE intern_certificates
          SET full_name = $2, role = $3, start_date = $4, end_date = $5,
              issued_on = COALESCE($6::date, issued_on), updated_at = NOW()
        WHERE id = $1
        RETURNING ${COLUMNS}`,
      [id, input.fullName, input.role, input.startDate, input.endDate, input.issuedOn]
    );
    if (!rows[0]) return res.status(404).json({ error: 'Intern not found.' });
    await logAdminActivity({ req, admin: req.admin, kind: 'change', action: 'Edited an intern certificate', detail: `${input.fullName} (${rows[0].code})` });
    return res.json({ intern: toIntern(rows[0]) });
  } catch (error) {
    if (isMissingTable(error)) return res.status(503).json({ error: SETUP_MESSAGE, setupNeeded: true });
    console.error('Admin intern update failed:', error.message);
    return res.status(500).json({ error: 'Could not save this intern. Please try again.' });
  }
};

// POST /api/admin/interns/:id/revoke { revoked: true | false }
const setRevoked = async (req, res) => {
  const id = readId(req);
  if (!id) return res.status(404).json({ error: 'Intern not found.' });
  const revoke = req.body?.revoked !== false;
  try {
    const { rows } = await pool.query(
      `UPDATE intern_certificates
          SET revoked_at = ${revoke ? 'COALESCE(revoked_at, NOW())' : 'NULL'}, updated_at = NOW()
        WHERE id = $1
        RETURNING ${COLUMNS}`,
      [id]
    );
    if (!rows[0]) return res.status(404).json({ error: 'Intern not found.' });
    await logAdminActivity({
      req,
      admin: req.admin,
      kind: 'change',
      action: revoke ? 'Revoked an intern certificate' : 'Restored an intern certificate',
      detail: `${rows[0].full_name} (${rows[0].code})`
    });
    return res.json({ intern: toIntern(rows[0]) });
  } catch (error) {
    if (isMissingTable(error)) return res.status(503).json({ error: SETUP_MESSAGE, setupNeeded: true });
    console.error('Admin intern revoke failed:', error.message);
    return res.status(500).json({ error: 'Could not change this certificate. Please try again.' });
  }
};

// POST /api/admin/interns/:id/delete: for a certificate added by mistake. Its ID stops working.
const deleteIntern = async (req, res) => {
  const id = readId(req);
  if (!id) return res.status(404).json({ error: 'Intern not found.' });
  try {
    const { rows } = await pool.query('DELETE FROM intern_certificates WHERE id = $1 RETURNING code, full_name', [id]);
    if (!rows[0]) return res.status(404).json({ error: 'Intern not found.' });
    await logAdminActivity({ req, admin: req.admin, kind: 'change', action: 'Deleted an intern certificate', detail: `${rows[0].full_name} (${rows[0].code})` });
    return res.json({ deleted: true });
  } catch (error) {
    if (isMissingTable(error)) return res.status(503).json({ error: SETUP_MESSAGE, setupNeeded: true });
    console.error('Admin intern delete failed:', error.message);
    return res.status(500).json({ error: 'Could not delete this certificate. Please try again.' });
  }
};

const cleanFileName = (value, type) => {
  const base = String(value || '').split(/[\\/]/).pop().replace(/[^\w.\- ]+/g, '').trim().slice(0, 120);
  if (base) return base;
  return type === 'application/pdf' ? 'certificate.pdf' : type === 'image/png' ? 'certificate.png' : 'certificate.jpg';
};

// PUT /api/admin/interns/:id/file  (the file itself is the request body; X-File-Name says its name)
const uploadFile = async (req, res) => {
  const id = readId(req);
  if (!id) return res.status(404).json({ error: 'Intern not found.' });
  const buffer = req.body;
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) return res.status(400).json({ error: 'Choose the certificate file to upload.' });
  if (buffer.length > MAX_CERTIFICATE_BYTES) return res.status(413).json({ error: 'That file is too large. Use one under 5 MB.' });
  const type = detectCertificateType(buffer);
  if (!type) return res.status(400).json({ error: 'The certificate must be a PDF, PNG or JPEG file.' });
  let headerName = '';
  try { headerName = decodeURIComponent(String(req.get('X-File-Name') || '')); } catch (error) { headerName = ''; }
  const fileName = cleanFileName(headerName, type);
  try {
    const { rows } = await pool.query(
      `UPDATE intern_certificates
          SET file_data = $2, file_type = $3, file_name = $4, file_size = $5, updated_at = NOW()
        WHERE id = $1
        RETURNING ${COLUMNS}`,
      [id, buffer, type, fileName, buffer.length]
    );
    if (!rows[0]) return res.status(404).json({ error: 'Intern not found.' });
    await logAdminActivity({ req, admin: req.admin, kind: 'change', action: 'Uploaded a certificate', detail: `${rows[0].full_name} (${rows[0].code}): ${fileName}` });
    return res.json({ intern: toIntern(rows[0]) });
  } catch (error) {
    if (isMissingTable(error)) return res.status(503).json({ error: SETUP_MESSAGE, setupNeeded: true });
    console.error('Admin intern file upload failed:', error.message);
    return res.status(500).json({ error: 'Could not upload the certificate. Please try again.' });
  }
};

// POST /api/admin/interns/:id/file/remove
const removeFile = async (req, res) => {
  const id = readId(req);
  if (!id) return res.status(404).json({ error: 'Intern not found.' });
  try {
    const { rows } = await pool.query(
      `UPDATE intern_certificates
          SET file_data = NULL, file_type = NULL, file_name = NULL, file_size = NULL, updated_at = NOW()
        WHERE id = $1
        RETURNING ${COLUMNS}`,
      [id]
    );
    if (!rows[0]) return res.status(404).json({ error: 'Intern not found.' });
    await logAdminActivity({ req, admin: req.admin, kind: 'change', action: 'Removed a certificate file', detail: `${rows[0].full_name} (${rows[0].code})` });
    return res.json({ intern: toIntern(rows[0]) });
  } catch (error) {
    if (isMissingTable(error)) return res.status(503).json({ error: SETUP_MESSAGE, setupNeeded: true });
    console.error('Admin intern file remove failed:', error.message);
    return res.status(500).json({ error: 'Could not remove the file. Please try again.' });
  }
};

// GET /api/admin/interns/:id/file: lets the team see the uploaded certificate.
const getFile = async (req, res) => {
  const id = readId(req);
  if (!id) return res.status(404).json({ error: 'Not found' });
  try {
    const { rows } = await pool.query('SELECT file_data, file_type, file_name FROM intern_certificates WHERE id = $1', [id]);
    const row = rows[0];
    if (!row || !row.file_data) return res.status(404).json({ error: 'No certificate file yet.' });
    res.setHeader('Content-Type', row.file_type);
    res.setHeader('Content-Disposition', `inline; filename="${cleanFileName(row.file_name, row.file_type)}"`);
    return res.send(row.file_data);
  } catch (error) {
    if (isMissingTable(error)) return res.status(404).json({ error: 'Not found' });
    console.error('Admin intern file read failed:', error.message);
    return res.status(500).json({ error: 'Could not open the certificate. Please try again.' });
  }
};

module.exports = {
  listInterns,
  createIntern,
  updateIntern,
  setRevoked,
  deleteIntern,
  uploadFile,
  removeFile,
  getFile,
  readInput,
  cleanDate
};
