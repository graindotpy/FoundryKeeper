/**
 * Pure helpers for "Log timeline event" (no Foundry globals, so they run under node --test).
 */

/** Chat commands that log an event: `/lkevent The dragon burned the mill`. */
const COMMAND = /^\/(?:lkevent|lke)(?:\s+([\s\S]*))?$/i;

/**
 * @returns {null | { name: string }}  null when the message isn't the command; name may be "" (open the dialog)
 */
export function parseChatCommand(text) {
  const m = COMMAND.exec(String(text ?? "").trim());
  if (!m) return null;
  return { name: (m[1] ?? "").trim() };
}

/** A lane rank that sorts after every rank given (LK ranks are fractional-index strings like "a0"). */
export function rankAfter(ranks) {
  const max = (ranks ?? []).filter(Boolean).sort().pop();
  return max ? `${max}V` : "a0";
}

/** Body for createLane: LK requires name, rank and size. */
export const laneParams = (name, existingRanks) => ({ name, rank: rankAfter(existingRanks), size: "sm" });

export const resourceUri = resourceId => (resourceId ? `lk://resources/${resourceId}` : undefined);

/** Timeline precision: LK `detail` (1 year, 2 month, 3 day, 4 time). */
export const DETAIL = { year: 1, month: 2, day: 3, time: 4 };

/**
 * Body for createEvent.
 * @param {object} o
 * @param {string} o.laneId
 * @param {string} o.name
 * @param {{minutes?: number, text?: string}} o.date  minutes from the LK calendar epoch, or a date LK parses
 * @param {string} [o.uri]       lk://resources/<id>
 * @param {number} [o.detail]
 * @param {boolean} [o.hidden]
 */
export function buildEventParams({ laneId, name, date, uri, detail, hidden, id }) {
  if (!laneId) throw new Error("no timeline lane chosen");
  const p = { laneId, type: "event", name: String(name ?? "").trim().slice(0, 500) || "Event", showOnCalendar: true };
  if (id) p.id = id;
  if (date && Number.isFinite(date.minutes)) {
    p.start = Math.round(date.minutes);
    p.detail = detail ?? DETAIL.day;
  } else if (date?.text && String(date.text).trim()) {
    // LK infers the precision from the text and ignores `detail` alongside it; the caller fixes it afterwards
    p.formattedStart = String(date.text).trim().slice(0, 256);
  } else {
    throw new Error("no in-game date: link a calendar or type a date");
  }
  if (uri) p.uri = uri;
  if (hidden) p.isHidden = true;
  return p;
}

/**
 * The in-game date from Foundry v13's own world calendar, written the way LegendKeeper's
 * default date format reads it ("Hammer 5, 1492"), for LK to parse with the timeline's calendar.
 * @param {object} calendar  game.time.calendar (CalendarData)
 * @param {number} worldTime seconds
 * @param {(key: string) => string} [localize]
 */
export function foundryDateText(calendar, worldTime, localize = s => s) {
  if (!calendar?.timeToComponents) return null;
  const c = calendar.timeToComponents(worldTime);
  if (!c) return null;
  const month = calendar.months?.values?.[c.month];
  const monthName = month ? localize(month.name) : String((c.month ?? 0) + 1);
  const day = (c.dayOfMonth ?? 0) + 1;
  const year = c.year + (calendar.years?.yearZero ?? 0);
  return `${monthName} ${day}, ${year}`;
}
