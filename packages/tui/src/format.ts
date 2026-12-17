// Pure text helpers: the sidebar's rows fit about 36 columns.

export const ROW_WIDTH = 36;

/** `now`, `12s`, `4m`, `1h05`, `2d3h`: how long, for a row's right edge. */
export function ago(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 10) return 'now';
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h${String(minutes % 60).padStart(2, '0')}`;
  return `${Math.floor(hours / 24)}d${hours % 24}h`;
}

/** The text cut to `width` columns, with an ellipsis when it was cut. */
export function fit(text: string, width: number): string {
  if (width <= 0) return '';
  return text.length <= width ? text : `${text.slice(0, Math.max(0, width - 1))}…`;
}

/** A bar of `width` cells for a fraction (clamped to 0..1). */
export function bar(fraction: number, width: number): string {
  const filled = Math.round(Math.min(1, Math.max(0, fraction)) * width);
  return '▇'.repeat(filled) + '░'.repeat(width - filled);
}

export function money(value: number): string {
  return value >= 100 ? `$${Math.round(value)}` : `$${value.toFixed(1)}`;
}
