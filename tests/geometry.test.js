import { test } from "node:test";
import assert from "node:assert/strict";
import { lkPosToPixel, pixelToLkPos, lkPosToScene, sceneToLkPos, samePos, realignedNote } from "../scripts/geometry.js";

// Frame LK returned for a real 512x384 upload: bounds [[-192,0],[0,256]]
const img = { width: 512, height: 384, bounds: [[-192, 0], [0, 256]] };

test("LK pos <-> image pixel matches the documented formula", () => {
  assert.deepEqual(lkPosToPixel([-0.5, 0.7], img), { x: 1.4, y: 1 });
  assert.deepEqual(lkPosToPixel([-192, 256], img), { x: 512, y: 384 });
  const p = pixelToLkPos({ x: 100, y: 50 }, img);
  assert.deepEqual(p, [-25, 50]);
});

test("LK pos <-> Foundry scene point, with padding and scaling", () => {
  const rect = { sceneX: 400, sceneY: 300, sceneWidth: 2048, sceneHeight: 1536 };
  const pt = lkPosToScene([-96, 128], img, rect); // image centre
  assert.deepEqual(pt, { x: 400 + 1024, y: 300 + 768 });
  const back = sceneToLkPos(pt, img, rect);
  assert.ok(samePos(back, [-96, 128], img));
});

test("notes imported onto a scene with an image offset are moved to their pin, once and only if untouched", () => {
  const rect = { sceneX: 340, sceneY: 320, sceneWidth: 1024, sceneHeight: 768 }, offset = { x: 60, y: -20 };
  const pos = [-96, 128], right = { x: 340 + 512, y: 320 + 384 };
  const old = { x: right.x + offset.x, y: right.y + offset.y }; // the offset was applied a second time
  assert.deepEqual(realignedNote(old, { pos, imported: true }, img, rect, offset), right);
  assert.equal(realignedNote(old, { pos, imported: false }, img, rect, offset), null, "made in Foundry: the pin moves instead");
  assert.equal(realignedNote({ x: old.x + 50, y: old.y }, { pos, imported: true }, img, rect, offset), null, "moved since the last sync");
  assert.equal(realignedNote(right, { pos, imported: true }, img, rect, offset), null, "already right");
  assert.equal(realignedNote(right, { pos, imported: true }, img, rect, { x: 0, y: 0 }), null, "no offset");
  assert.equal(realignedNote(old, { pos: undefined, imported: true }, img, rect, offset), null);
});

test("fitLkImage leaves images LK can show alone and shrinks bigger ones to fit", async () => {
  const { fitLkImage, LK_MAX_IMAGE_SIDE, LK_MAX_IMAGE_PIXELS } = await import("../scripts/geometry.js");
  assert.equal(fitLkImage(7936, 11776), null);        // Light's Hammer: 93 MP, shows fine
  assert.equal(fitLkImage(512, 384), null);
  assert.equal(fitLkImage(undefined, 100), null);     // unknown size: leave it
  const s = fitLkImage(13824, 11904);                 // The Lower Spire: 165 MP, LK shows nothing
  assert.ok(s.width * s.height <= LK_MAX_IMAGE_PIXELS);
  assert.ok(Math.abs(s.width / s.height - 13824 / 11904) < 0.001);
  const w = fitLkImage(16000, 2000);                  // long and thin: the side limit wins
  assert.equal(w.width, LK_MAX_IMAGE_SIDE);
  assert.equal(w.height, 1536);
});
