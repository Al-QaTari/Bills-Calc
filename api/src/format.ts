/**
 * The small formatting the API owes the app, because the app's ledger model takes
 * ready-made `title` and `subtitle` strings for each movement.
 *
 * Everything here is deterministic: no locale-dependent output, so the same row
 * always renders the same string.
 */

export function groupThousands(value: number): string {
  const rounded = Math.round(value);
  const sign = rounded < 0 ? '-' : '';
  const digits = String(Math.abs(rounded));
  let out = '';
  for (let i = 0; i < digits.length; i += 1) {
    if (i > 0 && (digits.length - i) % 3 === 0) out += ',';
    out += digits[i];
  }
  return sign + out;
}

/**
 * A count inside an Arabic sentence ("بقي ٣ محاولات") uses Arabic-Indic digits.
 * Amounts (groupThousands) and dates (dmy) stay Latin, which is what the app shows.
 */
export function arabicCount(value: number): string {
  return String(Math.trunc(value)).replace(/[0-9]/g, (digit) => String.fromCharCode(0x0660 + Number(digit)));
}

/** "2026-12-11" -> "11/12/2026", the format the app shows everywhere. */
export function dmy(iso: string): string {
  const [year, month, day] = iso.split('-');
  if (!year || !month || !day) return iso;
  return `${day}/${month}/${year}`;
}

/** An ISO timestamp -> "9:12 مساءً" on the Cairo clock. */
export function cairoClock(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Africa/Cairo',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(date);
  const hour = Number(parts.find((part) => part.type === 'hour')?.value ?? '0');
  const minute = parts.find((part) => part.type === 'minute')?.value ?? '00';
  const hour12 = hour % 12 === 0 ? 12 : hour % 12;
  return `${hour12}:${minute} ${hour < 12 ? 'ص' : 'م'}`;
}

/** Postgres timestamptz as ISO 8601, which is what the app's parser accepts. */
export const ISO_TIMESTAMP_SQL = (column: string): string =>
  `to_char(${column} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')`;

function isoDateParts(iso: string): { year: number; month: number; day: number } | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso.trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  // The shape is not the date. "2026-02-30" and "2026-13-01" pass the pattern
  // above, and `Date.UTC` then rolls them over - 30 February quietly becomes
  // 2 March - so a day count came back wrong with nothing to show for it. The
  // parts have to survive a round trip through the calendar to count.
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== day
  ) {
    return null;
  }
  return { year, month, day };
}

/**
 * Whole days from one calendar date to another, on the calendar and not on the
 * clock: "2026-12-11" to "2026-12-20" is 9, whatever the hour or the daylight
 * saving. Used for `paid_until`, which is a date and not an instant.
 */
export function daysBetweenDates(fromIso: string, toIso: string): number | null {
  const from = isoDateParts(fromIso);
  const to = isoDateParts(toIso);
  if (!from || !to) return null;
  const millis =
    Date.UTC(to.year, to.month - 1, to.day) - Date.UTC(from.year, from.month - 1, from.day);
  return Math.round(millis / 86_400_000);
}

/**
 * Days left before an instant, rounded up: 23 hours left is 1 day, 25 hours is 2.
 * Zero or negative once it has passed. Null when there is no instant.
 *
 * The app shows this next to a code and next to a subscription, and rounding down
 * would show "0 days" for a code that still works for another hour.
 */
export function daysLeft(instantIso: string | null | undefined, now: Date = new Date()): number | null {
  const target = instantIso ? new Date(instantIso).getTime() : Number.NaN;
  if (Number.isNaN(target)) return null;
  return Math.ceil((target - now.getTime()) / 86_400_000);
}

/** Hours left before an instant, rounded up. The finer number, for "18 hours left". */
export function hoursLeft(instantIso: string | null | undefined, now: Date = new Date()): number | null {
  const target = instantIso ? new Date(instantIso).getTime() : Number.NaN;
  if (Number.isNaN(target)) return null;
  return Math.ceil((target - now.getTime()) / 3_600_000);
}

/** An ISO instant -> "12/12/2026 · 9:12 م" on the Cairo clock, ready to show. */
export function cairoStamp(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const day = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Cairo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
  return `${dmy(day)} · ${cairoClock(iso)}`;
}
