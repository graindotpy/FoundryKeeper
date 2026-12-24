/**
 * Coordinate conversion between LegendKeeper map positions and Foundry scene coordinates.
 *
 * LK: a feature `pos` is [lat, lng] in the map image's frame. With bounds [[south, west], [north, east]],
 *   x = (lng - west) * width / (east - west),  y = (north - lat) * height / (north - south)
 * Foundry: a scene's background image fills the scene rectangle (dimensions.sceneX/Y/Width/Height),
 *   which already includes the scene's image offset.
 */

export function lkPosToPixel(pos, img) {
  const [[south, west], [north, east]] = img.bounds;
  const [lat, lng] = pos;
  return { x: (lng - west) * img.width / (east - west), y: (north - lat) * img.height / (north - south) };
}

export function pixelToLkPos({ x, y }, img) {
  const [[south, west], [north, east]] = img.bounds;
  return [north - y * (north - south) / img.height, west + x * (east - west) / img.width];
}

/** @param {{sceneX:number, sceneY:number, sceneWidth:number, sceneHeight:number}} rect */
export function pixelToScene({ x, y }, img, rect) {
  return {
    x: Math.round(rect.sceneX + x * rect.sceneWidth / img.width),
    y: Math.round(rect.sceneY + y * rect.sceneHeight / img.height),
  };
}

export function sceneToPixel({ x, y }, img, rect) {
  return {
    x: (x - rect.sceneX) * img.width / rect.sceneWidth,
    y: (y - rect.sceneY) * img.height / rect.sceneHeight,
  };
}

export const lkPosToScene = (pos, img, rect) => pixelToScene(lkPosToPixel(pos, img), img, rect);
export const sceneToLkPos = (pt, img, rect) => pixelToLkPos(sceneToPixel(pt, img, rect), img);

/** True when two LK positions are the same point to within ~half a pixel of the image. */
export function samePos(a, b, img) {
  if (!a || !b) return false;
  const pa = lkPosToPixel(a, img), pb = lkPosToPixel(b, img);
  return Math.abs(pa.x - pb.x) < 0.75 && Math.abs(pa.y - pb.y) < 0.75;
}

/**
 * Where a note belongs that versions before 0.2 put in the wrong place. They added a scene's image
 * offset to a scene rectangle that already included it, so note and pin were apart by that offset.
 * For a pin made in LK (`imported`) LK's side is right: returns the note's proper position. Returns
 * null when there is nothing to move in Foundry: no offset, a note made in Foundry (its pin is the
 * wrong one, and the normal sync sends the note's position), or a note moved since the last sync.
 * @param {{x:number, y:number}} note
 * @param {number[]} pos                      the LK position both sides last agreed on
 * @param {{x:number, y:number}} offset       the scene's image offset
 */
export function realignedNote(note, { pos, imported }, img, rect, offset) {
  if (!imported || !pos || (!offset.x && !offset.y)) return null;
  const oldRect = { ...rect, sceneX: rect.sceneX + offset.x, sceneY: rect.sceneY + offset.y };
  return samePos(sceneToLkPos(note, img, oldRect), pos, img) ? lkPosToScene(pos, img, rect) : null;
}

/**
 * Largest map image LegendKeeper reliably shows. LK accepts bigger uploads but then silently shows
 * no map (a 13824x11904, 165-megapixel WebP failed; 7936x11776, 93 megapixels, works).
 */
export const LK_MAX_IMAGE_SIDE = 12288;
export const LK_MAX_IMAGE_PIXELS = 100_000_000;

/**
 * The size to shrink a `width` x `height` image to so LK can show it, keeping its aspect ratio,
 * or null when it already fits (or the size is unknown).
 */
export function fitLkImage(width, height) {
  if (!(width > 0 && height > 0)) return null;
  const k = Math.min(1, LK_MAX_IMAGE_SIDE / Math.max(width, height), Math.sqrt(LK_MAX_IMAGE_PIXELS / (width * height)));
  if (k >= 1) return null;
  return { width: Math.max(1, Math.floor(width * k)), height: Math.max(1, Math.floor(height * k)) };
}
