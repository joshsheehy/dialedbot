/**
 * Daily check-ins that are not food: pain 0-10 and body weight. Parsed locally,
 * so they cost nothing.
 *
 *   pain achilles 3 shoulder 0 wrist 1
 *   pain 0                  (all three fine)
 *   weight 178.4            (pounds)
 */
export const PAIN_SITES = ['achilles', 'shoulder', 'wrist'];

/** Returns [{kind, value}] plus yesterday, or null when the text is not a check-in. */
export function parseCheckin(text) {
  const input = String(text ?? '').trim().toLowerCase().replace(/^\//, '');
  const yesterday = /\byesterday\b/.test(input);
  const body = input.replace(/\byesterday\b/g, ' ').replace(/[,:=;]/g, ' ').replace(/\s+/g, ' ').trim();

  const weight = /^weight (\d{2,3}(?:\.\d+)?)(?: ?(?:lb|lbs|pounds))?$/.exec(body);
  if (weight) {
    const value = Number(weight[1]);
    return value >= 80 && value <= 400 ? { entries: [{ kind: 'weight_lb', value }], yesterday } : null;
  }

  if (!body.startsWith('pain')) return null;
  const rest = body.slice(4).trim();
  if (rest === '0' || rest === 'none') {
    return { entries: PAIN_SITES.map((site) => ({ kind: `pain_${site}`, value: 0 })), yesterday };
  }
  const pairs = [...rest.matchAll(/(achilles|shoulder|wrist) (\d{1,2})\b/g)];
  // Every word has to be accounted for, so a half-understood message saves nothing.
  if (!pairs.length || rest.replace(/(achilles|shoulder|wrist) \d{1,2}\b/g, '').trim()) return null;
  if (pairs.some(([, , n]) => Number(n) > 10)) return null;
  return { entries: pairs.map(([, site, n]) => ({ kind: `pain_${site}`, value: Number(n) })), yesterday };
}

export const CHECKIN_HELP = 'Send it like this: "pain achilles 3 shoulder 0 wrist 1", "pain 0", or "weight 178".';
