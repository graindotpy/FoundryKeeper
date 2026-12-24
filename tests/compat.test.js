// The Foundry v13 / v14 differences the module papers over (scripts/compat.js), on both versions.
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { dropFlags, flagChanged, menuEntry, mainLevel, sceneImage, sceneImageData, imageOffset } from "../scripts/compat.js";
import { MapSync } from "../scripts/map-sync.js";
import { ignoreAlignment } from "../scripts/calendar-sync.js";

class ForcedDeletion {}
globalThis.foundry = { data: { operators: { ForcedDeletion } } };
const on = generation => { globalThis.game = { release: { generation }, settings: { get: () => "" } }; };
afterEach(() => { delete globalThis.game; });

test("dropFlags removes flags the way each Foundry version wants", () => {
  on(13);
  assert.deepEqual(dropFlags("pendingId", "templateId"), { "flags.foundrykeeper.-=pendingId": null, "flags.foundrykeeper.-=templateId": null });
  on(14);
  const u = dropFlags("pendingId");
  assert.deepEqual(Object.keys(u), ["flags.foundrykeeper.pendingId"]);
  assert.ok(u["flags.foundrykeeper.pendingId"] instanceof ForcedDeletion);
});

test("flagChanged sees a flag being set or removed on either version", () => {
  assert.equal(flagChanged({ flags: { foundrykeeper: { hidden: true } } }, "hidden"), true);
  assert.equal(flagChanged({ flags: { foundrykeeper: { "-=hidden": null } } }, "hidden"), true);
  assert.equal(flagChanged({ flags: { foundrykeeper: { hidden: new ForcedDeletion() } } }, "hidden"), true);
  assert.equal(flagChanged({ flags: { foundrykeeper: { pos: [0, 0] } } }, "hidden"), false);
  assert.equal(flagChanged({ x: 1 }, "hidden"), false);
});

test("menuEntry hands the clicked element to the action on both versions", () => {
  const li = { id: "li" };
  let got;
  const make = () => menuEntry({ label: "Go", icon: "fa-solid fa-link", visible: x => x === li, run: x => { got = x; } });
  on(13);
  let e = make();
  assert.equal(e.name, "Go");
  assert.match(e.icon, /^<i class="fa-solid fa-link">/);
  assert.equal(e.condition(li), true);
  e.callback(li);
  assert.equal(got, li);
  on(14);
  got = null;
  e = make();
  assert.equal(e.label, "Go");
  assert.equal(e.visible(li), true);
  assert.ok(!("name" in e) && !("condition" in e) && !("callback" in e), "no v13 keys, which v14 warns about");
  e.onClick({ type: "click" }, li);
  assert.equal(got, li);
});

const v13Scene = src => ({ id: "s1", background: { src }, flags: {} });
const v14Scene = (...srcs) => {
  const levels = srcs.map((src, i) => ({ id: `L${i}`, background: { src } }));
  return { id: "s1", levels, initialLevel: levels[0] ?? null, flags: {} };
};

test("sceneImage reads the scene on v13 and the level it opens on in v14", () => {
  assert.equal(sceneImage(v13Scene("a.webp")), "a.webp");
  assert.equal(sceneImage(v13Scene(null)), null);
  assert.equal(mainLevel(v13Scene("a.webp")), null);
  const s = v14Scene("ground.webp", "roof.webp");
  assert.equal(sceneImage(s), "ground.webp");
  s.initialLevel = s.levels[1];
  assert.equal(sceneImage(s), "roof.webp");
  assert.equal(sceneImage(v14Scene()), null);
  assert.equal(sceneImage(null), null);
});

test("sceneImageData puts a new scene's image where the version keeps it", () => {
  on(13);
  assert.deepEqual(sceneImageData("a.webp", "Keep"), { background: { src: "a.webp" } });
  on(14);
  assert.deepEqual(sceneImageData("a.webp", "Keep"), { levels: [{ name: "Keep", background: { src: "a.webp" } }] });
});

test("imageOffset reads the background's offset on v13 and the scene's shift on v14", () => {
  assert.deepEqual(imageOffset({ background: { offsetX: 60, offsetY: -40 } }), { x: 60, y: -40 });
  assert.deepEqual(imageOffset({ levels: [], shiftX: 60, shiftY: -40 }), { x: 60, y: -40 });
  assert.deepEqual(imageOffset(v14Scene("a.webp")), { x: 0, y: 0 });
});

test("only scenes whose main image LK can show are synced", () => {
  on(14);
  const maps = new MapSync({ state: {} });
  assert.equal(maps.isSyncable(v14Scene("a.webp")), true);
  assert.equal(maps.isSyncable(v14Scene("a.webm", "b.webp")), false, "an animated main level");
  assert.equal(maps.isSyncable(v14Scene("a.ktx2")), false);
  assert.equal(maps.isSyncable(v14Scene(null)), false);
  assert.equal(maps.isSyncable(v13Scene("a.webp")), true);
});

test("a level's image change is what makes the LK map need a new upload", () => {
  on(14);
  const maps = new MapSync({ state: {} });
  const s = v14Scene("a.webp");
  s.flags.foundrykeeper = { bgSrc: "a.webp", mapImage: { width: 100, height: 100 } };
  assert.equal(maps.needsImage(s), false);
  s.levels[0].background.src = "b.webp";
  assert.equal(maps.needsImage(s), true);
});

test("lining the clocks up on a first link isn't time passing to dnd5e; a date moved later is", () => {
  const deltas = () => ({ midnights: 740000, middays: 740000, sunrises: 740000, sunsets: 740000 });
  const first = { foundrykeeper: { aligning: true }, dnd5e: { deltas: deltas() } };
  ignoreAlignment(0, 1, first);
  assert.deepEqual(first.dnd5e.deltas, { midnights: 0, middays: 0, sunrises: 0, sunsets: 0 });
  const later = { foundrykeeper: true, dnd5e: { deltas: deltas() } };
  ignoreAlignment(0, 1, later);
  assert.deepEqual(later.dnd5e.deltas, deltas());
  const other = { dnd5e: { deltas: deltas() } };
  ignoreAlignment(0, 1, other);
  assert.deepEqual(other.dnd5e.deltas, deltas());
  ignoreAlignment(0, 1, { foundrykeeper: { aligning: true } }); // another system
  ignoreAlignment(0, 1, undefined);
});
