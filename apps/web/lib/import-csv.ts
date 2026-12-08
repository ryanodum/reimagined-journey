// Parse quoted fields, embedded newlines, escaped quotes and UTF-8 BOMs.
export function parseCsv(input: string, delimiter = ',') {
  const rows: string[][] = [];
  let row: string[] = [], value = '', quoted = false, closed = false;
  const source = input.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  for (let i = 0; i < source.length; i++) {
    const c = source[i];
    if (quoted) {
      if (c !== '"') value += c;
      else if (source[i+1] === '"') { value += '"'; i++; }
      else { quoted = false; closed = true; }
    } else if (c === delimiter || c === '\n') {
      row.push(value.trim()); value = ''; closed = false;
      if (c === '\n') { if (row.some(Boolean)) rows.push(row); row = []; }
    } else if (c === '"' && !value && !closed) quoted = true;
    else if (c === '"' || closed) throw Error('Invalid CSV quoting.');
    else value += c;
  }
  if (quoted) throw Error('Unclosed CSV quote.');
  row.push(value.trim()); if (row.some(Boolean)) rows.push(row);
  if (rows.length < 2) throw Error('Include a header and at least one data row.');
  if (rows[0].some(h => !h) || new Set(rows[0]).size !== rows[0].length) throw Error('Column headers must be unique and non-empty.');
  return rows;
}
export function encodeCsv(rows: string[][], spreadsheet = false) {
  return rows.map(row => row.map(value => {
    const safe = spreadsheet && /^[=+@\-\t\r]/.test(value) ? "'" + value : value;
    return '"' + safe.replaceAll('"', '""') + '"';
  }).join(',')).join('\r\n');
}
export function downloadCsv(name: string, rows: string[][]) {
  const href = URL.createObjectURL(new Blob([encodeCsv(rows, true)], { type: 'text/csv;charset=utf-8' }));
  const a = document.createElement('a'); a.href = href; a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(href), 1000);
}
