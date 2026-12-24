/**
 * Actor ↔ LegendKeeper page links, for documentation only.
 *
 * A GM links an actor (PC or NPC) to a LegendKeeper page. The actor then gets "Open in LegendKeeper"
 * (and "Open journal entry" when that page is synced into Foundry) in its sheet header and directory menu.
 * Nothing is copied between the actor and the page: no stats, no portrait, no biography.
 *
 * The link lives in `actor.flags.foundrykeeper.lkPage = { projectId, resourceId, name }`. It carries its own
 * project id, so it keeps pointing at the right page whatever the sync settings say, and it is separate from
 * the `resourceId` flag the journal/scene sync owns (project switching never touches it).
 */
import { MODULE_ID, S, get, flag } from "./settings.js";
import { LKClient, LK_APP } from "./lk-client.js";
import { escapeHtml } from "./convert.js";
import { menuEntry } from "./compat.js";

export const LINK_FLAG = "lkPage";

/**
 * Read a LegendKeeper page link out of a pasted URL.
 * Accepts app links such as https://www.legendkeeper.com/a/<project>/<resource>[/<document>][?…][#…].
 * @returns {{projectId: string, resourceId: string} | null}
 */
export function parseLkUrl(text) {
  const s = String(text ?? "").trim();
  const m = s.match(/^(?:https?:\/\/)?(?:www\.)?legendkeeper\.com\/a\/([a-z0-9]{8,40})\/([a-z0-9]{8,40})(?:[/?#]|$)/i);
  return m ? { projectId: m[1], resourceId: m[2] } : null;
}

/** The actor's link, or null. */
export function actorLink(actor) {
  const l = flag(actor, LINK_FLAG);
  return l?.projectId && l?.resourceId ? l : null;
}

export function linkUrl(link) {
  return link ? `${LK_APP}/${link.projectId}/${link.resourceId}` : null;
}

/**
 * The project the world's journal links belong to: the one the sync last verified (its state), which can
 * lag the configured project after a switch while sync is off. Null when the links aren't verified.
 */
function journalProject() {
  return get(S.state)?.projectId || null;
}

/** The synced journal entry for a linked page, if this world has one and the user may see it. */
function linkedJournal(link) {
  if (!link || link.projectId !== journalProject()) return null;
  const entry = game.journal.find(e => flag(e, "resourceId") === link.resourceId);
  return entry?.testUserPermission(game.user, "LIMITED") ? entry : null;
}

async function setLink(actor, link) {
  await actor.setFlag(MODULE_ID, LINK_FLAG, link);
  ui.notifications.info(`${actor.name}: linked to LegendKeeper page "${link.name}".`);
}

async function clearLink(actor) {
  await actor.unsetFlag(MODULE_ID, LINK_FLAG);
  ui.notifications.info(`${actor.name}: LegendKeeper link removed.`);
}

const open = url => window.open(url, "_blank", "noopener");

let PickerClass;
/** Built on first use so this file can be imported by unit tests without Foundry loaded. */
function picker() {
  if (PickerClass) return PickerClass;
  const { ApplicationV2 } = foundry.applications.api;
  PickerClass = class LinkPagePicker extends ApplicationV2 {
    static DEFAULT_OPTIONS = {
      classes: ["foundrykeeper-link-picker"],
      window: { title: "Link to LegendKeeper page", icon: "fa-solid fa-book-atlas" },
      position: { width: 460, height: "auto" },
      actions: { pick: LinkPagePicker.#onPick },
    };

    constructor(actor, options) {
      super(options);
      this.actor = actor;
      this.query = "";
      this.results = [];
      this.message = "";
      this._seq = 0;
    }

    get title() { return `Link ${this.actor.name} to a LegendKeeper page`; }

    _client() {
      const apiKey = game.settings.get(MODULE_ID, S.apiKey);
      const projectId = get(S.projectId);
      return apiKey && projectId ? new LKClient({ apiKey, projectId }) : null;
    }

    async _renderHTML() {
      const current = actorLink(this.actor);
      const canSearch = !!this._client();
      const rows = this.results.map((r, i) => `
        <li><button type="button" data-action="pick" data-index="${i}">
          <i class="fa-solid ${r.journal ? "fa-book-open" : "fa-book-atlas"}"></i>
          <span class="fk-name">${escapeHtml(r.name)}</span>
          ${r.path ? `<span class="fk-path">${escapeHtml(r.path)}</span>` : ""}
        </button></li>`).join("");
      const div = document.createElement("div");
      div.innerHTML = `
        ${current ? `<p class="hint">Currently linked to <strong>${escapeHtml(current.name)}</strong>.</p>` : ""}
        <input type="search" name="q" value="${escapeHtml(this.query)}" autocomplete="off"
          placeholder="${canSearch ? "Search LegendKeeper, or paste a page link" : "Synced journal name, or paste a LegendKeeper page link"}">
        <p class="hint">${canSearch ? "Searches page names, aliases and content in your LegendKeeper project, plus synced journal entries."
          : "No LegendKeeper API key in this browser, so only synced journal entries and pasted links are offered."}
          The link is only for reference: nothing is copied between the actor and the page.</p>
        ${this.message ? `<p class="fk-message">${escapeHtml(this.message)}</p>` : ""}
        <ol class="fk-results">${rows}</ol>`;
      return div;
    }

    _replaceHTML(result, content) {
      const had = content.querySelector("input[name=q]");
      const focus = had && document.activeElement === had ? had.selectionStart : null;
      content.replaceChildren(...result.children);
      const input = content.querySelector("input[name=q]");
      input.addEventListener("input", () => this._onInput(input.value));
      input.addEventListener("keydown", ev => {
        if (ev.key === "Enter") { ev.preventDefault(); if (this.results.length === 1) this._choose(this.results[0]); }
      });
      if (focus !== null || !had) { input.focus(); input.setSelectionRange(focus ?? input.value.length, focus ?? input.value.length); }
    }

    _onInput(value) {
      if (value === this.query) return;
      this.query = value;
      // old results must not be pickable (Enter) for the new text, and in-flight searches must not land
      this._seq++;
      if (this.results.length || this.message) { this.results = []; this.message = ""; this.render(); }
      clearTimeout(this._timer);
      this._timer = setTimeout(() => this._search(), 300);
    }

    async _search() {
      const seq = ++this._seq;
      const q = this.query.trim();
      this.message = "";
      const pasted = parseLkUrl(q);
      if (pasted) {
        const entry = linkedJournal(pasted);
        let name = entry?.name;
        const client = this._client();
        if (!name && client && pasted.projectId === client.projectId) {
          try { name = (await client.getResource(pasted.resourceId)).name; }
          catch (err) { this.message = `LegendKeeper didn't find that page (${err.status ?? err.message}).`; }
        }
        if (seq !== this._seq) return;
        this.results = [{ ...pasted, name: name ?? "LegendKeeper page (from link)", path: "Pasted link", journal: !!entry }];
        return this.render();
      }
      if (!q) { this.results = []; return this.render(); }
      const lower = q.toLowerCase();
      const projectId = get(S.projectId);
      const jProject = journalProject();
      const out = new Map();
      // synced journal entries first: they work without a key and are what a GM usually means
      if (jProject) {
        for (const e of game.journal) {
          const rid = flag(e, "resourceId");
          if (rid && e.name.toLowerCase().includes(lower)) out.set(rid, { projectId: jProject, resourceId: rid, name: e.name, path: "Synced journal entry", journal: true });
          if (out.size >= 10) break;
        }
      }
      const client = this._client();
      if (client) {
        try {
          const res = await client.get(client.p("/search"), { query: { q, limit: 20 } });
          for (const hit of res.data ?? []) {
            const r = hit.resource;
            if (!r?.id || out.has(r.id)) continue;
            out.set(r.id, { projectId, resourceId: r.id, name: r.name, path: (r.path ?? []).map(p => p.name).join(" › ") });
          }
        } catch (err) {
          this.message = `LegendKeeper search failed: ${err.message}`;
        }
      }
      if (seq !== this._seq) return;
      this.results = [...out.values()];
      if (!this.results.length && !this.message) this.message = "No pages found.";
      this.render();
    }

    async _choose(r) {
      await setLink(this.actor, { projectId: r.projectId, resourceId: r.resourceId, name: r.name });
      this.close();
    }

    static #onPick(event, target) {
      const r = this.results[Number(target.dataset.index)];
      if (r) this._choose(r);
    }
  };
  return PickerClass;
}

export function openLinkPicker(actor) {
  const Cls = picker();
  new Cls(actor).render(true);
}

/** Sheet header entries and Actors directory context menu entries. */
export function registerActorLinks() {
  Hooks.on("getHeaderControlsActorSheetV2", (app, controls) => {
    const actor = app.document;
    if (!actor) return;
    const link = actorLink(actor);
    if (link) {
      controls.push({ icon: "fa-solid fa-book-atlas", label: "Open in LegendKeeper", action: "fkActorOpenLk", onClick: () => open(linkUrl(link)) });
      const entry = linkedJournal(link);
      if (entry) controls.push({ icon: "fa-solid fa-book-open", label: "Open linked journal entry", action: "fkActorOpenJournal", onClick: () => entry.sheet.render(true) });
    }
    if (game.user.isGM) {
      controls.push({ icon: "fa-solid fa-link", label: link ? "Change LegendKeeper link" : "Link to LegendKeeper page", action: "fkActorLink", onClick: () => openLinkPicker(actor) });
      if (link) controls.push({ icon: "fa-solid fa-link-slash", label: "Remove LegendKeeper link", action: "fkActorUnlink", onClick: () => clearLink(actor) });
    }
  });

  Hooks.on("getActorContextOptions", (app, options) => {
    const actorOf = li => game.actors.get((li.closest?.("[data-entry-id]") ?? li).dataset.entryId);
    options.push(
      menuEntry({
        label: "Open in LegendKeeper",
        icon: "fa-solid fa-book-atlas",
        visible: li => !!actorLink(actorOf(li)),
        run: li => open(linkUrl(actorLink(actorOf(li)))),
      }),
      menuEntry({
        label: "Link to LegendKeeper page",
        icon: "fa-solid fa-link",
        visible: li => game.user.isGM && !!actorOf(li),
        run: li => openLinkPicker(actorOf(li)),
      }),
    );
  });
}
