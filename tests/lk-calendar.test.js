import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { LKCalendar, parseLeapInterval, leapApplies } from "../scripts/lk-calendar.js";

// LegendKeeper's built-in calendars as GET /calendars returns them
const BUILT_IN = Object.fromEntries(JSON.parse(readFileSync(new URL("./fixtures/lk-calendars.json", import.meta.url))).map(c => [c.id, c]));
const MPD = 1440;

/** Minutes from 0001-01-01T00:00 (proleptic Gregorian) using JS Date as the reference. */
function jsMinutes(y, m, d, h = 0, mi = 0) {
  const t = new Date(Date.UTC(2000, 0, 1));
  t.setUTCFullYear(y, m - 1, d);
  t.setUTCHours(h, mi, 0, 0);
  const epoch = new Date(Date.UTC(2000, 0, 1));
  epoch.setUTCFullYear(1, 0, 1);
  return Math.round((t - epoch) / 60000);
}

test("leap interval terms", () => {
  const g = parseLeapInterval("400,!100,4", 0);
  assert.deepEqual([2000, 1900, 2024, 2023, 0].map(y => leapApplies(g, y)), [true, false, true, false, true]);
  const shifted = parseLeapInterval("4+1", 0);
  assert.deepEqual([1, 5, 4].map(y => leapApplies(shifted, y)), [true, true, false]);
  assert.deepEqual(parseLeapInterval("bad,,3", 0).map(t => t.n), [3]);
});

test("Gregorian matches JS dates from year 1 to 3999", () => {
  const cal = new LKCalendar(BUILT_IN.gregorian);
  for (const [y, m, d, h, mi] of [[1, 1, 1, 0, 0], [4, 2, 29, 12, 0], [100, 3, 1, 0, 0], [1582, 10, 15, 6, 30], [1900, 2, 28, 23, 59], [2000, 2, 29, 0, 0], [2026, 12, 7, 18, 50], [3999, 12, 31, 23, 59]]) {
    const min = jsMinutes(y, m, d, h, mi);
    const date = cal.fromMinutes(min);
    assert.deepEqual([date.year, date.monthOrdinal, date.day, date.hour, date.minute], [y, m, d, h, mi], `${y}-${m}-${d}`);
    assert.equal(cal.toMinutes({ year: y, monthOrdinal: m, day: d, hour: h, minute: mi }), min);
    const js = new Date(Date.UTC(2000, 0, 1)); js.setUTCFullYear(y, m - 1, d);
    assert.equal(date.weekdayIndex, js.getUTCDay(), `weekday of ${y}-${m}-${d}`);
  }
  // maxMinutes is the end of year 3999
  assert.equal(cal.toMinutes({ year: 4000, monthOrdinal: 1, day: 1 }), BUILT_IN.gregorian.maxMinutes);
});

test("Gregorian years before 1 CE count backwards in BCE", () => {
  const cal = new LKCalendar(BUILT_IN.gregorian);
  const d = cal.fromMinutes(-1);
  assert.deepEqual([d.year, d.displayYear, d.era.abbr, d.monthName, d.day, d.hour, d.minute], [0, 1, "BCE", "December", 31, 23, 59]);
  assert.equal(cal.daysInYear(0), 366); // 1 BCE is a leap year (astronomical 0)
  assert.equal(cal.formatDate(-1), "December 31st, 1 BCE");
  assert.equal(cal.yearFromDisplay(44, "bc"), -43);
});

test("round trip on every built-in calendar", () => {
  for (const spec of Object.values(BUILT_IN)) {
    const cal = new LKCalendar(spec);
    for (let i = 0; i < 400; i++) {
      const min = Math.floor((i * 7919 * 104729) % Math.min(spec.maxMinutes, 1e9)) - (i % 3 === 0 ? 5e6 : 0);
      const d = cal.fromMinutes(min);
      assert.equal(cal.toMinutes(d), min, `${spec.id} ${min}`);
      assert.ok(d.day >= 1 && d.day <= d.daysInMonth);
    }
  }
});

test("Harptos: festival days, Shieldsmeet every fourth year, weeks reset each month", () => {
  const cal = new LKCalendar(BUILT_IN.harptos);
  assert.equal(cal.daysInYear(1), 365);
  assert.equal(cal.daysInYear(4), 366);
  const midwinter = cal.fromMinutes(30 * MPD);
  assert.equal(midwinter.monthName, "Midwinter");
  assert.equal(cal.monthsOfYear(4).find(m => m.name === "Midsummer").length, 2);
  // weeks (tendays) restart with each month
  assert.equal(cal.fromMinutes(31 * MPD).weekdayIndex, 0);
  assert.equal(cal.formatDate(cal.toMinutes({ year: 1492, monthOrdinal: 3, day: 2 })), "Alturiak 2nd, 1492");
});

test("Elder Scrolls eras reset the year count", () => {
  const spec = BUILT_IN["elder-scrolls"];
  const cal = new LKCalendar(spec);
  const second = spec.positiveEras.find(e => e.id === "second-era");
  const d = cal.fromMinutes(second.startsAt + 10 * 365 * MPD);
  assert.equal(d.era.id, "second-era");
  assert.equal(cal.yearFromDisplay(d.displayYear, "second-era"), d.year);
});

test("format tokens", () => {
  const cal = new LKCalendar(BUILT_IN.gregorian);
  const min = jsMinutes(2026, 12, 7, 18, 5);
  assert.equal(cal.formatDate(min), "December 7th, 2026 CE");
  assert.equal(cal.formatDate(min, 4), "December 7th, 2026 CE, 06:05 PM");
  assert.equal(cal.formatDate(min, "year"), "2026 CE");
  assert.equal(cal.formatWith("DDDD [the] D^ of MMM, YYYY EE", min), "Monday the 7th of Dec, 2026 Common Era");
  const half = new LKCalendar({ ...BUILT_IN.gregorian, halfClock: false });
  assert.equal(half.formatWith("HH:mm", min), "18:05");
});

test("a month that skips a year is rejected rather than replaced", () => {
  const cal = new LKCalendar({ ...BUILT_IN.eberron, months: [
    { id: "a", name: "First", isIntercalary: false, length: 10, interval: 1, offset: 0 },
    { id: "b", name: "Leap", isIntercalary: false, length: 5, interval: 2, offset: 0 },
    { id: "c", name: "Last", isIntercalary: false, length: 10, interval: 1, offset: 0 },
  ] });
  assert.equal(cal.daysInYear(2), 25);
  assert.equal(cal.daysInYear(3), 20);
  assert.equal(cal.fromMinutes(cal.toMinutes({ year: 3, monthIndex: 2, day: 1 })).monthName, "Last");
  assert.throws(() => cal.toMinutes({ year: 3, monthIndex: 1, day: 1 }), RangeError);
});
