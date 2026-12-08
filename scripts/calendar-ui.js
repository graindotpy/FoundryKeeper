/**
 * "LegendKeeper calendar" window: link the world to an LK timeline (whose calendar becomes the
 * world calendar), create one, show and set the in-game date.
 */
import { MODULE_ID, S, get } from "./settings.js";
import { CS, parseTimeline, lkCalendar, calendarApi, MARKER_NAME } from "./calendar-sync.js";
import { escapeHtml } from "./convert.js";

const { ApplicationV2 } = foundry.applications.api;
const NEW = "__new__";

export class CalendarConfig extends ApplicationV2 {
  static DEFAULT_OPTIONS = {
    id: "foundrykeeper-calendar",
    tag: "form",
    classes: ["foundrykeeper-config"],
    window: { title: "LegendKeeper calendar", icon: "fa-solid fa-calendar-days", resizable: true },
    position: { width: 520, height: "auto" },
    form: { handler: CalendarConfig.#onLink, closeOnSubmit: false },
    actions: { unlink: CalendarConfig.#onUnlink, setDate: CalendarConfig.#onSetDate },
  };

  constructor(options) {
    super(options);
    this.timelines = null;
    this.calendars = null;
    this.message = "";
    this._hook = Hooks.on("updateWorldTime", () => this.rendered && this.render());
  }

  async close(options) { Hooks.off("updateWorldTime", this._hook); return super.close(options); }

  get engine() { return game.foundrykeeper.engine; }
  get client() { return this.engine.client ?? this.engine.makeClient(); }

  async _prepareContext() {
    if (this.timelines === null && this.engine.isConfigured()) {
      try {
        this.timelines = await this.engine.calendar.listTimelines(this.client);
        this.calendars = (await this.client.get(this.client.p("/calendars"))).data ?? [];
      } catch (err) { this.timelines = []; this.calendars = []; this.message = `Could not reach LegendKeeper: ${err.message}`; }
    }
    return { linked: parseTimeline(game.settings.get(MODULE_ID, CS.timeline)), cal: lkCalendar() };
  }

  async _renderHTML({ linked, cal }) {
    const opt = (v, label, sel) => `<option value="${escapeHtml(v)}"${v === sel ? " selected" : ""}>${escapeHtml(label)}</option>`;
    const linkedKey = linked ? `${linked.resourceId}/${linked.documentId}` : "";
    const timelines = this.timelines ?? [];
    const linkedName = timelines.find(t => `${t.resourceId}/${t.documentId}` === linkedKey)?.name ?? linkedKey;
    let status;
    if (!this.engine.isConfigured()) status = `<p class="fk-error">Connect a LegendKeeper project first (LegendKeeper button in the Journal sidebar).</p>`;
    else if (!linked || !cal) status = `<p>Not linked: Foundry uses the game system's calendar.</p>`;
    else {
      status = `<p>Linked to <strong>${escapeHtml(linkedName)}</strong>, calendar <strong>${escapeHtml(cal.name)}</strong>.</p>
        <p>In-game date: <strong>${escapeHtml(calendarApi.format(calendarApi.now(), "time") ?? "")}</strong></p>
        <p class="hint">The "${MARKER_NAME}" event on that timeline follows Foundry's world time. Drag it in LegendKeeper to change the date here.${get(S.enabled) ? "" : " Sync is off, so LegendKeeper isn't updated until you enable it."}</p>`;
    }
    const calendars = this.calendars ?? [];
    let dateForm = "";
    if (cal) {
      const d = cal.fromMinutes(calendarApi.now());
      dateForm = `
      <section class="fk-section">
        <h3>Set the date</h3>
        <div class="form-group"><label>Date</label><div class="form-fields">
          <input type="number" name="day" value="${d.day}" min="1" style="width:4rem" title="Day">
          <select name="month">${cal.months.map(m => opt(String(m.index), m.name + (m.interval > 1 ? ` (every ${m.interval} years)` : ""), String(d.monthIndex))).join("")}</select>
          <input type="number" name="year" value="${d.year}" style="width:6rem" title="Year">
        </div></div>
        <div class="form-group"><label>Time</label><div class="form-fields">
          <input type="number" name="hour" value="${d.hour}" min="0" max="${cal.hoursInDay - 1}" style="width:4rem"> :
          <input type="number" name="minute" value="${d.minute}" min="0" max="${cal.minutesInHour - 1}" style="width:4rem">
          <button type="button" data-action="setDate"><i class="fa-solid fa-calendar-check"></i> Set date</button>
        </div></div>
      </section>`;
    }
    const html = `
      <section class="fk-section">
        <h3>LegendKeeper calendar</h3>
        <p class="hint">Pick a LegendKeeper timeline. Its calendar becomes this world's calendar, and the in-game date stays the same in both.</p>
        ${status}
        ${this.message ? `<p class="fk-message">${escapeHtml(this.message)}</p>` : ""}
      </section>
      ${dateForm}
      <section class="fk-section">
        <div class="form-group"><label>Timeline</label><div class="form-fields">
          <select name="timeline">${opt("", "— choose —", linkedKey)}${timelines.map(t => opt(`${t.resourceId}/${t.documentId}`, t.name, linkedKey)).join("")}${opt(NEW, "New timeline…", "")}</select>
        </div></div>
        <div class="form-group fk-new-timeline"><label>New timeline</label><div class="form-fields">
          <input type="text" name="newName" placeholder="Campaign timeline">
          <select name="newCalendar">${calendars.map(c => opt(c.id, c.name, "gregorian")).join("")}</select>
        </div><p class="hint">Only used with "New timeline…": creates a LegendKeeper page with a timeline on that calendar.</p></div>
      </section>
      <footer class="form-footer">
        <button type="submit"${this.engine.isConfigured() ? "" : " disabled"}><i class="fa-solid fa-link"></i> Link</button>
        ${linked ? `<button type="button" data-action="unlink"><i class="fa-solid fa-link-slash"></i> Unlink</button>` : ""}
      </footer>`;
    const div = document.createElement("div");
    div.innerHTML = html;
    return div;
  }

  _replaceHTML(result, content) { content.replaceChildren(result); }

  static async #onLink(event, form, formData) {
    const data = formData.object;
    try {
      let timeline = parseTimeline(data.timeline);
      if (data.timeline === NEW) {
        timeline = await this.engine.calendar.createTimeline(this.client, (data.newName || "Campaign timeline").trim(), data.newCalendar || "gregorian");
        this.timelines = null;
      }
      if (!timeline) { this.message = "Choose a timeline."; return this.render(); }
      await this.engine.calendar.link(timeline, this.client);
      this.message = "Linked.";
    } catch (err) { this.message = `Failed: ${err.message}`; }
    this.render();
  }

  static async #onUnlink() {
    await this.engine.calendar.link(null);
    this.message = "Unlinked: Foundry uses the game system's calendar again. The LegendKeeper timeline is unchanged.";
    this.render();
  }

  static async #onSetDate() {
    const f = new foundry.applications.ux.FormDataExtended(this.element).object;
    const cal = lkCalendar();
    const year = Number(f.year), monthIndex = Number(f.month);
    const month = cal?.monthsOfYear(year).find(m => m.index === monthIndex);
    if (!month) { this.message = `${cal?.months[monthIndex]?.name ?? "That month"} doesn't occur in ${year}.`; return this.render(); }
    await calendarApi.setDate({ year, monthIndex, day: Number(f.day), hour: Number(f.hour), minute: Number(f.minute) });
    this.message = "Date set.";
    this.render();
  }
}

export function openCalendarConfig() { return new CalendarConfig().render(true); }

export function registerCalendarMenu() {
  game.settings.registerMenu(MODULE_ID, "calendar", {
    name: "LegendKeeper calendar",
    label: "Link calendar",
    hint: "Use a LegendKeeper timeline's calendar as this world's calendar and keep the in-game date in step.",
    icon: "fa-solid fa-calendar-days",
    type: CalendarConfig,
    restricted: true,
  });
}
