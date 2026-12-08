/**
 * Hidden LegendKeeper pins stay GM-only in Foundry.
 *
 * A pin hidden in LK (or inside a hidden LK folder) becomes a map note flagged `hidden`. Foundry notes
 * have no hidden field of their own, and an unlinked note is shown to everyone, so the note's canvas
 * object is made invisible to players. GMs still see it, faded like a hidden token.
 */
import { MODULE_ID } from "./settings.js";

/** Is this feature hidden in LK, itself or through any folder above it? */
export function isFeatureHidden(feature, byId) {
  const seen = new Set();
  for (let f = feature; f && !seen.has(f.id); f = f.parentId ? byId.get(f.parentId) : null) {
    if (f.isHidden) return true;
    seen.add(f.id);
  }
  return false;
}

/** Should this note document be hidden from this user? */
export function hiddenFromUser(noteDoc, user) {
  return !!noteDoc?.flags?.[MODULE_ID]?.hidden && !user?.isGM;
}

const GM_ALPHA = 0.5;

/** Make GM-only notes invisible to players, and faded for GMs. Call once, at init. */
export function registerPinVisibility() {
  const cls = CONFIG.Note.objectClass;
  let desc;
  for (let p = cls.prototype; p && !desc; p = Object.getPrototypeOf(p)) desc = Object.getOwnPropertyDescriptor(p, "isVisible");
  if (!desc?.get) { console.warn("FoundryKeeper | could not find Note#isVisible; hidden pins may show to players"); return; }
  Object.defineProperty(cls.prototype, "isVisible", {
    configurable: true,
    get() { return hiddenFromUser(this.document, game.user) ? false : desc.get.call(this); },
  });
  Hooks.on("refreshNote", note => {
    if (game.user.isGM && note.document.getFlag(MODULE_ID, "hidden")) note.alpha = Math.min(note.alpha, GM_ALPHA);
  });
  // a pin hidden or revealed in LK: Foundry doesn't refresh a note for a flag change, so do it here
  Hooks.on("updateNote", (doc, changes) => {
    const f = changes.flags?.[MODULE_ID];
    if (f && ("hidden" in f || "-=hidden" in f)) doc.object?.renderFlags.set({ refreshState: true });
  });
}
