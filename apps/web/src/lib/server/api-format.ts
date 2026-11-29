export function encodeCsvCell(value: string | null, decimal = false): string {
  let cell = value ?? '';
  if (/^[\s]*[=+\-@]/u.test(cell) && !(decimal && /^-?\d+(?:\.\d+)?$/.test(cell))) cell = "'" + cell;
  return '"' + cell.replaceAll('"', '""') + '"';
}

export function readPage(query: URLSearchParams): { offset: number; limit: number } | null {
  const limit = query.get('limit') ?? '50';
  const cursor = query.get('cursor') ?? '0';
  if (!/^\d{1,3}$/.test(limit) || !/^\d{1,6}$/.test(cursor)) return null;
  const size = Number(limit);
  const offset = Number(cursor);
  return size >= 1 && size <= 100 && offset <= 50_000 ? { limit: size, offset } : null;
}

function isoInstant(value: string): string | null {
  if (!/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z)?$/.test(value)) return null;
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) return null;
  const normalized = new Date(timestamp).toISOString();
  return normalized.slice(0, 10) === value.slice(0, 10) ? normalized : null;
}

export function parseWindow(start: string, end: string): { from: string; to: string } | null {
  const from = isoInstant(start);
  const to = isoInstant(end);
  const max = 366 * 24 * 60 * 60 * 1000;
  if (!from || !to || to <= from || Date.parse(to) - Date.parse(from) > max) return null;
  return { from, to };
}
