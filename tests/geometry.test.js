import { test } from "node:test";
import assert from "node:assert/strict";
import { lkPosToPixel, pixelToLkPos, lkPosToScene, sceneToLkPos, samePos } from "../scripts/geometry.js";

// Frame LK returned for a real 512x384 upload: bounds [[-192,0],[0,256]]
const img = { width: 512, height: 384, bounds: [[-192, 0], [0, 256]] };

test("LK pos <-> image pixel matches the documented formula", () => {
  assert.deepEqual(lkPosToPixel([-0.5, 0.7], img), { x: 1.4, y: 1 });
  assert.deepEqual(lkPosToPixel([-192, 256], img), { x: 512, y: 384 });
  const p = pixelToLkPos({ x: 100, y: 50 }, img);
  assert.deepEqual(p, [-25, 50]);
});

test("LK pos <-> Foundry scene point, with padding, scaling and offset", () => {
  const rect = { sceneX: 400, sceneY: 300, sceneWidth: 2048, sceneHeight: 1536, offsetX: 10, offsetY: -20 };
  const pt = lkPosToScene([-96, 128], img, rect); // image centre
  assert.deepEqual(pt, { x: 400 + 10 + 1024, y: 300 - 20 + 768 });
  const back = sceneToLkPos(pt, img, rect);
  assert.ok(samePos(back, [-96, 128], img));
});
