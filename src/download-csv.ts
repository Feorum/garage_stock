export function downloadCsv(lines: string[][], period: string, name: string) {
  function quote(value: string) {
    const plainText = /^\s*[=+@-]|^[\t\r\n]/.test(value) ? "'" + value : value;
    return '"' + plainText.replaceAll('"', '""') + '"';
  }
  const text = lines.map(row => row.map(quote).join(';')).join('\r\n');
  const url = URL.createObjectURL(new Blob(['\uFEFF', text], { type: 'text/csv;charset=utf-8' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = 'garage-' + name + (period ? '-' + period : '') + '.csv';
  document.body.append(link);
  try { link.click(); }
  finally { link.remove(); window.setTimeout(() => URL.revokeObjectURL(url), 60_000); }
}
