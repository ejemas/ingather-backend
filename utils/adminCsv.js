// CSV files for the admin dashboard. A cell that starts like a formula gets a quote in front, so a
// spreadsheet never runs it.
const csvCell = (value) => {
  let text = value == null ? '' : String(value);
  if (/^[=+\-@\t\r]/.test(text) && typeof value !== 'number') text = `'${text}`;
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
};

const lagosTime = (value) => (value
  ? new Date(value).toLocaleString('sv-SE', { timeZone: 'Africa/Lagos' }).slice(0, 16)
  : '');

const sendCsv = (res, name, header, rows) => {
  const lines = [header, ...rows].map((row) => row.map(csvCell).join(','));
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="ingather-${name}-${lagosTime(new Date()).slice(0, 10)}.csv"`);
  return res.send(`\uFEFF${lines.join('\r\n')}`);
};

module.exports = { csvCell, lagosTime, sendCsv };
