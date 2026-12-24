/**
 * Scenes -> LegendKeeper maps (one way), and LK map pins <-> Foundry map notes.
 *
 * Each synced scene gets an LK resource (under a "Foundry Scenes" parent) with one `map`
 * document whose image is the scene background. Renaming the scene or changing its background
 * updates the LK map; edits to the map in LK never change the scene. A Foundry v14 scene with
 * several levels still gets one map, showing the level the scene opens on.
 *
 * Pins on that LK map become Notes on the scene, linked to the synced journal entry of the
 * resource the pin points at. Notes added in Foundry become pins in LK (setting `pushNotes`), and
 * moving either one moves the other.
 */
import { MODULE_ID, syncOpt, S, get, set, flag, flags } from "./settings.js";
import { lkPosToScene, sceneToLkPos, samePos, fitLkImage, realignedNote } from "./geometry.js";
import { newLkId, LKError } from "./lk-client.js";
import { isFeatureHidden } from "./pin-visibility.js";
import { dropFlags, sceneImage, sceneImageData } from "./compat.js";

/** Backgrounds LegendKeeper can't show: videos, and the GPU texture formats Foundry v14 accepts. */
const NOT_AN_IMAGE = /\.(webm|mp4|m4v|ogv|ogg|ktx2|basis)(\?|$)/i;
const DEFAULT_ICON = "icons/svg/book.svg";
const UNLINKED_ICON = "icons/svg/direction.svg";
/** A few LK (FontAwesome) pin glyphs with a natural Foundry core icon. */
const ICONS = {
  "castle": "icons/svg/castle.svg", "chess-rook": "icons/svg/castle.svg", "fort-awesome": "icons/svg/castle.svg",
  "city": "icons/svg/city.svg", "building": "icons/svg/city.svg", "house": "icons/svg/house.svg", "home": "icons/svg/house.svg",
  "skull": "icons/svg/skull.svg", "skull-crossbones": "icons/svg/skull.svg", "dungeon": "icons/svg/cave.svg",
  "mountain": "icons/svg/mountain.svg", "tree": "icons/svg/oak.svg", "anchor": "icons/svg/anchor.svg",
  "beer": "icons/svg/tankard.svg", "beer-mug-empty": "icons/svg/tankard.svg", "crown": "icons/svg/crown.svg",
  "dragon": "icons/svg/dragon.svg", "church": "icons/svg/temple.svg", "place-of-worship": "icons/svg/temple.svg",
  "flag": "icons/svg/hanging-sign.svg", "user": "icons/svg/mystery-man.svg", "person": "icons/svg/mystery-man.svg",
  "coins": "icons/svg/coins.svg", "sword": "icons/svg/sword.svg", "khanda": "icons/svg/sword.svg",
  "campground": "icons/svg/fire.svg", "fire": "icons/svg/fire.svg", "water": "icons/svg/waterfall.svg",
};

export class MapSync {
  constructor(engine) {
    this.E = engine;
    this.cursor = 0;
  }
  get client() { return this.E.client; }

  /** Excluded by the user, or outside the configured scene folder. */
  sceneOff(scene) {
    if (flag(scene, "exclude")) return true;
    const root = get(S.sceneFolderId);
    if (!root) return false;
    const f = scene.folder;
    return !f || (f.id !== root && !f.ancestors.some(a => a.id === root));
  }

  isSyncable(scene) {
    if (this.sceneOff(scene)) return false;
    if (scene.id.startsWith("NUEDEFAULTSCENE")) return false;
    const src = sceneImage(scene);
    return !!src && !NOT_AN_IMAGE.test(src);
  }

  async mapsParent() {
    let id = get(S.mapsParentId);
    if (id) {
      try { await this.client.getResource(id); return id; }
      catch (err) { if (!(err instanceof LKError && err.status === 404)) throw err; }
    }
    const r = await this.client.createResource({ id: newLkId(), name: "Foundry Scenes", iconGlyph: "map" });
    await set(S.mapsParentId, r.id);
    this.E.log(`created "Foundry Scenes" in LegendKeeper`);
    return r.id;
  }

  /** Scene created/renamed/re-backgrounded, or start-up reconcile. */
  async pushScene(scene) {
    if (!this.isSyncable(scene)) return;
    const f = flags(scene);
    let { resourceId, documentId } = f;
    if (resourceId) {
      try { await this.client.getDocument(resourceId, documentId); }
      catch (err) {
        if (err instanceof LKError && err.status === 404) { resourceId = null; }
        else throw err;
      }
    }
    if (!resourceId) {
      const parentId = await this.mapsParent();
      const id = f.pendingId ?? newLkId();
      if (!f.pendingId) await scene.update({ [`flags.${MODULE_ID}.pendingId`]: id }, syncOpt());
      let r;
      try {
        r = await this.client.createResource({ id, name: scene.name, parentId, iconGlyph: "map", documents: [{ type: "map", name: "Map" }] }, `fk-${id}`);
      } catch (err) {
        if (err instanceof LKError && err.code === "DUPLICATE_ID") r = await this.client.getResource(id);
        else throw err;
      }
      resourceId = r.id;
      documentId = r.documents.find(d => d.type === "map" || d.type === "blank")?.id;
      await scene.update({
        [`flags.${MODULE_ID}.resourceId`]: resourceId, [`flags.${MODULE_ID}.documentId`]: documentId,
        // the name LK actually has (a rename made during the request stays pending)
        [`flags.${MODULE_ID}.name`]: r.name, [`flags.${MODULE_ID}.bgSrc`]: null, ...dropFlags("pendingId"),
      }, syncOpt());
      this.E.log(`created LegendKeeper map "${scene.name}"`);
      this.rememberScene(scene);
    }
    if (scene.name !== flag(scene, "name") && this.E.canPatch("renaming LegendKeeper maps")) {
      // a map imported from LK lives in a page that isn't ours: rename only its map document
      const sent = scene.name; // baseline = the name actually sent; a rename meanwhile stays pending
      if (flag(scene, "importedMap")) await this.client.updateDocument(resourceId, documentId, { name: sent.slice(0, 500) });
      else await this.client.updateResource(resourceId, { name: sent });
      await scene.update({ [`flags.${MODULE_ID}.name`]: sent }, syncOpt());
    }
    if (this.needsImage(scene) && this.E.canPatch("setting LegendKeeper map images")) {
      // record the source actually uploaded, so a change made meanwhile is still seen as pending
      const src = sceneImage(scene);
      const asset = await this.E.uploadFromFoundry(src, `${scene.name} (Foundry scene)`);
      const doc = await this.client.updateDocument(resourceId, documentId, { mapImage: { assetId: asset.id } });
      const mi = doc.mapImage;
      await scene.update({
        [`flags.${MODULE_ID}.bgSrc`]: src,
        [`flags.${MODULE_ID}.mapImage`]: { width: mi.width, height: mi.height, bounds: mi.bounds, url: mi.url },
      }, syncOpt());
      this.E.log(`uploaded the background of "${scene.name}" to its LegendKeeper map`);
    }
  }

  /**
   * The LK map needs (re-)uploading: the background changed, or the map was uploaded before
   * FoundryKeeper shrank images too big for LK to show (LK then shows no map at all).
   */
  needsImage(scene) {
    const src = sceneImage(scene);
    if (src !== flag(scene, "bgSrc")) return true;
    const mi = flag(scene, "mapImage");
    if (flag(scene, "importedMap") || !mi || !fitLkImage(mi.width, mi.height)) return false;
    return !this.E.state.assets?.[src]?.unshrinkable;
  }

  async deleteScene(sceneData) {
    const f = sceneData?.flags?.[MODULE_ID] ?? {};
    const rid = f.resourceId;
    if (!rid || f.exclude || get(S.sceneDeleteAction) !== "delete") return;
    // outside the configured scene folder: not synced any more, so leave the LK map alone
    // (a folder deleted in the same operation can't be checked: treat it as in scope)
    const root = get(S.sceneFolderId);
    if (root) {
      const parent = sceneData.folder ? game.folders.get(sceneData.folder) : null;
      const outside = sceneData.folder ? (parent && parent.id !== root && !parent.ancestors.some(a => a.id === root)) : true;
      if (outside) return;
    }
    try {
      // a map imported from LK can share its page with content and other maps: delete only that map
      if (f.importedMap && f.documentId) await this.client.deleteDocument(rid, f.documentId);
      else await this.client.deleteResource(rid);
      this.E.log(`deleted LegendKeeper map "${sceneData.name}"`);
    }
    catch (err) { if (!(err instanceof LKError && (err.status === 404 || err.code === "ALREADY_DELETED"))) throw err; }
    this.forgetScene(sceneData._id);
  }

  // Linked scenes, so a scene deleted while no sync leader was online can still be handled.
  knownScenes() { return (this.E.state.knownScenes ??= {}); }
  rememberScene(scene) {
    const f = flags(scene);
    if (f.resourceId) this.knownScenes()[scene.id] = { name: scene.name, folder: scene.folder?.id ?? null, resourceId: f.resourceId, documentId: f.documentId, importedMap: !!f.importedMap };
  }
  forgetScene(id) { if (this.E.state.knownScenes) delete this.E.state.knownScenes[id]; }

  async reconcileScenes() {
    // scenes deleted while no sync leader was online
    for (const [id, k] of Object.entries(this.knownScenes())) {
      if (game.scenes.has(id)) continue;
      if (get(S.sceneDeleteAction) === "delete") {
        await this.deleteScene({ _id: id, name: k.name, folder: k.folder, flags: { [MODULE_ID]: { resourceId: k.resourceId, documentId: k.documentId, importedMap: k.importedMap } } });
      }
      this.forgetScene(id); // deleted in LK, kept by policy, or out of scope: either way, done
    }
    for (const scene of game.scenes) {
      if (!this.isSyncable(scene)) { this.forgetScene(scene.id); continue; } // excluded/out of scope: not ours to delete
      const f = flags(scene);
      if (!f.resourceId || f.name !== scene.name || this.needsImage(scene)) await this.pushScene(scene);
      this.rememberScene(scene);
    }
  }

  // ------------------------------------------------------------ one-off bulk copies

  /** Every syncable scene -> LK map, then every note on those scenes -> LK pin. */
  async bulkToLk() {
    let maps = 0;
    for (const scene of game.scenes) {
      if (!this.isSyncable(scene)) continue;
      await this.pushScene(scene);
      if (flag(scene, "mapImage")) { await this.pushPinsOnly(scene); maps++; }
    }
    return { maps };
  }

  /** Push-only pin pass: new notes become pins, moved/retargeted notes update theirs; notes are never changed. */
  async pushPinsOnly(scene) {
    if (!get(S.pushNotes)) return;
    for (const note of scene.notes) {
      if (flag(note, "exclude")) continue;
      if (!flag(note, "featureId")) await this.pushNoteCreate(note, scene);
      else await this.pushNoteUpdate(note);
    }
  }

  /**
   * Every LK map document in scope that no scene is linked to -> a new Foundry scene, with the map
   * image copied into the world folder and its pins as notes. The scene is then linked like any
   * Foundry-made one (renames and notes keep syncing; the image isn't re-uploaded).
   */
  async importLkMaps(scope) {
    const linked = new Set(game.scenes.map(s => flag(s, "documentId")).filter(Boolean));
    const idx = this.E.journals.index();
    let created = 0;
    for (const r of scope.inScope.values()) {
      const mapDocs = (r.documents ?? []).filter(d => d.type === "map");
      for (const d of mapDocs) {
        if (linked.has(d.id)) continue;
        try {
          const doc = await this.client.getDocument(r.id, d.id);
          const mi = doc.mapImage;
          if (!mi?.url) { this.E.log(`skipped LK map "${r.name}" (no single image; tiled maps aren't supported)`); continue; }
          const blob = await this.client.downloadAsset(mi.url);
          const ext = (blob.type.split("/")[1] || "webp").replace("jpeg", "jpg");
          const src = await this.E.saveToWorld(blob, `${slug(r.name)}-${d.id}.${ext}`);
          const name = mapDocs.length > 1 ? `${r.name} – ${d.name}` : r.name;
          const scene = await Scene.create({
            name, width: mi.width, height: mi.height, padding: 0, folder: get(S.sceneFolderId) || null,
            ...sceneImageData(src, name),
            journal: idx.entries.get(r.id)?.id ?? null,
            flags: { [MODULE_ID]: {
              resourceId: r.id, documentId: d.id, name, bgSrc: src, importedMap: true,
              mapImage: { width: mi.width, height: mi.height, bounds: mi.bounds, url: mi.url },
            } },
          }, syncOpt());
          this.E.pullOnly = true;
          try { await this.syncPins(scene); } finally { this.E.pullOnly = false; }
          this.rememberScene(scene);
          created++;
          this.E.log(`imported LK map "${name}" as a scene`);
        } catch (err) {
          if (err instanceof LKError && err.code === "RELAY_REQUIRED") {
            this.E.warn("importing LegendKeeper maps needs the relay (LK map images can't be downloaded by browsers directly)");
            return { scenes: created };
          }
          this.E.warn(`could not import LK map "${r.name}"`, err);
        }
      }
    }
    return { scenes: created };
  }

  // ------------------------------------------------------------ pins <-> notes

  /** Scene rectangle the background image fills (Foundry has already applied the scene's image offset to it). */
  rect(scene) {
    const { sceneX, sceneY, sceneWidth, sceneHeight } = scene.dimensions ?? scene.getDimensions();
    return { sceneX, sceneY, sceneWidth, sceneHeight };
  }

  /**
   * Once per scene: put imported notes where their LK pin is, on a scene with an image offset (see
   * realignedNote). Must run before positions are compared, or the misplaced notes look moved and
   * overwrite pins that are right. Imported notes are the ones created with a `hidden` flag.
   */
  async realignNotes(scene) {
    if (flag(scene, "pinsAligned")) return;
    const img = flag(scene, "mapImage"), rect = this.rect(scene);
    // the rectangle is the padding minus the image offset, whatever the Foundry version calls it
    const pad = scene.grid.calculateDimensions(scene.width, scene.height, scene.padding);
    const offset = { x: pad.x - rect.sceneX, y: pad.y - rect.sceneY };
    const moves = [];
    for (const n of scene.notes) {
      const f = flags(n);
      if (!f.featureId || f.exclude) continue;
      const to = realignedNote({ x: n.x, y: n.y }, { pos: f.pos, imported: f.hidden !== undefined }, img, rect, offset);
      if (to) moves.push({ _id: n.id, ...to });
    }
    if (moves.length) {
      await scene.updateEmbeddedDocuments("Note", moves, syncOpt());
      this.E.log(`map "${scene.name}": ${moves.length} note(s) lined up with their LegendKeeper pins`);
    }
    await scene.update({ [`flags.${MODULE_ID}.pinsAligned`]: true }, syncOpt());
  }

  linkedScenes() {
    return game.scenes.filter(s => flag(s, "resourceId") && flag(s, "documentId") && flag(s, "mapImage") && !this.sceneOff(s));
  }

  /** Check pins on the scenes people are looking at every cycle, the others a few at a time. */
  async reconcilePins(budget = 3) {
    if (!get(S.syncPins) && !get(S.pushNotes)) return;
    const scenes = this.linkedScenes();
    if (!scenes.length) return;
    const viewed = new Set(game.users.filter(u => u.active && u.viewedScene).map(u => u.viewedScene));
    if (game.scenes.active) viewed.add(game.scenes.active.id);
    const hot = scenes.filter(s => viewed.has(s.id));
    const cold = scenes.filter(s => !viewed.has(s.id));
    const pick = [...hot];
    for (let i = 0; i < Math.min(budget, cold.length); i++) pick.push(cold[(this.cursor + i) % cold.length]);
    this.cursor = cold.length ? (this.cursor + budget) % cold.length : 0;
    for (const s of pick) await this.syncPins(s);
  }

  entryFor(feature, idx) {
    const rid = feature.linkedResourceId ?? /^lk:\/\/resources\/([^/]+)/.exec(feature.uri ?? "")?.[1];
    const did = /\/docs\/([^/]+)$/.exec(feature.uri ?? "")?.[1] ?? /^lk:\/\/documents\/(.+)$/.exec(feature.uri ?? "")?.[1];
    let entry = rid ? idx.entries.get(rid) : null;
    let page = did ? idx.pages.get(did) : null;
    if (!entry && page) entry = page.parent;
    if (page && entry && page.parent?.id !== entry.id) page = null;
    return { entry, page, rid };
  }

  noteData(feature, scene, idx, hidden = false) {
    const img = flag(scene, "mapImage");
    const pt = lkPosToScene(feature.pos, img, this.rect(scene));
    const { entry, page } = this.entryFor(feature, idx);
    const name = feature.name || feature.inherited?.name || "";
    const glyph = (feature.iconGlyph ?? feature.inherited?.iconGlyph ?? "").replace(/^fa[srlbd]? fa-/, "");
    const color = feature.iconColor ?? feature.inherited?.iconColor;
    const data = {
      x: pt.x, y: pt.y,
      entryId: entry?.id ?? null, pageId: page?.id ?? null,
      text: entry && (name === entry.name) ? "" : name,
      "texture.src": ICONS[glyph] ?? (entry ? DEFAULT_ICON : UNLINKED_ICON),
      [`flags.${MODULE_ID}.featureId`]: feature.id,
      [`flags.${MODULE_ID}.pos`]: feature.pos,
      [`flags.${MODULE_ID}.name`]: name,
      [`flags.${MODULE_ID}.uri`]: feature.uri ?? null,
      [`flags.${MODULE_ID}.hidden`]: hidden,
      [`flags.${MODULE_ID}.target`]: `${entry?.id ?? ""}|${page?.id ?? ""}`,
    };
    if (color && /^#[0-9a-f]{6}$/i.test(color)) data["texture.tint"] = color;
    return data;
  }

  async syncPins(scene) {
    if (this.sceneOff(scene)) return;
    const { resourceId, documentId } = flags(scene);
    const img = flag(scene, "mapImage");
    let features;
    try { features = await this.client.listFeatures(resourceId, documentId); }
    catch (err) { if (err instanceof LKError && err.status === 404) return; throw err; }
    await this.realignNotes(scene);
    const pins = features.filter(f => f.type === "pin" && Array.isArray(f.pos));
    const byId = new Map(features.map(f => [f.id, f]));
    const hiddenOf = f => isFeatureHidden(f, byId);
    const idx = this.E.journals.index();
    const notes = scene.notes.contents;
    const byFeature = new Map(notes.filter(n => flag(n, "featureId")).map(n => [flag(n, "featureId"), n]));
    const toCreate = [], toUpdate = [], toDelete = [];

    // pins we synced before whose note is gone: deleted in Foundry while no leader was online
    // (an outbound change, so it applies whether or not pin imports are on)
    const handled = new Set();
    if (get(S.pushNotes) && !this.E.pullOnly) {
      for (const f of pins) {
        if (byFeature.has(f.id) || !this.known()[f.id]) continue;
        try { await this.client.deleteFeature(resourceId, documentId, f.id); this.forget(f.id); this.E.log(`deleted pin "${f.name || f.inherited?.name || ""}" in LegendKeeper (note deleted in Foundry)`); }
        catch (err) { if (err instanceof LKError && err.status === 404) this.forget(f.id); else throw err; }
        handled.add(f.id);
      }
    }

    if (get(S.syncPins)) {
      for (const f of pins) {
        if (handled.has(f.id)) continue;
        const note = byFeature.get(f.id);
        if (!note) {
          toCreate.push(foundry.utils.expandObject(this.noteData(f, scene, idx, hiddenOf(f))));
          continue;
        }
        this.known()[f.id] = 1;
        const nf = flags(note);
        const lkMoved = !samePos(f.pos, nf.pos, img);
        const notePos = sceneToLkPos({ x: note.x, y: note.y }, img, this.rect(scene));
        const fMoved = !samePos(notePos, nf.pos, img);
        if (lkMoved) {
          const d = this.noteData(f, scene, idx);
          toUpdate.push({ _id: note.id, x: d.x, y: d.y, [`flags.${MODULE_ID}.pos`]: f.pos });
        } else if (fMoved && get(S.pushNotes) && !this.E.pullOnly) {
          const nid = await this.moveFeature(resourceId, documentId, f, notePos);
          toUpdate.push({ _id: note.id, [`flags.${MODULE_ID}.pos`]: notePos, [`flags.${MODULE_ID}.featureId`]: nid });
          if (nid !== f.id) { this.forget(f.id); this.known()[nid] = 1; continue; }
        }
        // link/name changes from LK
        const d = this.noteData(f, scene, idx);
        const u = {};
        const curTarget = `${note.entryId ?? ""}|${note.pageId ?? ""}`;
        const wantTarget = d[`flags.${MODULE_ID}.target`];
        const remoteRetarget = nf.uri !== undefined && (f.uri ?? null) !== (nf.uri ?? null);
        const localRetarget = nf.target !== undefined && curTarget !== nf.target;
        if (localRetarget && !remoteRetarget) {
          // retargeted in Foundry (maybe while no sync leader was online): keep it, and tell LK
          // only the target: if LK also moved the pin, LK's position wins (queued above)
          if (get(S.pushNotes) && !this.E.pullOnly) await this.pushNoteUpdate(note, { targetOnly: lkMoved });
        } else if (wantTarget !== curTarget) {
          u.entryId = d.entryId; u.pageId = d.pageId;
          u[`flags.${MODULE_ID}.uri`] = f.uri ?? null; u[`flags.${MODULE_ID}.target`] = wantTarget;
        } else if (nf.target === undefined || remoteRetarget) {
          u[`flags.${MODULE_ID}.uri`] = f.uri ?? null; u[`flags.${MODULE_ID}.target`] = wantTarget;
        }
        if ((f.name || f.inherited?.name || "") !== (nf.name ?? "")) { u.text = d.text; u[`flags.${MODULE_ID}.name`] = d[`flags.${MODULE_ID}.name`]; }
        if (hiddenOf(f) !== !!nf.hidden) u[`flags.${MODULE_ID}.hidden`] = hiddenOf(f);
        if (Object.keys(u).length) {
          const ex = toUpdate.find(x => x._id === note.id);
          if (ex) Object.assign(ex, u); else toUpdate.push({ _id: note.id, ...u });
        }
      }
      const live = new Set(pins.map(f => f.id));
      for (const [fid, note] of byFeature) if (!live.has(fid)) { toDelete.push(note.id); this.forget(fid); }
    }

    if (get(S.pushNotes) && !this.E.pullOnly) {
      for (const note of notes) {
        if (flag(note, "exclude")) continue;
        if (!flag(note, "featureId")) { await this.pushNoteCreate(note, scene); continue; }
        // pin imports off: still send moves/retargets made to linked notes (e.g. while offline)
        if (!get(S.syncPins)) await this.pushNoteUpdate(note);
      }
    }
    if (toCreate.length) {
      await scene.createEmbeddedDocuments("Note", toCreate, syncOpt());
      for (const n of toCreate) this.known()[n.flags[MODULE_ID].featureId] = 1;
    }
    if (toUpdate.length) await scene.updateEmbeddedDocuments("Note", toUpdate, syncOpt());
    if (toDelete.length) await scene.deleteEmbeddedDocuments("Note", toDelete, syncOpt());
    await this.E.saveState();
    if (toCreate.length + toUpdate.length + toDelete.length) {
      this.E.log(`map "${scene.name}": ${toCreate.length} pin(s) added, ${toUpdate.length} updated, ${toDelete.length} removed`);
    }
  }

  featureParams(note, scene) {
    const img = flag(scene, "mapImage");
    const pos = sceneToLkPos({ x: note.x, y: note.y }, img, this.rect(scene));
    const entry = note.entry;
    const rid = entry ? flag(entry, "resourceId") : null;
    const did = note.page ? flag(note.page, "documentId") : null;
    const params = { type: "pin", pos };
    const name = note.text || entry?.name || note.label || "Note";
    params.name = String(name).slice(0, 500);
    if (rid) params.uri = did ? `lk://resources/${rid}/docs/${did}` : `lk://resources/${rid}`;
    return { params, pos };
  }

  async pushNoteCreate(note, scene = note.parent) {
    if (!get(S.pushNotes) || flag(note, "featureId") || flag(note, "exclude") || this.sceneOff(scene)) return;
    if (!flag(scene, "resourceId") || !flag(scene, "mapImage")) return;
    // the linked entry may still be on its way to LK
    if (note.entry && !flag(note.entry, "resourceId")) await this.E.journals.pushEntryCreate(note.entry);
    const { params, pos } = this.featureParams(note, scene);
    // baselines are what was sent: a move/retarget made while the request runs stays detectable
    const target = `${note.entryId ?? ""}|${note.pageId ?? ""}`;
    const f = await this.client.createFeature(flag(scene, "resourceId"), flag(scene, "documentId"), params);
    this.known()[f.id] = 1;
    await note.update({ [`flags.${MODULE_ID}.featureId`]: f.id, [`flags.${MODULE_ID}.pos`]: pos, [`flags.${MODULE_ID}.name`]: params.name, [`flags.${MODULE_ID}.uri`]: params.uri ?? null, [`flags.${MODULE_ID}.target`]: target }, syncOpt());
    this.E.log(`added pin "${params.name}" to LegendKeeper map "${scene.name}"`);
  }

  async pushNoteUpdate(note, { targetOnly = false } = {}) {
    const scene = note.parent;
    if (this.sceneOff(scene) || flag(note, "exclude")) return;
    const fid = flag(note, "featureId");
    if (!fid) return this.pushNoteCreate(note, scene);
    if (!get(S.pushNotes)) return;
    await this.realignNotes(scene);
    // a note pointing at an entry that isn't in LK yet: create that page first so the pin can link it
    if (note.entry && !flag(note.entry, "resourceId")) await this.E.journals.pushEntryCreate(note.entry);
    const { params, pos } = this.featureParams(note, scene);
    const img = flag(scene, "mapImage");
    const patch = {};
    if (!targetOnly && !samePos(pos, flag(note, "pos"), img)) patch.pos = pos;
    const oldUri = flag(note, "uri") ?? null, newUri = params.uri ?? null;
    const unlink = oldUri && !newUri;  // target cleared (or now points at something LK can't link)
    if (newUri && newUri !== oldUri) patch.uri = newUri;
    const target = `${note.entryId ?? ""}|${note.pageId ?? ""}`;
    if (!Object.keys(patch).length && !unlink) {
      if (flag(note, "target") !== target) await note.update({ [`flags.${MODULE_ID}.target`]: target }, syncOpt());
      return;
    }
    const rid = flag(scene, "resourceId"), did = flag(scene, "documentId");
    let newId = fid;
    try {
      if (this.client.canPatch && !unlink) await this.client.updateFeature(rid, did, fid, patch);
      else {
        // removing a link (or no PATCH available): re-create the pin with the new state
        const feature = (await this.client.listFeatures(rid, did)).find(f => f.id === fid);
        if (!feature) throw new LKError(404, { code: "NOT_FOUND", message: "pin gone" }, "GET", "features");
        const next = { ...feature, ...patch };
        if (unlink) { delete next.uri; delete next.isSynced; next.name = params.name; }
        newId = await this.recreateFeature(rid, did, next);
      }
    } catch (err) {
      if (err instanceof LKError && err.status === 404) { await note.update(dropFlags("featureId"), syncOpt()); return; }
      throw err;
    }
    if (newId !== fid) { this.forget(fid); this.known()[newId] = 1; }
    // baselines advance only after LK accepted the change
    await note.update({ ...(targetOnly ? {} : { [`flags.${MODULE_ID}.pos`]: pos }), [`flags.${MODULE_ID}.uri`]: newUri, [`flags.${MODULE_ID}.featureId`]: newId, [`flags.${MODULE_ID}.target`]: target }, syncOpt());
  }


  /** Move a pin; without PATCH (no relay) the pin is re-created. Returns the pin's (new) id. */
  async moveFeature(rid, did, feature, pos) {
    if (this.client.canPatch) { await this.client.updateFeature(rid, did, feature.id, { pos }); return feature.id; }
    return this.recreateFeature(rid, did, { ...feature, pos });
  }

  async recreateFeature(rid, did, f) {
    const keep = ["name", "type", "pos", "uri", "parentId", "rank", "iconGlyph", "iconShape", "iconSize", "iconColor", "pinImage", "isHidden", "labelVisibility", "labelSize"];
    const params = {};
    for (const k of keep) if (f[k] !== undefined && f[k] !== null) params[k] = f[k];
    if (f.isSynced && f.uri) { delete params.iconGlyph; delete params.iconColor; delete params.iconShape; delete params.iconSize; }
    const created = await this.client.createFeature(rid, did, params);
    await this.client.deleteFeature(rid, did, f.id);
    return created.id;
  }

  async pushNoteDelete(noteData, scene) {
    const fid = noteData?.flags?.[MODULE_ID]?.featureId;
    if (!fid || !get(S.pushNotes) || !flag(scene, "resourceId") || this.sceneOff(scene) || noteData?.flags?.[MODULE_ID]?.exclude) return;
    try { await this.client.deleteFeature(flag(scene, "resourceId"), flag(scene, "documentId"), fid); }
    catch (err) { if (!(err instanceof LKError && err.status === 404)) throw err; }
    this.forget(fid); // only after LK confirmed (or the pin was already gone)
  }

  /** Pins that have (had) a synced note, so a missing note means "deleted in Foundry". */
  known() { return (this.E.state.knownFeatures ??= {}); }
  forget(fid) { if (this.E.state.knownFeatures) delete this.E.state.knownFeatures[fid]; }
}

function slug(s) {
  return String(s).toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60) || "map";
}
