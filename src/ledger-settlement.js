const addableAmounts = new Set(['B', ...'FGHIJKLMNOPQR', 'Y']);
const deductedAmounts = [...'FGHIJKLMNOPQR'];
const amountLimit = 1e15;
const decimalTerm = '(?:\\d+(?:[.,]\\d+)?|[.,]\\d+)';
const additiveAmount = new RegExp(`^=?\\s*[+-]?\\s*${decimalTerm}(?:\\s*[+-]\\s*${decimalTerm})*$`);
const signedTerm = new RegExp(`[+-]?${decimalTerm}`, 'g');

export const settlementRules = {
  S: '=B*5%',
  T: '=B*5%',
  U: '=B-SUM(F:T)',
};

export function hasSettlementExpression(column) {
  return addableAmounts.has(column);
}

// Keep decimal midpoints exact through the calculation, including when a residual is near zero.
function decimal(value) {
  const [digits, exponent = '0'] = String(value).split('e');
  const [whole, fractional = ''] = digits.split('.');
  return { units: BigInt(whole + fractional), places: fractional.length - Number(exponent) };
}

function sumDecimals(amounts) {
  const places = amounts.reduce((highest, amount) => Math.max(highest, amount.places), 0);
  const units = amounts.reduce((sum, amount) => sum + amount.units * 10n ** BigInt(places - amount.places), 0n);
  return { units, places };
}

function decimalNumber({ units, places }) {
  return Number(`${units}e${-places}`);
}

export function sumSettlementAmounts(values) {
  return decimalNumber(sumDecimals(values.map(decimal)));
}

export function parseSettlementAmount(text, allowExpression) {
  const input = text.trim();
  if (!input) return { value: null };
  if (input.length > 300 || !additiveAmount.test(input)) throw new Error('Проверьте введённую сумму.');
  const compact = input.replace(/\s/g, '').replaceAll(',', '.').replace(/^=/, '');
  const terms = compact.match(signedTerm) || [];
  const expression = input.startsWith('=') || terms.length > 1 ? input : undefined;
  if (expression && !allowExpression) throw new Error('Введите одно число в это поле.');
  const value = decimalNumber(sumDecimals(terms.map(decimal)));
  if (!Number.isFinite(value) || Math.abs(value) > amountLimit) throw new Error('Проверьте введённую сумму.');
  return expression === undefined ? { value } : { value, expression };
}

export function settlementAmounts(cells) {
  const amount = (column) => {
    const value = cells[column]?.value;
    return decimal(typeof value === 'number' && Number.isFinite(value) ? value : 0);
  };
  const price = amount('B');
  const share = { units: price.units * 5n, places: price.places + 2 };
  const deducted = sumDecimals([...deductedAmounts.map(amount), share, share]);
  const residual = sumDecimals([price, { ...deducted, units: -deducted.units }]);
  return { S: decimalNumber(share), T: decimalNumber(share), U: decimalNumber(residual) };
}
