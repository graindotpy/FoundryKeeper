/**
 * Calendar sync: the LegendKeeper calendar becomes Foundry's world calendar, and the in-game date
 * is the same in both.
 *
 * - The world links to one LegendKeeper timeline (a `time` document). That timeline's calendar
 *   (custom or built-in) becomes Foundry's world calendar on every client, so Foundry shows dates
 *   in it (the dnd5e calendar HUD, `game.time.calendar.format()`, other modules).
 * - Foundry world time maps 1:1 to LegendKeeper timeline minutes: world time in seconds = minutes × 60.
 * - A "Current date" event on that timeline marks the in-game date. Changing world time in Foundry
 *   moves it; moving it in LegendKeeper sets Foundry's world time. If both changed since the last
 *   sync, Foundry wins (it is the live game).
 *
 * `game.foundrykeeper.calendar` (see `calendarApi`) exposes the conversion for other features,
 * such as logging timeline events from play.
 */
import { MODULE_ID } from "./settings.js";
import { LKCalendar } from "./lk-calendar.js";
import { LKError } from "./lk-client.js";

export const CS = {
  spec: "calendarSpec",          // world: the linked LK calendar spec (drives Foundry's calendar on every client)
  timeline: "calendarTimeline",  // world: "resourceId/documentId" of the linked LK timeline, "" when off
};

export const MARKER_NAME = "Current date";
const MARKER_COLOR = "#D97706";
const SECONDS_PER_MINUTE = 60;

export const minutesFromWorldTime = seconds => Math.floor(Number(seconds) / SECONDS_PER_MINUTE);
/** Seconds past the minute, 0-59 also before the epoch (where `%` would go negative). */
const secondsInMinute = seconds => seconds - minutesFromWorldTime(seconds) * SECONDS_PER_MINUTE;

let current = null; // LKCalendar for the linked calendar, or null

const cget = key => game.settings.get(MODULE_ID, key);
const cset = (key, value) => game.settings.set(MODULE_ID, key, value);

export function parseTimeline(value) {
  // "resourceId/documentId@linkedAt": the suffix makes every new link distinct, even to the same timeline
  const [resourceId, documentId] = String(value ?? "").split("@")[0].split("/");
  return resourceId && documentId ? { resourceId, documentId } : null;
}

/** The linked LegendKeeper calendar, or null when no timeline is linked. */
export function lkCalendar() { return current; }

// ------------------------------------------------------------------ Foundry calendar class

/**
 * A Foundry CalendarData whose arithmetic is LegendKeeper's. Foundry's `year` component counts
 * years from the LK epoch year (`years.yearZero` is that year), so `year + yearZero` is the year
 * number LK uses, and component deltas ({ hour: 1 }) keep working.
 * Built on dnd5e's CalendarData5e when present, so its calendar HUD and helpers work.
 */
function makeCalendarClass(lk) {
  const Base = globalThis.dnd5e?.dataModels?.calendar?.CalendarData5e ?? foundry.data.CalendarData;
  return class LegendKeeperCalendarData extends Base {
    get lk() { return lk; }

    timeToComponents(time = 0) {
      const minutes = Math.floor(time / SECONDS_PER_MINUTE);
      const d = lk.fromMinutes(minutes);
      return {
        year: d.year - lk.firstYear, day: d.dayOfYear - 1, month: d.monthIndex, dayOfMonth: d.day - 1,
        dayOfWeek: d.weekdayIndex, hour: d.hour, minute: d.minute, second: time - minutes * SECONDS_PER_MINUTE,
        season: undefined, leapYear: d.leapYear,
      };
    }

    componentsToTime(c) {
      const year = (c.year ?? 0) + lk.firstYear;
      const days = lk.yearStartDay(year) + (c.day ?? 0);
      return ((days * lk.hoursInDay + (c.hour ?? 0)) * lk.minutesInHour + (c.minute ?? 0)) * SECONDS_PER_MINUTE + (c.second ?? 0);
    }

    _decomposeTimeYears(time) {
      const c = this.timeToComponents(time);
      const start = this.componentsToTime({ year: c.year });
      return { year: c.year, second: time - start, leapYear: c.leapYear };
    }

    /** dnd5e's "Set date": `year` as shown (yearZero added), `month` an index of months.values, `day` 1-based. */
    async jumpToDate({ year, month, day }) {
      const now = lk.fromMinutes(minutesFromWorldTime(game.time.worldTime));
      const minutes = lk.toMinutes({
        year: year ?? now.year, monthIndex: month ?? now.monthIndex, day: day ?? now.day, hour: now.hour, minute: now.minute,
      });
      await game.time.set(minutes * SECONDS_PER_MINUTE + secondsInMinute(game.time.worldTime));
    }

    isLeapYear(year) { return lk.isLeapYear(year + lk.firstYear); }

    /** LK calendars have no seasons: fall back to the month name. */
    static formatApproximateDate(calendar, components, options) {
      if (calendar.seasons?.values?.[components.season]) return super.formatApproximateDate?.(calendar, components, options) ?? "";
      return game.i18n.localize(calendar.months.values[components.month]?.name ?? "");
    }

    countLeapYears(year) {
      let n = 0;
      for (let y = lk.firstYear; y < year + lk.firstYear; y++) if (lk.isLeapYear(y)) n++;
      return n;
    }
  };
}

/** Foundry calendar config (CONFIG.time.worldCalendarConfig) for an LK calendar. */
export function foundryCalendarConfig(lk) {
  const spec = lk.spec;
  const regular = lk.months.filter(m => m.interval === 1);
  return {
    name: spec.name,
    description: spec.description ?? "",
    years: { yearZero: lk.firstYear, firstWeekday: lk.epochWeekday, leapYear: null },
    months: {
      values: lk.months.map((m, i) => {
        const leap = lk.leapDays.filter(l => l.month === m.index).length;
        return { name: m.name, abbreviation: m.name.slice(0, 3), ordinal: i + 1, days: m.length, ...(leap ? { leapDays: m.length + leap } : {}) };
      }),
    },
    days: {
      values: lk.weekdays.map((w, i) => ({ name: w.name || `Day ${i + 1}`, abbreviation: (w.name || `D${i + 1}`).slice(0, 3), ordinal: i + 1 })),
      daysPerYear: regular.reduce((n, m) => n + m.length, 0) || lk.daysInYear(lk.firstYear),
      hoursPerDay: lk.hoursInDay,
      minutesPerHour: lk.minutesInHour,
      secondsPerMinute: SECONDS_PER_MINUTE,
    },
    seasons: { values: [] },
  };
}

/**
 * Point CONFIG.time at the linked LK calendar (or leave the system's calendar when none is linked).
 * Runs in init, after the game system's own init, so it wins over dnd5e's calendar setting.
 * With `reinit`, rebuilds game.time's calendar straight away (after the setting changes).
 */
export function applyCalendar({ reinit = false } = {}) {
  const spec = cget(CS.spec);
  const linked = !!parseTimeline(cget(CS.timeline)) && spec?.months?.length;
  current = null;
  if (linked) {
    try { current = new LKCalendar(spec); }
    catch (err) { console.warn("FoundryKeeper | the linked LegendKeeper calendar could not be read", err); }
  }
  if (current) {
    CONFIG.time.worldCalendarClass = makeCalendarClass(current);
    CONFIG.time.worldCalendarConfig = foundryCalendarConfig(current);
  } else if (applyCalendar._original) {
    Object.assign(CONFIG.time, applyCalendar._original);
  }
  if (reinit && game.time) {
    game.time.initializeCalendar();
    Hooks.callAll("foundrykeeper.calendarChanged", current);
    // let calendar UIs (dnd5e's HUD) redraw with the new calendar
    Hooks.callAll("updateWorldTime", game.time.worldTime, 0, { foundrykeeper: true }, game.user.id);
  }
}

/**
 * Formatters: the date as LegendKeeper shows it, e.g. `game.time.calendar.format(t, "formatLegendKeeper")`.
 * Registered in CONFIG.time.formatters (so they work whatever the calendar class) and offered in
 * dnd5e's calendar HUD preferences.
 */
function lkFormatter(detail) {
  return (calendar, components) => {
    if (!current) return foundry.data.CalendarData.formatTimestamp(calendar, components);
    return current.formatDate(Math.floor(calendar.componentsToTime(components) / SECONDS_PER_MINUTE), detail);
  };
}

function registerFormatters() {
  CONFIG.time.formatters.formatLegendKeeper = lkFormatter("day");
  CONFIG.time.formatters.formatLegendKeeperTime = lkFormatter("time");
  const list = globalThis.CONFIG?.DND5E?.calendar?.formatters;
  if (Array.isArray(list) && !list.some(f => f.value === "legendkeeper")) {
    list.push(
      { value: "legendkeeper", label: "LegendKeeper date", formatter: "formatLegendKeeper", group: "DND5E.CALENDAR.Formatters.Date" },
      { value: "legendkeeperTime", label: "LegendKeeper date and time", formatter: "formatLegendKeeperTime", group: "DND5E.CALENDAR.Formatters.Date" },
    );
  }
}

export function registerCalendarSettings() {
  registerFormatters();
  applyCalendar._original = { worldCalendarClass: CONFIG.time.worldCalendarClass, worldCalendarConfig: CONFIG.time.worldCalendarConfig };
  const reapply = () => applyCalendar({ reinit: true });
  game.settings.register(MODULE_ID, CS.spec, { scope: "world", config: false, type: Object, default: {}, onChange: reapply });
  game.settings.register(MODULE_ID, CS.timeline, { scope: "world", config: false, type: String, default: "", onChange: reapply });
  applyCalendar();
  Hooks.on("updateWorldTime", ignoreAlignment);
}

/**
 * dnd5e 6 reads a jump of the world clock as time passing: items recover their daily uses, bastions
 * advance and a "days have passed" card is posted. Lining Foundry's clock up with a newly linked
 * timeline can jump centuries, so tell dnd5e that no day went by. It works out the days before this
 * hook (registered at init) and acts on them after it (registered at ready).
 */
export function ignoreAlignment(_worldTime, _dt, options) {
  const deltas = options?.[MODULE_ID]?.aligning && options.dnd5e?.deltas;
  if (deltas) for (const k of Object.keys(deltas)) deltas[k] = 0;
}

// ------------------------------------------------------------------ the public API



/** `game.foundrykeeper.calendar`: in-game dates in LegendKeeper's terms, for other features and macros. */
export const calendarApi = {
  /** The linked LK calendar id, or null. */
  get calendarId() { return current ? (current.id ?? null) : null; },
  /** The linked LK timeline { resourceId, documentId }, or null. */
  get timeline() { return current ? parseTimeline(cget(CS.timeline)) : null; },
  /** The LKCalendar (fromMinutes, toMinutes, formatDate), or null. */
  get calendar() { return current; },
  /** LegendKeeper minutes for a Foundry world time in seconds (default: now), or null when no calendar is linked. */
  toLegendKeeperMinutes(worldTime = game.time.worldTime) { return current ? minutesFromWorldTime(worldTime) : null; },
  /** Foundry world time in seconds for LegendKeeper minutes. */
  fromLegendKeeperMinutes(minutes) { return Math.round(Number(minutes)) * SECONDS_PER_MINUTE; },
  /** The current in-game moment in LegendKeeper minutes, or null. */
  now() { return this.toLegendKeeperMinutes(game.time.worldTime); },
  /** A date as LegendKeeper shows it. `detail`: "year" | "month" | "day" | "time" (or LK's 1-4). */
  format(minutes = this.now(), detail = "day") { return current && minutes !== null ? current.formatDate(minutes, detail) : null; },
  /** The date parts of LegendKeeper minutes (year, monthName, day, hour, minute, era...). */
  date(minutes = this.now()) { return current && minutes !== null ? current.fromMinutes(minutes) : null; },
  /** Set the in-game date (GM only). Accepts LK minutes or { year, monthOrdinal | monthIndex, day, hour, minute }. */
  async setDate(date) {
    if (!current) throw new Error("FoundryKeeper: no LegendKeeper calendar is linked");
    const minutes = typeof date === "number" ? date : current.toMinutes(date);
    return game.time.set(minutes * SECONDS_PER_MINUTE);
  },
};

// ------------------------------------------------------------------ sync with LegendKeeper

export class CalendarSync {
  constructor(engine) { this.E = engine; }

  get client() { return this.E.client; }
  get linked() { return parseTimeline(cget(CS.timeline)); }

  /** One poll: refresh the calendar spec, then reconcile the current date both ways. */
  async reconcile() {
    const tl = this.linked;
    if (!tl) return;
    const key = cget(CS.timeline);
    const st = (this.E.state.calendar ??= {});
    if (st.timeline !== key) {
      // a new link (even to the same timeline after an unlink): start over as on a first link
      Object.assign(st, { timeline: key, eventId: null, laneId: null, minutes: null });
    }
    // the link can change (unlink, another timeline) while a request is in flight: re-check after each
    const live = () => cget(CS.timeline) === key && !!current;
    const doc = await this.timelineDocument(tl);
    if (!doc || !live()) return;
    await this.refreshSpec(doc.calendarId || "gregorian", live);
    if (!live()) return;
    await this.reconcileDate(tl, st, live);
    await this.E.saveState();
  }

  async timelineDocument(tl) {
    let r;
    try { r = await this.client.getResource(tl.resourceId); }
    catch (err) {
      if (err instanceof LKError && err.status === 404) { this.warnOnce("timeline-gone", "the linked LegendKeeper timeline no longer exists; calendar sync is paused"); return null; }
      throw err;
    }
    const doc = (r.documents ?? []).find(d => d.id === tl.documentId && !d.deletedAt);
    if (!doc || (doc.type !== "time" && doc.type !== "blank")) {
      this.warnOnce("timeline-gone", "the linked LegendKeeper timeline no longer exists; calendar sync is paused");
      return null;
    }
    this._warned?.delete("timeline-gone");
    return doc;
  }

  /** Store the timeline's calendar in the world setting when it changed (every client rebuilds its calendar). */
  async refreshSpec(calendarId, live = () => true) {
    const saved = cget(CS.spec);
    const res = await this.client.get(this.client.p("/calendars"));
    const spec = (res.data ?? []).find(c => c.id === calendarId) ?? (res.data ?? []).find(c => c.id === "gregorian");
    if (!spec) throw new Error(`LegendKeeper calendar ${calendarId} not found`);
    if (saved?.id === spec.id && saved?.version === spec.version) return;
    if (!live()) return; // relinked meanwhile: this calendar is no longer the world's
    await cset(CS.spec, spec);
    this.E.log(`calendar: using LegendKeeper calendar "${spec.name}"`);
  }

  async reconcileDate(tl, st, live = () => true) {
    let event = st.eventId ? await this.getEvent(tl, st.eventId) : null;
    // first link, or the marker was deleted in LK: adopt an existing marker if there is one
    const adopted = !event;
    if (adopted && live()) event = await this.findMarker(tl);
    if (!live()) return;
    // read Foundry's time only now, after the lookups, so a change made meanwhile is not missed
    const foundryMinutes = minutesFromWorldTime(game.time.worldTime);
    if (adopted) {
      if (event) {
        st.eventId = event.id; st.laneId = event.laneId;
        if (st.minutes === null || st.minutes === undefined || st.minutes === foundryMinutes) {
          await this.setFoundryTime(event.start, `the "${MARKER_NAME}" event in LegendKeeper`, { aligning: true });
          st.minutes = event.start;
          return;
        }
        // Foundry moved on while the marker was missing: Foundry wins
      }
      await this.pushMarker(tl, st, foundryMinutes, event);
      st.minutes = foundryMinutes; // only once LegendKeeper has it, so a failed push is retried
      return;
    }
    st.laneId = event.laneId;
    const lkChanged = event.start !== st.minutes;
    const foundryChanged = foundryMinutes !== st.minutes;
    if (lkChanged && !foundryChanged) {
      await this.setFoundryTime(event.start, "LegendKeeper");
      st.minutes = event.start;
    } else if (foundryChanged) {
      if (lkChanged) this.E.log(`calendar: the date changed in both places; keeping Foundry's (${current.formatDate(foundryMinutes, "time")})`);
      await this.pushMarker(tl, st, foundryMinutes, event);
      st.minutes = foundryMinutes;
    }
  }

  async getEvent(tl, id) {
    try { return await this.client.get(this.client.p(`/resources/${tl.resourceId}/docs/${tl.documentId}/events/${id}`)); }
    catch (err) { if (err instanceof LKError && err.status === 404) return null; throw err; }
  }

  /** An event named "Current date" on the timeline itself (not one chained in from a source timeline). */
  async findMarker(tl) {
    const lanes = await this.lanes(tl);
    const own = new Set(lanes.map(l => l.id));
    let cursor;
    do {
      const r = await this.client.get(this.client.p(`/resources/${tl.resourceId}/docs/${tl.documentId}/events`), { query: { limit: 100, cursor } });
      const hit = (r.data ?? []).find(e => e.name === MARKER_NAME && own.has(e.laneId));
      if (hit) return hit;
      cursor = r.hasMore ? r.nextCursor : null;
    } while (cursor);
    return null;
  }

  async lanes(tl) {
    const r = await this.client.get(this.client.p(`/resources/${tl.resourceId}/docs/${tl.documentId}/lanes`), { query: { limit: 100 } });
    return r.data ?? [];
  }

  async laneFor(tl, st) {
    const lanes = await this.lanes(tl);
    if (st.laneId && lanes.some(l => l.id === st.laneId)) return st.laneId;
    if (lanes.length) return lanes[0].id;
    const lane = await this.client.post(this.client.p(`/resources/${tl.resourceId}/docs/${tl.documentId}/lanes`), { name: "Campaign", rank: "a0", size: "sm" });
    return lane.id;
  }

  /** Move the marker to `minutes` (PATCH through the relay, or re-create it without one). */
  async pushMarker(tl, st, minutes, existing) {
    const base = `/resources/${tl.resourceId}/docs/${tl.documentId}/events`;
    if (existing && this.client.canPatch) {
      if (existing.start === minutes) return;
      await this.client.patch(this.client.p(`${base}/${existing.id}`), { start: minutes, detail: 4 });
    } else {
      const laneId = existing?.laneId ?? await this.laneFor(tl, st);
      const created = await this.client.post(this.client.p(base), {
        laneId, type: "event", name: existing?.name ?? MARKER_NAME, start: minutes, detail: 4,
        color: existing?.color ?? MARKER_COLOR, showOnCalendar: true,
      });
      st.eventId = created.id;
      st.laneId = created.laneId;
      if (existing) {
        try { await this.client.del(this.client.p(`${base}/${existing.id}`)); }
        catch (err) { if (!(err instanceof LKError && err.status === 404)) this.E.warn(`calendar: could not delete the old "${existing.name}" event`, err); }
      }
    }
    this.E.log(`calendar: LegendKeeper date set to ${current.formatDate(minutes, "time")}`);
  }

  /**
   * Set Foundry's clock from LegendKeeper. `aligning`: the two clocks are being lined up (a first
   * link), so the jump isn't in-game time going by.
   */
  async setFoundryTime(minutes, from, { aligning = false } = {}) {
    const seconds = minutes * SECONDS_PER_MINUTE;
    // keep the seconds within the minute Foundry already had
    const keep = secondsInMinute(game.time.worldTime);
    await game.time.set(seconds + keep, { [MODULE_ID]: aligning ? { aligning } : true });
    this.E.log(`calendar: Foundry date set from ${from} to ${current.formatDate(minutes, "time")}`);
  }

  warnOnce(key, msg) {
    this._warned ??= new Set();
    if (this._warned.has(key)) return;
    this._warned.add(key);
    this.E.warn(msg);
  }

  // ---------------------------------------------------------------- linking

  /** Timelines in the project: [{ resourceId, documentId, name, calendarId }]. */
  async listTimelines(client = this.client) {
    const out = [];
    for (const r of await client.listAllResources()) {
      for (const d of r.documents ?? []) {
        if (d.type === "time" && !d.deletedAt) out.push({ resourceId: r.id, documentId: d.id, name: r.name === d.name || !d.name ? r.name : `${r.name} / ${d.name}`, calendarId: d.calendarId ?? null });
      }
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }

  /** Create a new LK page (under `parentId`, or at the root) holding a timeline on `calendarId`. Returns { resourceId, documentId }. */
  async createTimeline(client, name, calendarId, parentId) {
    const r = await client.createResource({ name, ...(parentId ? { parentId } : {}), iconGlyph: "calendar-days", documents: [{ type: "time", name: "Timeline", calendarId }] });
    const doc = (r.documents ?? []).find(d => d.type === "time") ?? (r.documents ?? [])[0];
    return { resourceId: r.id, documentId: doc.id };
  }

  /** Link the world to a timeline ("" or null unlinks; Foundry goes back to the system's calendar). */
  async link(timeline, client = this.client) {
    if (!timeline) {
      await cset(CS.timeline, "");
      if (this.E.state.calendar) this.E.state.calendar = {};
      return;
    }
    const { resourceId, documentId } = timeline;
    const r = await client.getResource(resourceId);
    const doc = (r.documents ?? []).find(d => d.id === documentId);
    if (!doc) throw new Error("that LegendKeeper timeline was not found");
    const calendars = (await client.get(client.p("/calendars"))).data ?? [];
    const spec = calendars.find(c => c.id === (doc.calendarId || "gregorian")) ?? calendars.find(c => c.id === "gregorian");
    await cset(CS.spec, spec);
    await cset(CS.timeline, `${resourceId}/${documentId}@${Date.now().toString(36)}`);
    if (this.E.running) this.E.enqueue("calendar sync", () => this.reconcile());
  }

  /**
   * The world's LegendKeeper project changed: keep the calendar link only if its timeline exists in
   * the new project, otherwise unlink (Foundry goes back to the system's calendar).
   */
  async onProjectChange() {
    const tl = this.linked;
    if (!tl) return;
    try { await this.client.getResource(tl.resourceId); return; }
    catch (err) { if (!(err instanceof LKError && (err.status === 404 || err.status === 403))) throw err; }
    if (this.E.state.calendar) this.E.state.calendar = {};
    await this.link(null);
    this.E.log("calendar: unlinked, because the linked timeline is not in the new LegendKeeper project");
  }

  registerHooks() {
    Hooks.on("updateWorldTime", (worldTime, dt, options) => {
      if (!this.E.running || options?.[MODULE_ID] || !this.linked || !current) return;
      this.E.debounce("calendar", 2000, "calendar: push date", () => this.reconcile());
    });
  }
}
