/**
 * One imported cell for one custom field: the value as the field stores it, or why it cannot be stored.
 * A value that does not fit is refused, never dropped or changed to something else.
 */
const MAX_CHARS = 1000;
const same = (s: string) => s.normalize('NFC').replace(/\s+/g, ' ').trim().toLowerCase();

export function checkCustomValue(
  def: { type: string; options: unknown },
  raw: unknown,
): { value: string | null } | { error: string } {
  if (raw === null || raw === undefined || raw === '') return { value: null };
  if (typeof raw !== 'string') return { error: 'must be text.' };
  if (raw.length > MAX_CHARS) return { error: `must be 1,000 characters or fewer (this one is ${raw.length}).` };
  const text = raw.trim();

  // Kept as typed, so leading and trailing zeros survive.
  if (def.type === 'number') {
    return /^[+-]?(\d+(\.\d*)?|\.\d+)(e[+-]?\d+)?$/i.test(text) ? { value: text } : { error: `"${text}" is not a number.` };
  }
  if (def.type === 'date') {
    // Stored as YYYY-MM-DD (what the date box on the lead reads). Spreadsheets write day/month/year.
    const dmy = text.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/);
    const iso = text.match(/^(\d{4})-(\d{2})-(\d{2})(T.*)?$/);
    const [y, m, d] = dmy ? [+dmy[3]!, +dmy[2]!, +dmy[1]!] : iso ? [+iso[1]!, +iso[2]!, +iso[3]!] : [0, 0, 0];
    const date = new Date(Date.UTC(y, m - 1, d));
    const real = y > 0 && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
    return real ? { value: date.toISOString().slice(0, 10) } : { error: `"${text}" is not a date (use day/month/year).` };
  }
  if (def.type === 'dropdown') {
    const options = Array.isArray(def.options) ? def.options.map(String) : [];
    const option = options.find((o) => same(o) === same(text));
    return option !== undefined ? { value: option } : { error: `"${text}" is not one of the options (${options.join(', ')}).` };
  }
  return { value: raw };
}
