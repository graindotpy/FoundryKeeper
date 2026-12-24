/**
 * "Log timeline event": add an event to a LegendKeeper timeline, dated by the in-game calendar and
 * linked to a page or scene. Entry points: the `/lkevent` chat command, journal and scene context
 * menus and sheet headers, a chat message's context menu, and game.foundrykeeper.logEvent().
 *
 * The in-game date comes from the calendar sync (game.foundrykeeper.calendar) when it is linked,
 * as LK minutes; otherwise Foundry's own calendar date is sent as text for LK to parse.
 *
 * LK calls need the API key, which lives only in a GM's browser. A GM without one (or an assistant
 * GM) has the sync leader make the calls over the module socket.
 */
import { MODULE_ID, S, get, set, flag } from "./settings.js";
import { LK_APP, newLkId } from "./lk-client.js";
import { escapeHtml } from "./convert.js";
import { menuEntry } from "./compat.js";
import { parseChatCommand, resourceUri, buildEventParams, foundryDateText, laneParams, DETAIL } from "./timeline-core.js";

const SOCKET = `module.${MODULE_ID}`;
const NEW_TIMELINE = "__new__";
const NEW_LANE_NAME = "From Foundry";
const CACHE_MS = 120000;

// ------------------------------------------------------------------ the LK side (runs where a key is)

function engine() { return game.foundrykeeper.engine; }
function hasLocalKey() { return game.user.isGM && !!game.settings.get(MODULE_ID, S.apiKey) && !!get(S.projectId); }
let _client;
function client() {
  const e = engine();
  if (e.running && e.client) return e.client;
  // not the sync leader: a private client, re-made if the key/project/relay changed
  const sig = `${game.settings.get(MODULE_ID, S.apiKey)}|${get(S.projectId)}|${get(S.relayUrl)}`;
  if (!_client || _client._fkSig !== sig) { _client = e.makeClient(); _client._fkSig = sig; }
  return _client;
}

let _timelines = null;
const ops = {
  async timelines({ fresh = false } = {}) {
    if (!fresh && _timelines && Date.now() - _timelines.t < CACHE_MS) return _timelines.list;
    // the calendar sync lists timelines too (with their calendar ids)
    const list = await engine().calendar.listTimelines(client());
    _timelines = { t: Date.now(), list };
    return list;
  },

  async lanes({ resourceId, documentId }) {
    const lanes = await client().listLanes(resourceId, documentId);
    return lanes.sort((a, b) => (a.rank < b.rank ? -1 : a.rank > b.rank ? 1 : 0)).map(l => ({ id: l.id, name: l.name || "(unnamed lane)", rank: l.rank }));
  },

  /** A new page holding one timeline, on the linked LK calendar if there is one. */
  async createTimeline({ name }) {
    const id = newLkId();
    const doc = { type: "time", name: "Timeline" };
    const calId = game.foundrykeeper.calendar?.calendarId;
    if (calId) doc.calendarId = calId;
    const params = { id, name: name || "Campaign timeline", iconGlyph: "calendar", documents: [doc] };
    if (get(S.lkRootId)) params.parentId = get(S.lkRootId);
    let r;
    try { r = await client().createResource(params, `fk-${id}`); }
    catch (err) {
      if (!calId) throw err;
      delete doc.calendarId; // a calendar id LK doesn't know: fall back to Gregorian rather than fail
      r = await client().createResource(params, `fk-${id}-nocal`);
    }
    _timelines = null;
    const d = (r.documents ?? []).find(x => x.type === "time") ?? r.documents?.[0];
    const lane = await client().createLane(r.id, d.id, laneParams(NEW_LANE_NAME, []));
    return { resourceId: r.id, documentId: d.id, laneId: lane.id, name: r.name };
  },

  /** Create the event (and the lane, when `laneId` is empty). */
  async log({ resourceId, documentId, laneId, name, date, uri, detail, hidden }) {
    if (!laneId) {
      const lanes = await client().listLanes(resourceId, documentId);
      laneId = lanes.find(l => l.name === NEW_LANE_NAME)?.id
        ?? (await client().createLane(resourceId, documentId, laneParams(NEW_LANE_NAME, lanes.map(l => l.rank)))).id;
    }
    const id = newLkId();
    const params = buildEventParams({ id, laneId, name, date, uri, detail, hidden });
    let ev;
    try { ev = await client().createEvent(resourceId, documentId, params, `fk-ev-${id}`); }
    catch (err) {
      // a link LK won't take (target not indexed yet, hidden from the key) shouldn't lose the event
      if (!(params.uri && err.status === 400 && /uri/i.test(JSON.stringify(err.body ?? {})))) throw err;
      delete params.uri;
      ev = await client().createEvent(resourceId, documentId, params, `fk-ev-${id}-nouri`);
      ev._uriDropped = true;
    }
    // A typed date: LK picks the precision from the text. Apply the one asked for.
    if (params.formattedStart && detail && (ev.detail ?? DETAIL.day) !== detail) {
      const dropped = !!ev._uriDropped;
      if (client().canPatch) {
        // the event exists already: a failed precision fix mustn't make the caller retry and duplicate it
        try { ev = await client().updateEvent(resourceId, documentId, ev.id, { detail }); }
        catch (err) { engine().warn("timeline event logged, but setting its date precision failed", err); }
      } else {
        // no relay for PATCH: re-create it at the start LK parsed, with the precision
        const again = { ...params, start: ev.start, detail, id: newLkId() };
        delete again.formattedStart;
        if (dropped) delete again.uri;
        const replacement = await client().createEvent(resourceId, documentId, again, `fk-ev-${again.id}`);
        await client().deleteEvent(resourceId, documentId, ev.id).catch(() => {});
        ev = replacement;
      }
      if (dropped) ev._uriDropped = true;
    }
    return { id: ev.id, laneId, name: ev.name, formattedStart: ev.formattedStart ?? null, uriDropped: !!ev._uriDropped };
  },

  async remove({ resourceId, documentId, eventId }) {
    try { await client().deleteEvent(resourceId, documentId, eventId); }
    catch (err) { if (err.status !== 404) throw err; } // already gone in LK
    return true;
  },
};

// ------------------------------------------------------------------ routing (local or via the sync leader)

const pending = new Map();

/**
 * Run an LK op here if this browser has the key, else ask the sync leader.
 * Socket messages carry no verified sender, so the request goes in a flag on the requesting user:
 * only that user (or a GM) can update a user document, so the leader can trust `user.isGM`.
 * The reply comes back over the socket.
 */
async function call(op, args = {}) {
  if (hasLocalKey()) return ops[op](args);
  if (!game.user.isGM) throw new Error("only a GM can log timeline events");
  const leader = engine().constructor.leader();
  if (!leader) throw new Error("no GM with a LegendKeeper API key is online");
  const reqId = foundry.utils.randomID();
  const reply = new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(reqId); reject(new Error(`${leader.name}'s browser didn't answer`)); }, 30000);
    pending.set(reqId, { resolve, reject, timer });
  });
  await game.user.setFlag(MODULE_ID, "timelineRequest", JSON.stringify({ reqId, to: leader.id, op, args }));
  return reply;
}

/** On the sync leader: run a request a GM left in their user flags. */
async function onUserUpdate(user, changes) {
  const raw = changes?.flags?.[MODULE_ID]?.timelineRequest;
  if (typeof raw !== "string" || !hasLocalKey()) return;
  let req;
  try { req = JSON.parse(raw); } catch { return; }
  if (req?.to !== game.user.id || user.id === game.user.id) return;
  let reply;
  try {
    if (!user.isGM) throw new Error("only a GM can log timeline events");
    if (!Object.hasOwn(ops, req.op)) throw new Error(`unknown op ${req.op}`);
    reply = { ok: true, value: await ops[req.op](req.args ?? {}) };
  } catch (err) { reply = { ok: false, error: err.message ?? String(err) }; }
  game.socket.emit(SOCKET, { type: "timelineReply", reqId: req.reqId, to: user.id, ...reply });
}

/** Socket handler for replies; main.js passes every module socket message here. */
export function onSocket(msg) {
  if (msg?.type !== "timelineReply" || msg.to !== game.user.id) return;
  const p = pending.get(msg.reqId);
  if (!p) return;
  pending.delete(msg.reqId);
  clearTimeout(p.timer);
  if (msg.ok) p.resolve(msg.value); else p.reject(new Error(msg.error));
}

// ------------------------------------------------------------------ dates and links

/** The current in-game date: LK minutes from the calendar sync, or Foundry's own date as text. */
export function currentDate(worldTime = game.time.worldTime) {
  const cal = game.foundrykeeper.calendar;
  const minutes = cal?.toLegendKeeperMinutes?.(worldTime);
  if (Number.isFinite(minutes)) {
    let label = null;
    try { label = cal.format?.(minutes) ?? null; } catch {}
    return { minutes, label, source: "calendar" };
  }
  const text = foundryDateText(game.time.calendar, worldTime, k => game.i18n.localize(k));
  return { text, label: text, source: "foundry" };
}

/** What an event can link to: synced journal entries and scenes (scenes link to their LK map page). */
function linkTargets() {
  const entries = game.journal.filter(j => flag(j, "resourceId")).map(j => ({ key: `JournalEntry.${j.id}`, rid: flag(j, "resourceId"), label: j.name }));
  const scenes = game.scenes.filter(s => flag(s, "resourceId")).map(s => ({ key: `Scene.${s.id}`, rid: flag(s, "resourceId"), label: `Scene: ${s.name}` }));
  const by = (a, b) => a.label.localeCompare(b.label);
  return [...entries.sort(by), ...scenes.sort(by)];
}

/** The default link: the scene being viewed, if it is on LK. */
function defaultLinkKey() {
  const sc = canvas?.scene ?? game.scenes.viewed;
  return sc && flag(sc, "resourceId") ? `Scene.${sc.id}` : "";
}

function timelineAppUrl(resourceId, documentId) { return `${LK_APP}/${get(S.projectId)}/${resourceId}/${documentId}`; }

// ------------------------------------------------------------------ public API

/**
 * Log an event.
 * @param {object} o
 * @param {string} o.name
 * @param {string|Document} [o.link]      a synced JournalEntry/Scene, its uuid, or "Scene.<id>" style key
 * @param {string} [o.date]               a date for LK to parse instead of the in-game date
 * @param {"year"|"month"|"day"|"time"} [o.precision]
 * @param {boolean} [o.hidden]            hide the event from LK non-admins
 * @param {{resourceId, documentId, laneId?}} [o.timeline]  defaults to the last one used, then the calendar's
 */
export async function logEvent({ name, link, date, precision, hidden = false, timeline } = {}) {
  if (!game.user.isGM) throw new Error("only a GM can log timeline events");
  const target = timeline?.resourceId ? timeline : await defaultTimeline();
  if (!target) throw new Error("no LegendKeeper timeline yet: use the Log timeline event dialog to pick or create one");
  const linkDoc = typeof link === "string" ? (link.includes(".") ? fromUuidSync(link) : null) : link;
  const rid = linkDoc ? flag(linkDoc, "resourceId") : null;
  const d = date ? { text: date } : currentDate();
  const detail = precision ? DETAIL[precision] : (d.minutes != null ? DETAIL.day : undefined);
  const res = await call("log", {
    resourceId: target.resourceId, documentId: target.documentId, laneId: target.laneId ?? "",
    name, date: d.minutes != null ? { minutes: d.minutes } : { text: d.text }, uri: resourceUri(rid), detail, hidden,
  });
  await set(S.timeline, { resourceId: target.resourceId, documentId: target.documentId, laneId: res.laneId, name: target.name });
  await postCard({ ...res, resourceId: target.resourceId, documentId: target.documentId, timelineName: target.name, linkName: linkDoc?.name });
  return res;
}

/** Last timeline used, else the one the calendar sync linked, else the only timeline in the project. */
async function defaultTimeline() {
  const last = get(S.timeline);
  if (last?.resourceId && last?.documentId) return last;
  const cal = game.foundrykeeper.calendar?.timeline;
  if (cal?.resourceId && cal?.documentId) return { ...cal, name: cal.name ?? "Calendar timeline" };
  const list = await call("timelines");
  return list.length === 1 ? list[0] : null;
}

/** A GM-only chat card confirming the event, with an Undo button. */
async function postCard({ id, name, formattedStart, resourceId, documentId, timelineName, linkName, uriDropped }) {
  const url = timelineAppUrl(resourceId, documentId);
  const content = `<div class="fk-timeline-card">
    <p><i class="fa-solid fa-timeline"></i> <strong>${escapeHtml(name)}</strong>${formattedStart ? ` · ${escapeHtml(formattedStart)}` : ""}</p>
    <p class="fk-tl-meta">Logged to <a href="${escapeHtml(url)}" target="_blank" rel="noopener">${escapeHtml(timelineName || "LegendKeeper timeline")}</a>${linkName ? `, linked to ${escapeHtml(linkName)}` : ""}${uriDropped ? " (LegendKeeper wouldn't take the link yet, so it has none)" : ""}.</p>
    <button type="button" class="fk-tl-undo"><i class="fa-solid fa-rotate-left"></i> Remove from timeline</button>
  </div>`;
  return ChatMessage.create({
    content,
    speaker: { alias: "LegendKeeper" },
    whisper: game.users.filter(u => u.isGM).map(u => u.id),
    flags: { [MODULE_ID]: { timelineEvent: { resourceId, documentId, eventId: id } } },
  });
}

// ------------------------------------------------------------------ dialog

const { ApplicationV2 } = foundry.applications.api;

export class LogEventDialog extends ApplicationV2 {
  static DEFAULT_OPTIONS = {
    id: "foundrykeeper-log-event",
    tag: "form",
    classes: ["foundrykeeper-log-event"],
    window: { title: "Log timeline event", icon: "fa-solid fa-timeline" },
    position: { width: 480, height: "auto" },
    form: { handler: LogEventDialog.#onSubmit, closeOnSubmit: false },
  };

  /** @param {{name?: string, link?: Document}} [prefill] */
  constructor(prefill = {}, options) {
    super(options);
    this.prefill = prefill;
    this.timelines = null;
    this.lanes = null;
    this.error = "";
    this.busy = false;
    const last = get(S.timeline) ?? {};
    const cal = game.foundrykeeper.calendar?.timeline;
    this.sel = { resourceId: last.resourceId ?? cal?.resourceId ?? "", documentId: last.documentId ?? cal?.documentId ?? "", laneId: last.laneId ?? "" };
  }

  async _prepareContext() {
    if (this.timelines === null) {
      try {
        this.timelines = await call("timelines");
        if (!this.timelines.some(t => t.resourceId === this.sel.resourceId && t.documentId === this.sel.documentId)) {
          const first = this.timelines[0];
          this.sel = first ? { resourceId: first.resourceId, documentId: first.documentId, laneId: "" } : { resourceId: NEW_TIMELINE, documentId: "", laneId: "" };
        }
      } catch (err) { this.timelines = []; this.error = `Couldn't list timelines: ${err.message}`; }
    }
    if (this.lanes === null && this.sel.resourceId && this.sel.resourceId !== NEW_TIMELINE) {
      try { this.lanes = await call("lanes", this.sel); }
      catch (err) { this.lanes = []; this.error = `Couldn't list lanes: ${err.message}`; }
    }
    return { date: currentDate() };
  }

  async _renderHTML({ date }) {
    const opt = (v, label, sel) => `<option value="${escapeHtml(v)}"${v === sel ? " selected" : ""}>${escapeHtml(label)}</option>`;
    const tlKey = this.sel.resourceId === NEW_TIMELINE ? NEW_TIMELINE : `${this.sel.resourceId}/${this.sel.documentId}`;
    const lanes = this.lanes ?? [];
    const laneSel = lanes.some(l => l.id === this.sel.laneId) ? this.sel.laneId : (lanes.find(l => l.name === NEW_LANE_NAME)?.id ?? "");
    const linkKey = this.prefill.link ? `${this.prefill.link.documentName}.${this.prefill.link.id}` : defaultLinkKey();
    const targets = linkTargets();
    const dateNote = date.source === "calendar"
      ? `In-game date from the linked LegendKeeper calendar${date.label ? `: <strong>${escapeHtml(date.label)}</strong>` : ""}.`
      : date.text ? `In-game date from Foundry's calendar: <strong>${escapeHtml(date.text)}</strong>. LegendKeeper reads it with the timeline's calendar; link the calendar for exact dates.`
        : "No in-game date is available: type one.";
    const html = `
      <div class="form-group"><label>Event</label>
        <div class="form-fields"><input type="text" name="name" value="${escapeHtml(this.prefill.name ?? "")}" placeholder="The party burned down the mill" required autofocus></div></div>
      <div class="form-group"><label>Date</label>
        <div class="form-fields"><input type="text" name="date" value="" placeholder="${escapeHtml(date.label ?? date.text ?? "")}">
        <select name="precision">${opt("day", "Day", "day")}${opt("time", "Day and time", "day")}${opt("month", "Month", "day")}${opt("year", "Year", "day")}</select></div>
        <p class="hint">${dateNote} Leave the box empty to use it, or type another date.</p></div>
      <div class="form-group"><label>Linked to</label>
        <div class="form-fields"><select name="link">${opt("", "Nothing", linkKey)}${targets.map(t => opt(t.key, t.label, linkKey)).join("")}</select></div>
        <p class="hint">Journal entries and scenes that are on LegendKeeper.</p></div>
      <div class="form-group"><label>Timeline</label>
        <div class="form-fields"><select name="timeline">${(this.timelines ?? []).map(t => opt(`${t.resourceId}/${t.documentId}`, t.name, tlKey)).join("")}${opt(NEW_TIMELINE, "＋ New timeline page…", tlKey)}</select></div></div>
      ${tlKey === NEW_TIMELINE ? `<div class="form-group"><label>New page name</label>
        <div class="form-fields"><input type="text" name="newTimeline" value="Campaign timeline"></div></div>` : `<div class="form-group"><label>Lane</label>
        <div class="form-fields"><select name="lane">${lanes.map(l => opt(l.id, l.name, laneSel)).join("")}${lanes.some(l => l.name === NEW_LANE_NAME) ? "" : opt("", `＋ New lane "${NEW_LANE_NAME}"`, laneSel)}</select></div></div>`}
      <div class="form-group"><label>Hidden</label>
        <div class="form-fields"><input type="checkbox" name="hidden"></div>
        <p class="hint">Hide the event from LegendKeeper members who aren't admins.</p></div>
      ${calendarMismatch(date, this.timelines, this.sel) ? `<p class="hint fk-warn">This timeline uses a different calendar from the one linked to Foundry, so the date will show in that calendar.</p>` : ""}
      ${this.error ? `<p class="fk-error">${escapeHtml(this.error)}</p>` : ""}
      <footer class="form-footer"><button type="submit"${this.busy ? " disabled" : ""}><i class="fa-solid fa-timeline"></i> Log event</button></footer>`;
    const div = document.createElement("div");
    div.innerHTML = html;
    return div;
  }

  _replaceHTML(result, content) {
    const keep = {};
    for (const el of content.querySelectorAll("input[name]:not([name=newTimeline]), select[name=precision], select[name=link]")) keep[el.name] = el.type === "checkbox" ? el.checked : el.value;
    content.replaceChildren(...result.children);
    for (const [k, v] of Object.entries(keep)) {
      const el = content.querySelector(`[name="${k}"]`);
      if (el) el.type === "checkbox" ? (el.checked = v) : (el.value = v);
    }
  }

  _onRender(ctx, options) {
    super._onRender?.(ctx, options);
    this.element.querySelector("[name=timeline]")?.addEventListener("change", ev => {
      const v = ev.target.value;
      if (v === NEW_TIMELINE) this.sel = { resourceId: NEW_TIMELINE, documentId: "", laneId: "" };
      else { const [resourceId, documentId] = v.split("/"); this.sel = { resourceId, documentId, laneId: "" }; }
      this.lanes = null;
      this.render();
    });
  }

  static async #onSubmit(event, form, formData) {
    const d = formData.object;
    if (!String(d.name ?? "").trim()) return;
    this.busy = true; this.error = ""; this.render();
    try {
      let timeline;
      if (d.timeline === NEW_TIMELINE) {
        timeline = await call("createTimeline", { name: String(d.newTimeline ?? "").trim() });
        ui.notifications.info(`FoundryKeeper: created the LegendKeeper timeline "${timeline.name}".`);
      } else {
        const [resourceId, documentId] = String(d.timeline).split("/");
        timeline = { resourceId, documentId, laneId: d.lane || "", name: this.timelines.find(t => t.resourceId === resourceId && t.documentId === documentId)?.name };
      }
      const link = d.link ? fromUuidSync(d.link) : null;
      await logEvent({ name: d.name, link, date: String(d.date ?? "").trim() || undefined, precision: d.precision, hidden: !!d.hidden, timeline });
      this.close();
    } catch (err) {
      this.error = `Couldn't log the event: ${err.message ?? err}`;
      this.busy = false;
      this.render();
    }
  }
}

function calendarMismatch(date, timelines, sel) {
  if (date.source !== "calendar") return false;
  const t = (timelines ?? []).find(x => x.resourceId === sel.resourceId && x.documentId === sel.documentId);
  const linked = game.foundrykeeper.calendar?.calendarId;
  return !!(t && linked && (t.calendarId || "gregorian") !== linked);
}

// ------------------------------------------------------------------ hooks

/** Quick log from chat: `/lkevent text` logs now; `/lkevent` alone opens the dialog. */
async function quickLog(name) {
  if (!name) return new LogEventDialog().render(true);
  try {
    const sc = canvas?.scene ?? game.scenes.viewed;
    await logEvent({ name, link: sc && flag(sc, "resourceId") ? sc : null });
  } catch (err) {
    ui.notifications.warn(`FoundryKeeper: ${err.message}`);
    new LogEventDialog({ name }).render(true);
  }
}

export function registerTimelineControls() {
  Hooks.on("updateUser", onUserUpdate);
  Hooks.on("chatMessage", (log, text) => {
    const cmd = parseChatCommand(text);
    if (!cmd) return;
    if (!game.user.isGM) { ui.notifications.warn("FoundryKeeper: only a GM can log timeline events."); return false; }
    quickLog(cmd.name);
    return false;
  });

  const open = (doc, name) => new LogEventDialog({ link: doc && flag(doc, "resourceId") ? doc : null, name }).render(true);
  const headerControl = (app, controls) => {
    if (!game.user.isGM || !get(S.projectId)) return;
    controls.push({ icon: "fa-solid fa-timeline", label: "Log timeline event", action: "fkLogEvent", onClick: () => open(app.document) });
  };
  Hooks.on("getHeaderControlsJournalEntrySheet", headerControl);

  const entryOf = coll => li => coll.get((li.closest?.("[data-entry-id]") ?? li).dataset.entryId);
  const menu = getDoc => menuEntry({
    label: "Log timeline event",
    icon: "fa-solid fa-timeline",
    visible: li => game.user.isGM && !!get(S.projectId) && !!getDoc(li),
    run: li => open(getDoc(li)),
  });
  Hooks.on("getJournalEntryContextOptions", (app, options) => { options.push(menu(entryOf(game.journal))); });
  Hooks.on("getSceneContextOptions", (app, options) => { options.push(menu(entryOf(game.scenes))); });
  Hooks.on("getChatMessageContextOptions", (app, options) => {
    const msgOf = li => game.messages.get((li.closest?.("[data-message-id]") ?? li).dataset.messageId);
    options.push(menuEntry({
      label: "Log as timeline event",
      icon: "fa-solid fa-timeline",
      visible: li => game.user.isGM && !!get(S.projectId) && !msgOf(li)?.getFlag(MODULE_ID, "timelineEvent"),
      run: li => {
        const m = msgOf(li);
        const text = (m?.flavor ? `${m.flavor}: ` : "") + (new DOMParser().parseFromString(m?.content ?? "", "text/html").body.textContent ?? "");
        open(null, text.replace(/\s+/g, " ").trim().slice(0, 200));
      },
    }));
  });

  // Undo on the confirmation card
  Hooks.on("renderChatMessageHTML", (message, html) => {
    const info = message.getFlag(MODULE_ID, "timelineEvent");
    const btn = html.querySelector?.(".fk-tl-undo");
    if (!info || !btn) return;
    if (!game.user.isGM || info.removed) { btn.remove(); return; }
    btn.addEventListener("click", async ev => {
      ev.preventDefault();
      btn.disabled = true;
      try {
        await call("remove", info);
        await message.update({
          content: message.content.replace(/<button[^>]*fk-tl-undo[\s\S]*?<\/button>/, "<p><em>Removed from the timeline.</em></p>"),
          [`flags.${MODULE_ID}.timelineEvent.removed`]: true,
        });
      } catch (err) {
        btn.disabled = false;
        ui.notifications.error(`FoundryKeeper: couldn't remove the event: ${err.message}`);
      }
    });
  });
}
