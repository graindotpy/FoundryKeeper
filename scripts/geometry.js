/**
 * Coordinate conversion between LegendKeeper map positions and Foundry scene coordinates.
 *
 * LK: a feature `pos` is [lat, lng] in the map image's frame. With bounds [[south, west], [north, east]],
 *   x = (lng - west) * width / (east - west),  y = (north - lat) * height / (north - south)
 * Foundry: a scene's background image fills the scene rectangle (dimensions.sceneX/Y/Width/Height),
 *   shifted by background.offsetX/Y.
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

/** @param {{sceneX:number, sceneY:number, sceneWidth:number, sceneHeight:number, offsetX?:number, offsetY?:number}} rect */
export function pixelToScene({ x, y }, img, rect) {
  return {
    x: Math.round(rect.sceneX + (rect.offsetX ?? 0) + x * rect.sceneWidth / img.width),
    y: Math.round(rect.sceneY + (rect.offsetY ?? 0) + y * rect.sceneHeight / img.height),
  };
}

export function sceneToPixel({ x, y }, img, rect) {
  return {
    x: (x - rect.sceneX - (rect.offsetX ?? 0)) * img.width / rect.sceneWidth,
    y: (y - rect.sceneY - (rect.offsetY ?? 0)) * img.height / rect.sceneHeight,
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
