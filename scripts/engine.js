/**
 * The sync engine: decides which GM client runs the sync, owns the LK client, serialises all
 * sync work through one queue, polls LK, and routes Foundry document hooks to the sync classes.
 *
 * Exactly one client syncs: the active GM with the lowest user id among GMs that have saved an
 * API key in this browser (they carry the user flag `foundrykeeper.hasKey`; the key itself stays in
 * client storage). Hooks fire on every client, so the leader sees changes made by anyone.
 */
import { MODULE_ID, syncOpt, S, get, set, flag } from "./settings.js";
import { LKClient, LKError } from "./lk-client.js";
import { JournalSync } from "./journal-sync.js";
import { MapSync } from "./map-sync.js";
import { CalendarSync } from "./calendar-sync.js";
import { fitLkImage } from "./geometry.js";
import { dropFlags, mainLevel, sceneImage } from "./compat.js";

const LK_IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
const LK_ASSET_HOST = /^https:\/\/assets\.legendkeeper\.com\//;

export class SyncEngine {
  constructor() {
    this.client = null;
    this.journals = new JournalSync(this);
    this.maps = new MapSync(this);
    this.calendar = new CalendarSync(this);
    this.state = { known: {}, knownDocs: {}, knownFeatures: {}, knownScenes: {}, assets: {} };
    this.running = false;
    this.timer = null;
    this.chain = Promise.resolve();
    this.pending = 0;
    this.debounces = new Map();
    /** Tasks waiting in (or running at the head of) the queue, for the status panel. */
    this.queue = [];
    /** Failed tasks, newest last; each keeps its function so it can be retried. */
    this.errors = [];
    this._taskId = 0;
    this.logLines = [];
    this.lastSync = null;
    this.lastError = null;
    this.cycles = 0;
    this._listeners = new Set();
  }

  // ------------------------------------------------------------ logging & status

  log(msg) {
    console.log(`FoundryKeeper | ${msg}`);
    this.logLines.push({ t: Date.now(), msg });
    if (this.logLines.length > 200) this.logLines.shift();
    this.emit();
  }
  warn(msg, err) {
    console.warn(`FoundryKeeper | ${msg}`, err ?? "");
    this.logLines.push({ t: Date.now(), msg: `⚠ ${msg}${err ? `: ${err.message ?? err}` : ""}` });
    this.emit();
  }
  onStatus(fn) { this._listeners.add(fn); return () => this._listeners.delete(fn); }
  emit() { for (const fn of this._listeners) try { fn(this.status()); } catch {} }
  status() {
    return {
      leader: SyncEngine.leader()?.name ?? null,
      isLeader: this.running,
      configured: this.isConfigured(),
      enabled: get(S.enabled),
      lastSync: this.lastSync,
      lastError: this.lastError,
      pending: this.pending,
      queue: this.queue.map(({ id, label, t, running }) => ({ id, label, t, running })),
      waiting: [...this.debounces.keys()].map(k => this._debounceLabels?.get(k) ?? k),
      errors: this.errors.map(({ id, t, label, msg, count }) => ({ id, t, label, msg, count })),
      cycles: this.cycles,
      stats: this.client?.stats ?? null,
      log: this.logLines.slice(-50),
    };
  }

  // ------------------------------------------------------------ leadership

  static hasKey() { return !!game.settings.get(MODULE_ID, S.apiKey); }

  static leader() {
    return game.users
      .filter(u => u.active && u.isGM && u.getFlag(MODULE_ID, "hasKey"))
      .sort((a, b) => a.id.localeCompare(b.id))[0] ?? null;
  }

  isConfigured() { return SyncEngine.hasKey() && !!get(S.projectId); }

  /** Re-evaluate whether this client should run the sync. */
  async refresh() {
    if (!game.user.isGM) return;
    // Advertise a key held in this browser. Only set here, never cleared: the same GM may be logged
    // in from two browsers (one without the key), and toggling the flag from both would ping-pong
    // user updates forever. It's cleared when the key is removed in the settings window.
    const has = SyncEngine.hasKey();
    if (has && !game.user.getFlag(MODULE_ID, "hasKey")) await game.user.setFlag(MODULE_ID, "hasKey", true);
    const shouldRun = has && get(S.enabled) && !!get(S.projectId) && SyncEngine.leader()?.id === game.user.id;
    if (shouldRun && !this.running) this.start();
    else if (!shouldRun && this.running) this.stop();
    else if (shouldRun) {
      this.client = this.makeClient();
      if ((this.state.projectId ?? null) !== get(S.projectId)) this.enqueue("switch project", () => this.cycle({ initial: true }));
      this.reschedule();
    }
    this.emit();
  }

  makeClient() {
    return new LKClient({ apiKey: game.settings.get(MODULE_ID, S.apiKey), projectId: get(S.projectId), relayUrl: get(S.relayUrl) || null });
  }

  /** PATCH needs the relay. Warns once per feature when it is missing. */
  canPatch(what) {
    if (this.client?.canPatch) return true;
    this._relayWarned ??= new Set();
    if (!this._relayWarned.has(what)) {
      this._relayWarned.add(what);
      this.warn(`${what} needs a relay URL (LegendKeeper blocks PATCH from browsers); see the README`);
    }
    return false;
  }

  start() {
    this.client = this.makeClient();
    this.state = SyncEngine.loadState();
    this.running = true;
    this.log(`sync started (this client is the sync leader)`);
    this.enqueue("initial sync", () => this.cycle({ initial: true }));
    this.reschedule();
  }

  stop() {
    this.running = false;
    clearTimeout(this.timer);
    this.timer = null;
    for (const t of this.debounces.values()) clearTimeout(t);
    this.debounces.clear();
    this._debounceLabels?.clear();
    this.log("sync stopped on this client");
  }

  reschedule() {
    clearTimeout(this.timer);
    if (!this.running) return;
    const ms = Math.max(10, Number(get(S.pollSeconds) || 30)) * 1000;
    this.timer = setTimeout(async () => {
      if (!this.running) return;
      if (this.pending === 0) await this.enqueue("poll", () => this.cycle());
      this.reschedule();
    }, ms);
  }

  // ------------------------------------------------------------ queue

  enqueue(label, fn, { force = false } = {}) {
    this.pending++;
    const task = { id: ++this._taskId, label, t: Date.now(), running: false };
    this.queue.push(task);
    this.emit();
    const run = this.chain.then(async () => {
      try {
        if (!this.running && !force) return; // stopped meanwhile: skip, but still release `pending`
        task.running = true;
        this.emit();
        const out = await fn();
        await this.saveState(); // persist inventories (known pages/documents/pins) after every task
        return out;
      }
      catch (err) {
        this.lastError = { t: Date.now(), msg: `${label}: ${err.message ?? err}` };
        this.recordError(label, fn, err, force);
        this.warn(`${label} failed`, err);
        if (err instanceof LKError && (err.status === 401 || err.status === 402 || err.code === "WRONG_PROJECT")) {
          ui.notifications?.error(`FoundryKeeper: LegendKeeper refused the API key (${err.code}). Sync paused.`);
          if (this.running) this.stop();
        }
      } finally {
        this.pending--;
        this.queue.splice(this.queue.indexOf(task), 1);
        this.emit();
      }
    });
    this.chain = run.catch(() => {});
    return run;
  }

  /** Keep a failed task for the status panel (the same failure repeating bumps a counter). */
  recordError(label, fn, err, force) {
    const msg = String(err?.message ?? err);
    const same = this.errors.find(e => e.label === label && e.msg === msg);
    if (same) { same.t = Date.now(); same.count++; same.fn = fn; return; }
    this.errors.push({ id: ++this._taskId, t: Date.now(), label, msg, count: 1, fn, force });
    if (this.errors.length > 50) this.errors.shift();
  }

  /**
   * Run a failed task again. Resolves once it has run; it is listed again if it fails again.
   * `force` runs it even while the sync is stopped (a GM asked for it from the status panel).
   */
  retryError(id, { force = false } = {}) {
    const e = this.errors.find(x => x.id === id);
    if (!e) return null;
    this.dismissError(id);
    return this.enqueue(e.label.endsWith(" (retry)") ? e.label : `${e.label} (retry)`, e.fn, { force: e.force || force });
  }

  dismissError(id) {
    const i = this.errors.findIndex(x => x.id === id);
    if (i >= 0) this.errors.splice(i, 1);
    if (!this.errors.length) this.lastError = null;
    this.emit();
  }

  clearErrors() { this.errors = []; this.lastError = null; this.emit(); }

  /** Coalesce bursts of edits (e.g. typing) into one push per key. */
  debounce(key, ms, label, fn) {
    if (!this.running) return;
    clearTimeout(this.debounces.get(key));
    (this._debounceLabels ??= new Map()).set(key, label);
    this.debounces.set(key, setTimeout(() => { this.debounces.delete(key); this._debounceLabels.delete(key); this.enqueue(label, fn); }, ms));
    this.emit();
  }

  /** A drag in the journal sidebar re-sorts several documents at once: one order pass for the lot. */
  orderChanged() {
    if (!get(S.syncJournals) || !get(S.syncOrder)) return;
    this.debounce("order", 2000, "page order", () => this.journals.syncOrder());
  }

  async cycle({ initial = false } = {}) {
    await this.ensureProject();
    if (get(S.syncJournals)) await this.journals.reconcile({ initial, contentBudget: initial ? 1e9 : 15 });
    if (get(S.syncScenes)) await this.maps.reconcileScenes();
    await this.maps.reconcilePins(initial ? 1e9 : 3);
    try { await this.calendar.reconcile(); } catch (err) { this.warn("calendar sync failed", err); }
    this.cycles++;
    this.lastSync = Date.now();
    this.emit();
  }

  syncNow() { return this.enqueue("manual sync", () => this.cycle({ initial: true })); }

  /** The persisted sync bookkeeping, with every inventory present (paths may run in any order). */
  static loadState() {
    const st = foundry.utils.deepClone(get(S.state) ?? {});
    st.known ??= {}; st.knownDocs ??= {}; st.knownFeatures ??= {}; st.knownScenes ??= {}; st.assets ??= {};
    return st;
  }

  async saveState() {
    const json = JSON.stringify(this.state);
    if (json === this._savedState) return;
    await set(S.state, foundry.utils.deepClone(this.state));
    this._savedState = json; // only once the write succeeded, so a failed save is retried
  }

  // ------------------------------------------------------------ images

  /** LK asset URL for an image referenced from Foundry (uploads it once; cached by source). */
  async assetUrl(src) {
    if (!src) return null;
    if (LK_ASSET_HOST.test(src)) return src;
    this.state.assets ??= {};
    if (this.state.assets[src]) return this.state.assets[src].url;
    try {
      const asset = await this.uploadFromFoundry(src, src.split("/").pop()?.split("?")[0] || "image");
      return asset.url;
    } catch (err) {
      this.warn(`could not upload image ${src}`, err);
      return null;
    }
  }

  /** Fetch an image the Foundry client can read and upload it to LK. Returns the Asset. */
  async uploadFromFoundry(src, name) {
    this.state.assets ??= {};
    const cached = this.state.assets[src];
    // an earlier upload too big for LK to show is uploaded again, shrunk
    if (cached?.id && (cached.unshrinkable || !fitLkImage(cached.width, cached.height))) return cached;
    const url = new URL(src, window.location.href).href;
    const res = await fetch(url, { signal: AbortSignal.timeout(120000) });
    if (!res.ok) throw new Error(`fetching ${src} failed (${res.status})`);
    let blob = await res.blob();
    if (!LK_IMAGE_TYPES.has(blob.type)) blob = await toWebp(blob);
    const shrunk = await shrinkForLk(blob);
    if (shrunk?.blob) {
      blob = shrunk.blob;
      this.log(`shrank ${name} from ${shrunk.from} to ${shrunk.to} pixels so LegendKeeper can show it`);
    }
    const asset = await this.client.uploadImage(blob, name);
    this.state.assets[src] = { id: asset.id, url: asset.url, width: asset.width, height: asset.height };
    if (fitLkImage(asset.width, asset.height)) {
      // couldn't shrink it (e.g. the browser ran out of memory decoding it): say so once, don't retry
      this.state.assets[src].unshrinkable = true;
      this.warn(`${name} is ${asset.width}×${asset.height} pixels, too big for LegendKeeper to show, and could not be shrunk; save a smaller copy`, shrunk?.error);
    }
    await this.saveState();
    return this.state.assets[src];
  }

  /**
   * The links in this world (flags) belong to the project recorded in `state.projectId`. When the
   * configured project differs, every link is removed first, so the new project's sync never reads
   * old ids as deletions. Entries, scenes and notes stay; the next sync links them afresh.
   */
  async ensureProject() {
    const current = get(S.projectId);
    const linkedTo = this.state.projectId ?? null;
    if (linkedTo === current) return;
    // Unlink only on an explicit, confirmed switch: a project is recorded, it differs from the
    // configured one, and none of a sample of existing links resolves in the configured project.
    // Anything else (no record, or links that still resolve) adopts the links; stale ones are then
    // handled by the normal deletion rules, one by one.
    // the calendar link is checked on its own: a world may link a calendar and nothing else
    if (linkedTo) await this.calendar.onProjectChange();
    let reset = false;
    if (linkedTo && SyncEngine.countLinks() > 0) {
      // the most recently changed links are the likeliest to still exist
      const sample = [...game.journal, ...game.scenes, ...game.folders]
        .filter(d => d.flags?.[MODULE_ID]?.resourceId)
        .sort((a, b) => (b._stats?.modifiedTime ?? 0) - (a._stats?.modifiedTime ?? 0))
        .slice(0, 10).map(d => d.flags[MODULE_ID].resourceId);
      reset = true;
      for (const rid of sample) {
        try { await this.client.getResource(rid); reset = false; break; }
        catch (err) { if (!(err instanceof LKError && (err.status === 404 || err.status === 403))) throw err; }
      }
    }
    if (reset) {
      const n = await SyncEngine.resetLinks();
      this.log(`switched LegendKeeper project: unlinked ${n} document(s) from the previous project`);
      await set(S.mapsParentId, "");
      this.state = { projectId: current, known: {}, knownDocs: {}, knownFeatures: {}, knownScenes: {}, assets: {} };
    } else {
      this.state.projectId = current;
    }
    this.journals.docCache?.clear();
    this._savedState = null;
    await this.saveState();
  }


  static LINK_KEYS = ["resourceId", "documentId", "featureId", "pendingId", "version", "blocks", "hash", "name",
    "parentId", "pos", "uri", "mapImage", "bgSrc", "hidden", "docHidden", "target", "importedMap", "initialPending", "initialSent", "imagePending", "imageTry", "revoked", "lkRank", "fSort", "fCreated"];

  static countLinks() {
    const linked = d => !!(d.flags?.[MODULE_ID]?.resourceId || d.flags?.[MODULE_ID]?.documentId || d.flags?.[MODULE_ID]?.featureId);
    let n = game.journal.filter(linked).length + game.folders.filter(linked).length + game.scenes.filter(linked).length;
    for (const e of game.journal) n += e.pages.filter(linked).length;
    for (const sc of game.scenes) n += sc.notes.filter(linked).length;
    return n;
  }

  /** Remove every LK link flag (keeps the user's "exclude" choices). Returns how many documents changed. */
  static async resetLinks() {
    const strip = d => {
      const f = d.flags?.[MODULE_ID];
      if (!f) return null;
      const linked = SyncEngine.LINK_KEYS.filter(k => k in f);
      return linked.length ? { _id: d.id, ...dropFlags(...linked) } : null;
    };
    let n = 0;
    const batch = async (cls, docs, opts = {}) => {
      const ups = docs.map(strip).filter(Boolean);
      if (ups.length) { await cls.updateDocuments(ups, { ...syncOpt(), ...opts }); n += ups.length; }
    };
    await batch(JournalEntry, game.journal.contents);
    await batch(Folder, game.folders.filter(f => f.type === "JournalEntry"));
    await batch(Scene, game.scenes.contents);
    for (const e of game.journal) await batch(JournalEntryPage, e.pages.contents, { parent: e });
    for (const sc of game.scenes) await batch(NoteDocument, sc.notes.contents, { parent: sc });
    return n;
  }

  /** Store a Blob in worlds/<world>/foundrykeeper/ and return its path. */
  async saveToWorld(blob, filename) {
    const FP = foundry.applications.apps.FilePicker.implementation;
    const dir = `worlds/${game.world.id}/foundrykeeper`;
    try { await FP.createDirectory("data", dir, {}); } catch { /* exists */ }
    const file = new File([blob], filename, { type: blob.type });
    const res = await FP.upload("data", dir, file, {}, { notify: false });
    if (!res?.path) throw new Error(`upload of ${filename} to ${dir} failed`);
    return res.path;
  }

  // ------------------------------------------------------------ one-off bulk copies

  /**
   * Copy everything one way, whether or not ongoing sync is enabled: "toLk" seeds a LegendKeeper
   * project from this world, "fromLk" seeds this world from LegendKeeper (pages, and LK maps as
   * new scenes). Runs in this GM's browser with its own API key.
   */
  async bulkCopy(direction, { journals = true, maps = true } = {}) {
    if (!game.user.isGM) throw new Error("only a GM can run a bulk copy");
    if (!this.isConfigured()) throw new Error("connect a LegendKeeper project first");
    // always run against the current settings (they may have changed since the client was made)
    const stats = this.client?.stats;
    this.client = this.makeClient();
    if (stats) this.client.stats = stats;
    if (!this.running) this.state = SyncEngine.loadState();
    return this.enqueue(`copy ${direction === "toLk" ? "Foundry → LegendKeeper" : "LegendKeeper → Foundry"}`, async () => {
      await this.ensureProject();
      const out = {};
      this.log(`bulk copy ${direction === "toLk" ? "Foundry → LegendKeeper" : "LegendKeeper → Foundry"} started`);
      if (direction === "toLk") {
        if (journals) Object.assign(out, await this.journals.bulkToLk());
        if (maps) Object.assign(out, await this.maps.bulkToLk());
      } else {
        let scope;
        if (journals) { const r = await this.journals.bulkFromLk(); scope = r.scope; out.entries = r.entries; }
        if (maps) {
          scope ??= this.journals.computeScope(await this.client.listAllResources());
          Object.assign(out, await this.maps.importLkMaps(scope));
        }
      }
      await this.saveState();
      this.lastSync = Date.now();
      this.log(`bulk copy finished: ${Object.entries(out).map(([k, v]) => `${v} ${k}`).join(", ")}`);
      return out;
    }, { force: true });
  }

  // ------------------------------------------------------------ Foundry hooks

  registerHooks() {
    const guard = (options) => this.running && !options?.[MODULE_ID];
    const J = this.journals, M = this.maps;
    this.calendar.registerHooks();

    Hooks.on("createJournalEntry", (doc, options) => {
      if (!guard(options) || !get(S.syncJournals)) return;
      this.enqueue(`create "${doc.name}"`, () => J.pushEntryCreate(doc));
    });
    Hooks.on("updateJournalEntry", (doc, changes, options) => {
      if (!guard(options) || !get(S.syncJournals)) return;
      if ("name" in changes || "folder" in changes || foundry.utils.hasProperty(changes, `flags.${MODULE_ID}.exclude`)) {
        this.enqueue(`update "${doc.name}"`, () => J.pushMeta(doc));
      }
      if ("sort" in changes || "folder" in changes) this.orderChanged();
    });
    Hooks.on("deleteJournalEntry", (doc, options) => {
      if (!guard(options) || !get(S.syncJournals)) return;
      const data = doc.toObject();
      this.enqueue(`delete "${doc.name}"`, () => J.pushDelete(data, "JournalEntry"));
    });
    Hooks.on("createJournalEntryPage", (page, options) => {
      if (!guard(options) || !get(S.syncJournals) || !J.syncable(page)) return;
      if (!flag(page.parent, "resourceId") || !J.inFoundryScope(page.parent)) return; // the entry create carries its pages
      this.debounce(`page:${page.uuid}`, 1500, `create page "${page.name}"`, () => J.pushPageCreate(page));
    });
    Hooks.on("updateJournalEntryPage", (page, changes, options) => {
      if (!guard(options) || !get(S.syncJournals) || !J.syncable(page) || flag(page, "exclude")) return;
      if (!J.inFoundryScope(page.parent)) return;
      const media = page.type !== "text";
      if (media ? ("src" in changes || "name" in changes || foundry.utils.hasProperty(changes, "image.caption"))
        : foundry.utils.hasProperty(changes, "text.content")) {
        this.debounce(`page:${page.uuid}`, 2500, `push "${page.parent.name} / ${page.name}"`, () => J.pushPage(page));
      }
      if ("name" in changes) this.enqueue(`rename page "${page.name}"`, () => J.pushPageMeta(page));
    });
    Hooks.on("deleteJournalEntryPage", (page, options) => {
      if (!guard(options) || !get(S.syncJournals)) return;
      const data = page.toObject(), entry = page.parent;
      this.enqueue(`delete page "${page.name}"`, () => J.pushPageDelete(data, entry));
    });
    Hooks.on("createFolder", (folder, options) => {
      if (!guard(options) || folder.type !== "JournalEntry" || !get(S.syncJournals)) return;
      this.enqueue(`create folder "${folder.name}"`, () => J.inFoundryScope(folder) && J.pushFolderCreate(folder));
    });
    Hooks.on("updateFolder", (folder, changes, options) => {
      if (!guard(options) || folder.type !== "JournalEntry" || !get(S.syncJournals)) return;
      if ("name" in changes || "folder" in changes) this.enqueue(`update folder "${folder.name}"`, () => J.pushMeta(folder));
      if ("sort" in changes || "folder" in changes) this.orderChanged();
    });
    Hooks.on("deleteFolder", (folder, options) => {
      if (!guard(options) || folder.type !== "JournalEntry" || !get(S.syncJournals)) return;
      const data = folder.toObject();
      // let the deletions of its contents go first
      setTimeout(() => this.enqueue(`delete folder "${folder.name}"`, () => J.pushDelete(data, "Folder")), 3000);
    });

    Hooks.on("createScene", (scene, options) => {
      if (!guard(options) || !get(S.syncScenes)) return;
      this.enqueue(`map for "${scene.name}"`, () => M.pushScene(scene));
    });
    // Foundry v14 keeps a scene's image on its levels, which are documents of their own
    const imageChanged = scene => sceneImage(scene) !== (flag(scene, "bgSrc") ?? null);
    const onLevel = (level, options) => {
      const scene = level.parent;
      if (!guard(options) || !get(S.syncScenes) || game.scenes.get(scene?.id) !== scene || !imageChanged(scene)) return;
      this.enqueue(`map for "${scene.name}"`, () => M.pushScene(scene));
    };
    Hooks.on("createLevel", (level, options) => onLevel(level, options));
    Hooks.on("updateLevel", (level, changes, options) => { if (mainLevel(level.parent)?.id === level.id) onLevel(level, options); });
    Hooks.on("deleteLevel", (level, options) => onLevel(level, options));
    Hooks.on("updateScene", (scene, changes, options) => {
      if (!guard(options) || !get(S.syncScenes)) return;
      const relevant = "name" in changes || foundry.utils.hasProperty(changes, "background.src") ||
        (("levels" in changes || "initialLevel" in changes) && imageChanged(scene)) ||
        foundry.utils.hasProperty(changes, `flags.${MODULE_ID}.exclude`);
      if (relevant) this.enqueue(`map for "${scene.name}"`, () => M.pushScene(scene));
      if ("active" in changes && changes.active && !M.sceneOff(scene)) this.enqueue(`pins for "${scene.name}"`, () => flag(scene, "mapImage") && M.syncPins(scene));
    });
    Hooks.on("deleteScene", (scene, options) => {
      if (!guard(options) || !get(S.syncScenes)) return;
      const data = scene.toObject();
      this.enqueue(`delete map "${scene.name}"`, () => M.deleteScene(data));
    });
    Hooks.on("createNote", (note, options) => {
      if (!guard(options) || !get(S.pushNotes)) return;
      this.enqueue(`pin for note`, () => M.pushNoteCreate(note));
    });
    Hooks.on("updateNote", (note, changes, options) => {
      if (!guard(options) || !get(S.pushNotes)) return;
      if ("x" in changes || "y" in changes || "entryId" in changes || "pageId" in changes) {
        this.debounce(`note:${note.uuid}`, 1000, `move pin`, () => M.pushNoteUpdate(note));
      }
    });
    Hooks.on("deleteNote", (note, options) => {
      if (!guard(options) || !get(S.pushNotes)) return;
      const data = note.toObject(), scene = note.parent;
      this.enqueue(`delete pin`, () => M.pushNoteDelete(data, scene));
    });

    // Opening a synced entry pulls its latest LK content straight away.
    const onOpen = (app) => {
      const entry = app.document ?? app.object;
      if (!this.running || !get(S.syncJournals) || entry?.documentName !== "JournalEntry" || !flag(entry, "resourceId")) return;
      if (!this.journals.inFoundryScope(entry)) return;
      const last = this._opened?.get(entry.id) ?? 0;
      if (Date.now() - last < 10000) return;
      (this._opened ??= new Map()).set(entry.id, Date.now());
      this.enqueue(`refresh "${entry.name}"`, async () => {
        const ctx = this.journals.converterContext();
        for (const p of entry.pages) if (flag(p, "documentId")) await this.journals.syncPage(p, { ctx });
      });
    };
    Hooks.on("renderJournalEntrySheet", onOpen);
    Hooks.on("renderJournalSheet", onOpen);
    // A viewed scene's pins are checked straight away.
    Hooks.on("canvasReady", (canvas) => {
      const scene = canvas.scene;
      if (this.running && scene && flag(scene, "mapImage") && !M.sceneOff(scene)) this.enqueue(`pins for "${scene.name}"`, () => M.syncPins(scene));
    });

    Hooks.on("userConnected", () => this.refresh());
    Hooks.on("updateUser", (user, changes) => {
      if (foundry.utils.hasProperty(changes, `flags.${MODULE_ID}`) || "role" in changes) this.refresh();
    });
  }
}

/**
 * Shrink an image LK accepts but can't show (see fitLkImage). Returns null when it already fits or
 * can't be decoded, { blob, from, to } when shrunk, or { from, error } when shrinking failed.
 */
async function shrinkForLk(blob) {
  let bmp;
  try { bmp = await createImageBitmap(blob); } catch { return null; }
  const fit = fitLkImage(bmp.width, bmp.height);
  const from = `${bmp.width}×${bmp.height}`;
  if (!fit) { bmp.close(); return null; }
  try {
    const canvas = new OffscreenCanvas(fit.width, fit.height);
    const ctx = canvas.getContext("2d");
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(bmp, 0, 0, fit.width, fit.height);
    const out = await canvas.convertToBlob({ type: "image/webp", quality: 0.92 });
    return { blob: out, from, to: `${fit.width}×${fit.height}` };
  } catch (error) {
    return { from, error };
  } finally { bmp.close(); }
}

/** Re-encode an image Blob as WebP (for formats LK does not accept, e.g. AVIF or SVG). */
async function toWebp(blob) {
  let source, w, h;
  try {
    source = await createImageBitmap(blob);
    w = source.width; h = source.height;
  } catch {
    // SVG can't go through createImageBitmap from a Blob in Chromium: decode via an <img>
    const url = URL.createObjectURL(blob);
    try {
      source = new Image();
      source.src = url;
      await source.decode();
      w = source.naturalWidth || 512; h = source.naturalHeight || 512;
      if (blob.type === "image/svg+xml" && Math.max(w, h) < 512) { const k = 512 / Math.max(w, h); w = Math.round(w * k); h = Math.round(h * k); }
    } finally { setTimeout(() => URL.revokeObjectURL(url), 1000); }
  }
  const canvas = new OffscreenCanvas(w, h);
  canvas.getContext("2d").drawImage(source, 0, 0, w, h);
  return canvas.convertToBlob({ type: "image/webp", quality: 0.92 });
}
