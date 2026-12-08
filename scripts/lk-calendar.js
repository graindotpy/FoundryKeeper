/**
 * LegendKeeper calendar arithmetic, independent of Foundry (unit-tested in tests/lk-calendar.test.js).
 *
 * LegendKeeper stores every timeline date as whole minutes from the calendar's epoch (minute 0 is
 * the first minute of the first year of the first forward era) and renders it with a calendar
 * spec (GET /calendars). This module turns minutes into dates and back with the same rules:
 *
 * - A year is every month whose `interval` includes it, plus the leap days that fall in it.
 * - Leap day `interval` is comma-separated terms checked largest first; the first term that
 *   divides the year decides (`!` means "not a leap year"), so `400,!100,4` is the Gregorian rule.
 * - Years are counted astronomically inside this module (year 0 exists, then -1, -2...). The year
 *   minute 0 falls in is 1, or 0 when the calendar `hasZeroYear`. For display, years before the
 *   epoch count backwards in the negative era (astronomical 0 is "1 BCE" in the Gregorian calendar).
 *
 * Foundry's world time is mapped 1:1: world time in seconds = LegendKeeper minutes * 60.
 */

const mod = (a, n) => ((a % n) + n) % n;

/** Parse a leap day interval like "400,!100,4" or "4+1" into terms sorted largest first. */
export function parseLeapInterval(interval, offset = 0) {
  const terms = [];
  for (const raw of String(interval ?? "").split(",")) {
    const t = raw.trim();
    if (!t) continue;
    const m = /^(!?)(\d+)(?:\+(-?\d+))?$/.exec(t);
    if (!m) continue;
    const n = Number(m[2]);
    if (!(n >= 1)) continue;
    terms.push({ not: m[1] === "!", n, offset: Number(offset || 0) + Number(m[3] || 0) });
  }
  return terms.sort((a, b) => b.n - a.n);
}

export function leapApplies(terms, year) {
  for (const t of terms) if (mod(year - t.offset, t.n) === 0) return !t.not;
  return false;
}

export class LKCalendar {
  /** @param {object} spec  a Calendar from LegendKeeper's GET /calendars */
  constructor(spec) {
    if (!spec?.months?.length) throw new Error("LegendKeeper calendar has no months");
    this.spec = spec;
    this.id = spec.id;
    this.name = spec.name;
    this.hoursInDay = Math.max(1, Number(spec.hoursInDay) || 24);
    this.minutesInHour = Math.max(1, Number(spec.minutesInHour) || 60);
    this.minutesPerDay = this.hoursInDay * this.minutesInHour;
    this.firstYear = spec.hasZeroYear ? 0 : 1;
    this.months = spec.months.map((m, index) => ({
      index, id: m.id, name: m.name, length: Math.max(1, Math.floor(Number(m.length) || 1)),
      interval: Math.max(1, Math.floor(Number(m.interval) || 1)), offset: Number(m.offset) || 0,
      intercalary: !!m.isIntercalary,
    }));
    this.leapDays = (spec.leapDays ?? [])
      .filter(l => l.month >= 0 && l.month < this.months.length)
      .map(l => ({ id: l.id, name: l.name, month: l.month, terms: parseLeapInterval(l.interval, l.offset) }));
    this.weekdays = (spec.weekdays?.length ? spec.weekdays : [{ id: "day", name: "Day" }]).map(w => ({ id: w.id, name: w.name }));
    this.epochWeekday = Number(spec.epochWeekday) || 0;
    this.weekResetsEachMonth = !!spec.weekResetsEachMonth;
    this.negativeEra = spec.negativeEra ?? null;
    this.positiveEras = [...(spec.positiveEras ?? [])].sort((a, b) => a.startsAt - b.startsAt);
    this.format = spec.format ?? { id: "american-verbose", year: "YYYY E", month: "MMMM YYYY E", day: "MMMM D^, YYYY E", time: "MMMM D^, YYYY, HH:mm" };
    this.halfClock = !!spec.halfClock && this.hoursInDay % 2 === 0;
    // day number (from the epoch) at which each astronomical year starts, filled lazily
    this._yearStart = new Map([[this.firstYear, 0]]);
    this._lo = this.firstYear;
    this._hi = this.firstYear;
  }

  // ---------------------------------------------------------------- structure of a year

  monthOccurs(m, year) { return m.interval === 1 || mod(year - m.offset, m.interval) === 0; }

  /** The months of `year` in order: [{ index (into spec.months), name, length, leap }]. */
  monthsOfYear(year) {
    const out = [];
    for (const m of this.months) {
      if (!this.monthOccurs(m, year)) continue;
      let length = m.length;
      let leap = 0;
      for (const l of this.leapDays) if (l.month === m.index && leapApplies(l.terms, year)) leap++;
      out.push({ index: m.index, id: m.id, name: m.name, length: length + leap, leap, intercalary: m.intercalary });
    }
    return out;
  }

  daysInYear(year) { return this.monthsOfYear(year).reduce((n, m) => n + m.length, 0); }

  isLeapYear(year) { return this.monthsOfYear(year).some(m => m.leap > 0); }

  /** Day number (days since the epoch, may be negative) of the first day of `year`. */
  yearStartDay(year) {
    year = Math.trunc(year);
    while (this._hi < year) { const s = this._yearStart.get(this._hi); this._yearStart.set(this._hi + 1, s + this.daysInYear(this._hi)); this._hi++; }
    while (this._lo > year) { const s = this._yearStart.get(this._lo); this._yearStart.set(this._lo - 1, s - this.daysInYear(this._lo - 1)); this._lo--; }
    return this._yearStart.get(year);
  }

  /** The astronomical year holding day number `day`. */
  yearOfDay(day) {
    // estimate from the average year length, then walk
    const avg = this.daysInYear(this.firstYear) || 1;
    let y = this.firstYear + Math.floor(day / avg);
    while (this.yearStartDay(y) > day) y--;
    while (this.yearStartDay(y + 1) <= day) y++;
    return y;
  }

  // ---------------------------------------------------------------- minutes <-> dates

  /**
   * Break LegendKeeper minutes into a date.
   * @returns {{ minutes, year, displayYear, era, monthIndex, monthOrdinal, monthName, day, dayOfYear,
   *   hour, minute, weekdayIndex, weekdayName, daysInMonth, leapYear }}
   *   `year` is astronomical; `day` and `monthOrdinal` count from 1; `monthIndex` indexes spec.months.
   */
  fromMinutes(minutes) {
    minutes = Math.floor(Number(minutes) || 0);
    const dayNumber = Math.floor(minutes / this.minutesPerDay);
    const inDay = minutes - dayNumber * this.minutesPerDay;
    const year = this.yearOfDay(dayNumber);
    let dayOfYear = dayNumber - this.yearStartDay(year);
    const months = this.monthsOfYear(year);
    let mo = 0;
    while (mo < months.length - 1 && dayOfYear >= months[mo].length) { dayOfYear -= months[mo].length; mo++; }
    const month = months[mo];
    const day = dayOfYear + 1;
    const n = this.weekdays.length;
    const weekdayIndex = this.weekResetsEachMonth ? mod(day - 1, n) : mod(this.epochWeekday + dayNumber, n);
    const { era, displayYear } = this.eraOf(minutes, year);
    return {
      minutes, year, displayYear, era,
      monthIndex: month.index, monthOrdinal: mo + 1, monthName: month.name, daysInMonth: month.length,
      day, dayOfYear: dayNumber - this.yearStartDay(year) + 1,
      hour: Math.floor(inDay / this.minutesInHour), minute: inDay % this.minutesInHour,
      weekdayIndex, weekdayName: this.weekdays[weekdayIndex]?.name ?? "",
      leapYear: months.some(m => m.leap > 0),
    };
  }

  /**
   * Minutes for a date. `year` is astronomical; `monthIndex` indexes spec.months (or give
   * `monthOrdinal`, 1-based within that year); `day` counts from 1. Out-of-range days roll over.
   */
  toMinutes({ year, monthIndex, monthOrdinal, day = 1, hour = 0, minute = 0 }) {
    year = Math.trunc(Number(year ?? this.firstYear));
    const months = this.monthsOfYear(year);
    let mo = monthOrdinal != null ? Math.trunc(monthOrdinal) - 1 : months.findIndex(m => m.index === monthIndex);
    if (mo < 0 && monthOrdinal == null && monthIndex != null) throw new RangeError(`${this.months[monthIndex]?.name ?? `month ${monthIndex}`} does not occur in year ${year}`);
    if (mo < 0) mo = 0;
    let days = this.yearStartDay(year);
    for (let i = 0; i < Math.min(mo, months.length); i++) days += months[i].length;
    days += Math.trunc(day) - 1;
    return days * this.minutesPerDay + Math.trunc(hour) * this.minutesInHour + Math.trunc(minute);
  }

  /** The era of a moment and the year number shown in it. */
  eraOf(minutes, year) {
    if (minutes < 0 && this.negativeEra) {
      // counted backwards: the year before the first year is 1
      return { era: this.negativeEra, displayYear: this.firstYear - year };
    }
    let era = this.positiveEras[0] ?? null;
    for (const e of this.positiveEras) if (minutes >= e.startsAt) era = e;
    let displayYear = year;
    if (era && era !== this.positiveEras[0] && era.resetMode && era.resetMode !== "none") {
      const eraYear = this.yearOfDay(Math.floor(era.startsAt / this.minutesPerDay));
      displayYear = year - eraYear + this.firstYear;
    }
    return { era, displayYear };
  }

  /** Astronomical year for a year as displayed in an era (by id or the era object). */
  yearFromDisplay(displayYear, era) {
    const e = typeof era === "string" ? [this.negativeEra, ...this.positiveEras].find(x => x?.id === era) : era;
    if (e && e === this.negativeEra) return this.firstYear - displayYear;
    if (e && e !== this.positiveEras[0] && e.resetMode && e.resetMode !== "none") {
      return this.yearOfDay(Math.floor(e.startsAt / this.minutesPerDay)) + displayYear - this.firstYear;
    }
    return displayYear;
  }

  // ---------------------------------------------------------------- formatting

  /**
   * Format minutes with the calendar's templates, as LegendKeeper displays dates.
   * @param {number} minutes
   * @param {"year"|"month"|"day"|"time"|number} [detail="day"]  or LK's detail number 1-4
   */
  formatDate(minutes, detail = "day") {
    const key = typeof detail === "number" ? ({ 1: "year", 2: "month", 3: "day", 4: "time" }[detail] ?? "day") : detail;
    return this.formatWith(this.format[key] || this.format.day || "MMMM D^, YYYY E", minutes);
  }

  formatWith(template, minutes) {
    const d = typeof minutes === "object" ? minutes : this.fromMinutes(minutes);
    const ord = n => {
      const s = ["th", "st", "nd", "rd"], v = Math.abs(n) % 100;
      return n + (s[(v - 20) % 10] || s[v] || s[0]);
    };
    const pad = n => String(n).padStart(2, "0");
    let hour = d.hour, ampm = "";
    if (this.halfClock) { ampm = hour < this.hoursInDay / 2 ? "AM" : "PM"; hour = hour % (this.hoursInDay / 2) || this.hoursInDay / 2; }
    const tokens = {
      YYYY: [d.displayYear, true], EE: [d.era?.name ?? "", false],
      E: [d.era && !d.era.hideAbbr ? (d.era.abbr ?? "") : "", false],
      MMMM: [d.monthName, false], MMM: [d.monthName.slice(0, 3), false],
      MM: [pad(d.monthOrdinal), true, d.monthOrdinal], M: [d.monthOrdinal, true],
      DDDD: [d.weekdayName, false], DDD: [d.weekdayName.slice(0, 3), false],
      DD: [pad(d.day), true, d.day], D: [d.day, true],
      HH: [pad(hour), true, hour], H: [hour, true], mm: [pad(d.minute), true, d.minute], m: [d.minute, true],
    };
    let usedTime = false;
    const out = template.replace(/\[([^\]]*)\]|(YYYY|EE|E|MMMM|MMM|MM|M|DDDD|DDD|DD|D|HH|H|mm|m)(\^?)/g, (all, lit, tok, caret) => {
      if (lit !== undefined) return lit;
      const [val, numeric, raw] = tokens[tok];
      if (tok === "HH" || tok === "H") usedTime = true;
      return caret && numeric ? ord(raw ?? val) : String(val) + (caret && !numeric ? "^" : "");
    });
    return (usedTime && ampm ? `${out} ${ampm}` : out).replace(/\s+,/g, ",").replace(/\s{2,}/g, " ").trim();
  }
}
