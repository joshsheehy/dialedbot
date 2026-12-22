/**
 * "coffee at 7am", "lunch at 12:30", "yesterday at 9pm dinner" -> when it was
 * actually eaten. Parsed locally, so it costs nothing. Returns the timestamp and
 * the text with the time phrase removed; ts is null when no time was given.
 *
 * A bare "at 7" is deliberately ignored: it needs am/pm or minutes.
 */
import { localYmd, tzOffsetMs } from './time.js';

const TIME_RE =
  /(?:\b(yesterday)\s+)?(?:\bat\s+|@\s*)(?:(noon)\b|(midnight)\b|(\d{1,2})(?::([0-5]\d))?\s*([ap])\.?m\b\.?|(\d{1,2}):([0-5]\d)(?!\d))(?:\s+(yesterday)\b)?/i;

function wallClockToUtc(timeZone, year, month, day, hour, minute) {
  const naive = Date.UTC(year, month - 1, day, hour, minute);
  const first = naive - tzOffsetMs(timeZone, new Date(naive));
  return naive - tzOffsetMs(timeZone, new Date(first));
}

export function parseWhen(text, timeZone, now = new Date()) {
  const input = String(text ?? '');
  const match = TIME_RE.exec(input);
  if (!match) return { ts: null, text: input };

  const [whole, before, noon, midnight, h12, m12, ap, h24, m24, after] = match;
  const yesterday = Boolean(before || after);
  let hours;
  let minute = 0;

  if (noon) hours = [12];
  else if (midnight) hours = [0];
  else if (ap) {
    const hour = Number(h12);
    if (hour < 1 || hour > 12) return { ts: null, text: input };
    hours = [(hour % 12) + (ap.toLowerCase() === 'p' ? 12 : 0)];
    minute = Number(m12 ?? 0);
  } else {
    const hour = Number(h24);
    if (hour > 23) return { ts: null, text: input };
    // "7:30" with no am/pm could be either; take whichever happened most recently.
    hours = hour >= 1 && hour <= 12 ? [hour % 12, (hour % 12) + 12] : [hour];
    minute = Number(m24);
  }

  const today = localYmd(timeZone, now);
  const at = (dayShift, hour) =>
    wallClockToUtc(timeZone, today.year, today.month, today.day + dayShift, hour, minute);
  // Always today unless "yesterday" is said, even if the time is still to come.
  const candidates = hours.map((hour) => at(yesterday ? -1 : 0, hour));
  // A few minutes of grace for "at 12:30" typed at 12:28.
  const past = candidates.filter((ts) => ts <= now.getTime() + 10 * 60_000);
  const ts = past.length ? Math.max(...past) : Math.min(...candidates);

  const rest = `${input.slice(0, match.index)} ${input.slice(match.index + whole.length)}`
    .replace(/\s+/g, ' ')
    .trim();
  return { ts, text: rest };
}

/**
 * Timestamp for an entry the model split out of a message: `time` is "HH:MM"
 * (24h) or null, `yesterday` only when the user said so. Returns null for
 * "now". A "yesterday" with no time is filed at noon.
 */
export function entryTime(timeZone, { time, yesterday }, now = new Date()) {
  const match = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(String(time ?? '').trim());
  if (!match && !yesterday) return null;
  const today = localYmd(timeZone, now);
  return wallClockToUtc(
    timeZone,
    today.year,
    today.month,
    today.day - (yesterday ? 1 : 0),
    match ? Number(match[1]) : 12,
    match ? Number(match[2]) : 0,
  );
}
