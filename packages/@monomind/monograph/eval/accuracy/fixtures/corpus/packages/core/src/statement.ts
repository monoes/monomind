export interface Row {
  total: number;
  overdraftPenalty: number;
  latePaymentFee: number;
}

export function reconcile(rows: Row[]): number {
  let sum = 0;
  for (const row of rows) {
    sum += row.total + row.overdraftPenalty + row.latePaymentFee;
  }
  return sum;
}
