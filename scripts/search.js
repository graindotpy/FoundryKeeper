/**
 * Search LegendKeeper from inside Foundry: a quick-search window (Ctrl+K, or the search button at
 * the top of the Journal sidebar) that calls LK full-text search and opens the synced journal entry,
 * or the LK page in a new tab when it isn't synced.
 */
import { MODULE_ID, S, get, flag } from "./settings.js";
import { LKClient, LK_APP } from "./lk-client.js";
import { escapeHtml } from "./convert.js";
import { shapeResults, safeIconClass, safeColor } from "./search-core.js";

const { ApplicationV2 } = foundry.applications.api;
const DEBOUNCE_MS = 250;
const normQuery = q => String(q ?? "").trim().slice(0, 500);

/** Can this browser search? It needs the (per-browser) API key and a chosen project. */
export function canSearch() {
  return game.user.isGM && !!game.settings.get(MODULE_ID, S.apiKey) && !!get(S.projectId);
}

/** Find the synced journal entry (and page) for an LK resource (and document). */
export function findLinked(resourceId, documentId) {
  const entry = game.journal.find(e => flag(e, "resourceId") === resourceId);
  if (!entry) return null;
  const page = documentId ? entry.pages.find(p => flag(p, "documentId") === documentId) ?? null : null;
  return { entry, page };
}

export class LegendKeeperSearch extends ApplicationV2 {
  static DEFAULT_OPTIONS = {
    id: "foundrykeeper-search",
    classes: ["foundrykeeper-search"],
    window: { title: "Search LegendKeeper", icon: "fa-solid fa-magnifying-glass", resizable: true },
    position: { width: 520, height: 480 },
  };

  /** Open (or focus) the search window, optionally with a query. */
  static open(query) {
    if (!canSearch()) {
      ui.notifications.warn(game.user.isGM
        ? "FoundryKeeper: connect a LegendKeeper API key and project first (LegendKeeper button in the Journal sidebar)."
        : "FoundryKeeper: only a GM with a LegendKeeper API key can search LegendKeeper.");
      return null;
    }
    const app = foundry.applications.instances.get("foundrykeeper-search") ?? new LegendKeeperSearch();
    if (query !== undefined) app.query = String(query);
    app.render({ force: true }).then(() => {
      app.bringToFront?.();
      const input = app.element?.querySelector("input[name=q]");
      if (input) { if (query !== undefined) input.value = app.query; input.focus(); input.select(); }
      if (query !== undefined) app.search(app.query);
    });
    return app;
  }

  constructor(options) {
    super(options);
    this.query = "";
    this.results = [];
    this.selected = 0;
    this.status = "";
    this._seq = 0;
    this._timer = null;
    /** The (normalised) query the shown results answer, and the search in flight. */
    this._resultsFor = "";
    this._inflight = null;
  }

  /** Closing cancels any pending search and any Enter waiting on one. */
  async close(options) {
    this._seq++;
    clearTimeout(this._timer);
    this._timer = null;
    this._inflight = null;
    return super.close(options);
  }

  client() {
    const engine = game.foundrykeeper?.engine;
    // share the sync's client (and its rate-limit pacing) when this browser runs the sync
    const key = game.settings.get(MODULE_ID, S.apiKey);
    const pid = get(S.projectId);
    if (engine?.running && engine.client?.projectId === pid && engine.client.apiKey === key) return engine.client;
    if (!this._client || this._client.apiKey !== key || this._client.projectId !== pid) {
      this._client = new LKClient({ apiKey: key, projectId: pid });
    }
    return this._client;
  }

  async _renderHTML() {
    const div = document.createElement("div");
    div.className = "fk-search";
    div.innerHTML = `
      <div class="fk-search-bar">
        <i class="fa-solid fa-magnifying-glass"></i>
        <input type="search" name="q" placeholder="Search names, aliases and page text…" autocomplete="off" spellcheck="false" value="${escapeHtml(this.query)}">
      </div>
      <p class="fk-search-status"></p>
      <ol class="fk-search-results" role="listbox"></ol>
      <p class="fk-search-help">↑↓ to choose · Enter opens the Foundry journal (or LegendKeeper if it isn't synced) · Shift+Enter opens LegendKeeper</p>`;
    return div;
  }

  _replaceHTML(result, content) {
    // build the frame once; results are redrawn in place so typing doesn't lose focus
    if (content.querySelector(".fk-search")) return;
    content.replaceChildren(result);
    const input = result.querySelector("input[name=q]");
    input.addEventListener("input", () => this._schedule(input.value));
    input.addEventListener("keydown", ev => this._onKey(ev));
    result.querySelector(".fk-search-results").addEventListener("click", ev => {
      const li = ev.target.closest("li[data-index]");
      if (!li) return;
      ev.preventDefault();
      const r = this.results[Number(li.dataset.index)];
      const lkOnly = !!ev.target.closest("[data-fk-open-lk]") || ev.shiftKey;
      this.openResult(r, { lk: lkOnly });
    });
    this._drawResults();
  }

  _onFirstRender() {
    setTimeout(() => this.element?.querySelector("input[name=q]")?.focus(), 0);
  }

  _schedule(q) {
    this.query = q;
    this._seq++; // a newer query supersedes any search (and pending Enter) still in flight
    this._inflight = null;
    clearTimeout(this._timer);
    this._timer = setTimeout(() => this.search(q), DEBOUNCE_MS);
  }

  /** Run a search and redraw the results. Answers that arrive after a newer search are dropped. */
  search(q) {
    clearTimeout(this._timer);
    this._timer = null;
    const query = normQuery(q);
    const promise = this._search(query, ++this._seq);
    this._inflight = { query, promise };
    promise.finally(() => { if (this._inflight?.promise === promise) this._inflight = null; });
    return promise;
  }

  async _search(query, seq) {
    if (!query) { this.results = []; this._resultsFor = ""; this.status = ""; this._drawResults(); return this.results; }
    this.status = "Searching…";
    this._drawStatus();
    try {
      const res = await this.client().get(this.client().p("/search"), { query: { q: query, limit: 30 }, retries: 1 });
      if (seq !== this._seq) return null;
      this.results = shapeResults(res?.data, findLinked);
      this._resultsFor = query;
      this.selected = 0;
      this.status = this.results.length ? "" : `Nothing in LegendKeeper matches “${query}”.`;
    } catch (err) {
      if (seq !== this._seq) return null;
      console.warn("FoundryKeeper | search failed", err);
      this.results = [];
      this._resultsFor = query;
      this.status = `Search failed: ${err.status === 401 || err.status === 403 ? "LegendKeeper refused the API key." : err.message}`;
    }
    this._drawResults();
    return this.results;
  }

  _drawStatus() {
    const el = this.element?.querySelector(".fk-search-status");
    if (el) { el.textContent = this.status; el.hidden = !this.status; }
  }

  _drawResults() {
    this._drawStatus();
    const ol = this.element?.querySelector(".fk-search-results");
    if (!ol) return;
    ol.innerHTML = this.results.map((r, i) => {
      const color = safeColor(r.color);
      const where = r.entry && (!r.documentId || r.page)
        ? `<span class="fk-search-linked" data-tooltip="Synced to Foundry"><i class="fa-solid fa-book-open"></i></span>`
        : `<span class="fk-search-unlinked" data-tooltip="Not synced: opens in LegendKeeper"><i class="fa-solid fa-arrow-up-right-from-square"></i></span>`;
      return `<li data-index="${i}" role="option" aria-selected="${i === this.selected}" class="${i === this.selected ? "fk-selected" : ""}">
        <i class="fk-search-icon ${safeIconClass(r.icon)}"${color ? ` style="color:${color}"` : ""}></i>
        <div class="fk-search-main">
          <div class="fk-search-name">${escapeHtml(r.name)}${r.docName ? ` <span class="fk-search-doc">· ${escapeHtml(r.docName)}</span>` : ""}</div>
          ${r.path ? `<div class="fk-search-path">${escapeHtml(r.path)}</div>` : ""}
          ${r.snippet ? `<div class="fk-search-snippet">${r.snippet}</div>` : ""}
        </div>
        ${where}
        <a class="fk-search-lk" data-fk-open-lk data-tooltip="Open in LegendKeeper"><i class="fa-solid fa-book-atlas"></i></a>
      </li>`;
    }).join("");
  }

  _onKey(ev) {
    const n = this.results.length;
    if (ev.key === "ArrowDown" || ev.key === "ArrowUp") {
      if (!n) return;
      ev.preventDefault();
      this.selected = (this.selected + (ev.key === "ArrowDown" ? 1 : -1) + n) % n;
      this._drawResults();
      this.element?.querySelector(".fk-search-results .fk-selected")?.scrollIntoView({ block: "nearest" });
    } else if (ev.key === "Enter") {
      ev.preventDefault();
      const shift = ev.shiftKey;
      const want = normQuery(this.query);
      if (!want) return;
      if (this._resultsFor !== want) {
        // the shown results are for an older query: wait for (or start) the search for this one,
        // then open its top hit, unless the user has typed something else meanwhile
        const p = this._inflight?.query === want ? this._inflight.promise : this.search(this.query);
        p.then(results => {
          if (results?.length && this._resultsFor === want && normQuery(this.query) === want) this.openResult(results[0], { lk: shift });
        });
        return;
      }
      const r = this.results[this.selected];
      if (r) this.openResult(r, { lk: shift });
    } else if (ev.key === "Escape") {
      ev.preventDefault();
      ev.stopPropagation();
      this.close();
    }
  }

  lkUrl(r) {
    let u = `${LK_APP}/${get(S.projectId)}/${r.resourceId}`;
    if (r.documentId) u += `/${r.documentId}`;
    return u;
  }

  /** Open a result: the synced journal entry (at the matching page), or LK in a new tab. */
  openResult(r, { lk = false } = {}) {
    if (!r) return;
    const entry = r.entry && game.journal.get(r.entry.id);
    // a match in a document that has no synced page (a map, or one added since the last sync) lives only in LK
    if (lk || !entry || (r.documentId && !r.page)) {
      window.open(this.lkUrl(r), "_blank", "noopener");
      return;
    }
    const opts = { force: true };
    if (r.page) opts.pageId = r.page.id;
    entry.sheet.render(opts);
  }
}

/** Ctrl+K opens the search window. */
export function registerSearchKeybinding() {
  game.keybindings.register(MODULE_ID, "search", {
    name: "Search LegendKeeper",
    hint: "Open the LegendKeeper search window.",
    editable: [{ key: "KeyK", modifiers: ["Control"] }],
    restricted: true,
    precedence: CONST.KEYBINDING_PRECEDENCE.NORMAL,
    onDown: () => { LegendKeeperSearch.open(); return true; },
  });
}

/** A search button next to the LegendKeeper sync button at the top of the Journal sidebar. */
export function registerSearchButton() {
  Hooks.on("renderJournalDirectory", (app, html) => {
    if (!game.user.isGM) return;
    const root = html instanceof HTMLElement ? html : html[0];
    const actions = root.querySelector(".header-actions") ?? root.querySelector(".directory-header");
    if (!actions || actions.querySelector(".fk-search-button")) return;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "fk-search-button";
    btn.dataset.tooltip = "Search LegendKeeper (Ctrl+K)";
    btn.setAttribute("aria-label", "Search LegendKeeper");
    btn.innerHTML = `<i class="fa-solid fa-magnifying-glass"></i>`;
    btn.addEventListener("click", ev => { ev.preventDefault(); LegendKeeperSearch.open(); });
    actions.append(btn);
  });
}
