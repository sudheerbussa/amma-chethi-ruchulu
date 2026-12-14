/** RFC 4180 CSV with spreadsheet formula-injection protection (Item 2.4). */
const NUMERIC = /^-?\d+(\.\d+)?$/;

export function csvCell(value) {
  if (value === null || value === undefined) return '';
  let s = typeof value === 'boolean' ? (value ? 'yes' : 'no') : String(value);
  // A cell that starts with = + - @ (or tab / CR) can run as a formula in Excel / Sheets; neutralise it
  // with a leading apostrophe unless it is a plain (negative) number.
  if (/^[=+\-@\t\r]/.test(s) && !NUMERIC.test(s)) s = "'" + s;
  if (/[",\r\n]/.test(s) || /^\s|\s$/.test(s)) s = '"' + s.replace(/"/g, '""') + '"';
  return s;
}

export function toCsv(headers, rows) {
  const lines = [headers.map(csvCell).join(',')];
  for (const r of rows) lines.push(headers.map((h) => csvCell(r[h])).join(','));
  return '\uFEFF' + lines.join('\r\n') + '\r\n';
}

/** Paise -> rupees string with 2 decimals ('' for null). */
export function inr(paise) {
  if (paise === null || paise === undefined || paise === '') return '';
  const x = Number(paise);
  if (!Number.isFinite(x)) return '';
  return (Math.round(x) / 100).toFixed(2);
}
