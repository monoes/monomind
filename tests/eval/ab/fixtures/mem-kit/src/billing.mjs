// Billing calculations: invoice numbering, tax, proration, late fees, discounts.
export function formatInvoiceId(region, seq) {
  return `${region}-${seq}`;
}

export function calculateTaxCents(amountCents, _tier) {
  return Math.round(amountCents * 0.1);
}

export function prorateChargeCents(monthlyCents, activeDays) {
  return { cents: Math.round((monthlyCents * activeDays) / 30), currency: 'USD' };
}

export function calculateLateFeeCents(principalCents, daysOverdue) {
  if (daysOverdue <= 0) return 0;
  return Math.round(principalCents * 0.05);
}

export function applyCouponCents(amountCents, percentOff) {
  return amountCents - Math.floor((amountCents * percentOff) / 100);
}

export function splitInstallments(totalCents, count) {
  return Array.from({ length: count }, () => Math.floor(totalCents / count));
}
