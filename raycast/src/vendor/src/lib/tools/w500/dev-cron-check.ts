/**
 * Validating a five-field cron expression, with no cron library.
 *
 * Checks the shape and the ranges: `*`, `N`, `N-M`, `*​/N` and `N/M` within
 * each field's bounds, with three-letter names in the month and day-of-week
 * fields. It does not work out when the job would next run,
 * which is what cron-parser is for and why the builder stays on the server.
 *
 * Day-of-week runs 0-7 because both 0 and 7 mean Sunday in the Vixie cron
 * most systems ship, and rejecting 7 would fail expressions that work.
 */
export const CRON_FIELDS: { label: string; min: number; max: number }[] = [
  { label: 'minute', min: 0, max: 59 },
  { label: 'hour', min: 0, max: 23 },
  { label: 'day-of-month', min: 1, max: 31 },
  { label: 'month', min: 1, max: 12 },
  { label: 'day-of-week', min: 0, max: 7 },
];

/*
 * Names, as crontab(5) has them (cronie; man7.org/linux/man-pages/man5/crontab.5.html):
 * "Names can also be used for the 'month' and 'day of week' fields. Use the
 * first three letters of the particular day or month (case does not matter).
 * Ranges and lists of names are allowed." Without this, `0 9 * * MON-FRI`
 * was reported invalid, which is wrong for the cron most systems run.
 */
const MONTH_NAMES = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const DAY_NAMES = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

/** The number a field value stands for: digits, or a name where the field has names. */
function fieldNumber(text: string, names: string[] | undefined, offset: number): number | null {
  if (/^\d+$/.test(text)) return Number(text);
  const i = names ? names.indexOf(text.toLowerCase()) : -1;
  return i < 0 ? null : i + offset;
}

function validateField(field: string, min: number, max: number, names?: string[]): string | null {
  for (const part of field.split(',')) {
    if (part === '*') continue;
    const stepMatch = part.match(/^(.*)\/(\d+)$/);
    const body = stepMatch ? stepMatch[1] : part;
    const step = stepMatch ? Number(stepMatch[2]) : null;
    if (step !== null && (step < 1 || step > max)) return `invalid step "${part}"`;
    if (body === '*' || body === '') continue;
    const rangeMatch = body.match(/^([A-Za-z]+|\d+)-([A-Za-z]+|\d+)$/);
    if (rangeMatch) {
      const a = fieldNumber(rangeMatch[1], names, min);
      const b = fieldNumber(rangeMatch[2], names, min);
      if (a === null || b === null) return `unrecognized "${part}"`;
      if (a < min || b > max || a > b) return `range out of bounds "${part}"`;
      continue;
    }
    const n = fieldNumber(body, names, min);
    if (n === null) return `unrecognized "${part}"`;
    if (n < min || n > max) return `value ${n} out of range for field (${min}-${max})`;
  }
  return null;
}

/**
 * Two shapes of refusal, kept apart because they print differently and
 * always have: the wrong number of fields is one `error`, a set of bad
 * fields is a list of `errors`.
 */
export type CronCheck =
  | { valid: true; expression: string; summary: string; error?: undefined; errors?: undefined }
  | { valid: false; error: string; errors?: undefined }
  | { valid: false; error?: undefined; errors: string[] };

export function validateCron(expression: string): CronCheck {
  const parts = expression.trim().split(/\s+/);
  if (parts.length !== 5) return { valid: false, error: 'Expected 5 fields separated by whitespace.' };

  const errors: string[] = [];
  parts.forEach((p, i) => {
    const e = validateField(p, CRON_FIELDS[i].min, CRON_FIELDS[i].max, i === 3 ? MONTH_NAMES : i === 4 ? DAY_NAMES : undefined);
    if (e) errors.push(`field ${i + 1}: ${e}`);
  });
  if (errors.length > 0) return { valid: false, errors };

  return {
    valid: true,
    expression: parts.join(' '),
    summary: parts.map((p, i) => `${CRON_FIELDS[i].label}=${p}`).join(', '),
  };
}
