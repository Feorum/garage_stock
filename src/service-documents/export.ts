import { validateDocument, type DocumentData } from './model';
import { documentLabels } from './order';
import { contract, invoice } from './word';
import { workOrder } from './work-order';

export async function makeDocument(data: DocumentData) {
  validateDocument(data);
  const { kind, date, number } = data.draft;
  const bytes = await (kind === 'contract' ? contract(data) : kind === 'invoice' ? invoice(data) : workOrder(data));
  const serial = Array.from(number.trim().replace(/[<>:"/\\|?*\u0000-\u001f]/g, '-')).slice(0, 40).join('');
  const filename = documentLabels[kind] + (serial ? ' № ' + serial : '') + ' от ' +
    date.split('-').reverse().join('.') + (kind === 'workOrder' ? '.xlsx' : '.docx');
  return { bytes, filename };
}
