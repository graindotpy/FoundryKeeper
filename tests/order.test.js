import { test } from "node:test";
import assert from "node:assert/strict";
import { lkPositions, lisIndices, planMoves } from "../scripts/order-sync.js";

function scopeOf(list) {
  const inScope = new Map(list.map(r => [r.id, r]));
  const children = new Map();
  for (const r of list) if (r.parentId && inScope.has(r.parentId)) {
    if (!children.has(r.parentId)) children.set(r.parentId, []);
    children.get(r.parentId).push(r);
  }
  return { inScope, children };
}

/** Apply moves to an LK sibling list the way /move does. */
function apply(order, moves) {
  const o = [...order];
  for (const m of moves) {
    o.splice(o.indexOf(m.id), 1);
    const at = m.after ? o.indexOf(m.after) + 1 : o.indexOf(m.before);
    assert.ok(at >= 0, "anchor exists");
    o.splice(at, 0, m.id);
  }
  return o;
}

test("lkPositions walks the tree in rank order, comparing ranks as plain strings", () => {
  const pos = lkPositions(scopeOf([
    { id: "b", rank: "a1" }, { id: "a", rank: "a0" },
    { id: "b2", parentId: "b", rank: "a0V" }, { id: "b1", parentId: "b", rank: "a0" },
    { id: "lower", rank: "Zz" }, // "Z" < "a" in plain string order
    { id: "nul", rank: null },
  ]));
  assert.deepEqual([...pos.keys()], ["nul", "lower", "a", "b", "b1", "b2"]);
});

test("lisIndices finds a longest increasing run", () => {
  assert.equal(lisIndices([3, 1, 2, 5, 4]).size, 3);
  assert.deepEqual([...lisIndices([0, 1, 2])].sort(), [0, 1, 2]);
  assert.equal(lisIndices([]).size, 0);
});

test("planMoves reorders with the fewest moves", () => {
  const lk = ["a", "b", "c", "d", "e"];
  const pos = new Map(lk.map((id, i) => [id, i]));
  for (const wanted of [
    ["a", "b", "c", "d", "e"], ["e", "a", "b", "c", "d"], ["b", "c", "d", "e", "a"],
    ["a", "d", "b", "c", "e"], ["e", "d", "c", "b", "a"], ["c", "a", "e", "b", "d"],
  ]) {
    const moves = planMoves(wanted, pos);
    assert.deepEqual(apply(lk, moves), wanted, wanted.join());
    assert.equal(moves.length, wanted.length - lisIndices(wanted.map(id => pos.get(id))).size);
  }
  assert.equal(planMoves(["e", "a", "b", "c", "d"], pos).length, 1);
});

test("planMoves keeps other siblings (e.g. folders) where they are", () => {
  // LK interleaves a folder (F) with entries; Foundry orders the entries alone
  const lk = ["a", "F", "b", "c"];
  const pos = new Map(lk.map((id, i) => [id, i]));
  const out = apply(lk, planMoves(["c", "a", "b"], pos));
  assert.deepEqual(out.filter(x => x !== "F"), ["c", "a", "b"]);
});
