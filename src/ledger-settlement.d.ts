import type { Cells } from './ledger-types';

export const settlementRules: Record<'S' | 'T' | 'U', string>;
export function hasSettlementExpression(column: string): boolean;
export function parseSettlementAmount(text: string, allowExpression: boolean): {
  value: number | null;
  expression?: string;
};
export function settlementAmounts(cells: Cells): Record<'S' | 'T' | 'U', number>;
export function sumSettlementAmounts(values: number[]): number;
