import { Prisma } from '@prisma/client';

/**
 * One cell. Numbers stay numbers. A text that a spreadsheet could take for a formula gets an apostrophe in front,
 * as in the website's own exports; its import takes the apostrophe off again.
 */
function cell(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'number' || Prisma.Decimal.isDecimal(value)) return String(value);
  const text = String(value), safe = /^\s*[=+\-@＝＋－＠]|^[\t\r\n]/.test(text) ? `'${text}` : text;
  return /[,"\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

export const csvLine = (cells: unknown[]) => cells.map(cell).join(',');
