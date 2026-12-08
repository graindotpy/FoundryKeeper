import { test } from "node:test";
import assert from "node:assert/strict";
import { isFeatureHidden, hiddenFromUser } from "../scripts/pin-visibility.js";

const index = fs => new Map(fs.map(f => [f.id, f]));

test("a pin is hidden when it or any folder above it is hidden in LK", () => {
  const fs = [
    { id: "top", type: "folder", isHidden: true },
    { id: "sub", type: "folder", parentId: "top" },
    { id: "open", type: "folder" },
    { id: "a", type: "pin", parentId: "sub" },
    { id: "b", type: "pin", parentId: "open" },
    { id: "c", type: "pin", isHidden: true },
    { id: "d", type: "pin" },
    { id: "e", type: "pin", parentId: "missing" },
  ];
  const byId = index(fs);
  const hidden = fs.filter(f => f.type === "pin" && isFeatureHidden(f, byId)).map(f => f.id);
  assert.deepEqual(hidden, ["a", "c"]);
});

test("a parent loop does not hang", () => {
  const fs = [{ id: "x", type: "folder", parentId: "y" }, { id: "y", type: "folder", parentId: "x" }, { id: "p", type: "pin", parentId: "x" }];
  assert.equal(isFeatureHidden(fs[2], index(fs)), false);
});

test("hidden notes are hidden from players only", () => {
  const note = { flags: { foundrykeeper: { hidden: true } } };
  assert.equal(hiddenFromUser(note, { isGM: false }), true);
  assert.equal(hiddenFromUser(note, { isGM: true }), false);
  assert.equal(hiddenFromUser({ flags: {} }, { isGM: false }), false);
});
