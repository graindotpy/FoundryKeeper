/**
 * Checks scripts/lk-calendar.js against LegendKeeper itself: creates timelines on every built-in
 * calendar (and a deliberately odd custom one) in a scratch project, posts events at chosen
 * minutes, and compares LegendKeeper's resolved dates (startDate, formattedStart) with ours.
 * Deletes everything it created.
 *
 * Env: LK_KEY_FILE, LK_PROJECT (the key must reach exactly this one scratch project)
 */
import { readFileSync } from "node:fs";
import { LKCalendar } from "../../scripts/lk-calendar.js";

const env = k => { const v = process.env[k]; if (!v) throw new Error(`set ${k}`); return v; };
const KEY = readFileSync(env("LK_KEY_FILE"), "utf8").trim();
const PROJECT = env("LK_PROJECT");
const sleep = ms => new Promise(r => setTimeout(r, ms));
const lk = async (method, path, body) => {
  for (let i = 0; ; i++) {
    const r = await fetch(`https://www.legendkeeper.com/api/v3/projects/${PROJECT}${path}`, {
      method, headers: { Authorization: `Bearer ${KEY}`, ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const t = await r.text();
    if (r.status === 429 && i < 5) { await sleep(3000 * (i + 1)); continue; }
    if (!r.ok) throw new Error(`${method} ${path} ${r.status} ${t}`);
    await sleep(method === "GET" ? 250 : 600);
    return t ? JSON.parse(t) : null;
  }
};

const projects = await (await fetch("https://www.legendkeeper.com/api/v3/projects", { headers: { Authorization: `Bearer ${KEY}` } })).json();
if (projects.data.length !== 1 || projects.data[0].id !== PROJECT) throw new Error("the LK key must reach exactly the scratch project");

const MPD = 1440;
const custom = {
  name: "calendar-sync test calendar",
  hasZeroYear: true, maxMinutes: 5e7,
  months: [
    { id: "a", name: "Firstmonth", isIntercalary: false, length: 20, interval: 1, offset: 0 },
    { id: "b", name: "Leapmonth", isIntercalary: false, length: 5, interval: 3, offset: 1 },
    { id: "c", name: "Festival", isIntercalary: true, length: 3, interval: 1, offset: 0 },
    { id: "d", name: "Lastmonth", isIntercalary: false, length: 25, interval: 1, offset: 0 },
  ],
  leapDays: [{ id: "x", name: "Extra", intercalary: false, month: 3, addsWeekDay: false, day: 1, weekDay: "", interval: "10,!5+1,2", offset: 1 }],
  weekdays: [{ id: "w1", name: "Oneday" }, { id: "w2", name: "Twoday" }, { id: "w3", name: "Threeday" }, { id: "w4", name: "Fourday" }, { id: "w5", name: "Fiveday" }],
  epochWeekday: 2, weekResetsEachMonth: false, hoursInDay: 20, minutesInHour: 50,
  negativeEra: { id: "neg", name: "Before", abbr: "BF", hideAbbr: false, startsAt: -5e6, resetMode: "none" },
  positiveEras: [
    { id: "p1", name: "First Age", abbr: "FA", hideAbbr: false, startsAt: 0, resetMode: "none" },
    { id: "p2", name: "Second Age", abbr: "SA", hideAbbr: false, startsAt: 20000000, resetMode: "year" },
  ],
  format: { id: "test", year: "YYYY E", month: "MMMM YYYY E", day: "DDDD, D^ MMM YYYY EE", time: "MM/DD/YYYY E H:mm" },
  halfClock: false,
};

const created = { resources: [], calendar: null };
let failures = 0, checks = 0;
try {
  // SKIP_CUSTOM=1 checks the built-in calendars only
  let cal = null;
  if (!process.env.SKIP_CUSTOM) {
    try { cal = await lk("POST", "/calendars", custom); created.calendar = cal.id; }
    catch (e) { console.log(`could not create the custom test calendar (${e.message.slice(0, 120)}); checking built-ins only`); }
  }
  const calendars = (await lk("GET", "/calendars")).data;
  const ids = ["gregorian", "harptos", "eberron", "exandria", "greyhawk", "elder-scrolls", ...(cal ? [cal.id] : [])];
  for (const id of ids) {
    // one page per calendar (LK allows at most 5 documents per resource)
    const res = await lk("POST", "/resources", { name: `calendar-sync test timelines ${id}`, documents: [{ type: "time", name: id, calendarId: id }] });
    created.resources.push(res.id);
    const doc = res.documents.find(d => d.type === "time");
    const spec = calendars.find(c => c.id === doc.calendarId);
    const ours = new LKCalendar(spec);
    const mpd = ours.minutesPerDay;
    const firstYearDays = ours.daysInYear(ours.firstYear);
    const points = [0, 1, mpd - 1, mpd, 31 * mpd + 61, firstYearDays * mpd - 1, firstYearDays * mpd, -1, -mpd, -400 * mpd - 7,
      ours.toMinutes({ year: ours.firstYear + 3, monthOrdinal: 2, day: 28, hour: 23 % ours.hoursInDay }),
      ours.toMinutes({ year: ours.firstYear + 99, monthOrdinal: 3, day: 1 }),
      ours.toMinutes({ year: 2024, monthOrdinal: 2, day: 29 }), ours.toMinutes({ year: 1492, monthOrdinal: 10, day: 1, hour: 6, minute: 7 }),
      Math.floor(spec.maxMinutes * 0.37), Math.floor(spec.maxMinutes * 0.81) + 777];
    for (const era of [...(spec.positiveEras ?? []).slice(1)]) points.push(era.startsAt - 1, era.startsAt, era.startsAt + 400 * mpd);
    const usable = points.filter(p => (spec.negativeEra ? p >= spec.negativeEra.startsAt : p >= 0) && p <= spec.maxMinutes);
    const lane = await lk("POST", `/resources/${res.id}/docs/${doc.id}/lanes`, { name: "test", rank: "a0", size: "sm" });
    for (const [i, start] of usable.entries()) {
      await lk("POST", `/resources/${res.id}/docs/${doc.id}/events`, { laneId: lane.id, type: "event", name: `p${i}`, start, detail: i % 2 ? 4 : 3 });
    }
    const events = [];
    let cursor;
    do { const r = await lk("GET", `/resources/${res.id}/docs/${doc.id}/events?limit=100${cursor ? `&cursor=${cursor}` : ""}`); events.push(...r.data); cursor = r.hasMore ? r.nextCursor : null; } while (cursor);
    for (const e of events) {
      checks++;
      const d = ours.fromMinutes(e.start);
      const want = { year: e.startDate.year, month: e.startDate.monthName, day: e.startDate.day, hour: e.startDate.hour, minute: e.startDate.minute, era: e.startDate.era?.id, text: e.formattedStart };
      const got = { year: d.displayYear, month: d.monthName, day: d.day, hour: d.hour, minute: d.minute, era: d.era?.id, text: ours.formatDate(e.start, e.detail ?? 3) };
      const same = Object.keys(want).every(k => want[k] === got[k]);
      if (!same) { failures++; console.log(`✖ ${spec.id} start=${e.start} (month #${e.startDate.month}) LK=${JSON.stringify(want)} ours=${JSON.stringify(got)}`); }
    }
    console.log(`${spec.id}: ${events.length} events checked`);
  }
} finally {
  for (const id of created.resources) await lk("DELETE", `/resources/${id}?cascade=true`).catch(e => console.log("cleanup failed", e.message));
  if (created.calendar) await lk("DELETE", `/calendars/${created.calendar}`).catch(e => console.log("cleanup failed", e.message));
  console.log("cleaned up");
}
console.log(`${checks - failures}/${checks} dates match LegendKeeper`);
process.exitCode = failures ? 1 : 0;
