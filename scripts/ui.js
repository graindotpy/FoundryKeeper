import { MODULE_ID, S, get, set, flag } from "./settings.js";
import { LKClient, LK_APP } from "./lk-client.js";
import { escapeHtml } from "./convert.js";
import { menuEntry } from "./compat.js";

const { ApplicationV2 } = foundry.applications.api;
const t = (k, d) => game.i18n.has?.(`FOUNDRYKEEPER.${k}`) ? game.i18n.localize(`FOUNDRYKEEPER.${k}`) : d;

/** Connection + scope settings, sync status and activity log. */
export class FoundryKeeperConfig extends ApplicationV2 {
  static DEFAULT_OPTIONS = {
    id: "foundrykeeper-config",
    tag: "form",
    classes: ["foundrykeeper-config"],
    window: { title: "FoundryKeeper", icon: "fa-solid fa-arrows-rotate", resizable: true },
    position: { width: 560, height: "auto" },
    form: { handler: FoundryKeeperConfig.#onSubmit, closeOnSubmit: false },
    actions: {
      test: FoundryKeeperConfig.#onTest,
      syncNow: FoundryKeeperConfig.#onSyncNow,
      copyToLk: FoundryKeeperConfig.#onCopyToLk,
      copyFromLk: FoundryKeeperConfig.#onCopyFromLk,
      openStatus: () => game.foundrykeeper.openStatus(),
    },
  };

  constructor(options) {
    super(options);
    this.projects = null;
    this.roots = null;
    this.message = "";
    this._off = game.foundrykeeper?.engine.onStatus(() => this.rendered && this.render({ parts: [] }));
  }

  async close(options) { this._off?.(); return super.close(options); }

  async _prepareContext() {
    const engine = game.foundrykeeper.engine;
    // show project/page names rather than ids once a key is saved
    if (this.projects === null && !this._loading && game.settings.get(MODULE_ID, S.apiKey)) {
      this._loading = true;
      try {
        const client = new LKClient({ apiKey: game.settings.get(MODULE_ID, S.apiKey), projectId: get(S.projectId) });
        this.projects = await client.listProjects();
        if (get(S.projectId)) {
          const res = await client.get(`/projects/${get(S.projectId)}/resources`, { query: { parentId: "root", limit: 100 } });
          this.roots = res.data.filter(r => r.id !== get(S.mapsParentId)).map(r => ({ id: r.id, name: r.name }));
        }
      } catch { this.projects = []; }
    }
    return {
      key: game.settings.get(MODULE_ID, S.apiKey),
      projectId: get(S.projectId),
      lkRootId: get(S.lkRootId),
      syncFolderId: get(S.syncFolderId),
      sceneFolderId: get(S.sceneFolderId),
      sceneFolders: game.folders.filter(f => f.type === "Scene").map(f => ({ id: f.id, name: "· ".repeat(f.depth - 1) + f.name })),
      relayUrl: get(S.relayUrl),
      enabled: get(S.enabled),
      configured: engine.isConfigured(),
      status: engine.status(),
      folders: game.folders.filter(f => f.type === "JournalEntry").map(f => ({ id: f.id, name: "· ".repeat(f.depth - 1) + f.name })),
    };
  }

  async _renderHTML(ctx) {
    const s = ctx.status;
    const opt = (v, label, sel) => `<option value="${escapeHtml(v)}"${v === sel ? " selected" : ""}>${escapeHtml(label)}</option>`;
    const projects = this.projects ?? (ctx.projectId ? [{ id: ctx.projectId, name: ctx.projectId }] : []);
    const roots = this.roots ?? (ctx.lkRootId ? [{ id: ctx.lkRootId, name: ctx.lkRootId }] : []);
    const ago = s.lastSync ? `${Math.round((Date.now() - s.lastSync) / 1000)}s ago` : "never";
    const leaderNote = !s.leader ? "No GM with an API key is online, so nothing is syncing."
      : s.isLeader ? "This browser is running the sync." : `${escapeHtml(s.leader)}'s browser is running the sync.`;
    const log = s.log.slice().reverse().map(l => `<li><time>${new Date(l.t).toLocaleTimeString()}</time> ${escapeHtml(l.msg)}</li>`).join("");
    const html = `
      <section class="fk-section">
        <h3>LegendKeeper connection</h3>
        <p class="hint">Create a key with the Admin role in LegendKeeper under Project Settings → Developers → API Keys (a Member key can't see hidden pages, so they'd look deleted). It is stored only in this browser, never in the world, so players can't read it. The project owner needs a paid LegendKeeper plan.</p>
        <div class="form-group"><label>API key</label>
          <div class="form-fields"><input type="password" name="apiKey" value="${escapeHtml(ctx.key)}" autocomplete="off" placeholder="lk_...">
          <button type="button" data-action="test"><i class="fa-solid fa-plug"></i> Connect</button></div></div>
        <div class="form-group"><label>Project</label>
          <div class="form-fields"><select name="projectId">${opt("", "— choose —", ctx.projectId)}${projects.map(p => opt(p.id, p.name, ctx.projectId)).join("")}</select></div></div>
        <div class="form-group"><label>Relay URL</label>
          <div class="form-fields"><input type="url" name="relayUrl" value="${escapeHtml(ctx.relayUrl)}" placeholder="https://foundrykeeper-relay.example.com"></div>
          <p class="hint">LegendKeeper blocks PATCH requests from browsers, which renames and map images need. Point this at a FoundryKeeper relay (see the README). Without one, journals still sync but renames don't reach LegendKeeper and scenes get no map image.</p></div>
        ${this.message ? `<p class="fk-message">${escapeHtml(this.message)}</p>` : ""}
      </section>
      <section class="fk-section">
        <h3>What to sync</h3>
        <div class="form-group"><label>LegendKeeper root</label>
          <div class="form-fields"><select name="lkRootId">${opt("", "Whole project", ctx.lkRootId)}${roots.map(r => opt(r.id, r.name, ctx.lkRootId)).join("")}</select></div>
          <p class="hint">Only pages under this one are imported, and new Foundry journals are created under it.</p></div>
        <div class="form-group"><label>Foundry folder</label>
          <div class="form-fields"><select name="syncFolderId">${opt("", "Whole journal directory", ctx.syncFolderId)}${ctx.folders.map(f => opt(f.id, f.name, ctx.syncFolderId)).join("")}</select></div>
          <p class="hint">Only journals in this folder sync, and LegendKeeper pages are imported into it.</p></div>
        <div class="form-group"><label>Scene folder</label>
          <div class="form-fields"><select name="sceneFolderId">${opt("", "All scenes", ctx.sceneFolderId)}${ctx.sceneFolders.map(f => opt(f.id, f.name, ctx.sceneFolderId)).join("")}</select></div>
          <p class="hint">Only scenes in this folder get LegendKeeper maps and pins.</p></div>
        <div class="form-group"><label>Sync enabled</label>
          <div class="form-fields"><input type="checkbox" name="enabled"${ctx.enabled ? " checked" : ""}></div>
          <p class="hint">The first sync imports every LegendKeeper page in scope and uploads every Foundry journal and scene in scope. More options are in Configure Settings → FoundryKeeper.</p></div>
      </section>
      <section class="fk-section">
        <h3>One-off copy</h3>
        <p class="hint">Copy everything in scope one way, whether or not ongoing sync is on: use it to start a new LegendKeeper project from this world, or a new world from LegendKeeper. Already-linked items aren't duplicated. Copying from LegendKeeper also turns its maps into new scenes (needs the relay).</p>
        <div class="fk-copy-buttons">
          <button type="button" data-action="copyToLk"${ctx.configured ? "" : " disabled"}><i class="fa-solid fa-upload"></i> Foundry → LegendKeeper</button>
          <button type="button" data-action="copyFromLk"${ctx.configured ? "" : " disabled"}><i class="fa-solid fa-download"></i> LegendKeeper → Foundry</button>
        </div>
      </section>
      <section class="fk-section fk-status">
        <h3>Status</h3>
        <p>${leaderNote} Last sync: ${ago}. ${s.pending ? `${s.pending} task(s) queued.` : ""}</p>
        ${s.lastError ? `<p class="fk-error">Last error: ${escapeHtml(s.lastError.msg)}</p>` : ""}
        <ol class="fk-log">${log || "<li>No activity yet.</li>"}</ol>
      </section>
      <footer class="form-footer">
        <button type="submit"><i class="fa-solid fa-floppy-disk"></i> Save</button>
        <button type="button" data-action="syncNow"${s.leader ? "" : " disabled"}><i class="fa-solid fa-arrows-rotate"></i> Sync now</button>
        <button type="button" data-action="openStatus"><i class="fa-solid fa-list-check"></i> Sync status</button>
      </footer>`;
    const div = document.createElement("div");
    div.innerHTML = html;
    return div;
  }

  _replaceHTML(result, content) {
    // keep typed-but-unsaved values across status re-renders
    const keep = {};
    for (const el of content.querySelectorAll("input[name], select[name]")) keep[el.name] = el.type === "checkbox" ? el.checked : el.value;
    content.replaceChildren(...result.children);
    for (const [k, v] of Object.entries(keep)) {
      const el = content.querySelector(`[name="${k}"]`);
      if (!el) continue;
      if (el.type === "checkbox") el.checked = v;
      else if (el.tagName !== "SELECT" || [...el.options].some(o => o.value === v)) el.value = v;
    }
  }

  static async #onTest() {
    const key = this.element.querySelector("[name=apiKey]").value.trim();
    if (!key) { this.message = "Enter an API key first."; return this.render(); }
    try {
      const client = new LKClient({ apiKey: key });
      this.projects = await client.listProjects();
      const pid = this.element.querySelector("[name=projectId]").value || (this.projects.length === 1 ? this.projects[0].id : "");
      if (pid) {
        client.projectId = pid;
        const res = await client.get(`/projects/${pid}/resources`, { query: { parentId: "root", limit: 100 } });
        this.roots = res.data.filter(r => r.id !== get(S.mapsParentId)).map(r => ({ id: r.id, name: r.name }));
        if (!get(S.projectId)) await set(S.projectId, pid);
      }
      this.message = `Connected. The key can reach: ${this.projects.map(p => p.name).join(", ")}.`;
    } catch (err) {
      this.message = `Could not connect: ${err.message}`;
    }
    this.render();
  }

  static async #onCopyToLk() {
    const ok = await foundry.applications.api.DialogV2.confirm({
      window: { title: "Copy Foundry → LegendKeeper" },
      content: "<p>Create LegendKeeper pages for every journal entry and folder in scope that isn't linked yet, LegendKeeper maps for every scene with an image background, and pins for their map notes. Nothing is imported from LegendKeeper and nothing is deleted.</p>",
    });
    if (ok) FoundryKeeperConfig.#report(await game.foundrykeeper.importToLegendKeeper());
  }

  static async #onCopyFromLk() {
    const ok = await foundry.applications.api.DialogV2.confirm({
      window: { title: "Copy LegendKeeper → Foundry" },
      content: "<p>Create journal entries for every LegendKeeper page in scope that isn't linked yet and refresh linked ones, and create a scene for every LegendKeeper map (with its pins as notes). Nothing is sent to LegendKeeper and nothing is deleted.</p>",
    });
    if (ok) FoundryKeeperConfig.#report(await game.foundrykeeper.importFromLegendKeeper());
  }

  static #report(out) {
    if (!out) return ui.notifications.error("FoundryKeeper: the copy failed; see the log in the FoundryKeeper window.");
    ui.notifications.info(`FoundryKeeper: copy finished (${Object.entries(out).map(([k, v]) => `${v} ${k}`).join(", ")}).`);
  }

  static async #onSyncNow() {
    game.foundrykeeper.syncNow();
  }

  static async #onSubmit(event, form, formData) {
    const d = formData.object;
    const key = String(d.apiKey ?? "").trim();
    if (key !== game.settings.get(MODULE_ID, S.apiKey)) {
      await game.settings.set(MODULE_ID, S.apiKey, key);
      if (!key) await game.user.setFlag(MODULE_ID, "hasKey", false); // this GM no longer offers to sync
    }
    if ((d.projectId ?? "") !== get(S.projectId)) {
      const links = game.foundrykeeper.engine.constructor.countLinks();
      if (get(S.projectId) && links) {
        const ok = await foundry.applications.api.DialogV2.confirm({
          window: { title: "Switch LegendKeeper project?" },
          content: `<p>${links} journal entries, pages, folders, scenes and notes are linked to the current project. Switching unlinks them all (nothing is deleted on either side); the next sync then links this world to the new project, importing and uploading as on a first sync.</p>`,
        });
        if (!ok) { this.message = "Project not changed."; return this.render(); }
      }
      // the sync leader unlinks the old project's links before its next sync (engine.ensureProject)
      await set(S.projectId, d.projectId ?? "");
    }
    if (String(d.relayUrl ?? "").trim() !== get(S.relayUrl)) await set(S.relayUrl, String(d.relayUrl ?? "").trim());
    if ((d.lkRootId ?? "") !== get(S.lkRootId)) await set(S.lkRootId, d.lkRootId ?? "");
    if ((d.syncFolderId ?? "") !== get(S.syncFolderId)) await set(S.syncFolderId, d.syncFolderId ?? "");
    if ((d.sceneFolderId ?? "") !== get(S.sceneFolderId)) await set(S.sceneFolderId, d.sceneFolderId ?? "");
    if (!!d.enabled !== get(S.enabled)) await set(S.enabled, !!d.enabled);
    this.message = "Saved.";
    await game.foundrykeeper.engine.refresh();
    this.render();
  }
}

/** Placeholder class for game.settings.registerMenu (it needs a constructor). */
export function registerMenu() {
  game.settings.registerMenu(MODULE_ID, "config", {
    name: "FOUNDRYKEEPER.Menu.Name",
    label: "FOUNDRYKEEPER.Menu.Label",
    hint: "FOUNDRYKEEPER.Menu.Hint",
    icon: "fa-solid fa-arrows-rotate",
    type: FoundryKeeperConfig,
    restricted: true,
  });
}

/** Journal sidebar: a sync button with a live status tooltip. */
export function registerDirectoryButton() {
  Hooks.on("renderJournalDirectory", (app, html) => {
    if (!game.user.isGM) return;
    const root = html instanceof HTMLElement ? html : html[0];
    const actions = root.querySelector(".header-actions") ?? root.querySelector(".directory-header");
    if (!actions || actions.querySelector(".fk-sync-button")) return;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "fk-sync-button";
    btn.innerHTML = `<i class="fa-solid fa-arrows-rotate"></i> LegendKeeper`;
    const update = (s) => {
      btn.dataset.tooltip = !s.configured ? "Set up FoundryKeeper" : !s.leader ? "No GM with an API key is online"
        : `Synced ${s.lastSync ? new Date(s.lastSync).toLocaleTimeString() : "not yet"}${s.pending ? ` · ${s.pending} queued` : ""}`;
      btn.classList.toggle("fk-busy", s.pending > 0);
      btn.classList.toggle("fk-error", !!s.lastError && Date.now() - s.lastError.t < 120000);
    };
    update(game.foundrykeeper.engine.status());
    game.foundrykeeper.engine.onStatus(update);
    btn.addEventListener("click", ev => {
      ev.preventDefault();
      const s = game.foundrykeeper.engine.status();
      if (!s.configured || !s.enabled || ev.shiftKey) new FoundryKeeperConfig().render(true);
      else game.foundrykeeper.syncNow();
    });
    btn.addEventListener("contextmenu", ev => { ev.preventDefault(); new FoundryKeeperConfig().render(true); });
    actions.append(btn);
  });
}

function lkUrlFor(doc) {
  const rid = flag(doc, "resourceId");
  return rid && get(S.projectId) ? `${LK_APP}/${get(S.projectId)}/${rid}` : null;
}

/** Header buttons on journal and scene sheets, and directory context menu entries. */
export function registerDocumentControls() {
  const addOpen = (app, controls) => {
    const doc = app.document;
    const url = doc && lkUrlFor(doc);
    if (!url) return;
    controls.push({ icon: "fa-solid fa-book-atlas", label: "Open in LegendKeeper", action: "fkOpenLk", onClick: () => window.open(url, "_blank", "noopener") });
    if (game.user.isGM && doc.documentName === "JournalEntry") {
      controls.push({ icon: "fa-solid fa-cloud-arrow-down", label: "Sync with LegendKeeper now", action: "fkPull", onClick: () => game.foundrykeeper.syncEntry(doc) });
    }
  };
  Hooks.on("getHeaderControlsJournalEntrySheet", addOpen);
  Hooks.on("getHeaderControlsSceneConfig", addOpen);

  const exclusionOption = (getDoc) => menuEntry({
    label: "Toggle LegendKeeper sync",
    icon: "fa-solid fa-arrows-rotate",
    visible: li => game.user.isGM && !!getDoc(li),
    run: async li => {
      const doc = getDoc(li);
      const ex = !!doc.getFlag(MODULE_ID, "exclude");
      await doc.setFlag(MODULE_ID, "exclude", !ex);
      ui.notifications.info(`${doc.name}: LegendKeeper sync ${ex ? "on" : "off"}`);
    },
  });
  const openOption = (getDoc) => menuEntry({
    label: "Open in LegendKeeper",
    icon: "fa-solid fa-book-atlas",
    visible: li => !!lkUrlFor(getDoc(li)),
    run: li => window.open(lkUrlFor(getDoc(li)), "_blank", "noopener"),
  });
  const entryOf = coll => li => coll.get((li.closest?.("[data-entry-id]") ?? li).dataset.entryId);
  Hooks.on("getJournalEntryContextOptions", (app, options) => {
    options.push(openOption(entryOf(game.journal)), exclusionOption(entryOf(game.journal)));
  });
  Hooks.on("getSceneContextOptions", (app, options) => {
    options.push(openOption(entryOf(game.scenes)), exclusionOption(entryOf(game.scenes)));
  });
  Hooks.on("getFolderContextOptions", (app, options) => {
    if (app.documentName !== "JournalEntry") return;
    const folderOf = li => game.folders.get((li.closest?.("[data-folder-id]") ?? li.parentElement)?.dataset.folderId);
    options.push(exclusionOption(folderOf));
  });
}
