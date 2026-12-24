/**
 * Sync status panel: last sync, the task queue, failed tasks (with retry), and conflict copies
 * (with a side-by-side view and "keep this one" buttons).
 *
 * Conflicts live in the world (copy pages flagged `conflict` by JournalSync.resolveConflict), so
 * any GM sees them. The queue and errors live in the sync leader's browser: other GMs ask the
 * leader for them over the module socket while the panel is open.
 */
import { MODULE_ID, flag } from "./settings.js";
import { dropFlags } from "./compat.js";
import { escapeHtml } from "./convert.js";

const { ApplicationV2, DialogV2 } = foundry.applications.api;
const SOCKET = `module.${MODULE_ID}`;
const COPY_NAME = /^(.*) \((Foundry|LegendKeeper) copy (.+)\)$/;

const engine = () => game.foundrykeeper.engine;
/**
 * Whether the queue and errors to show are this browser's own: it is the elected sync leader
 * (running or not, e.g. paused after a key error), or no leader is online.
 */
const isLocal = () => { const l = engine().constructor.leader(); return !l || l.id === game.user.id; };

/**
 * Conflict copies in the world: `{ entry, copy, target, source, at }`, newest first. `source` is
 * the side the copy's text came from ("foundry" or "lk"); `target` is the synced page it lost to
 * (null if that page has since been deleted). Copies made before the panel existed carry no
 * `conflict` flag and are found by their name.
 */
export function findConflicts() {
  const out = [];
  for (const entry of game.journal) {
    for (const copy of entry.pages) {
      if (copy.type !== "text" || flag(copy, "conflictKept")) continue;
      const c = flag(copy, "conflict");
      if (c) {
        out.push({ entry, copy, target: entry.pages.get(c.pageId) ?? null, source: c.source, at: c.at ?? null });
        continue;
      }
      const m = flag(copy, "exclude") && copy.name.match(COPY_NAME);
      if (!m) continue;
      const target = entry.pages.find(p => p.id !== copy.id && p.name === m[1] && flag(p, "documentId")) ?? null;
      out.push({ entry, copy, target, source: m[2] === "Foundry" ? "foundry" : "lk", at: null, legacy: true });
    }
  }
  return out.sort((a, b) => (b.at ?? 0) - (a.at ?? 0));
}

const sideName = s => (s === "foundry" ? "Foundry" : "LegendKeeper");
const ago = t => {
  if (!t) return "never";
  const s = Math.round((Date.now() - t) / 1000);
  return s < 60 ? `${s}s ago` : s < 3600 ? `${Math.round(s / 60)} min ago` : new Date(t).toLocaleString();
};

/**
 * Mark top-level blocks of `a` whose text doesn't appear among `b`'s top-level blocks, so the
 * side-by-side view shows what differs at a glance.
 */
function markDifferences(a, b) {
  const key = el => el.textContent.replace(/\s+/g, " ").trim();
  const other = new Set([...b.children].map(key));
  for (const el of a.children) if (key(el) && !other.has(key(el))) el.classList.add("fk-diff");
}

export class FoundryKeeperStatus extends ApplicationV2 {
  static DEFAULT_OPTIONS = {
    id: "foundrykeeper-status",
    classes: ["foundrykeeper-status"],
    window: { title: "LegendKeeper sync status", icon: "fa-solid fa-list-check", resizable: true },
    position: { width: 760, height: 620 },
    actions: {
      syncNow: () => game.foundrykeeper.syncNow(),
      openSettings: () => new game.foundrykeeper.FoundryKeeperConfig().render(true),
      toggleConflict: FoundryKeeperStatus.#onToggle,
      keepCopy: FoundryKeeperStatus.#onKeepCopy,
      keepCurrent: FoundryKeeperStatus.#onKeepCurrent,
      keepBoth: FoundryKeeperStatus.#onKeepBoth,
      openEntry: FoundryKeeperStatus.#onOpenEntry,
      retry: FoundryKeeperStatus.#onErrorAction,
      dismiss: FoundryKeeperStatus.#onErrorAction,
      clearErrors: FoundryKeeperStatus.#onErrorAction,
    },
  };

  static #instance;
  /** Open the panel, or bring it to the front. */
  static show() {
    if (!FoundryKeeperStatus.#instance?.rendered) FoundryKeeperStatus.#instance = new FoundryKeeperStatus();
    return FoundryKeeperStatus.#instance.render({ force: true });
  }
  static refreshOpen() { if (FoundryKeeperStatus.#instance?.rendered) FoundryKeeperStatus.#instance.renderSoon(); }
  static receiveRemote(status) {
    const app = FoundryKeeperStatus.#instance;
    if (!app?.rendered) return;
    app.remote = { ...status, at: Date.now() };
    app.renderSoon();
  }

  constructor(options) {
    super(options);
    /** Copy page uuid whose side-by-side view is open. */
    this.expanded = null;
    /** Status received from the sync leader when it is another GM's browser. */
    this.remote = null;
    this._off = engine().onStatus(() => this.renderSoon());
  }

  renderSoon() {
    if (this._renderTimer) return;
    this._renderTimer = setTimeout(() => { this._renderTimer = null; if (this.rendered) this.render(); }, 300);
  }

  _onRender(context, options) {
    super._onRender?.(context, options);
    // a GM whose browser isn't the leader polls the leader while the panel is open
    if (!this._poll) {
      const ask = () => {
        const leader = engine().constructor.leader();
        if (!isLocal()) game.socket.emit(SOCKET, { type: "statusRequest", userId: game.user.id }, { recipients: [leader.id] });
      };
      ask();
      this._poll = setInterval(ask, 3000);
    }
  }

  async close(options) {
    this._off?.();
    clearInterval(this._poll);
    clearTimeout(this._renderTimer);
    this._poll = null;
    return super.close(options);
  }

  /** The leader's status: this browser's own when it runs the sync, else the last one received. */
  syncStatus() {
    const local = engine().status();
    if (isLocal()) return { ...local, remote: false };
    const r = this.remote && Date.now() - this.remote.at < 15000 ? this.remote : null;
    return { ...local, ...(r ?? { queue: [], waiting: [], errors: [], log: [], lastSync: null, lastError: null, pending: 0, stats: null }), isLeader: false, leader: local.leader, remote: true, stale: !r };
  }

  async _prepareContext() {
    const conflicts = findConflicts();
    const open = conflicts.find(c => c.copy.uuid === this.expanded);
    let compare = null;
    if (open) {
      const TE = foundry.applications.ux.TextEditor.implementation;
      const enrich = p => TE.enrichHTML(p?.text?.content ?? "", { secrets: true, relativeTo: p });
      compare = { copy: await enrich(open.copy), target: open.target ? await enrich(open.target) : null };
    }
    return { status: this.syncStatus(), conflicts, compare };
  }

  async _renderHTML(ctx) {
    const s = ctx.status;
    const leaderNote = !s.configured && !s.leader ? "FoundryKeeper isn't connected to a LegendKeeper project yet."
      : !s.leader ? "No GM with a LegendKeeper API key is online, so nothing is syncing."
      : s.isLeader ? "This browser runs the sync."
      : !s.remote ? "This browser should run the sync, but it is paused (see errors, or check the settings)."
      : `${escapeHtml(s.leader)}'s browser runs the sync${s.stale ? " (waiting for its status…)" : ""}.`;
    const stats = s.stats ? ` · ${s.stats.requests} LegendKeeper requests this session (${s.stats.writes} writes${s.stats.retries ? `, ${s.stats.retries} retries` : ""})` : "";

    const conflictRows = ctx.conflicts.map(c => {
      const open = c.copy.uuid === this.expanded;
      const when = c.at ? new Date(c.at).toLocaleString() : (c.copy.name.match(COPY_NAME)?.[3] ?? "");
      const winner = c.source === "foundry" ? "lk" : "foundry";
      let body = "";
      if (open) {
        const curLabel = `Synced page now <span class="fk-side">(${sideName(winner)} won)</span>`;
        const copyLabel = `Kept ${sideName(c.source)} version <span class="fk-side">${escapeHtml(when)}</span>`;
        const keepCopy = c.target
          ? `<button type="button" data-action="keepCopy" data-uuid="${c.copy.uuid}"><i class="fa-solid fa-check"></i> Keep this one</button>`
          : `<p class="hint">The synced page was deleted, so this version can't replace it.</p>`;
        body = `<div class="fk-compare">
          <div class="fk-col"><h4>${curLabel}</h4>
            <div class="fk-text" data-side="target">${c.target ? ctx.compare?.target ?? "" : "<p><em>Deleted.</em></p>"}</div>
            ${c.target ? `<button type="button" data-action="keepCurrent" data-uuid="${c.copy.uuid}"><i class="fa-solid fa-check"></i> Keep this one</button>` : ""}</div>
          <div class="fk-col"><h4>${copyLabel}</h4>
            <div class="fk-text" data-side="copy">${ctx.compare?.copy ?? ""}</div>
            ${keepCopy}</div>
        </div>
        <p class="fk-compare-foot hint">Highlighted paragraphs differ between the two.
          <a data-action="keepBoth" data-uuid="${c.copy.uuid}">Keep both</a> leaves the copy as a separate page that doesn't sync.</p>`;
      }
      return `<li class="fk-conflict${open ? " open" : ""}">
        <div class="fk-row">
          <a class="fk-toggle" data-action="toggleConflict" data-uuid="${c.copy.uuid}"><i class="fa-solid fa-caret-${open ? "down" : "right"}"></i>
            <strong>${escapeHtml(c.entry.name)}</strong>${c.target ? ` / ${escapeHtml(c.target.name)}` : ""}</a>
          <span class="fk-meta">changed in both places ${c.at ? ago(c.at) : escapeHtml(when)}; ${sideName(winner)} won</span>
          <a class="fk-icon" data-action="openEntry" data-uuid="${c.copy.uuid}" data-tooltip="Open the journal entry"><i class="fa-solid fa-book-open"></i></a>
        </div>${body}</li>`;
    }).join("");

    const queue = [
      ...s.queue.map(q => `<li class="${q.running ? "fk-running" : ""}"><i class="fa-solid ${q.running ? "fa-arrows-rotate fa-spin" : "fa-clock"}"></i> ${escapeHtml(q.label)} <span class="fk-meta">${q.running ? "running" : `queued ${ago(q.t)}`}</span></li>`),
      ...s.waiting.map(w => `<li><i class="fa-solid fa-keyboard"></i> ${escapeHtml(w)} <span class="fk-meta">waiting for edits to settle</span></li>`),
    ].join("");

    const errors = s.errors.slice().reverse().map(e => `<li>
        <div class="fk-row"><span><i class="fa-solid fa-triangle-exclamation"></i> <strong>${escapeHtml(e.label)}</strong>${e.count > 1 ? ` <span class="fk-meta">×${e.count}</span>` : ""}</span>
          <span class="fk-meta">${ago(e.t)}</span>
          <span class="fk-buttons">${!s.remote || !s.stale ? `<button type="button" data-action="retry" data-id="${e.id}"><i class="fa-solid fa-rotate-right"></i> Retry</button>` : ""}
          <button type="button" data-action="dismiss" data-id="${e.id}"><i class="fa-solid fa-xmark"></i> Dismiss</button></span></div>
        <div class="fk-errmsg">${escapeHtml(e.msg)}</div></li>`).join("");

    const log = s.log.slice().reverse().slice(0, 30).map(l => `<li><time>${new Date(l.t).toLocaleTimeString()}</time> ${escapeHtml(l.msg)}</li>`).join("");

    const html = `
      <section class="fk-summary">
        <p>${leaderNote} Last sync: ${ago(s.lastSync)}${stats}.</p>
        <div class="fk-buttons">
          <button type="button" data-action="syncNow"${s.leader ? "" : " disabled"}><i class="fa-solid fa-arrows-rotate"></i> Sync now</button>
          <button type="button" data-action="openSettings"><i class="fa-solid fa-gear"></i> Settings</button>
        </div>
      </section>
      <section>
        <h3>Conflicts <span class="fk-count">${ctx.conflicts.length}</span></h3>
        ${ctx.conflicts.length ? `<p class="hint">These pages changed in Foundry and LegendKeeper at once. The winning version is synced; the other is kept as a hidden copy. Open one to compare them and pick which to keep.</p><ul class="fk-list">${conflictRows}</ul>` : `<p class="fk-empty">No conflicts.</p>`}
      </section>
      <section>
        <h3>Errors <span class="fk-count">${s.errors.length}</span>
          ${s.errors.length ? `<button type="button" class="fk-small" data-action="clearErrors"><i class="fa-solid fa-broom"></i> Clear all</button>` : ""}</h3>
        ${errors ? `<ul class="fk-list">${errors}</ul>` : `<p class="fk-empty">No errors.</p>`}
      </section>
      <section>
        <h3>Queued changes <span class="fk-count">${s.queue.length + s.waiting.length}</span></h3>
        ${queue ? `<ul class="fk-list fk-queue">${queue}</ul>` : `<p class="fk-empty">Nothing waiting.</p>`}
      </section>
      <section>
        <h3>Recent activity</h3>
        <ol class="fk-log">${log || "<li>No activity yet.</li>"}</ol>
      </section>`;
    const div = document.createElement("div");
    div.innerHTML = html;
    const target = div.querySelector('.fk-text[data-side="target"]'), copy = div.querySelector('.fk-text[data-side="copy"]');
    if (target && copy) { markDifferences(target, copy); markDifferences(copy, target); }
    return div;
  }

  _replaceHTML(result, content) {
    // keep the scroll position across live re-renders
    const top = content.scrollTop;
    content.replaceChildren(...result.children);
    content.scrollTop = top;
  }

  static #conflict(target) {
    return findConflicts().find(c => c.copy.uuid === target.dataset.uuid) ?? null;
  }

  static #onToggle(event, target) {
    this.expanded = this.expanded === target.dataset.uuid ? null : target.dataset.uuid;
    this.render();
  }

  static #onOpenEntry(event, target) {
    const c = FoundryKeeperStatus.#conflict(target);
    c?.entry.sheet.render(true, { pageId: (c.target ?? c.copy).id });
  }

  /** Replace the synced page's text with the copy's; the sync sends it on to LegendKeeper. */
  static async #onKeepCopy(event, target) {
    const c = FoundryKeeperStatus.#conflict(target);
    if (!c?.target) return;
    const ok = await DialogV2.confirm({
      window: { title: "Keep this version?" },
      content: `<p>"${escapeHtml(c.target.name)}" will get the ${sideName(c.source)} version's text, which is then sent to LegendKeeper. The current synced text is replaced and the copy page is deleted.</p>`,
    });
    if (!ok) return;
    await c.target.update({ "text.content": c.copy.text.content ?? "" });
    await c.copy.delete();
    if (this.expanded === c.copy.uuid) this.expanded = null;
    if (!engine().status().leader) ui.notifications.info("FoundryKeeper: kept. It goes to LegendKeeper when a GM with an API key is online.");
    this.render();
  }

  /** Keep the synced page as it is: delete the copy. */
  static async #onKeepCurrent(event, target) {
    const c = FoundryKeeperStatus.#conflict(target);
    if (!c) return;
    const ok = await DialogV2.confirm({
      window: { title: "Keep the synced version?" },
      content: `<p>The ${sideName(c.source)} copy "${escapeHtml(c.copy.name)}" is deleted. The synced page is left as it is.</p>`,
    });
    if (!ok) return;
    await c.copy.delete();
    if (this.expanded === c.copy.uuid) this.expanded = null;
    this.render();
  }

  /** Keep both: the copy stays as an ordinary page that doesn't sync, and leaves this list. */
  static async #onKeepBoth(event, target) {
    const c = FoundryKeeperStatus.#conflict(target);
    if (!c) return;
    await c.copy.update({ ...dropFlags("conflict"), [`flags.${MODULE_ID}.conflictKept`]: true });
    if (this.expanded === c.copy.uuid) this.expanded = null;
    this.render();
  }

  static #onErrorAction(event, target) {
    const action = target.dataset.action, id = Number(target.dataset.id) || null;
    if (isLocal()) runErrorAction(action, id, { force: true });
    else {
      const leader = engine().constructor.leader();
      if (leader) game.socket.emit(SOCKET, { type: "statusAction", action, id, userId: game.user.id }, { recipients: [leader.id] });
    }
    if (!isLocal() && this.remote) {
      // show the change straight away; the leader's next status confirms it
      this.remote.errors = action === "clearErrors" ? [] : this.remote.errors.filter(e => e.id !== id);
      this.render();
    }
  }
}

function runErrorAction(action, id, { force = false } = {}) {
  const E = engine();
  if (action === "retry") E.retryError(id, { force });
  else if (action === "dismiss") E.dismissError(id);
  else if (action === "clearErrors") E.clearErrors();
}

/** Socket handling, the journal sidebar button, and live updates. Call from `init`. */
export function registerStatusPanel() {
  const onReady = () => {
    engine().onStatus(() => updateButtons());
    game.socket.on(SOCKET, msg => {
      const leading = engine().constructor.leader()?.id === game.user.id;
      if (msg?.type === "statusRequest" && leading && game.users.get(msg.userId)?.isGM) {
        // reply only to the GM who asked: log lines name pages players may not see
        game.socket.emit(SOCKET, { type: "status", status: engine().status() }, { recipients: [msg.userId] });
      } else if (msg?.type === "status" && game.user.isGM && !leading) {
        FoundryKeeperStatus.receiveRemote(msg.status);
      } else if (msg?.type === "statusAction" && leading && game.users.get(msg.userId)?.isGM) {
        runErrorAction(msg.action, msg.id, { force: true });
      }
    });
  };
  // injected into a running game (tests): there is no "ready" to wait for
  if (game.ready) onReady(); else Hooks.once("ready", onReady);

  const refresh = () => { FoundryKeeperStatus.refreshOpen(); updateButtons(); };
  for (const h of ["createJournalEntryPage", "updateJournalEntryPage", "deleteJournalEntryPage", "deleteJournalEntry"]) Hooks.on(h, refresh);

  Hooks.on("renderJournalDirectory", (app, html) => {
    if (!game.user.isGM) return;
    const root = html instanceof HTMLElement ? html : html[0];
    const sync = root.querySelector(".fk-sync-button");
    const actions = sync?.parentElement ?? root.querySelector(".header-actions") ?? root.querySelector(".directory-header");
    if (!actions || actions.querySelector(".fk-status-button")) return;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "fk-status-button";
    btn.innerHTML = `<i class="fa-solid fa-list-check"></i><span class="fk-badge"></span>`;
    btn.addEventListener("click", ev => { ev.preventDefault(); FoundryKeeperStatus.show(); });
    if (sync) sync.after(btn); else actions.append(btn);
    updateButtons();
  });
}

let _lastBadge;
function updateButtons() {
  const btn = document.querySelector(".fk-status-button");
  if (!btn) return;
  const conflicts = findConflicts().length;
  const errors = engine().errors.length;
  const key = `${conflicts}/${errors}`;
  if (key === _lastBadge && btn.dataset.tooltip) return;
  _lastBadge = key;
  const n = conflicts + errors;
  btn.querySelector(".fk-badge").textContent = n ? String(n) : "";
  btn.classList.toggle("fk-attention", n > 0);
  btn.dataset.tooltip = n
    ? [conflicts && `${conflicts} conflict${conflicts > 1 ? "s" : ""}`, errors && `${errors} error${errors > 1 ? "s" : ""}`].filter(Boolean).join(", ") + " · open sync status"
    : "LegendKeeper sync status";
}
