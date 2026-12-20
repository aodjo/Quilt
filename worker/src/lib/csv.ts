export function csvField(text: string, numeric = false) {
  // Quoting handles delimiters. Text that would run as a spreadsheet formula
  // must also be marked as text, including after leading invisible characters.
  const start = text.replace(/^[\p{White_Space}\p{Cf}\p{Cc}]*/u, '');
  if (!numeric && (/^[=+\-@＝＋－＠]/u.test(start) || /^[\p{Cf} ]*[\t\r\n]/u.test(text))) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}
