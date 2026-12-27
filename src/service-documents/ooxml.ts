import JSZip from 'jszip';
import { invalidText } from './profiles';
import { DocumentIssue } from './model';

export const declaration = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
export const officeRel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';

export function xml(text: string) {
  if (invalidText.test(text)) throw new DocumentIssue('Удалите недопустимые символы из текста документа.');
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

function relationships(parts: [string, string][]) {
  return declaration + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    parts.map(([type, target], index) =>
      '<Relationship Id="rId' + (index + 1) + '" Type="' + officeRel + '/' + type + '" Target="' + target + '"/>').join('') +
    '</Relationships>';
}

interface Part {
  type: 'styles' | 'numbering' | 'settings' | 'fontTable' | 'worksheet' | 'theme';
  path: string;
  body: string;
}

export async function officeFile(format: 'word' | 'xl', content: string, parts: Part[]) {
  const zip = new JSZip();
  const word = format === 'word';
  const file = word ? 'document.xml' : 'workbook.xml';
  const path = format + '/' + file;
  const mime = 'application/vnd.openxmlformats-officedocument.' + (word ? 'wordprocessingml' : 'spreadsheetml');
  const override = (part: string, type: string) =>
    '<Override PartName="/' + format + '/' + part + '" ContentType="' +
    (type === 'theme' ? 'application/vnd.openxmlformats-officedocument' : mime) + '.' + type + '+xml"/>';
  const links: [string, string][] = [['officeDocument', path]];
  if (!word) {
    // Calc uses the template application family to round Excel row heights.
    // Generate this one constant property. Never copy a source properties part.
    links.push(['extended-properties', 'docProps/app.xml']);
    zip.file('docProps/app.xml', declaration +
      '<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties">' +
      '<Application>Microsoft Excel template · Garage</Application></Properties>');
  }
  zip.file('[Content_Types].xml', declaration +
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    override(file, word ? 'document.main' : 'sheet.main') +
    (word ? '' : '<Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>') +
    parts.map(part => override(part.path, part.type)).join('') + '</Types>');
  zip.file('_rels/.rels', relationships(links));
  for (const part of parts) zip.file(format + '/' + part.path, declaration + part.body);
  zip.file(format + '/_rels/' + file + '.rels', relationships(parts.map(part => [part.type, part.path])));
  zip.file(path, declaration + content);
  return new Uint8Array(await zip.generateAsync({ type: 'arraybuffer', compression: 'DEFLATE' }));
}
