/**
 * The few places where Foundry v13 and v14 want different things, so the rest of the module can be
 * written once.
 *
 * - Removing a flag: v13 takes a "-=key" entry in the update; v14 takes a deletion operator and
 *   only accepts "-=key" for a while longer, with a warning.
 * - Context menu entries: v14 renamed name/condition/callback to label/visible/onClick.
 * - Image captions: v14's journal editor has them.
 * - Scene images: a v14 scene has levels, and each level holds its own background image.
 */
import { MODULE_ID } from "./settings.js";

const isV14 = () => (globalThis.game?.release?.generation ?? 13) >= 14;

/** Does the journal editor have image captions (figure and figcaption)? */
export const hasCaptions = isV14;

/** Update data that removes these flags of ours: `doc.update({ name, ...dropFlags("pendingId") })`. */
export function dropFlags(...keys) {
  const out = {};
  const v14 = isV14();
  for (const k of keys) {
    if (v14) out[`flags.${MODULE_ID}.${k}`] = new foundry.data.operators.ForcedDeletion();
    else out[`flags.${MODULE_ID}.-=${k}`] = null;
  }
  return out;
}

/** Do an update hook's `changes` touch this flag of ours (set, or removed)? */
export function flagChanged(changes, key) {
  const f = changes?.flags?.[MODULE_ID];
  return !!f && (key in f || `-=${key}` in f);
}

/**
 * A sidebar context menu entry.
 * @param {object} o
 * @param {string} o.label
 * @param {string} o.icon                          icon classes, e.g. "fa-solid fa-link"
 * @param {(li: HTMLElement) => boolean} o.visible
 * @param {(li: HTMLElement) => unknown} o.run
 */
export function menuEntry({ label, icon, visible, run }) {
  return isV14() ? { label, icon, visible, onClick: (_event, li) => run(li) }
    : { name: label, icon: `<i class="${icon}"></i>`, condition: visible, callback: run };
}

/**
 * The level whose image stands for a scene in LegendKeeper: the one the scene opens on. Null for a
 * v13 scene, which has no levels.
 */
export const mainLevel = scene => (scene?.levels ? scene.initialLevel ?? null : null);

/** The path of a scene's background image, or null. */
export function sceneImage(scene) {
  if (!scene) return null;
  return (scene.levels ? mainLevel(scene)?.background?.src : scene.background?.src) || null;
}

/** How far a scene's image is shifted from its padding (v14 moved this from the background to the scene). */
export const imageOffset = scene => scene.levels ? { x: scene.shiftX ?? 0, y: scene.shiftY ?? 0 }
  : { x: scene.background?.offsetX ?? 0, y: scene.background?.offsetY ?? 0 };

/** Creation data that gives a new scene this background image. */
export function sceneImageData(src, name) {
  return isV14() ? { levels: [{ name, background: { src } }] } : { background: { src } };
}
