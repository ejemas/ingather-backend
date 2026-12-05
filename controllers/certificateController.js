// Public certificate check for the hidden page ingather.app/verify. Anyone with a certificate ID
// can see that certificate; nothing else can be listed or searched. Revoked certificates only say
// they are no longer valid. Contact details are never stored here, so they can never show.
const pool = require('../config/database');
const { normalizeCertificateCode } = require('../utils/certificateCode');

const NOT_FOUND = { found: false, error: 'No certificate found with this ID. Check the ID and try again.' };

const lookup = async (code) => {
  const { rows } = await pool.query(
    `SELECT id, code, full_name, role,
            to_char(start_date, 'YYYY-MM-DD') AS start_date,
            to_char(end_date, 'YYYY-MM-DD') AS end_date,
            to_char(issued_on, 'YYYY-MM-DD') AS issued_on,
            file_type, revoked_at
       FROM intern_certificates
      WHERE code = $1`,
    [code]
  );
  return rows[0] || null;
};

// GET /api/certificates/:code
const verifyCertificate = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  const code = normalizeCertificateCode(req.params.code);
  if (!code) return res.status(404).json(NOT_FOUND);
  try {
    const row = await lookup(code);
    if (!row) return res.status(404).json(NOT_FOUND);
    if (row.revoked_at) {
      return res.json({ found: true, valid: false, code: row.code });
    }
    // Counting checks must never stop the answer.
    pool.query('UPDATE intern_certificates SET verify_count = verify_count + 1, last_verified_at = NOW() WHERE id = $1', [row.id])
      .catch((error) => console.warn('Could not count certificate check:', error.message));
    return res.json({
      found: true,
      valid: true,
      certificate: {
        code: row.code,
        fullName: row.full_name,
        role: row.role,
        startDate: row.start_date,
        endDate: row.end_date,
        issuedOn: row.issued_on,
        issuer: 'Ingather',
        fileType: row.file_type || null
      }
    });
  } catch (error) {
    if (error.code === '42P01' || error.code === '42703') return res.status(404).json(NOT_FOUND);
    console.error('Certificate check failed:', error.message);
    return res.status(500).json({ error: 'Could not check this certificate right now. Please try again.' });
  }
};

// GET /api/certificates/:code/file: the certificate itself, only while it is valid.
const certificateFile = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  const code = normalizeCertificateCode(req.params.code);
  if (!code) return res.status(404).json(NOT_FOUND);
  try {
    const { rows } = await pool.query(
      'SELECT file_data, file_type, revoked_at FROM intern_certificates WHERE code = $1',
      [code]
    );
    const row = rows[0];
    if (!row || row.revoked_at || !row.file_data) return res.status(404).json(NOT_FOUND);
    const extension = row.file_type === 'application/pdf' ? 'pdf' : row.file_type === 'image/png' ? 'png' : 'jpg';
    res.setHeader('Content-Type', row.file_type);
    res.setHeader('Content-Disposition', `inline; filename="Ingather-certificate-${code}.${extension}"`);
    return res.send(row.file_data);
  } catch (error) {
    if (error.code === '42P01' || error.code === '42703') return res.status(404).json(NOT_FOUND);
    console.error('Certificate file failed:', error.message);
    return res.status(500).json({ error: 'Could not open this certificate right now. Please try again.' });
  }
};

module.exports = { verifyCertificate, certificateFile };
