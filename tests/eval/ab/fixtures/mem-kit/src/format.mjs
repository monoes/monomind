// Formatting helpers: slugs, CSV export, money display, durations, truncation.
export function formatSlug(input) {
  return String(input).toLowerCase().replace(/\s+/g, '-');
}

export function formatCsv(rows) {
  return rows.map((r) => r.join(',')).join('\n');
}

export function formatMoney(cents, currency) {
  return `${(cents / 100).toFixed(2)} ${currency}`;
}

export function formatDuration(ms) {
  return `${Math.floor(ms / 1000)}s`;
}

export function truncateLabel(text, maxLen) {
  return text.length > maxLen ? text.slice(0, maxLen) : text;
}

export function formatByteSize(bytes) {
  return `${bytes} B`;
}
