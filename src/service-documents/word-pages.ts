import type { Bill, DocumentData } from './model';
import { fieldTargets, measure, page, rule, wrapped, write, type Face } from './paper-layout';
import { contractContent, invoiceContent, paragraphText, type Paragraph } from './word-content';
import { customerEntries, workshopEntries } from './document-text';

// The two source contracts use 10pt type on a 12pt baseline grid, 36pt tab
// stops, and a single borderless table with a minimum height of 3711 twips.
export function contractPages(data: DocumentData) {
  const { before, rows, after } = contractContent(data);
  const company = data.profile.kind === 'company';
  let p = page();
  const pages = [p];
  const left = 42.55, width = 524.4, first = 37.7;
  let y = first;
  function room() {
    if (y + 2.6 <= p.height - 7.1) return;
    p = page();
    pages.push(p);
    y = first;
  }
  for (const para of before) {
    const { slot, list } = para;
    const text = paragraphText(para);
    if (slot === 2) {
      const [city, value] = text.split(/\t{7}/);
      const advance = (Math.floor(measure(city, 10) / 36) + 7) * 36;
      const total = advance + measure(value.trimEnd(), 10);
      if (total <= width) {
        const x = left + (width - total) / 2;
        room();
        write(p, city, x, y, 10, { field: 'workshop.city' });
        write(p, value.trimStart().trimEnd(), x + advance + (company ? 130 : 127.5), y, 10, { field: 'document.date' });
        y += 12;
      } else {
        for (const [part, field] of [[city, 'workshop.city'], [value.trim(), 'document.date']]) {
          for (const line of wrapped(part, width, 10)) {
            room();
            write(p, line.text, left + (width - measure(line.text, 10)) / 2, y, 10, { field });
            y += 12;
          }
        }
      }
      continue;
    }
    const center = [0, 9, 21, 24, 26, 30].includes(slot);
    const indent = list ? 36.1 : slot === 4 ? 42.45 : 0;
    const face = slot === 0 ? 'bold' : 'regular';
    const lines = wrapped(text, width, 10, face, indent, !center);
    const targets = para.fields && fieldTargets(text, para.fields);
    lines.forEach(({ text: value, last }, i) => {
      room();
      const offset = i === 0 ? indent : 0;
      const x = left + (center ? (width - measure(value, 10, face) - offset) / 2 : 0);
      if (list && !i) write(p, list, x, y - .4, 10);
      const field = slot === 0 ? 'document.number' : slot === 27 && !targets ? 'document.endDate' : undefined;
      const line = write(p, value, x + offset, y, 10, { face, field, justify: !center && !last ? width - offset : undefined });
      if (slot === 0 && !i && para.runs.length === 3 && value.length > 11) line.weightChange = { at: 11, weight: 400 };
      if (slot === 4 && !i && para.runs.length === 4 && value[data.profile.name.length] === ',') {
        line.weightChange = { at: data.profile.name.length, weight: 700 };
      }
      targets?.(p, line);
      y += 12;
    });
  }

  function party(paragraphs: Paragraph[], client: boolean) {
    const entries = client ? customerEntries(data) : workshopEntries(data.workshop);
    const x = client ? 310.3 : 39, available = client ? 234.55 : 260.45;
    return paragraphs.flatMap((paragraph, i) => {
      const field = entries[i - 2]?.[0];
      return wrapped(paragraphText(paragraph), available, 10).map(({ text }) => ({
        text, x: x + (!i ? (available - measure(text, 10)) / 2 : 0), field,
      }));
    });
  }
  const supplier = party(rows[0][0], false), customer = party(rows[0][1], true);
  const count = Math.max(supplier.length, customer.length);
  for (let i = 0; i < count; ++i) {
    room();
    for (const row of [supplier[i], customer[i]]) if (row) write(p, row.text, row.x, y, 10, { field: row.field });
    y += 12;
  }
  y += Math.max(company ? 2.4 : 0, 3711 / 20 - count * 12) + 12;
  room();
  const signature = paragraphText(after[1]).split('\t');
  const second = left + (Math.floor((Math.floor(measure(signature[1], 10) / 36) + 1) + 57.5 / 36) + 1) * 36 + 12.5;
  const names = [signature[1].trim(), signature[3].trim()];
  const rightFits = second + measure(names[1], 10) < left + width;
  const signatures = names.map((value, i) => {
    const x = i && rightFits ? second : left;
    return wrapped(value, width - x + left, 10).map(({ text }) => ({ text, x, field: i ? 'customer.signature' : 'workshop.signature' }));
  });
  const signLines = rightFits ? [signatures.flat()] : signatures.flat().map(line => [line]);
  for (const line of signLines) {
    room();
    for (const item of line) write(p, item.text, item.x, y, 10, { field: item.field });
    y += 12;
  }
  y -= 1.9;
  room();
  write(p, 'м.п.', 78.7, y, 8);
  if (company) write(p, 'м.п.', 366.6, y, 8);
  return pages;
}

// Letter, not A4. Coordinates follow the invoice's 10740-twip grid.
export function invoicePages(data: DocumentData, bill?: Bill) {
  const { before, rows, after } = invoiceContent(data, bill);
  let p = page(true);
  const pages = [p];
  let y = 34.5;
  function room(height = 0) {
    if (y + height <= 735.3) return;
    p = page(true);
    pages.push(p);
    y = 27.35;
  }
  const fields = ['name', '', 'address', 'address', 'taxId', 'account', 'bic', 'bank', 'bankAddress', 'phone', 'email'];
  before.slice(0, 11).forEach((para, i) => {
    const field = fields[i] && 'workshop.' + fields[i];
    for (const { text } of wrapped(paragraphText(para), 177.3, 8)) {
      room(2);
      write(p, text, 584.9 - measure(text, 8), y, 8, { field });
      y += 9.2;
    }
  });
  y += 55.2;
  for (const { text } of wrapped(paragraphText(before[13]), 545, 12, 'bold')) {
    room(3);
    write(p, text, 326.6 - measure(text, 12, 'bold') / 2, y, 12, { face: 'bold', field: 'document.number' });
    y += 15.9;
  }
  y += 10;
  const [name, date] = paragraphText(before[14]).split(/\t{9}/);
  const names = wrapped(name, 546, 12);
  for (const { text, last } of names) {
    room(3);
    const len = measure(text, 12);
    write(p, text, 53.4, y, 12, { field: 'customer.name' });
    if (len) rule(p, 53.4, y + 1.4, 53.4 + len, y + 1.4, .7);
    if (!last) y += 13.8;
  }
  const stops = Math.floor(measure(names[names.length - 1].text, 12) / 36) + 9;
  let dateX = 53.4 + (stops % 15) * 36;
  if (stops >= 15) { y += 13.8; room(3); }
  if (dateX + measure(date, 12) > 599) { dateX = 53.4; y += 13.8; room(3); }
  write(p, 'Дата', dateX, y, 12, { field: 'document.date', face: 'bold' });
  write(p, date.slice(4), dateX + measure('Дата', 12, 'bold'), y, 12, { field: 'document.date' });
  y += 17.15;
  const edges = [48.2, 78.3, 330.4, 370, 410.6, 494.9, 585.2];
  rows.forEach((row, i) => {
    const header = i === 0;
    const face: Face = header ? 'bold' : 'regular';
    const size = header ? 12 : 11, leading = header ? 13.8 : 12.65;
    const cells = row.map((cell, j) => cell.flatMap(para =>
      wrapped(paragraphText(para), edges[j + 1] - edges[j] - 10.8, size, face).map(line => line.text)));
    const description = row[1][0];
    const targets = description.fields && fieldTargets(paragraphText(description), description.fields);
    const count = Math.max(...cells.map(cell => cell.length));
    // The sample allows a body row to span two pages. Continue any remaining
    // lines and the unused part of its minimum height after the page break.
    let remaining = Math.max(header ? 0 : 61.5, count * leading + (header ? .5 : .55));
    for (let start = 0; start < count;) {
      if (y + leading + .5 > 735.05) {
        p = page(true);
        pages.push(p);
        y = 27.65;
      }
      const height = Math.min(remaining, 735.05 - y);
      const lines = Math.min(count - start, Math.max(1, Math.floor((height - .49) / leading)));
      const top = y;
      rule(p, edges[0], top, edges[6], top, .5);
      for (const x of edges) rule(p, x, top, x, top + height, .5);
      cells.forEach((cell, j) => {
        const center = header || j > 1;
        const field = header ? '' : 'works.' + (i - 1) + '.' + (['name', 'name', 'count', '', 'price', 'price'][j]);
        const target = !header && j !== 1 && j !== 3 && !data.draft.combineInvoice ? field : undefined;
        cell.slice(start, start + lines).forEach((text, k) => {
          const x = center ? (edges[j + 1] + edges[j] - measure(text, size, face)) / 2 : edges[j] + 5.5;
          const line = write(p, text, x, top + (header ? 10.95 : 10.05) + k * leading, size, { face, field: target });
          if (j === 1) targets?.(p, line);
        });
        if (target) p.targets.push({ x: edges[j], y: top, width: edges[j + 1] - edges[j], height, field: target });
      });
      y += height;
      rule(p, edges[0], y, edges[6], y, .5);
      start += lines;
      remaining = Math.max(remaining - height, (count - start) * leading + .55);
    }
  });
  y += 22.65;
  for (const { text } of wrapped(paragraphText(after[1]), 191.8, 11, 'bold')) {
    room(3);
    write(p, text, 407.4, y, 11, { face: 'bold' });
    y += 12.65;
  }
  y += 12.65;
  for (const { text } of wrapped(paragraphText(after[3]), 546, 11)) {
    room(3);
    write(p, text, 53.4, y, 11);
    y += 12.65;
  }
  y += 50.6;
  room(3);
  const [sign, issuer] = paragraphText(after[8]).split(/\t{9}/);
  write(p, sign, 53.4, y, 11);
  const nameText = issuer.trimEnd();
  const x = 53.4 + (Math.floor(measure(sign, 11) / 36) + 9) * 36;
  for (const [i, line] of wrapped(nameText, 546, 11, 'regular', x - 53.4).entries()) {
    room(3);
    write(p, line.text, i ? 53.4 : x, y, 11, { field: 'workshop.name' });
    y += 12.65;
  }
  return pages;
}
