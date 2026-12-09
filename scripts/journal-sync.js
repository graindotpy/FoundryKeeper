/**
 * Two-way journal sync.
 *
 * Model
 *   LK resource            <-> Foundry JournalEntry (flags.foundrykeeper.resourceId)
 *   LK page document       <-> JournalEntryPage of type "text" (flags.foundrykeeper.documentId)
 *   LK page document       <-  JournalEntryPage of type "image", "pdf" or "video" (one way; see media-pages.js)
 *   LK resource with children <-> also a Foundry Folder (flags.foundrykeeper.resourceId); its own
 *                              content (if any) is an entry inside that folder.
 *   Foundry folder           -> LK resource (blank) holding the folder's entries as children.
 *
 * Change detection
 *   Foundry side: hooks while the sync leader is online; at start-up, page HTML hash vs the hash
 *     recorded at the last sync, names vs recorded names, and "known" resources with no
 *     Foundry counterpart (deleted while offline).
 *   LK side: the resource list (names, parents, documents, deletions) every cycle, and the page
 *     `version` (LK does not bump updatedAt for content edits), checked round-robin plus on open.
 *
 * Conflicts (both sides changed a page since the last sync): `conflictPolicy` decides the winner;
 * the losing Foundry text is kept as an extra page excluded from sync.
 */
import { MODULE_ID, syncOpt, S, get, flags, flag } from "./settings.js";
import {
  blocksToHtml, htmlToBlocks, indexBlocks, canonicalBlocks, hashString, collectImageUrls, mapImageUrls,
  resolvableRawLinks, resolvableLkMentions,
} from "./convert.js";
import { newLkId, LKError } from "./lk-client.js";
import { isMediaPage, mediaSignature, mediaPageBlocks } from "./media-pages.js";
import { OrderSync, displaySorted } from "./order-sync.js";

const PAGE_DOC_TYPES = new Set(["page", "blank"]);
const FOLDER_MAX_DEPTH = () => CONST.FOLDER_MAX_DEPTH ?? 4;
const ARCHIVE_FOLDER = "LegendKeeper (deleted)";
const IMAGE_RETRY_MS = 15 * 60 * 1000;

export class JournalSync {
  constructor(engine) {
    this.E = engine;
    /** @type {Map<string, number>} documentId -> last content check time */
    this.checked = new Map();
    this.resources = new Map();
    this.order = new OrderSync(this);
  }

  get client() { return this.E.client; }

  // ------------------------------------------------------------ indices & scope

  /** Entries / folders / pages currently linked to LK, by LK id. */
  index() {
    const entries = new Map(), folders = new Map(), pages = new Map();
    for (const e of game.journal) {
      const rid = flag(e, "resourceId");
      if (!rid) continue; // pages of an unlinked entry don't hold on to LK documents
      entries.set(rid, e);
      for (const p of e.pages) { const d = flag(p, "documentId"); if (d) pages.set(d, p); }
    }
    for (const f of game.folders) {
      if (f.type !== "JournalEntry") continue;
      const rid = flag(f, "resourceId");
      if (rid) folders.set(rid, f);
    }
    return { entries, folders, pages };
  }

  syncFolder() {
    const id = get(S.syncFolderId);
    return id ? game.folders.get(id) ?? null : null;
  }

  /** Is this Foundry entry/folder inside the synced part of the journal directory? */
  inFoundryScope(doc) {
    if (flag(doc, "exclude")) return false;
    // an excluded folder excludes everything below it
    const folder0 = doc.documentName === "Folder" ? doc : doc.folder;
    if (folder0 && [folder0, ...(folder0.ancestors ?? [])].some(f => flag(f, "exclude"))) return false;
    const root = this.syncFolder();
    if (doc.documentName === "Folder") {
      if (doc.type !== "JournalEntry") return false;
      if (doc.name === ARCHIVE_FOLDER && !doc.folder) return false;
      if (!root) return true;
      if (doc.id === root.id) return false; // the sync root itself maps to the LK root
      return doc.ancestors.some(a => a.id === root.id);
    }
    const folder = doc.folder;
    if (folder && folder.name === ARCHIVE_FOLDER && !folder.folder) return false;
    if (folder && flag(folder, "exclude")) return false;
    if (!root) return true;
    return !!folder && (folder.id === root.id || folder.ancestors.some(a => a.id === root.id));
  }

  /** Mention / link helpers for the converter. */
  converterContext(idx = this.index()) {
    return {
      mentionUuid: (rid, did) => {
        if (did) { const p = idx.pages.get(did); if (p) return p.uuid; }
        return idx.entries.get(rid)?.uuid ?? null;
      },
      lkUrl: (rid) => this.client.appUrl(rid),
      resourceName: rid => this.resources.get(rid)?.name,
      // `relative`: the page being converted, so links within an entry (@UUID[.pageId]) resolve too
      resolveUuid: (uuid, relative) => {
        let doc = null;
        try { doc = fromUuidSync(uuid, { strict: false, ...(relative && uuid.startsWith(".") ? { relative } : {}) }); } catch { doc = null; }
        if (!doc) return null;
        if (doc.documentName === "JournalEntry") {
          const rid = flag(doc, "resourceId"); return rid ? { resourceId: rid } : null;
        }
        if (doc.documentName === "JournalEntryPage") {
          const rid = flag(doc.parent, "resourceId"); if (!rid) return null;
          const did = flag(doc, "documentId");
          return did ? { resourceId: rid, documentId: did } : { resourceId: rid };
        }
        if (doc.documentName === "Scene") {
          const rid = flag(doc, "resourceId"); return rid ? { resourceId: rid } : null;
        }
        return null;
      },
    };
  }

  // ------------------------------------------------------------ full reconcile

  /** One full reconcile cycle. `contentBudget` = how many page versions to check this cycle. */
  async reconcile({ contentBudget = 15, initial = false } = {}) {
    this.docCache?.clear();
    const all = await this.client.listAllResources();
    this.resources = new Map(all.map(r => [r.id, r]));
    const scope = this.computeScope(all);
    const state = this.E.state;
    state.known ??= {};

    // 1. LK structure -> Foundry (creates, renames, moves; content of new pages)
    const created = await this.applyStructure(scope);

    // 2. LK deletions -> Foundry
    await this.applyLkDeletions(scope);

    // 3. Foundry-side changes made while no sync leader was online
    const pushed = await this.pushOfflineChanges(scope, initial);

    // 3b. order of pages within folders (with a fresh list if pages were just created in LK, so a
    // first push puts them in Foundry's order straight away)
    if (pushed) await this.syncOrder();
    else await this.order.reconcile(scope);

    // 4. content: pages created this cycle get their content, then round-robin version checks
    const idx = this.index();
    const ctx = this.converterContext(idx);
    for (const page of created) await this.pullPage(page, { ctx, force: true });
    await this.checkContent(contentBudget, idx, ctx, new Set(created.map(p => p.id)));
    await this.E.saveState();
  }

  /** Order pass on its own, with a fresh resource list (after a reorder in Foundry). */
  async syncOrder({ mode = "sync" } = {}) {
    const all = await this.client.listAllResources();
    this.resources = new Map(all.map(r => [r.id, r]));
    await this.order.reconcile(this.computeScope(all), { mode });
  }

  // ------------------------------------------------------------ one-off bulk copies

  /** Copy every in-scope Foundry folder, entry and text page to LK. Imports nothing from LK. */
  async bulkToLk() {
    const all = await this.client.listAllResources();
    this.resources = new Map(all.map(r => [r.id, r]));
    const scope = this.computeScope(all);
    this.E.state.known ??= {};
    await this.pushOfflineChanges(scope, true, { deletions: false });
    // Foundry's order of pages within folders, including the pages just created
    await this.syncOrder({ mode: "push" });
    // push-only: linked pages edited in Foundry go to LK unless LK changed too (then they're left
    // for ongoing sync's conflict policy); nothing is pulled into Foundry
    const idx = this.index();
    const ctx = this.converterContext(idx);
    for (const page of idx.pages.values()) {
      if (flag(page, "exclude") || !this.inFoundryScope(page.parent)) continue;
      if (!this.syncable(page)) continue;
      const f = flags(page);
      const html = this.pageSource(page);
      // unchanged and nothing pending (an explicit copy retries pending images straight away)
      const unchanged = !f.initialPending && !f.imagePending && (hashString(html) === f.hash || this.sameAsCache(html, f.blocks, ctx, page));
      // links to pages that only reached LK later in this copy are sent again as LK links
      const relink = unchanged && this.rawLinksDue(page, ctx);
      if (unchanged && !relink) continue;
      if (isMediaPage(page)) { await this.pushPage(page, { ctx, pushOnly: true }); continue; } // one way: Foundry's file wins
      const lk = await this.client.getBlocks(flag(page.parent, "resourceId"), f.documentId);
      if (lk.version !== f.version && relink) continue; // edited in LK since: ongoing sync relinks it later
      if (lk.version !== f.version && !f.initialPending) {
        this.E.warn(`"${page.parent.name} / ${page.name}" changed in both places; not copied (ongoing sync will resolve it)`);
        continue;
      }
      await this.pushPage(page, { ctx, lkVersion: lk.version, pushOnly: true });
    }
    await this.E.saveState();
    return { entries: game.journal.filter(e => flag(e, "resourceId")).length };
  }

  /** Copy every in-scope LK page into Foundry. Pushes nothing to LK and deletes nothing. */
  async bulkFromLk() {
    const all = await this.client.listAllResources();
    this.resources = new Map(all.map(r => [r.id, r]));
    const scope = this.computeScope(all);
    this.E.state.known ??= {};
    this.docCache?.clear();
    // re-import pages that were deleted in Foundry earlier rather than treating them as deletions
    for (const rid of scope.inScope.keys()) delete this.E.state.known[rid];
    this.E.pullOnly = true;
    try { await this.applyStructure(scope); await this.order.reconcile(scope, { mode: "pull" }); }
    finally { this.E.pullOnly = false; }
    const idx = this.index();
    const ctx = this.converterContext(idx);
    for (const page of idx.pages.values()) {
      if (flag(page, "exclude") || !this.inFoundryScope(page.parent) || !scope.inScope.has(flag(page.parent, "resourceId"))) continue;
      await this.reconcileDocHidden(page, { fresh: true });
      if (isMediaPage(page)) continue; // image/PDF/video pages only go Foundry -> LK
      const f = flags(page);
      const html = page.text?.content ?? "";
      if (f.initialPending) continue; // our first upload is unfinished: ongoing sync completes it
      if (!f.version) { await this.pullPage(page, { ctx, force: true }); continue; } // new page
      // pending images are local content LK doesn't have: never pull placeholders over them
      const foundryChanged = !!f.imagePending || (hashString(html) !== f.hash && !this.sameAsCache(html, f.blocks, ctx));
      if (!foundryChanged) { await this.pullPage(page, { ctx }); continue; }       // take LK's latest
      // Edited in Foundry. This copy never writes to LK: unchanged in LK -> keep the Foundry text
      // (ongoing sync pushes it later); changed in LK too -> LK wins only under the LK-wins policy,
      // with the Foundry text kept as a copy page.
      const lk = await this.client.getBlocks(flag(page.parent, "resourceId"), f.documentId);
      if (lk.version !== f.version && get(S.conflictPolicy) === "lk") await this.resolveConflict(page, lk, ctx);
    }
    await this.E.saveState();
    return { scope, entries: idx.entries.size };
  }

  /**
   * Work out which LK resources are synced and their Foundry placement.
   * @returns {{inScope: Map<string, object>, order: object[], children: Map<string, object[]>, rootId: string|null}}
   */
  computeScope(all) {
    const byId = new Map(all.map(r => [r.id, r]));
    const rootId = get(S.lkRootId) || null;
    const mapsId = get(S.mapsParentId) || null;
    const inScope = new Map();
    const depthOf = new Map();
    const walk = r => {
      if (depthOf.has(r.id)) return depthOf.get(r.id);
      let d = null;
      if (r.id === mapsId || r.id === rootId) d = null;
      else if ((r.parentId ?? null) === rootId) d = 0;
      else if (r.parentId && byId.has(r.parentId)) { const pd = walk(byId.get(r.parentId)); d = pd === null ? null : pd + 1; }
      depthOf.set(r.id, d);
      return d;
    };
    for (const r of all) if (walk(r) !== null) inScope.set(r.id, r);
    const children = new Map();
    for (const r of inScope.values()) {
      const pid = r.parentId ?? null;
      if (pid && inScope.has(pid)) { if (!children.has(pid)) children.set(pid, []); children.get(pid).push(r); }
    }
    const order = [...inScope.values()].sort((a, b) => depthOf.get(a.id) - depthOf.get(b.id) || String(a.rank).localeCompare(String(b.rank)));
    return { inScope, order, children, rootId, byId };
  }

  pageDocs(r) { return (r.documents ?? []).filter(d => PAGE_DOC_TYPES.has(d.type)); }

  /** Does this Foundry page type sync to LK? Text pages both ways; image/PDF/video pages one way. */
  syncable(page) {
    if (page?.type === "text") return true;
    return isMediaPage(page) && get(S.syncMediaPages) !== false;
  }

  /** What change detection hashes: the HTML of a text page, the file/caption signature of a media page. */
  pageSource(page) {
    return isMediaPage(page) ? mediaSignature(page) : (page.text?.content ?? "");
  }

  /** Does this resource need a Foundry entry? Containers with only a blank document don't. */
  needsEntry(r, hasKids, folder) {
    if ((r.documents ?? []).some(d => d.type === "page")) return true;
    // a blank container: the folder represents it (even once its children are gone)
    return !hasKids && !folder;
  }

  async applyStructure(scope) {
    const createdPages = [];
    const idx = this.index();
    const syncRoot = this.syncFolder();
    const known = (this.E.state.known ??= {});
    const ownershipFor = r => ({ default: r.isHidden ? 0 : Number(get(S.playerOwnership) ?? 0) });

    for (const r of scope.order) {
      try { await this.applyResource(r, scope, idx, syncRoot, known, ownershipFor, createdPages); }
      catch (err) { this.E.warn(`could not sync "${r.name}"`, err); }
    }
    return createdPages;
  }

  async applyResource(r, scope, idx, syncRoot, known, ownershipFor, createdPages) {
    {
      const kids = scope.children.get(r.id) ?? [];
      const hasKids = kids.length > 0;
      // parent folder = nearest ancestor with a folder
      let parentFolder = syncRoot;
      for (let p = r.parentId; p && scope.inScope.has(p); p = scope.inScope.get(p).parentId) {
        const f = idx.folders.get(p); if (f) { parentFolder = f; break; }
      }
      // the destination folder (or one above it, including the sync root) is excluded: don't import
      // new descendants into it
      if (syncRoot && [syncRoot, ...syncRoot.ancestors].some(f => flag(f, "exclude"))) return;
      if (parentFolder && parentFolder.id !== syncRoot?.id && !this.inFoundryScope(parentFolder)) return;
      // previously known but now missing in Foundry: deleted in Foundry while offline -> handled in pushOfflineChanges
      const wasKnown = !!known[r.id];
      let folder = idx.folders.get(r.id);
      let entry = idx.entries.get(r.id);
      if (wasKnown && !folder && !entry) return;
      // excluded by the user ("Toggle LegendKeeper sync"): leave both sides alone
      if ((entry && !this.inFoundryScope(entry)) || (folder && !this.inFoundryScope(folder) && folder.id !== syncRoot?.id)) { known[r.id] = 1; return; }

      // ---- folder
      const depth = parentFolder ? parentFolder.depth : 0;
      if (hasKids && !folder && depth < FOLDER_MAX_DEPTH()) {
        folder = await Folder.create({
          name: r.name, type: "JournalEntry", folder: parentFolder?.id ?? null, sorting: "m",
          flags: { [MODULE_ID]: { resourceId: r.id, name: r.name, parentId: r.parentId ?? null, lkRank: r.rank ?? "" } },
        }, syncOpt());
        idx.folders.set(r.id, folder);
        this.E.log(`created folder "${r.name}"`);
      } else if (folder) {
        await this.reconcileMeta(folder, r, parentFolder);
      }

      // ---- entry
      if (this.needsEntry(r, hasKids, folder) || !folder) {
        const entryFolder = folder ?? parentFolder;
        if (!entry) {
          entry = await JournalEntry.create({
            name: r.name, folder: entryFolder?.id ?? null, ownership: ownershipFor(r),
            flags: { [MODULE_ID]: { resourceId: r.id, name: r.name, parentId: r.parentId ?? null, hidden: !!r.isHidden, lkRank: r.rank ?? "" } },
          }, syncOpt());
          idx.entries.set(r.id, entry);
          this.E.log(`imported "${r.name}" from LegendKeeper`);
        } else {
          await this.reconcileMeta(entry, r, entryFolder);
          await this.reconcileHidden(entry, r);
        }
        // ---- pages
        const docs = this.pageDocs(r);
        const docIds = new Set(docs.map(d => d.id));
        const knownDocs = (this.E.state.knownDocs ??= {});
        for (const d of docs) {
          if (idx.pages.has(d.id)) {
            const p = idx.pages.get(d.id);
            if (p.parent?.id !== entry.id) continue; // moved between entries: leave it
            if (d.name && d.name !== flag(p, "name") && d.name !== p.name) {
              await p.update({ name: d.name, [`flags.${MODULE_ID}.name`]: d.name }, syncOpt());
            } else if (d.name === flag(p, "name") && p.name !== flag(p, "name") && !this.E.pullOnly && this.inFoundryScope(entry)) {
              await this.pushPageMeta(p); // renamed in Foundry while no sync leader was online
            }
            knownDocs[d.id] = 1;
            continue;
          }
          // linked before but its page is gone: deleted in Foundry while no sync leader was online
          if (knownDocs[d.id] && !this.E.pullOnly) {
            if (get(S.foundryDeleteAction) === "delete") {
              // the record is dropped only once LK confirms; a failure retries next cycle
              await this.pushPageDelete({ name: d.name, flags: { [MODULE_ID]: { documentId: d.id } } }, entry);
              continue;
            }
            delete knownDocs[d.id]; // "keep the LK page": import it again
          }
          // a document hidden in LK (GM-only) becomes a page players can't see, whatever the entry
          // allows; if its visibility can't be read, fail closed (GM-only until a later check says otherwise)
          let docHidden;
          try { docHidden = !!(await this.client.getDocument(r.id, d.id)).isHidden; } catch { docHidden = true; }
          const [page] = await entry.createEmbeddedDocuments("JournalEntryPage", [{
            name: d.name || r.name, type: "text", text: { content: "", format: CONST.JOURNAL_ENTRY_PAGE_FORMATS.HTML },
            ...(docHidden ? { ownership: { default: CONST.DOCUMENT_OWNERSHIP_LEVELS.NONE } } : {}),
            flags: { [MODULE_ID]: { documentId: d.id, name: d.name, version: null, hash: hashString(""), docHidden } },
          }], syncOpt());
          idx.pages.set(d.id, page);
          knownDocs[d.id] = 1;
          createdPages.push(page);
        }
        // pages whose LK document is gone
        for (const p of entry.pages) {
          const did = flag(p, "documentId");
          if (did && !docIds.has(did) && !this.E.pullOnly) { // the one-off copy never deletes
            this.E.log(`LK document of page "${p.name}" in "${entry.name}" was deleted`);
            await this.onLkDeletedPage(p);
          }
        }
      }
      if (entry || folder) known[r.id] = 1;
    }
  }

  /** Rename / move a linked entry or folder to match LK, unless Foundry changed it (then push). */
  async reconcileMeta(doc, r, desiredFolder) {
    const f = flags(doc);
    const update = {};
    const lkRenamed = r.name !== f.name;
    const fRenamed = doc.name !== f.name;
    if (lkRenamed && doc.name !== r.name) {
      if (!fRenamed || get(S.conflictPolicy) === "lk") update.name = r.name;
    }
    if (lkRenamed || update.name) update[`flags.${MODULE_ID}.name`] = r.name;
    if (!lkRenamed && fRenamed && doc.name !== r.name && !this.E.pullOnly && this.E.canPatch("renaming LegendKeeper pages")) {
      // renamed in Foundry while we were away; the baseline is the name actually sent
      const sent = doc.name;
      await this.client.updateResource(r.id, { name: sent });
      r.name = sent;
      update[`flags.${MODULE_ID}.name`] = sent;
    }
    const lkMoved = (r.parentId ?? null) !== (f.parentId ?? null);
    const curFolderId = doc.documentName === "Folder" ? doc.folder?.id ?? null : doc.folder?.id ?? null;
    const wantFolderId = desiredFolder?.id ?? null;
    if (lkMoved) {
      update[`flags.${MODULE_ID}.parentId`] = r.parentId ?? null;
      if (curFolderId !== wantFolderId) update.folder = wantFolderId;
    } else if (curFolderId !== wantFolderId && !this.E.pullOnly) {
      const lkParent = await this.parentResourceFor(doc);
      if (lkParent === undefined || lkParent === (r.parentId ?? null) || lkParent === r.id) {
        // LK placement unchanged: the Foundry folder just needs to follow (e.g. it became a container)
        update.folder = wantFolderId;
      } else {
        // moved in Foundry while we were away
        try {
          const moved = await this.client.moveResource(r.id, lkParent);
          update[`flags.${MODULE_ID}.parentId`] = lkParent;
          if (moved?.rank) update[`flags.${MODULE_ID}.lkRank`] = moved.rank; // the order sync places it
        } catch (err) { this.E.warn(`could not move "${doc.name}" in LegendKeeper`, err); }
      }
    }
    if (Object.keys(update).length) await doc.update(update, syncOpt());
    const recorded = update[`flags.${MODULE_ID}.name`];
    if (recorded !== undefined && doc.name !== recorded && !this.E.pullOnly) this.E.enqueue(`update "${doc.name}"`, () => this.pushMeta(doc));
  }

  /**
   * Follow a document's own hidden flag in LK (a GM-only tab of an otherwise visible page): hidden
   * -> the page gets no player access; visible again -> the page inherits the entry's access.
   * LK only reports this on the full resource, which is fetched at most once a minute per resource.
   */
  async reconcileDocHidden(page, { fresh = false } = {}) {
    const rid = flag(page.parent, "resourceId"), did = flag(page, "documentId");
    if (!rid || !did) return;
    this.docCache ??= new Map();
    let c = this.docCache.get(rid);
    if (fresh || !c || Date.now() - c.t > 60000) {
      try { const res = await this.client.getResource(rid); c = { t: Date.now(), docs: res.documents ?? [], isHidden: !!res.isHidden }; }
      catch (err) { if (err instanceof LKError && err.status === 404) return; throw err; }
      this.docCache.set(rid, c);
    }
    // the whole page's visibility first (a sheet-open refresh can run before the next full poll)
    await this.reconcileHidden(page.parent, { isHidden: c.isHidden });
    const d = c.docs.find(x => x.id === did);
    if (!d) return;
    const now = !!d.isHidden, was = flag(page, "docHidden");
    const L = CONST.DOCUMENT_OWNERSHIP_LEVELS;
    let update = null;
    if (now) {
      // enforced on every check, so a grant given to a player later is taken away again
      update = gmOnlyUpdate(page);
      if (update) this.E.log(`"${page.parent.name} / ${page.name}" is hidden in LegendKeeper; removed player access`);
      if (was !== true) (update ??= {})[`flags.${MODULE_ID}.docHidden`] = true;
    } else if (was === true) {
      update = { ...restoreUpdate(page, L.INHERIT), [`flags.${MODULE_ID}.docHidden`]: false };
    } else if (was === undefined) {
      update = { [`flags.${MODULE_ID}.docHidden`]: false };
    }
    if (update) await page.update(update, syncOpt());
  }

  /**
   * Follow LK's hidden flag: hiding a page in LK takes away the player access the import gave
   * (the entry's default ownership); un-hiding gives back the configured import access.
   */
  async reconcileHidden(entry, r) {
    const was = flag(entry, "hidden");
    const now = !!r.isHidden;
    let update = null;
    if (now) {
      update = gmOnlyUpdate(entry);
      if (update) this.E.log(`"${entry.name}" is hidden in LegendKeeper; removed player access`);
      if (was !== true) (update ??= {})[`flags.${MODULE_ID}.hidden`] = true;
    } else if (was === true) {
      update = { ...restoreUpdate(entry, Number(get(S.playerOwnership) ?? 0)), [`flags.${MODULE_ID}.hidden`]: false };
    } else if (was === undefined) {
      update = { [`flags.${MODULE_ID}.hidden`]: false };
    }
    if (update) await entry.update(update, syncOpt());
  }

  /**
   * LK parent for a Foundry entry/folder, based on where it sits. Creates the LK resource of an
   * unlinked parent folder on the way. Returns null for the LK root (or the configured root id).
   */
  async parentResourceFor(doc) {
    const root = get(S.lkRootId) || null;
    const folder = doc.folder;
    const syncRoot = this.syncFolder();
    if (!folder || (syncRoot && folder.id === syncRoot.id)) return root;
    const own = flag(folder, "resourceId");
    // An entry that is its own folder's content: its LK parent is the folder's parent.
    if (doc.documentName === "JournalEntry" && own && own === flag(doc, "resourceId")) return this.parentResourceFor(folder);
    if (own) return own;
    if (!this.inFoundryScope(folder)) return root;
    return this.pushFolderCreate(folder);
  }

  // ------------------------------------------------------------ LK deletions

  async applyLkDeletions(scope) {
    const action = get(S.lkDeleteAction);
    const idx = this.index();
    const known = (this.E.state.known ??= {});
    const gone = rid => !scope.inScope.has(rid);
    for (const [rid, entry] of idx.entries) {
      if (!gone(rid)) continue;
      if (!this.inFoundryScope(entry)) { delete known[rid]; continue; } // excluded: leave it alone
      this.E.log(`"${entry.name}" was deleted in (or moved out of) LegendKeeper`);
      delete known[rid];
      if (action === "ignore") { await entry.update({ [`flags.${MODULE_ID}.exclude`]: true, [`flags.${MODULE_ID}.-=resourceId`]: null }, syncOpt()); await this.unlinkPages(entry); continue; }
      if (action === "delete") { await entry.delete(syncOpt()); continue; }
      const archive = await this.archiveFolder();
      await entry.update({ folder: archive.id, [`flags.${MODULE_ID}.exclude`]: true, [`flags.${MODULE_ID}.-=resourceId`]: null }, syncOpt());
      await this.unlinkPages(entry);
    }
    // decide scope before changing anything, then go deepest-first so a parent is handled after
    // its child folders (which may be deleted, leaving it empty)
    const goneFolders = [...idx.folders].filter(([rid]) => gone(rid))
      .map(([rid, folder]) => ({ rid, folder, inScope: this.inFoundryScope(folder) }))
      .sort((a, b) => b.folder.depth - a.folder.depth);
    for (const { rid, folder, inScope } of goneFolders) {
      if (!inScope) { delete known[rid]; continue; } // excluded/out of scope: leave it alone
      delete known[rid];
      if (action === "delete" && !folder.contents.length && !folder.children.length) await folder.delete(syncOpt());
      // kept in Foundry: exclude it, or the offline-create pass would upload it again as new
      else await folder.update({ [`flags.${MODULE_ID}.-=resourceId`]: null, [`flags.${MODULE_ID}.exclude`]: true }, syncOpt());
    }
  }

  /** Drop the LK document links of an entry's pages (the entry itself was unlinked). */
  async unlinkPages(entry) {
    const ups = entry.pages.filter(p => flag(p, "documentId")).map(p => ({
      _id: p.id, [`flags.${MODULE_ID}.-=documentId`]: null, [`flags.${MODULE_ID}.-=version`]: null,
      [`flags.${MODULE_ID}.-=initialPending`]: null, [`flags.${MODULE_ID}.-=initialSent`]: null,
    }));
    for (const u of ups) delete this.E.state.knownDocs?.[entry.pages.get(u._id).flags[MODULE_ID].documentId];
    if (ups.length) await entry.updateEmbeddedDocuments("JournalEntryPage", ups, syncOpt());
  }

  async archiveFolder() {
    let f = game.folders.find(x => x.type === "JournalEntry" && x.name === ARCHIVE_FOLDER && !x.folder);
    if (!f) f = await Folder.create({ name: ARCHIVE_FOLDER, type: "JournalEntry", color: "#5a1a1a" }, syncOpt());
    return f;
  }

  async onLkDeletedPage(page) {
    if (this.E.state.knownDocs) delete this.E.state.knownDocs[flag(page, "documentId")];
    const action = get(S.lkDeleteAction);
    if (action === "delete") return page.delete(syncOpt());
    return page.update({ [`flags.${MODULE_ID}.-=documentId`]: null, [`flags.${MODULE_ID}.exclude`]: true }, syncOpt());
  }

  // ------------------------------------------------------------ Foundry offline changes

  async pushOfflineChanges(scope, initial, { deletions = true } = {}) {
    const idx = this.index();
    const known = (this.E.state.known ??= {});
    // deleted in Foundry while offline: known, still in LK, no entry or folder
    // deepest first, so a deleted folder's children go before the folder itself (no HAS_CHILDREN)
    const depth = rid => { let d = 0; for (let r = scope.inScope.get(rid); r?.parentId && scope.inScope.has(r.parentId); r = scope.inScope.get(r.parentId)) d++; return d; };
    const missing = [];
    for (const rid of deletions ? Object.keys(known) : []) {
      if (!scope.inScope.has(rid)) { delete known[rid]; continue; }
      if (idx.entries.has(rid) || idx.folders.has(rid)) continue;
      missing.push(rid);
    }
    for (const rid of missing.sort((a, b) => depth(b) - depth(a))) await this.deleteLkResource(rid, scope.inScope.get(rid)?.name);
    // folders and entries created in Foundry while offline (and everything on the first run), in
    // the order Foundry shows them so LK's order starts out close to it (the order sync fixes the rest)
    let pushed = 0;
    for (const f of displaySorted(game.folders.filter(f => f.type === "JournalEntry" && !flag(f, "resourceId") && this.inFoundryScope(f)))) {
      if (flag(f, "resourceId")) continue; // created on the way, as the parent of an earlier one
      await this.pushFolderCreate(f); pushed++;
    }
    const fresh = new Set(game.journal.filter(e => !flag(e, "resourceId") && this.inFoundryScope(e)));
    for (const e of [...displaySorted(fresh), ...game.journal.filter(e => !fresh.has(e))]) {
      if (!this.inFoundryScope(e)) continue;
      if (!flag(e, "resourceId")) { await this.pushEntryCreate(e); pushed++; continue; }
      for (const p of e.pages) {
        if (!this.syncable(p) || flag(p, "exclude")) continue;
        if (!flag(p, "documentId")) await this.pushPageCreate(p);
      }
    }
    return pushed;
  }

  async deleteLkResource(rid, name) {
    const known = (this.E.state.known ??= {});
    if (get(S.foundryDeleteAction) !== "delete") { delete known[rid]; return; }
    try {
      await this.client.deleteResource(rid);
      this.E.log(`deleted "${name ?? rid}" in LegendKeeper (deleted in Foundry)`);
      delete known[rid];
    } catch (err) {
      if (err instanceof LKError && (err.code === "NOT_FOUND" || err.code === "ALREADY_DELETED")) { delete known[rid]; return; }
      if (err instanceof LKError && err.code === "HAS_CHILDREN") {
        // still has children in LK: keep it; it re-imports as a folder
        delete known[rid];
        this.E.log(`"${name ?? rid}" still has children in LegendKeeper, so it was not deleted there`);
        return;
      }
      throw err;
    }
  }

  // ------------------------------------------------------------ content

  async checkContent(budget, idx, ctx, skip = new Set()) {
    // pages that don't sync (media pages with that setting off) must not take round-robin slots
    const pages = [...idx.pages.values()].filter(p => !skip.has(p.id) && !flag(p, "exclude") && this.syncable(p) && this.inFoundryScope(p.parent));
    // dirty Foundry pages first (edited while offline / missed hook), then the least recently checked
    const dirty = pages.filter(p => flag(p, "initialPending") || hashString(this.pageSource(p)) !== flag(p, "hash") ||
      (flag(p, "imagePending") && Date.now() - (flag(p, "imageTry") ?? 0) > IMAGE_RETRY_MS) ||
      // Foundry links sent as raw text whose target has since reached LK (see syncPage)
      this.rawLinksDue(p, ctx));
    const rest = pages.filter(p => !dirty.includes(p))
      .sort((a, b) => (this.checked.get(flag(a, "documentId")) ?? 0) - (this.checked.get(flag(b, "documentId")) ?? 0));
    // LK links pulled before their target was in Foundry: point them at the journal entry now (no LK calls)
    for (const p of pages) if (!dirty.includes(p)) await this.relinkFoundry(p, ctx);
    for (const p of dirty) await this.syncPage(p, { ctx });
    for (const p of rest.slice(0, Math.max(0, budget))) await this.syncPage(p, { ctx });
  }

  /** Compare one linked page with LK and move content whichever way is needed. */
  async syncPage(page, { ctx } = {}) {
    const entry = page.parent;
    const rid = flag(entry, "resourceId"), did = flag(page, "documentId");
    if (!rid || !did || !this.syncable(page) || flag(page, "exclude") || !this.inFoundryScope(entry)) return;
    ctx ??= this.converterContext();
    if (isMediaPage(page)) {
      // visibility first; content goes one way: push when the file, caption or name changed in
      // Foundry (or a first upload or image retry is due); LK edits are not pulled
      await this.reconcileDocHidden(page);
      this.checked.set(did, Date.now());
      const f = flags(page);
      const retryImages = !!f.imagePending && Date.now() - (f.imageTry ?? 0) > IMAGE_RETRY_MS;
      if (f.initialPending || retryImages || hashString(this.pageSource(page)) !== f.hash) return this.pushPage(page, { ctx });
      return;
    }
    let lk;
    try { lk = await this.client.getBlocks(rid, did); }
    catch (err) {
      if (err instanceof LKError && err.status === 404) return; // structure pass handles deletions
      throw err;
    }
    this.checked.set(did, Date.now());
    // visibility before any content moves; a new LK version is checked against fresh visibility
    // (read after the blocks), so newly hidden text is never shown to players
    await this.reconcileDocHidden(page, { fresh: lk.version !== flag(page, "version") });
    const f = flags(page);
    const html = page.text?.content ?? "";
    if (f.initialPending) {
      // The first upload never completed. If LK still holds only what we created (empty, or the
      // content we sent), finish it; if someone edited it meanwhile, that's a real conflict.
      const untouched = (f.initialSent ?? [hashString(canonicalBlocks([]))]).includes(hashString(canonicalBlocks(lk.blocks)));
      if (untouched) return this.pushPage(page, { ctx, lkVersion: lk.version });
      return this.resolveConflict(page, lk, ctx);
    }
    // pending images mean the Foundry page holds content LK doesn't have yet: never let LK's
    // placeholder version overwrite it; the upload itself is retried at most every 15 minutes
    const retryImages = !!f.imagePending && Date.now() - (f.imageTry ?? 0) > IMAGE_RETRY_MS;
    const foundryChanged = !!f.imagePending || (hashString(html) !== f.hash && !this.sameAsCache(html, f.blocks, ctx, page));
    const lkChanged = lk.version !== f.version;
    if (f.imagePending && !lkChanged && !retryImages && hashString(html) === f.hash) return;
    if (!foundryChanged && !lkChanged) {
      if (hashString(html) !== f.hash) await page.update({ [`flags.${MODULE_ID}.hash`]: hashString(html) }, syncOpt());
      // Foundry links LK got as raw text (their target wasn't in LK yet) are sent again as LK links.
      // Only when LK is unchanged: after an LK edit the pull comes first and the next check relinks.
      if (this.rawLinksDue(page, ctx)) return this.pushPage(page, { ctx, lkVersion: lk.version, relink: true });
      return;
    }
    if (lkChanged && !foundryChanged) return this.applyLk(page, lk, ctx, { expectHtml: html });
    if (foundryChanged && !lkChanged) return this.pushPage(page, { ctx, lkVersion: lk.version });
    // both changed
    return this.resolveConflict(page, lk, ctx);
  }

  sameAsCache(html, cachedBlocks, ctx, page) {
    if (!cachedBlocks || isMediaPage(page)) return false;
    const blocks = htmlToBlocks(html, { ...ctx, relative: page, cache: indexBlocks(cachedBlocks) });
    return canonicalBlocks(blocks) === canonicalBlocks(cachedBlocks);
  }

  /**
   * Does LK hold Foundry links of this page as raw @UUID text that would now be LK links? That
   * happens when a page was sent before the page it links to (e.g. later in the same first sync).
   * True only when sending the page again would change LK, so a link that converts the same way
   * every time can't make the page look dirty forever.
   */
  rawLinksDue(page, ctx) {
    if (isMediaPage(page) || page.type !== "text") return false;
    const f = flags(page);
    if (!f?.blocks || !f.documentId || f.initialPending) return false;
    if (!resolvableRawLinks(f.blocks, ctx.resolveUuid, page)) return false;
    return !this.sameAsCache(page.text?.content ?? "", f.blocks, ctx, page);
  }

  /**
   * LegendKeeper links pulled into this page while their target had no Foundry entry yet: once it
   * has one, re-render the page from its last LK content so they become Foundry links. Only when
   * the page is unchanged in Foundry since that pull; LK's content is the same either way.
   */
  async relinkFoundry(page, ctx) {
    if (isMediaPage(page) || page.type !== "text") return false;
    const f = flags(page);
    const html = page.text?.content ?? "";
    if (!f?.blocks || f.initialPending || f.imagePending || hashString(html) !== f.hash) return false;
    if (!resolvableLkMentions(html, ctx.mentionUuid)) return false;
    const next = blocksToHtml(f.blocks, ctx);
    if (next === html) return false;
    await page.update({ "text.content": next, [`flags.${MODULE_ID}.hash`]: hashString(next) }, { ...syncOpt(), diff: false, recursive: true });
    const stored = page.text?.content ?? "";
    if (hashString(stored) !== hashString(next)) await page.update({ [`flags.${MODULE_ID}.hash`]: hashString(stored) }, syncOpt());
    this.E.log(`linked "${page.parent.name}${page.parent.pages.size > 1 ? " / " + page.name : ""}" to journal entries that are now synced`);
    return true;
  }

  async pullPage(page, { ctx, force = false, expectHtml, pushed = false } = {}) {
    const rid = flag(page.parent, "resourceId"), did = flag(page, "documentId");
    if (!rid || !did) return;
    expectHtml ??= this.pageSource(page);
    let lk;
    try { lk = await this.client.getBlocks(rid, did); }
    catch (err) { if (err instanceof LKError && err.status === 404) return; throw err; } // gone in LK: the structure pass decides
    this.checked.set(did, Date.now());
    if (force || lk.version !== flag(page, "version")) await this.applyLk(page, lk, ctx ?? this.converterContext(), { expectHtml, pushed });
  }

  /**
   * Write LK content into a page. `expectHtml` is the page HTML the caller based its work on: if
   * the page was edited since (e.g. while a push was in flight), the newer Foundry text is kept.
   * After our own push (`pushed`), LK's version and block ids are recorded and the newer text is
   * pushed next; after a pull, nothing is recorded, so the next check sees both sides changed.
   */
  async applyLk(page, lk, ctx, { expectHtml, pushed = false } = {}) {
    if (isMediaPage(page)) return this.recordMediaPush(page, lk, { expectSource: expectHtml, pushed });
    if (expectHtml !== undefined && (page.text?.content ?? "") !== expectHtml) {
      if (pushed) {
        await page.update({
          [`flags.${MODULE_ID}.version`]: lk.version,
          [`flags.${MODULE_ID}.blocks`]: lk.blocks,
          [`flags.${MODULE_ID}.hash`]: hashString(expectHtml),
        }, syncOpt());
        this.E.debounce(`page:${page.uuid}`, 500, `push "${page.parent.name} / ${page.name}"`, () => this.pushPage(page));
      }
      this.E.log(`"${page.parent.name} / ${page.name}" was edited in Foundry meanwhile; kept the Foundry text`);
      return;
    }
    if (pushed && this.lossy?.has(page.id)) {
      // Some images couldn't be uploaded, so LK got placeholders: record the push but keep the
      // Foundry text (with its images); the upload is retried later (imagePending).
      await page.update({
        [`flags.${MODULE_ID}.version`]: lk.version,
        [`flags.${MODULE_ID}.blocks`]: lk.blocks,
        [`flags.${MODULE_ID}.hash`]: hashString(expectHtml ?? page.text?.content ?? ""),
        [`flags.${MODULE_ID}.imagePending`]: true,
        [`flags.${MODULE_ID}.imageTry`]: Date.now(),
        [`flags.${MODULE_ID}.initialPending`]: false,
        [`flags.${MODULE_ID}.-=initialSent`]: null,
      }, syncOpt());
      this.E.warn(`some images in "${page.parent.name} / ${page.name}" couldn't be uploaded; kept them in Foundry and will retry`);
      return;
    }
    const html = blocksToHtml(lk.blocks, ctx);
    await page.update({
      "text.content": html,
      [`flags.${MODULE_ID}.version`]: lk.version,
      [`flags.${MODULE_ID}.blocks`]: lk.blocks,
      [`flags.${MODULE_ID}.hash`]: hashString(html),
      [`flags.${MODULE_ID}.imagePending`]: false,
      [`flags.${MODULE_ID}.initialPending`]: false,
      [`flags.${MODULE_ID}.-=initialSent`]: null,
    }, { ...syncOpt(), diff: false, recursive: true });
    // Foundry may clean the HTML on save: record the hash of what was stored
    const stored = page.text?.content ?? "";
    if (hashString(stored) !== hashString(html)) await page.update({ [`flags.${MODULE_ID}.hash`]: hashString(stored) }, syncOpt());
    this.E.log(`updated "${page.parent.name}${page.parent.pages.size > 1 ? " / " + page.name : ""}" from LegendKeeper`);
  }

  /** Convert a page's HTML to LK blocks, uploading local images as LK assets. */
  async pageBlocks(page, ctx) {
    const f = flags(page);
    const blocks = isMediaPage(page)
      ? mediaPageBlocks(page, { absoluteUrl: src => { try { return new URL(src, window.location.href).href; } catch { return src; } } })
      : htmlToBlocks(page.text?.content ?? "", { ...ctx, relative: page, cache: indexBlocks(f.blocks ?? []) });
    const urls = collectImageUrls(blocks);
    const map = new Map();
    for (const u of urls) map.set(u, await this.E.assetUrl(u));
    // an image that couldn't be uploaded becomes a placeholder in LK only; see applyLk
    this.lossy ??= new Set();
    if ([...map.values()].some(v => !v)) this.lossy.add(page.id); else this.lossy.delete(page.id);
    return mapImageUrls(blocks, u => map.get(u) ?? null);
  }

  /**
   * `relink`: a push only to turn raw links into LK links (Foundry's text is unchanged), so an LK
   * edit that lands meanwhile is pulled rather than treated as a conflict; the next check relinks.
   */
  async pushPage(page, { ctx, lkVersion, pushOnly = false, relink = false } = {}) {
    const entry = page.parent;
    if (flag(page, "exclude") || !this.inFoundryScope(entry)) return;
    const rid = flag(entry, "resourceId"), did = flag(page, "documentId");
    if (!rid) return this.pushEntryCreate(entry);
    if (!did) return this.pushPageCreate(page);
    if (!this.syncable(page)) return;
    ctx ??= this.converterContext();
    const html = this.pageSource(page);
    const f = flags(page);
    const media = isMediaPage(page);
    const blocks = await this.pageBlocks(page, ctx);
    if (!media && f.blocks && !this.lossy?.has(page.id) && canonicalBlocks(blocks) === canonicalBlocks(f.blocks)) {
      await page.update({ [`flags.${MODULE_ID}.hash`]: hashString(html) }, syncOpt());
      return;
    }
    let res;
    try {
      // media pages are one way: Foundry's file replaces whatever the LK document holds
      res = await this.client.putBlocks(rid, did, blocks, media ? undefined : (lkVersion ?? f.version ?? undefined));
    } catch (err) {
      if (err instanceof LKError && (err.status === 412 || err.code === "VERSION_MISMATCH")) {
        if (pushOnly) { this.E.warn(`"${entry.name} / ${page.name}" changed in LegendKeeper meanwhile; not copied`); return; }
        const lk = await this.client.getBlocks(rid, did);
        if (relink) return this.applyLk(page, lk, ctx, { expectHtml: html });
        return this.resolveConflict(page, lk, ctx);
      }
      throw err;
    }
    // LK assigns ids to new blocks: write them back so the next round-trip keeps them
    const lk = res?.blocks ? res : await this.client.getBlocks(rid, did);
    await this.applyLk(page, lk, ctx, { expectHtml: html, pushed: true });
    this.E.log(`pushed "${entry.name}${entry.pages.size > 1 ? " / " + page.name : ""}" to LegendKeeper`);
  }

  /**
   * After a media page was pushed (or its LK document read): record LK's version and blocks. The
   * page's content is never replaced from LK. If the page changed while the push was in flight,
   * the newer file goes next.
   */
  async recordMediaPush(page, lk, { expectSource, pushed = false } = {}) {
    const update = { [`flags.${MODULE_ID}.version`]: lk.version, [`flags.${MODULE_ID}.blocks`]: lk.blocks };
    if (pushed) {
      update[`flags.${MODULE_ID}.hash`] = hashString(expectSource ?? this.pageSource(page));
      update[`flags.${MODULE_ID}.initialPending`] = false;
      update[`flags.${MODULE_ID}.-=initialSent`] = null;
      // the image couldn't be uploaded, so LK got a placeholder: retry later, as for text pages
      const lossy = !!this.lossy?.has(page.id);
      update[`flags.${MODULE_ID}.imagePending`] = lossy;
      if (lossy) {
        update[`flags.${MODULE_ID}.imageTry`] = Date.now();
        this.E.warn(`the image of "${page.parent.name} / ${page.name}" couldn't be uploaded; will retry`);
      }
    }
    await page.update(update, syncOpt());
    if (pushed && expectSource !== undefined && this.pageSource(page) !== expectSource) {
      this.E.debounce(`page:${page.uuid}`, 500, `push "${page.parent.name} / ${page.name}"`, () => this.pushPage(page));
    }
  }

  /**
   * Both sides changed a page. The winner (`conflictPolicy`) becomes the synced text; the other
   * version is kept as an extra GM-only page excluded from sync, flagged `conflict` so the status
   * panel can list it and offer "keep this one".
   */
  async resolveConflict(page, lk, ctx) {
    const policy = get(S.conflictPolicy);
    const entry = page.parent;
    this.E.warn(`"${entry.name} / ${page.name}" changed in both Foundry and LegendKeeper; ${policy === "lk" ? "LegendKeeper" : "Foundry"} wins`);
    const keepCopy = (source, content) => entry.createEmbeddedDocuments("JournalEntryPage", [{
      name: `${page.name} (${source === "foundry" ? "Foundry" : "LegendKeeper"} copy ${new Date().toLocaleString()})`, type: "text",
      text: { content, format: CONST.JOURNAL_ENTRY_PAGE_FORMATS.HTML },
      // a backup for the GM to review: never visible to players, whatever the entry allows
      ownership: { default: CONST.DOCUMENT_OWNERSHIP_LEVELS.NONE }, // no player grants copied over
      sort: page.sort + 1,
      flags: { [MODULE_ID]: { exclude: true, conflict: { pageId: page.id, source, at: Date.now() } } },
    }], syncOpt());
    if (policy === "foundry") {
      // keep LegendKeeper's text as the copy, then push the Foundry text over it
      await keepCopy("lk", blocksToHtml(lk.blocks, ctx));
      await page.update({ [`flags.${MODULE_ID}.version`]: lk.version, [`flags.${MODULE_ID}.blocks`]: lk.blocks }, syncOpt());
      return this.pushPage(page, { ctx, lkVersion: lk.version });
    }
    // keep the Foundry text as the copy, then take LK's version
    const mine = page.text?.content ?? "";
    await keepCopy("foundry", mine);
    await this.applyLk(page, lk, ctx, { expectHtml: mine });
  }

  // ------------------------------------------------------------ Foundry -> LK pushes

  async pushFolderCreate(folder) {
    const existing = flag(folder, "resourceId");
    if (existing) return existing;
    if (!this.inFoundryScope(folder)) return get(S.lkRootId) || null;
    const parentId = await this.parentResourceFor(folder);
    const id = flag(folder, "pendingId") ?? newLkId();
    if (!flag(folder, "pendingId")) await folder.update({ [`flags.${MODULE_ID}.pendingId`]: id }, syncOpt());
    const r = await this.createResourceIdempotent({ id, name: folder.name, ...(parentId ? { parentId } : {}), ...(get(S.createHidden) ? { isHidden: true } : {}) });
    await folder.update({
      [`flags.${MODULE_ID}.resourceId`]: r.id, [`flags.${MODULE_ID}.name`]: r.name,
      [`flags.${MODULE_ID}.parentId`]: parentId ?? null, [`flags.${MODULE_ID}.-=pendingId`]: null,
      [`flags.${MODULE_ID}.fCreated`]: true, // its place comes from Foundry (see order-sync.js)
    }, syncOpt());
    (this.E.state.known ??= {})[r.id] = 1;
    this.E.log(`created LegendKeeper page "${folder.name}" for folder`);
    return r.id;
  }

  /** Create (or recover an earlier attempt's) resource. `_recovered` is set when it already existed. */
  async createResourceIdempotent(params) {
    let r;
    try {
      r = await this.client.createResource(params, `fk-${params.id}`);
      if (!r._replay) return r;
    } catch (err) {
      if (!(err instanceof LKError && err.code === "DUPLICATE_ID")) throw err;
      r = await this.client.getResource(params.id);
    }
    Object.defineProperty(r, "_recovered", { value: true, enumerable: false });
    return r;
  }

  async pushEntryCreate(entry) {
    if (flag(entry, "resourceId") || !this.inFoundryScope(entry)) return;
    if (flag(entry, "templateId")) return this.pushEntryFromTemplate(entry);
    const ctx = this.converterContext();
    const parentId = await this.parentResourceFor(entry);
    const id = flag(entry, "pendingId") ?? newLkId();
    if (!flag(entry, "pendingId")) await entry.update({ [`flags.${MODULE_ID}.pendingId`]: id }, syncOpt());
    const pages = entry.pages.contents.filter(p => this.syncable(p) && !flag(p, "exclude")).sort((a, b) => a.sort - b.sort);
    const first = pages.slice(0, 5);
    const documents = [];
    const snapshots = new Map();
    for (const p of first) {
      snapshots.set(p.id, this.pageSource(p));
      documents.push({ type: "page", name: p.name.slice(0, 500) || "Main", blocks: await this.pageBlocks(p, ctx) });
    }
    const r = await this.createResourceIdempotent({
      id, name: entry.name, ...(parentId ? { parentId } : {}),
      ...(get(S.createHidden) ? { isHidden: true } : {}),
      ...(documents.length ? { documents } : {}),
    });
    await entry.update({
      [`flags.${MODULE_ID}.resourceId`]: r.id, [`flags.${MODULE_ID}.name`]: r.name,
      [`flags.${MODULE_ID}.parentId`]: parentId ?? null, [`flags.${MODULE_ID}.-=pendingId`]: null,
      [`flags.${MODULE_ID}.fCreated`]: true, // its place comes from Foundry (see order-sync.js)
    }, syncOpt());
    (this.E.state.known ??= {})[r.id] = 1;
    // link pages to the created documents (same order), then pull them back for block ids
    const docs = (r.documents ?? []).filter(d => PAGE_DOC_TYPES.has(d.type));
    // link every page to its document first, so a failure below can't leave documents unclaimed
    const n = Math.min(first.length, docs.length);
    const links = [];
    for (let i = 0; i < n; i++) {
      links.push({ _id: first[i].id, [`flags.${MODULE_ID}.documentId`]: docs[i].id, [`flags.${MODULE_ID}.name`]: docs[i].name, [`flags.${MODULE_ID}.initialPending`]: true,
        [`flags.${MODULE_ID}.initialSent`]: [hashString(canonicalBlocks(documents[i].blocks))] });
      (this.E.state.knownDocs ??= {})[docs[i].id] = 1;
    }
    if (links.length) await entry.updateEmbeddedDocuments("JournalEntryPage", links, syncOpt());
    await this.E.saveState();
    for (let i = 0; i < n; i++) {
      if (r._recovered) {
        // an earlier attempt created the resource with an older draft: upload the current text
        await this.pushPage(first[i], { ctx: this.converterContext() });
      } else {
        await this.pullPage(first[i], { ctx: this.converterContext(), force: true, expectHtml: snapshots.get(first[i].id), pushed: true });
      }
    }
    for (const p of pages.slice(5)) await this.pushPageCreate(p);
    this.E.log(`created LegendKeeper page "${entry.name}"`);
  }

  /**
   * A new entry the GM made from an LK template (flags.foundrykeeper.templateId, set in the create
   * dialog): LK copies the template into a new page, then its documents become this entry's pages.
   */
  async pushEntryFromTemplate(entry) {
    const templateId = flag(entry, "templateId");
    // from-template can't create a hidden page, so hiding it takes a PATCH (relay). Without one, a
    // GM who hides new pages gets a plain hidden page rather than a template copy players can see.
    if (get(S.createHidden) && !this.E.canPatch("hiding pages made from LegendKeeper templates")) {
      this.E.warn(`"${entry.name}": made a blank hidden page instead of using the template (needs the relay)`);
      await entry.update({ [`flags.${MODULE_ID}.-=templateId`]: null }, syncOpt());
      return this.pushEntryCreate(entry);
    }
    const parentId = await this.parentResourceFor(entry);
    const id = flag(entry, "pendingId") ?? newLkId();
    if (!flag(entry, "pendingId")) await entry.update({ [`flags.${MODULE_ID}.pendingId`]: id }, syncOpt());
    let r;
    try {
      r = await this.client.createResourceFromTemplate({ templateId, id, name: entry.name.slice(0, 500) || "Untitled", ...(parentId ? { parentId } : {}) }, `fk-${id}`);
    } catch (err) {
      if (err instanceof LKError && err.code === "DUPLICATE_ID") r = await this.client.getResource(id);
      else if (err instanceof LKError && (err.status === 404 || err.status === 400)) {
        // the template is gone (or no longer a template): fall back to a plain page
        this.E.warn(`LegendKeeper template for "${entry.name}" not found; creating a blank page instead`, err);
        await entry.update({ [`flags.${MODULE_ID}.-=templateId`]: null }, syncOpt());
        return this.pushEntryCreate(entry);
      } else throw err;
    }
    if (get(S.createHidden) && !r.isHidden) {
      await this.client.updateResource(r.id, { isHidden: true });
    }
    await entry.update({
      [`flags.${MODULE_ID}.resourceId`]: r.id, [`flags.${MODULE_ID}.name`]: r.name,
      [`flags.${MODULE_ID}.parentId`]: parentId ?? null, [`flags.${MODULE_ID}.-=pendingId`]: null,
      [`flags.${MODULE_ID}.-=templateId`]: null, [`flags.${MODULE_ID}.fCreated`]: true,
    }, syncOpt());
    (this.E.state.known ??= {})[r.id] = 1;
    // the template's documents become pages, filled from LK
    // create every page first, so mentions between the copied documents resolve to their pages
    const knownDocs = (this.E.state.knownDocs ??= {});
    const created = [];
    for (const d of this.pageDocs(r)) {
      let docHidden;
      try { docHidden = !!(await this.client.getDocument(r.id, d.id)).isHidden; } catch { docHidden = true; }
      const [page] = await entry.createEmbeddedDocuments("JournalEntryPage", [{
        name: d.name || r.name, type: "text", text: { content: "", format: CONST.JOURNAL_ENTRY_PAGE_FORMATS.HTML },
        ...(docHidden ? { ownership: { default: CONST.DOCUMENT_OWNERSHIP_LEVELS.NONE } } : {}),
        flags: { [MODULE_ID]: { documentId: d.id, name: d.name, version: null, hash: hashString(""), docHidden } },
      }], syncOpt());
      knownDocs[d.id] = 1;
      created.push(page);
    }
    await this.E.saveState();
    const ctx = this.converterContext();
    for (const page of created) await this.pullPage(page, { ctx, force: true });
    // pages the GM already added before the sync ran (rare) are pushed as extra documents
    for (const p of entry.pages) if (p.type === "text" && !flag(p, "documentId") && !flag(p, "exclude")) await this.pushPageCreate(p);
    this.E.log(`created LegendKeeper page "${entry.name}" from a template`);
  }

  async pushPageCreate(page) {
    const entry = page.parent;
    if (!this.syncable(page) || flag(page, "documentId") || flag(page, "exclude") || !this.inFoundryScope(entry)) return;
    const rid = flag(entry, "resourceId");
    if (!rid) return this.pushEntryCreate(entry);
    const ctx = this.converterContext();
    // A new LK resource's default blank "Main" document is unused if no page is linked to it yet.
    const r = await this.client.getResource(rid);
    const linked = new Set(entry.pages.map(p => flag(p, "documentId")).filter(Boolean));
    const blank = (r.documents ?? []).find(d => d.type === "blank" && !linked.has(d.id));
    let docId;
    if (blank) {
      docId = blank.id;
      if (page.name && page.name !== blank.name && this.client.canPatch) await this.client.updateDocument(rid, docId, { name: page.name.slice(0, 500) });
    } else {
      const d = await this.client.createDocument(rid, { name: page.name.slice(0, 500) || "Page", type: "page" }, `fk-${page.uuid.replace(/[^A-Za-z0-9._-]/g, "-")}`);
      docId = d.id;
    }
    // initialPending: the LK document exists but our first upload hasn't been confirmed yet
    const html = this.pageSource(page);
    const blocks = await this.pageBlocks(page, ctx);
    // initialSent: what LK may hold if only we touched it (the new empty document, or our upload)
    await page.update({ [`flags.${MODULE_ID}.documentId`]: docId, [`flags.${MODULE_ID}.name`]: page.name, [`flags.${MODULE_ID}.version`]: null, [`flags.${MODULE_ID}.initialPending`]: true,
      [`flags.${MODULE_ID}.initialSent`]: [hashString(canonicalBlocks([])), hashString(canonicalBlocks(blocks))] }, syncOpt());
    (this.E.state.knownDocs ??= {})[docId] = 1;
    const res = await this.client.putBlocks(rid, docId, blocks);
    await this.applyLk(page, res?.blocks ? res : await this.client.getBlocks(rid, docId), ctx, { expectHtml: html, pushed: true });
  }

  async pushPageMeta(page) {
    const rid = flag(page.parent, "resourceId"), did = flag(page, "documentId");
    if (!rid || !did) return;
    if (page.name !== flag(page, "name") && this.E.canPatch("renaming LegendKeeper pages")) {
      const sent = page.name; // the baseline is the name actually sent; a rename meanwhile stays pending
      await this.client.updateDocument(rid, did, { name: sent.slice(0, 500) || "Page" });
      await page.update({ [`flags.${MODULE_ID}.name`]: sent }, syncOpt());
      if (page.name !== sent) this.E.enqueue(`rename page "${page.name}"`, () => this.pushPageMeta(page));
    }
  }

  async pushPageDelete(pageData, entry) {
    const rid = flag(entry, "resourceId"), did = pageData?.flags?.[MODULE_ID]?.documentId;
    const forget = () => { if (did && this.E.state.knownDocs) delete this.E.state.knownDocs[did]; };
    // excluded page or entry (or outside the synced folder): leave the LK copy alone
    if (pageData?.flags?.[MODULE_ID]?.exclude || !this.inFoundryScope(entry)) { forget(); return; }
    if (!rid || !did || get(S.foundryDeleteAction) !== "delete") { forget(); return; }
    try { await this.client.deleteDocument(rid, did); this.E.log(`deleted LK document "${pageData.name}"`); }
    catch (err) { if (!(err instanceof LKError && (err.status === 404 || err.code === "ALREADY_DELETED"))) throw err; }
    forget(); // only once LK confirmed (or the document was already gone)
  }

  /** Entry or folder renamed / moved in Foundry. */
  async pushMeta(doc) {
    const rid = flag(doc, "resourceId");
    if (!rid) {
      if (!this.inFoundryScope(doc)) return;
      return doc.documentName === "Folder" ? this.pushFolderCreate(doc) : this.pushEntryCreate(doc);
    }
    if (flag(doc, "exclude")) return;
    if (!this.inFoundryScope(doc)) {
      // moved out of the synced folder: unlink (keeps the LK page)
      await doc.update({ [`flags.${MODULE_ID}.-=resourceId`]: null }, syncOpt());
      if (doc.documentName === "JournalEntry") await this.unlinkPages(doc);
      delete this.E.state.known?.[rid];
      return;
    }
    const update = {};
    let sentName = null;
    if (doc.name !== flag(doc, "name") && this.E.canPatch("renaming LegendKeeper pages")) {
      sentName = doc.name; // the baseline is the name actually sent; a rename meanwhile stays pending
      await this.client.updateResource(rid, { name: sentName });
      update[`flags.${MODULE_ID}.name`] = sentName;
      // keep a container folder and its content entry in step
      const twin = doc.documentName === "Folder" ? game.journal.find(e => flag(e, "resourceId") === rid)
        : game.folders.find(f => f.type === "JournalEntry" && flag(f, "resourceId") === rid);
      if (twin && twin.name !== sentName) await twin.update({ name: sentName, [`flags.${MODULE_ID}.name`]: sentName }, syncOpt());
    }
    const parent = await this.parentResourceFor(doc);
    if (parent !== undefined && parent !== (flag(doc, "parentId") ?? null) && parent !== rid) {
      const moved = await this.client.moveResource(rid, parent);
      update[`flags.${MODULE_ID}.parentId`] = parent;
      if (moved?.rank) update[`flags.${MODULE_ID}.lkRank`] = moved.rank; // the order sync places it
    }
    if (Object.keys(update).length) await doc.update(update, syncOpt());
    if (sentName !== null && doc.name !== sentName) this.E.enqueue(`update "${doc.name}"`, () => this.pushMeta(doc));
  }

  async pushDelete(docData, kind) {
    const rid = docData?.flags?.[MODULE_ID]?.resourceId;
    if (!rid) return;
    // excluded (itself or via a folder), or outside the synced folder: leave the LK page alone
    const parent = docData.folder ? game.folders.get(docData.folder) : null;
    const excludedByFolder = parent && [parent, ...(parent.ancestors ?? [])].some(f => flag(f, "exclude"));
    const root = this.syncFolder();
    // (a parent folder deleted in the same operation can't be checked any more: treat it as in scope)
    const outside = root && (docData.folder ? (parent && parent.id !== root.id && !parent.ancestors.some(a => a.id === root.id)) : true);
    if (docData.flags?.[MODULE_ID]?.exclude || excludedByFolder || outside) {
      delete this.E.state.known?.[rid];
      await this.E.saveState();
      return;
    }
    // the resource may still be represented by its twin (folder <-> content entry)
    const twin = kind === "Folder" ? game.journal.find(e => flag(e, "resourceId") === rid)
      : game.folders.find(f => f.type === "JournalEntry" && flag(f, "resourceId") === rid);
    if (twin) return;
    await this.deleteLkResource(rid, docData.name);
    await this.E.saveState();
  }
}

/**
 * Ownership changes that make a document GM-only: no default access and no player grants. The
 * player grants taken away are remembered (flags.foundrykeeper.revoked) so un-hiding can restore
 * them. Returns null when the document is already GM-only.
 */
function gmOnlyUpdate(doc) {
  const NONE = CONST.DOCUMENT_OWNERSHIP_LEVELS.NONE;
  const own = doc.ownership ?? {};
  const update = {};
  const revoked = { ...(doc.flags?.[MODULE_ID]?.revoked ?? {}) };
  // (a page's default may be INHERIT, which would pass the entry's access through)
  if ((own.default ?? CONST.DOCUMENT_OWNERSHIP_LEVELS.INHERIT) !== NONE) update["ownership.default"] = NONE;
  for (const [uid, level] of Object.entries(own)) {
    if (uid === "default" || level <= NONE) continue;
    const user = game.users.get(uid);
    if (user?.isGM) continue;
    revoked[uid] = level;
    update[`ownership.${uid}`] = NONE;
  }
  if (!Object.keys(update).length) return null;
  update[`flags.${MODULE_ID}.revoked`] = revoked;
  return update;
}

/** Undo gmOnlyUpdate: the given default access, and the player grants it took away. */
function restoreUpdate(doc, defaultLevel) {
  const update = { "ownership.default": defaultLevel };
  for (const [uid, level] of Object.entries(doc.flags?.[MODULE_ID]?.revoked ?? {})) update[`ownership.${uid}`] = level;
  update[`flags.${MODULE_ID}.-=revoked`] = null;
  return update;
}
