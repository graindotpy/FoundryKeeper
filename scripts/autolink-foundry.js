/**
 * Auto-link in Foundry and LegendKeeper: turn page names and LegendKeeper aliases written in
 * journals (and, optionally, chat messages) into links. See scripts/autolink.js for the matching.
 *
 * - A Foundry journal page gets `@UUID[...]` links to journal entries, and LegendKeeper mention
 *   links to LK pages that have no Foundry entry. When the entry is synced, the normal journal
 *   sync pushes those links to LegendKeeper as mentions.
 * - A LegendKeeper page with no Foundry copy is linked in LegendKeeper directly (mention runs,
 *   written with If-Match so a concurrent LK edit is never overwritten).
 *
 * Aliases come from the LegendKeeper resource list, which only a GM with an API key can read. On
 * other clients only page names are matched.
 */
import { MODULE_ID, S, get, flag } from "./settings.js";
import { LKError, LK_APP } from "./lk-client.js";
import { menuEntry } from "./compat.js";
import { buildMatcher, autoLinkHtml, autoLinkBlocks } from "./autolink.js";

const ARCHIVE_FOLDER = "LegendKeeper (deleted)";
const CACHE_MS = 5 * 60 * 1000;

export const AL = {
  matchCase: "autoLinkMatchCase",
  everyMention: "autoLinkEveryMention",
  onSave: "autoLinkOnSave",
  chat: "autoLinkChat",
};

const stripVersions = blocks => (blocks ?? []).map(b => {
  const { version, ...rest } = b;
  if (Array.isArray(rest.children)) rest.children = stripVersions(rest.children);
  return rest;
});

export class AutoLinker {
  constructor(engine) {
    this.E = engine;
    /** LK resources (with aliases), refreshed from the sync's own list or fetched here. */
    this.resources = null;
    this.fetchedAt = 0;
  }

  // ------------------------------------------------------------ setup

  registerSettings() {
    const reg = (key, data) => game.settings.register(MODULE_ID, key, { scope: "world", config: true, ...data });
    reg(AL.matchCase, {
      name: "Auto-link: match case", type: Boolean, default: true,
      hint: "Only link names written with the same capitals as the page name or alias (\"Iron Gate\", not \"iron gate\").",
    });
    reg(AL.everyMention, {
      name: "Auto-link: every mention", type: Boolean, default: false,
      hint: "Link every mention of a page name instead of only the first one on each page.",
    });
    reg(AL.onSave, {
      name: "Auto-link journal pages when saved", type: Boolean, default: false,
      hint: "Names and LegendKeeper aliases in a journal page become links each time you save it.",
    });
    reg(AL.chat, {
      name: "Auto-link names in chat messages", type: Boolean, default: false,
      hint: "Names of journal entries everyone who sees the message can open become links. A GM with a LegendKeeper API key also matches aliases.",
    });
  }

  registerHooks() {
    Hooks.on("preCreateChatMessage", (msg, data, options, userId) => {
      if (userId !== game.user.id || !get(AL.chat) || !msg.content || msg.isRoll) return;
      const recipients = msg.whisper?.length ? msg.whisper.map(id => game.users.get(id)).filter(Boolean)
        : game.users.filter(u => !u.isGM);
      const res = this.linkHtml(msg.content, { audience: recipients });
      if (res.changed) msg.updateSource({ content: res.html });
    });
    const onSave = (page, html, options, userId) => {
      if (userId !== game.user.id || options?.[MODULE_ID] || !get(AL.onSave) || page.type !== "text") return null;
      const entry = page.parent;
      const res = this.linkHtml(html, { selfKey: entry ? this.keyOf(entry) : null });
      return res.changed ? res.html : null;
    };
    Hooks.on("preUpdateJournalEntryPage", (page, changes, options, userId) => {
      const html = foundry.utils.getProperty(changes, "text.content");
      if (typeof html !== "string") return;
      const linked = onSave(page, html, options, userId);
      if (linked !== null) foundry.utils.setProperty(changes, "text.content", linked);
    });
    Hooks.on("preCreateJournalEntryPage", (page, data, options, userId) => {
      const html = page.text?.content;
      if (!html) return;
      const linked = onSave(page, html, options, userId);
      if (linked !== null) page.updateSource({ "text.content": linked });
    });
    // keep aliases fresh on the GM client that holds a key
    if (game.user.isGM) this.refresh().catch(() => {});
  }

  // ------------------------------------------------------------ targets

  /** Refresh the LK resource list (names and aliases), at most every few minutes unless forced. */
  async refresh({ force = false } = {}) {
    const synced = this.E.journals?.resources;
    if (synced?.size && this.E.running && this.E.state?.projectId === get(S.projectId) && this.E.lastSync && Date.now() - this.E.lastSync < CACHE_MS) {
      this.projectId = get(S.projectId);
      this.resources = synced; this.fetchedAt = this.E.lastSync;
      return this.resources;
    }
    const projectId = get(S.projectId);
    if (this.projectId !== projectId) { this.resources = null; this.projectId = projectId; }
    if (!force && this.resources && Date.now() - this.fetchedAt < CACHE_MS) return this.resources;
    if (!game.user.isGM || !this.E.isConfigured()) return this.resources;
    const all = await this.client().listAllResources();
    if (get(S.projectId) !== projectId) return null; // switched project meanwhile
    this.resources = new Map(all.map(r => [r.id, r]));
    this.fetchedAt = Date.now();
    return this.resources;
  }

  /**
   * The freshest resource list available without waiting: the sync's own list (replaced every
   * poll) on the sync leader, else the cache, refreshed in the background once it is stale.
   */
  currentResources() {
    const projectId = get(S.projectId);
    const synced = this.E.journals?.resources;
    if (synced?.size && this.E.running && this.E.state?.projectId === projectId) return synced;
    if (game.user.isGM && this.E.isConfigured() && (this.projectId !== projectId || Date.now() - this.fetchedAt > CACHE_MS) && !this._refreshing) {
      this._refreshing = this.refresh().catch(() => {}).finally(() => { this._refreshing = null; });
    }
    return (this.projectId === projectId && this.resources) || new Map();
  }

  /** An LK client for the configured project (the engine's, unless it belongs to another project). */
  client() {
    const c = this.E.client;
    return c && c.projectId === get(S.projectId) ? c : this.E.makeClient();
  }

  /** The link key of an entry: its LK resource id when synced, else its UUID. */
  keyOf(entry) { return flag(entry, "resourceId") ?? entry.uuid; }

  keyForUuid(uuid) {
    let doc = null;
    try { doc = fromUuidSync(uuid, { strict: false }); } catch { doc = null; }
    if (doc?.documentName === "JournalEntryPage") doc = doc.parent;
    return doc?.documentName === "JournalEntry" ? this.keyOf(doc) : null;
  }

  /**
   * Link targets for Foundry text.
   * @param {object} [opts]
   * @param {User[]} [opts.audience]  only entries all of these users can see (chat)
   */
  foundryTargets({ audience = null } = {}) {
    const resources = this.currentResources();
    const targets = [];
    const linked = new Set();
    for (const entry of game.journal) {
      const folder = entry.folder;
      if (folder && folder.name === ARCHIVE_FOLDER && !folder.folder) continue;
      if (audience && !audience.every(u => entry.testUserPermission(u, "LIMITED"))) continue;
      if (!audience && !entry.visible) continue;
      const rid = flag(entry, "resourceId");
      if (rid) linked.add(rid);
      const r = rid ? resources.get(rid) : null;
      targets.push({ key: rid ?? entry.uuid, uuid: entry.uuid, names: [entry.name, ...(r?.aliases ?? [])] });
    }
    // LK pages with no Foundry entry become LK mention links (GM only: players can't open them)
    if (!audience && game.user.isGM) {
      const mapsId = get(S.mapsParentId);
      for (const r of resources.values()) {
        if (linked.has(r.id) || r.id === mapsId) continue;
        targets.push({ key: r.id, resourceId: r.id, lkUrl: `${LK_APP}/${get(S.projectId)}/${r.id}`, names: [r.name, ...(r.aliases ?? [])] });
      }
    }
    return targets;
  }

  matcherOpts() { return { matchCase: get(AL.matchCase) !== false }; }
  linkOpts() { return { firstOnly: !get(AL.everyMention) }; }

  /** Link names in a piece of Foundry HTML (synchronous: uses the cached aliases). */
  linkHtml(html, { selfKey = null, audience = null } = {}) {
    const matcher = buildMatcher(this.foundryTargets({ audience }), this.matcherOpts());
    return autoLinkHtml(html, matcher, { ...this.linkOpts(), selfKey, keyForUuid: u => this.keyForUuid(u) });
  }

  // ------------------------------------------------------------ actions

  /** Link names in every text page of a journal entry. Returns the number of links added. */
  async linkEntry(entry, { notify = true } = {}) {
    await this.refresh().catch(err => this.E.warn("auto-link: could not read LegendKeeper aliases", err));
    const n = await this._linkEntry(entry);
    if (notify) ui.notifications.info(`FoundryKeeper: ${n ? `added ${n} link${n === 1 ? "" : "s"} to` : "no new links for"} "${entry.name}".`);
    return n;
  }

  async _linkEntry(entry, matcher) {
    let n = 0;
    matcher ??= buildMatcher(this.foundryTargets(), this.matcherOpts());
    const selfKey = this.keyOf(entry);
    for (const page of entry.pages) {
      if (page.type !== "text" || !page.isOwner) continue;
      const res = autoLinkHtml(page.text?.content ?? "", matcher, { ...this.linkOpts(), selfKey, keyForUuid: u => this.keyForUuid(u) });
      if (!res.changed) continue;
      // a normal update: the journal sync sees it and pushes the new links to LegendKeeper
      await page.update({ "text.content": res.html });
      n += res.links.length;
    }
    return n;
  }

  /** Link names in every entry of a folder (and its sub-folders). */
  async linkFolder(folder) {
    await this.refresh().catch(err => this.E.warn("auto-link: could not read LegendKeeper aliases", err));
    const matcher = buildMatcher(this.foundryTargets(), this.matcherOpts());
    const entries = game.journal.filter(e => e.folder && (e.folder.id === folder.id || e.folder.ancestors.some(a => a.id === folder.id)));
    let n = 0, touched = 0;
    for (const e of entries) { const k = await this._linkEntry(e, matcher); n += k; if (k) touched++; }
    ui.notifications.info(`FoundryKeeper: added ${n} link${n === 1 ? "" : "s"} in ${touched} of ${entries.length} entries in "${folder.name}".`);
    return { links: n, entries: touched };
  }

  /**
   * Link names everywhere: every Foundry journal entry, and every LegendKeeper page in the synced
   * scope that has no Foundry copy (linked in LegendKeeper directly).
   * @param {object} [opts]
   * @param {boolean} [opts.foundry=true]
   * @param {boolean} [opts.legendKeeper=true]
   * @param {boolean} [opts.dryRun=false]  count only, write nothing
   * @param {string[]} [opts.resourceIds]  only these LK pages (and the Foundry entries linked to them)
   */
  async linkAll({ foundry = true, legendKeeper = true, dryRun = false, resourceIds = null } = {}) {
    if (!game.user.isGM) throw new Error("only a GM can auto-link everything");
    const out = { foundryLinks: 0, foundryEntries: 0, lkLinks: 0, lkPages: 0, skipped: 0 };
    const label = `auto-link${dryRun ? " (dry run)" : ""}`;
    const work = async () => {
      if (this.E.isConfigured()) await this.refresh({ force: true });
      const only = resourceIds ? new Set(resourceIds) : null;
      if (foundry) {
        const matcher = buildMatcher(this.foundryTargets(), this.matcherOpts());
        for (const entry of game.journal) {
          const rid = flag(entry, "resourceId");
          if (only && !only.has(rid)) continue;
          const folder = entry.folder;
          if (folder && folder.name === ARCHIVE_FOLDER && !folder.folder) continue;
          let n;
          if (dryRun) {
            n = 0;
            for (const p of entry.pages) if (p.type === "text") n += autoLinkHtml(p.text?.content ?? "", matcher, { ...this.linkOpts(), selfKey: this.keyOf(entry), keyForUuid: u => this.keyForUuid(u) }).links.length;
          } else n = await this._linkEntry(entry, matcher);
          out.foundryLinks += n; if (n) out.foundryEntries++;
        }
      }
      if (legendKeeper && this.E.isConfigured()) {
        const r = await this.linkLegendKeeper({ dryRun, only });
        out.lkLinks = r.lkLinks; out.lkPages = r.lkPages; out.skipped = r.skipped;
      }
      this.E.log(`${label}: ${out.foundryLinks} link(s) in ${out.foundryEntries} Foundry entr${out.foundryEntries === 1 ? "y" : "ies"}, ${out.lkLinks} in ${out.lkPages} LegendKeeper-only page(s)${out.skipped ? `, ${out.skipped} skipped` : ""}`);
      return out;
    };
    return this.E.isConfigured() ? this.E.enqueue(label, work, { force: true }) : work();
  }

  /** Link LK pages that have no Foundry copy (those are linked through Foundry instead). */
  async linkLegendKeeper({ dryRun = false, only = null } = {}) {
    const out = { lkLinks: 0, lkPages: 0, skipped: 0 };
    const client = this.client();
    const resources = await this.refresh();
    if (!resources) return out;
    const all = [...resources.values()];
    const mapsId = get(S.mapsParentId);
    const matcher = buildMatcher(all.filter(r => r.id !== mapsId).map(r => ({ key: r.id, names: [r.name, ...(r.aliases ?? [])] })), this.matcherOpts());
    const scope = this.E.journals.computeScope(all).inScope;
    const synced = this.E.journals.index().pages;
    for (const r of scope.values()) {
      if (only && !only.has(r.id)) continue;
      for (const d of r.documents ?? []) {
        if (d.type !== "page" || synced.has(d.id)) continue;
        let lk;
        try { lk = await client.getBlocks(r.id, d.id); }
        catch (err) { if (err instanceof LKError && err.status === 404) continue; throw err; }
        const res = autoLinkBlocks(lk.blocks, matcher, { ...this.linkOpts(), selfKey: r.id });
        if (!res.changed) continue;
        if (!dryRun) {
          try { await client.putBlocks(r.id, d.id, stripVersions(res.blocks), lk.version); }
          catch (err) {
            if (err instanceof LKError && (err.status === 412 || err.code === "VERSION_MISMATCH")) {
              this.E.warn(`auto-link: "${r.name}" changed in LegendKeeper meanwhile; skipped`);
              out.skipped++; continue;
            }
            throw err;
          }
        }
        out.lkLinks += res.links.length; out.lkPages++;
      }
    }
    return out;
  }

  // ------------------------------------------------------------ UI

  registerControls() {
    Hooks.on("getHeaderControlsJournalEntrySheet", (app, controls) => {
      const doc = app.document;
      if (!doc?.isOwner) return;
      controls.push({ icon: "fa-solid fa-link", label: "Auto-link names", action: "fkAutoLink", onClick: () => this.linkEntry(doc) });
    });
    const entryOf = li => game.journal.get((li.closest?.("[data-entry-id]") ?? li).dataset.entryId);
    Hooks.on("getJournalEntryContextOptions", (app, options) => {
      options.push(menuEntry({
        label: "Auto-link names",
        icon: "fa-solid fa-link",
        visible: li => !!entryOf(li)?.isOwner,
        run: li => this.linkEntry(entryOf(li)),
      }));
    });
    Hooks.on("getFolderContextOptions", (app, options) => {
      if (app.documentName !== "JournalEntry") return;
      const folderOf = li => game.folders.get((li.closest?.("[data-folder-id]") ?? li.parentElement)?.dataset.folderId);
      options.push(menuEntry({
        label: "Auto-link names in this folder",
        icon: "fa-solid fa-link",
        visible: li => game.user.isGM && !!folderOf(li),
        run: li => this.linkFolder(folderOf(li)),
      }));
    });
    const linker = this;
    game.settings.registerMenu(MODULE_ID, "autoLink", {
      name: "Auto-link names everywhere",
      label: "Auto-link names",
      hint: "Turn page names and LegendKeeper aliases into links in every journal entry, and in LegendKeeper pages that have no Foundry copy.",
      icon: "fa-solid fa-link",
      restricted: true,
      type: class AutoLinkMenu extends foundry.applications.api.ApplicationV2 {
        async render() { linker.openDialog(); return this; }
      },
    });
  }

  async openDialog() {
    const lk = this.E.isConfigured();
    const content = `<p>Turns page names and LegendKeeper aliases into links. Text that is already a link, code and headings are left alone.</p>
      <div class="form-group"><label><input type="checkbox" name="foundry" checked> Foundry journal entries</label></div>
      <div class="form-group"><label><input type="checkbox" name="legendKeeper" ${lk ? "checked" : "disabled"}> LegendKeeper pages with no Foundry copy${lk ? "" : " (connect LegendKeeper first)"}</label></div>
      <p class="hint">Synced entries are linked in Foundry; the sync then adds the links to LegendKeeper. Match case and "every mention" are module settings.</p>`;
    const choice = await foundry.applications.api.DialogV2.wait({
      window: { title: "Auto-link names" },
      content,
      buttons: [
        { action: "dry", label: "Count only", callback: (ev, btn) => ({ dryRun: true, ...this._form(btn) }) },
        { action: "run", label: "Add links", default: true, callback: (ev, btn) => ({ dryRun: false, ...this._form(btn) }) },
      ],
      rejectClose: false,
    });
    if (!choice) return;
    const out = await this.linkAll(choice);
    if (!out) return ui.notifications.warn("FoundryKeeper: auto-link failed; see the sync log.");
    const verb = choice.dryRun ? "would add" : "added";
    ui.notifications.info(`FoundryKeeper: ${verb} ${out.foundryLinks} link(s) in ${out.foundryEntries} Foundry entries and ${out.lkLinks} in ${out.lkPages} LegendKeeper pages.`);
  }

  _form(btn) {
    const f = btn.form;
    return { foundry: !!f.elements.foundry?.checked, legendKeeper: !!f.elements.legendKeeper?.checked && !f.elements.legendKeeper.disabled };
  }
}
