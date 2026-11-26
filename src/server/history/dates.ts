import { DateTime } from 'luxon';
import * as chrono from 'chrono-node';

/**
 * Calendar and relative-date semantics (brief §9, Slice 4; corrected twice per
 * the Slice 4 review). Division of labor:
 *
 * - chrono-node parses EXPLICIT calendar dates ("3 November", "March 8") whose
 *   day/month components are zone-independent. It does NOT resolve relative
 *   words or weekdays here: on the installed 2.10.3 build those resolve in the
 *   HOST timezone regardless of the reference zone/offset (verified with child
 *   processes under TZ=UTC / TZ=Asia/Kolkata), which would silently corrupt
 *   user dates.
 * - Relative words (yesterday/today/last week) and weekday phrases are
 *   resolved with Luxon directly in the USER's IANA timezone.
 * - Local calendar day windows are Luxon-built and DST-safe (23/25-hour days).
 */

export type DateBasis = 'explicit-date' | 'weekday-phrase' | 'relative-phrase';

export interface ParsedDateReference {
  /** The matched phrase, e.g. "last Tuesday". */
  text: string;
  basis: DateBasis;
  /** Resolved calendar date in the user's timezone (yyyy-MM-dd). */
  localDate: string;
  /** True when the phrase stated a year explicitly. */
  hasExplicitYear: boolean;
  /** Character offset of the phrase inside the message (for clause scoping). */
  index: number;
}

const WEEKDAY_NAMES = [
  'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday',
] as const;
/** Global form used ONLY with matchAll (stateless per call). */
const WEEKDAY_PHRASE = /\b(?:(last|this|next|past)\s+)?(monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/gi;
/** Non-global form for .test() — a /g/ regex must never be reused for test(). */
const WEEKDAY_TEXT = /\b(?:(last|this|next|past)\s+)?(monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/i;
const RELATIVE_PHRASE = /\b(yesterday|today|tonight|last week)\b/gi;
const MONTH_NAME = /\b(january|february|march|april|may|june|july|august|september|october|november|december)\b/i;

function weekdayNumber(name: string): number {
  // name comes from a case-insensitive regex match; normalize before lookup.
  const index = (WEEKDAY_NAMES as readonly string[]).indexOf(name.toLowerCase());
  return index + 1; // Luxon: Monday=1 … Sunday=7
}

/** Most recent occurrence of the named weekday at or before the local day. */
function mostRecentWeekday(localNow: DateTime, name: string): DateTime {
  const target = weekdayNumber(name);
  const daysBack = (localNow.weekday - target + 7) % 7;
  return localNow.minus({ days: daysBack }).startOf('day');
}

/** Parse date references: chrono for explicit dates, Luxon for the rest. */
export function parseDateReferences(message: string, now: DateTime, timezone: string): ParsedDateReference[] {
  const references: ParsedDateReference[] = [];
  const localNow = now.setZone(timezone);

  // 1) Explicit calendar dates via chrono. Only results with a concrete day+
  //    month are used — their components do not depend on the host timezone.
  //    Relative words and weekday phrases are handled below with Luxon.
  const offsetMinutes = localNow.offset;
  const reference = { instant: now.toJSDate(), timezone: offsetMinutes };
  for (const result of chrono.casual.parse(message, reference)) {
    const textLower = result.text.toLowerCase();
    const isWeekdayOnly = WEEKDAY_TEXT.test(result.text) && !/\d/.test(result.text);
    const isRelative = /\b(today|yesterday|tonight|last week)\b/.test(textLower);
    if (isWeekdayOnly || isRelative) continue;
    const year = result.start.get('year');
    const month = result.start.get('month');
    const day = result.start.get('day');
    if (year === null || month === null || day === null) continue;
    const hasExplicitYear = result.start.isCertain('year');
    let localDate: string;
    if (hasExplicitYear) {
      const local = DateTime.fromObject({ year, month, day }, { zone: timezone });
      if (!local.isValid) continue;
      localDate = local.toISODate() ?? '';
    } else {
      const resolved = resolveOmittedYear(month, day, timezone, now);
      localDate = resolved.localDate;
    }
    const basis: DateBasis = hasDigitMonth(result.text, month) ? 'explicit-date' : 'relative-phrase';
    references.push({
      text: result.text,
      basis,
      localDate,
      hasExplicitYear,
      index: result.index,
    });
  }

  // 2) Relative phrases via Luxon in the user zone.
  for (const match of message.matchAll(RELATIVE_PHRASE)) {
    const textLower = match[0].toLowerCase();
    let localDate = '';
    if (textLower === 'today' || textLower === 'tonight') localDate = localNow.toISODate() ?? '';
    else if (textLower === 'yesterday') localDate = localNow.minus({ days: 1 }).toISODate() ?? '';
    else if (textLower === 'last week') localDate = localNow.minus({ days: 7 }).toISODate() ?? '';
    if (localDate === '') continue;
    references.push({
      text: match[0],
      basis: 'relative-phrase',
      localDate,
      hasExplicitYear: true,
      index: match.index ?? 0,
    });
  }

  // 3) Weekday phrases via Luxon in the user zone. The most recent past
  //    occurrence is the primary candidate; the resolver generates the
  //    one-week-earlier candidate for ambiguity handling.
  for (const match of message.matchAll(WEEKDAY_PHRASE)) {
    const weekdayName = match[2];
    if (weekdayName === undefined) continue;
    const recent = mostRecentWeekday(localNow, weekdayName);
    const refersToPriorWeek = match[1]?.toLowerCase() === 'last' && recent.hasSame(localNow, 'day');
    const resolved = refersToPriorWeek ? recent.minus({ days: 7 }) : recent;
    references.push({
      text: match[0],
      basis: 'weekday-phrase',
      localDate: resolved.toISODate() ?? '',
      hasExplicitYear: false,
      index: match.index ?? 0,
    });
  }

  return references;
}

function hasDigitMonth(text: string, month: number): boolean {
  return /\d/.test(text) || MONTH_NAME.test(text) || Number.isInteger(month);
}

/**
 * UTC window for one user-local calendar day [00:00, next 00:00). Luxon
 * handles DST: the span can be 23 or 25 hours — never a fixed 24-hour
 * subtraction.
 */
export function localDayWindow(
  localDate: string,
  timezone: string,
): { startUtc: string; endUtc: string } {
  const start = DateTime.fromISO(localDate, { zone: timezone }).startOf('day');
  const end = start.plus({ days: 1 });
  return { startUtc: start.toUTC().toISO() ?? '', endUtc: end.toUTC().toISO() ?? '' };
}

/**
 * Plausible candidates for an ambiguous weekday phrase: the resolved
 * occurrence and one week earlier. A future resolution is shifted back into
 * the past ("On Monday" said on a Saturday).
 */
export function weekdayCandidates(
  resolvedLocalDate: string,
  timezone: string,
  now: DateTime,
): string[] {
  let candidate = DateTime.fromISO(resolvedLocalDate, { zone: timezone }).startOf('day');
  const localNow = now.setZone(timezone).startOf('day');
  let shifts = 0;
  while (candidate > localNow && shifts < 2) {
    candidate = candidate.minus({ days: 7 });
    shifts += 1;
  }
  const first = candidate;
  const second = candidate.minus({ days: 7 });
  return [first.toISODate() ?? '', second.toISODate() ?? ''].filter(
    (value, index, all) => value !== '' && all.indexOf(value) === index,
  );
}

/**
 * Year default for an explicit date with an omitted year: the current local
 * year, or the previous year when that would land in the future. The chosen
 * year is part of the window label (brief §9).
 */
export function resolveOmittedYear(
  month: number,
  day: number,
  timezone: string,
  now: DateTime,
): { localDate: string; yearChosen: number; defaulted: boolean } {
  const localNow = now.setZone(timezone);
  const currentYear = localNow.year;
  const thisYear = DateTime.fromObject({ year: currentYear, month, day }, { zone: timezone });
  if (thisYear <= localNow) {
    return { localDate: thisYear.toISODate() ?? '', yearChosen: currentYear, defaulted: true };
  }
  const previousYear = DateTime.fromObject({ year: currentYear - 1, month, day }, { zone: timezone });
  return { localDate: previousYear.toISODate() ?? '', yearChosen: currentYear - 1, defaulted: true };
}
