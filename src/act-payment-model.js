export const paymentChannels = {
  unknown: 'Не указан',
  bank_byn: 'Б/н BYN',
  cash: 'Наличными',
  grass: 'Грасс / б/н',
  other: 'Другой',
};
export const paymentStatuses = { unknown: 'Не отмечен', unpaid: 'Не оплачен', paid: 'Оплачен' };

/**
 * @typedef {{
 *   order_id: string, number: string, act_date: string, vehicle: string, order_archived: boolean,
 *   amount_kopeks: number|null, version: number,
 *   channel: keyof typeof paymentChannels, status: keyof typeof paymentStatuses
 * }} ActPayment
 */

/**
 * @param {ActPayment[]} rows
 * @param {keyof typeof paymentChannels|'all'} channel
 */
export function summarizeActPayments(rows, channel) {
  const relevant = rows.filter(row => channel === 'all' || row.channel === channel);
  let unpaidTotal = 0n, unpaidCount = 0, unpaidMissing = 0, unmarked = 0;
  for (const row of relevant) {
    if (row.status === 'unknown') unmarked++;
    if (row.status !== 'unpaid') continue;
    unpaidCount++;
    if (row.amount_kopeks == null || !Number.isSafeInteger(row.amount_kopeks)) unpaidMissing++;
    else unpaidTotal += BigInt(row.amount_kopeks);
  }
  return { relevant, unpaidTotal, unpaidCount, unpaidMissing, unmarked };
}
