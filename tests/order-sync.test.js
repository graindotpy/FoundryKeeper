// Order sync end to end against a fake Foundry journal directory and a fake LegendKeeper tree:
// first pushes, first syncs with content on both sides, later additions, nesting and conflicts.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { OrderSync, orderDirection, mergedOrder, displaySorted } from "../scripts/order-sync.js";

const M = "foundrykeeper";

// ---------------------------------------------------------------- fake LegendKeeper

class FakeLk {
  constructor() { this.res = new Map(); this.moves = 0; }
  /** Add a resource at the end of its parent (or at `rank`). */
  add(id, parentId = null, rank) {
    const sibs = this.kids(parentId);
    const last = sibs.length ? Number(sibs[sibs.length - 1].rank) : 0;
    this.res.set(id, { id, name: id, parentId, rank: rank ?? String(last + (1 - last) / 2) });
  }
  kids(parentId) {
    return [...this.res.values()].filter(r => r.parentId === parentId).sort((a, b) => (a.rank < b.rank ? -1 : a.rank > b.rank ? 1 : 0));
  }
  order(parentId = null) { return this.kids(parentId).map(r => r.id); }
  /** POST /resources/{id}/move: only the moved page gets a new rank (fractional index). */
  async reorderResource(id, { after, before }) {
    this.moves++;
    const r = this.res.get(id);
    const sibs = this.kids(r.parentId).filter(x => x.id !== id);
    const at = after ? sibs.findIndex(x => x.id === after) + 1 : sibs.findIndex(x => x.id === before);
    assert.ok(at >= 0, "anchor exists");
    const lo = at > 0 ? Number(sibs[at - 1].rank) : 0, hi = at < sibs.length ? Number(sibs[at].rank) : 1;
    r.rank = String((lo + hi) / 2);
    return { ...r };
  }
  /** Move a page in LK by hand (as a GM drag in LK does). */
  moveTo(id, index) {
    const r = this.res.get(id);
    const sibs = this.kids(r.parentId).filter(x => x.id !== id);
    const lo = index > 0 ? Number(sibs[index - 1].rank) : 0, hi = index < sibs.length ? Number(sibs[index].rank) : 1;
    r.rank = String((lo + hi) / 2);
  }
  scope() {
    const inScope = new Map([...this.res.values()].map(r => [r.id, { ...r }]));
    const children = new Map();
    for (const r of inScope.values()) if (r.parentId && inScope.has(r.parentId)) {
      if (!children.has(r.parentId)) children.set(r.parentId, []);
      children.get(r.parentId).push(r);
    }
    return { inScope, children };
  }
}

// ---------------------------------------------------------------- fake Foundry

let folders, journal, settings, lk;

function applyUpdates(list, updates) {
  for (const u of updates) {
    const d = list.find(x => x.id === u._id);
    for (const [k, v] of Object.entries(u)) {
      if (k === "_id") continue;
      if (k === "sort") { d.sort = v; continue; }
      const [, mod, key] = k.split(".");
      assert.equal(mod, M);
      if (key.startsWith("-=")) delete d.flags[M][key.slice(2)];
      else d.flags[M][key] = v;
    }
  }
}

beforeEach(() => {
  folders = []; journal = [];
  settings = { syncOrder: true, conflictPolicy: "lk", rootSorting: "m" };
  lk = new FakeLk();
  globalThis.CONST = { SORT_INTEGER_DENSITY: 100000 };
  globalThis.Folder = { updateDocuments: async u => applyUpdates(folders, u) };
  globalThis.JournalEntry = { updateDocuments: async u => applyUpdates(journal, u) };
  globalThis.game = {
    settings: { get: (mod, key) => (mod === "core" ? { JournalEntry: settings.rootSorting } : settings[key]) },
    get folders() { return folders; },
    get journal() { return journal; },
  };
});

/** A Foundry folder; `rid` links it to an LK page, `f` adds flags. */
function folder(name, { sort = 0, parent = null, sorting = "m", rid, f = {} } = {}) {
  const d = { id: `F-${name}`, documentName: "Folder", type: "JournalEntry", name, sort, sorting, folder: parent,
    depth: (parent?.depth ?? 0) + 1, flags: { [M]: { ...(rid ? { resourceId: rid } : {}), ...f } } };
  folders.push(d);
  return d;
}
function entry(name, { sort = 0, parent = null, rid, f = {} } = {}) {
  const d = { id: `E-${name}`, documentName: "JournalEntry", name, sort, folder: parent,
    flags: { [M]: { ...(rid ? { resourceId: rid } : {}), ...f } } };
  journal.push(d);
  return d;
}

/** What the sync's first push leaves behind: an LK page for each Foundry doc, created in `lkOrder`. */
function pushed(docs, lkOrder) {
  for (const d of lkOrder ?? docs) {
    const parentId = d.folder?.flags[M].resourceId ?? null;
    lk.add(d.name, parentId);
    Object.assign(d.flags[M], { resourceId: d.name, fCreated: true });
  }
}

/** What an import from LK leaves behind: a Foundry entry with the LK rank and sort 0. */
function imported(name, parent = null) {
  lk.add(name, parent?.flags[M].resourceId ?? null);
  return entry(name, { parent, rid: name, f: { lkRank: lk.res.get(name).rank } });
}

const shown = (parent = null, list = journal) => {
  const docs = list.filter(d => d.folder === parent);
  const alpha = (parent ? parent.sorting : settings.rootSorting) === "a";
  return docs.sort((a, b) => (alpha ? 0 : a.sort - b.sort) || a.name.localeCompare(b.name)).map(d => d.name);
};
const bySort = (parent = null, list = journal) => list.filter(d => d.folder === parent)
  .sort((a, b) => a.sort - b.sort || a.name.localeCompare(b.name)).map(d => d.name);

async function cycle({ mode } = {}) {
  const logs = [];
  const J = {
    E: { log: m => logs.push(m), warn: (m, e) => { throw e ?? new Error(m); }, pullOnly: false },
    client: lk, resources: new Map(), inFoundryScope: () => true,
  };
  await new OrderSync(J).reconcile(lk.scope(), mode ? { mode } : {});
  return logs;
}

/** Two more cycles change nothing on either side. */
async function assertStable() {
  const before = JSON.stringify([...lk.res.values()]) + JSON.stringify(journal.map(d => d.sort)) + JSON.stringify(folders.map(d => d.sort));
  const moves = lk.moves;
  await cycle(); await cycle();
  assert.equal(lk.moves, moves, "no further LK moves");
  assert.equal(JSON.stringify([...lk.res.values()]) + JSON.stringify(journal.map(d => d.sort)) + JSON.stringify(folders.map(d => d.sort)), before, "nothing changes");
}

// ---------------------------------------------------------------- first push

test("first push: LK takes Foundry's manual order, then pulls keep it", async () => {
  for (const policy of ["lk", "foundry"]) {
    settings.conflictPolicy = policy; journal = []; lk = new FakeLk();
    const docs = [entry("Cave", { sort: 300 }), entry("Abbey", { sort: 100 }), entry("Docks", { sort: 400 }), entry("Bridge", { sort: 200 })];
    pushed(docs, [docs[2], docs[0], docs[3], docs[1]]); // LK created them in another order
    await cycle();
    assert.deepEqual(lk.order(), ["Abbey", "Bridge", "Cave", "Docks"], policy);
    assert.deepEqual(shown(), ["Abbey", "Bridge", "Cave", "Docks"], "Foundry unchanged");
    assert.ok(journal.every(d => d.flags[M].fCreated === undefined), "first-push marker cleared");
    await assertStable();
  }
});

test("first push: an alphabetical folder sends the A-Z order it shows, whatever its sorts", async () => {
  settings.rootSorting = "a";
  const docs = [entry("Cave", { sort: 100 }), entry("Abbey", { sort: 900 }), entry("Bridge", { sort: 0 })];
  pushed(docs);
  await cycle();
  assert.deepEqual(lk.order(), ["Abbey", "Bridge", "Cave"]);
  assert.deepEqual(bySort(), ["Abbey", "Bridge", "Cave"], "sorts now agree with what Foundry shows");
  settings.conflictPolicy = "foundry";
  await assertStable();
});

test("first push: nested folders keep their order at every level, folders and entries separately", async () => {
  const world = folder("World", { sort: 100 }), npcs = folder("NPCs", { sort: 50 });
  const cities = folder("Cities", { parent: world, sort: 200 }), regions = folder("Regions", { parent: world, sort: 100 });
  const docs = [
    entry("Zed", { parent: world, sort: 100 }), entry("Ann", { parent: world, sort: 200 }),
    entry("Port", { parent: cities, sort: 200 }), entry("Hill", { parent: cities, sort: 100 }),
    entry("Bob", { parent: npcs, sort: 200 }), entry("Al", { parent: npcs, sort: 100 }),
    entry("Readme", { sort: 100 }),
  ];
  pushed([world, npcs]); pushed([cities, regions]); pushed(docs);
  await cycle();
  // root: folders NPCs, World (by sort); entries after them in LK as created
  assert.deepEqual(lk.order().filter(id => id !== "Readme"), ["NPCs", "World"]);
  assert.deepEqual(lk.order("World").filter(id => ["Regions", "Cities"].includes(id)), ["Regions", "Cities"]);
  assert.deepEqual(lk.order("World").filter(id => ["Zed", "Ann"].includes(id)), ["Zed", "Ann"]);
  assert.deepEqual(lk.order("Cities"), ["Hill", "Port"]);
  assert.deepEqual(lk.order("NPCs"), ["Al", "Bob"]);
  assert.deepEqual(shown(world), ["Zed", "Ann"]);
  assert.deepEqual(shown(null, folders), ["NPCs", "World"]);
  await assertStable();
});

test("first sync with pages on both sides: each side's pages keep that side's order", async () => {
  for (const policy of ["lk", "foundry"]) {
    settings.conflictPolicy = policy; journal = []; lk = new FakeLk();
    const lkA = imported("LK-A"), lkB = imported("LK-B"); // already in LK, imported with sort 0
    const docs = [entry("F-2", { sort: 200 }), entry("F-1", { sort: 100 }), entry("F-3", { sort: 300 })];
    pushed(docs, [docs[2], docs[0], docs[1]]);
    lk.moveTo("LK-B", 2); // LK: LK-A, F-3, LK-B, F-2, F-1
    await cycle();
    const order = lk.order();
    assert.deepEqual(order.filter(id => id.startsWith("F-")), ["F-1", "F-2", "F-3"], `${policy}: Foundry pages in Foundry order`);
    assert.deepEqual(order.filter(id => id.startsWith("LK-")), ["LK-A", "LK-B"], `${policy}: LK pages in LK order`);
    assert.deepEqual(shown(), order, `${policy}: Foundry shows the same order`);
    assert.ok(lkA && lkB);
    await assertStable();
  }
});

test("a folder linked by an older version (no order history, not pushed) still takes LK's order", async () => {
  lk.add("B"); lk.add("A");
  entry("A", { rid: "A" }); entry("B", { rid: "B" });
  await cycle();
  assert.deepEqual(shown(), ["B", "A"]);
  assert.equal(lk.moves, 0);
});

// ---------------------------------------------------------------- later changes

async function syncedFolder() {
  const docs = [entry("A", { sort: 100 }), entry("B", { sort: 200 }), entry("C", { sort: 300 })];
  pushed(docs);
  await cycle();
  assert.deepEqual(lk.order(), ["A", "B", "C"]);
  return docs;
}

test("later: a page added in Foundry goes to its Foundry place in LK", async () => {
  await syncedFolder();
  const n = entry("N", { sort: 150 });
  pushed([n]);
  await cycle();
  assert.deepEqual(lk.order(), ["A", "N", "B", "C"]);
  await assertStable();
});

test("later: a page added in LK goes to its LK place in Foundry, under either policy", async () => {
  for (const policy of ["lk", "foundry"]) {
    settings.conflictPolicy = policy; journal = []; lk = new FakeLk();
    await syncedFolder();
    imported("N"); lk.moveTo("N", 1);
    journal.find(d => d.name === "N").flags[M].lkRank = lk.res.get("N").rank;
    await cycle();
    assert.deepEqual(shown(), ["A", "N", "B", "C"], policy);
    await assertStable();
  }
});

test("later: pages added on both sides at once both keep their places", async () => {
  await syncedFolder();
  const f = entry("FN", { sort: 250 }); pushed([f]);        // Foundry: A B FN C
  imported("LN"); lk.moveTo("LN", 0);                       // LK: LN A B C FN
  journal.find(d => d.name === "LN").flags[M].lkRank = lk.res.get("LN").rank;
  await cycle();
  assert.deepEqual(lk.order(), ["LN", "A", "B", "FN", "C"]);
  assert.deepEqual(shown(), ["LN", "A", "B", "FN", "C"]);
  await assertStable();
});

test("later: reordered on one side follows that side", async () => {
  await syncedFolder();
  lk.moveTo("C", 0);
  await cycle();
  assert.deepEqual(shown(), ["C", "A", "B"], "LK reorder reaches Foundry");
  journal.find(d => d.name === "A").sort = 0;
  await cycle();
  assert.deepEqual(lk.order(), ["A", "C", "B"], "Foundry reorder reaches LK");
});

test("later: reordered on both sides, the conflict policy decides", async () => {
  for (const [policy, want] of [["lk", ["C", "A", "B"]], ["foundry", ["B", "C", "A"]]]) {
    settings.conflictPolicy = policy; journal = []; lk = new FakeLk();
    await syncedFolder();
    lk.moveTo("C", 0);                                             // LK: C A B
    journal.find(d => d.name === "A").sort = 400;                  // Foundry: B C A
    await cycle();
    assert.deepEqual(lk.order(), want, `${policy} wins`);
    assert.deepEqual(shown(), want, `${policy}: Foundry agrees`);
    await assertStable();
  }
});

test("other LK siblings with no Foundry entry (e.g. a map page for a scene) stay where they are", async () => {
  lk.add("Map");
  const docs = [entry("B", { sort: 200 }), entry("A", { sort: 100 })];
  pushed(docs);                                               // LK: Map B A
  await cycle();
  assert.deepEqual(lk.order().filter(id => id !== "Map"), ["A", "B"]);
  assert.equal(lk.order()[0], "Map");
});

test("a folder's own content entry stays first and is not moved in LK", async () => {
  const f = folder("Town", { sort: 100 });
  pushed([f]);
  entry("Town", { parent: f, rid: "Town", sort: 300 });     // the folder's content entry
  const kids = [entry("Inn", { parent: f, sort: 200 }), entry("Gate", { parent: f, sort: 100 })];
  pushed(kids);
  await cycle();
  assert.deepEqual(lk.order("Town"), ["Gate", "Inn"]);
  assert.deepEqual(bySort(f), ["Town", "Gate", "Inn"]);
  await assertStable();
});

test("the one-off copy to LK forces Foundry's order", async () => {
  lk.add("B"); lk.add("A");
  entry("A", { rid: "A", sort: 100 }); entry("B", { rid: "B", sort: 200 });
  await cycle({ mode: "push" });
  assert.deepEqual(lk.order(), ["A", "B"]);
});

// ---------------------------------------------------------------- helpers

test("orderDirection: a first push goes Foundry -> LK under either policy", () => {
  const fresh = [{ sort: 2, rank: "a", fromFoundry: true }, { sort: 1, rank: "b", fromFoundry: true }];
  assert.equal(orderDirection(fresh, { policy: "lk" }), "push");
  assert.equal(orderDirection(fresh.map(s => ({ ...s, sort: 0 })), { policy: "lk" }), "push");
  // with pages imported from LK beside them: merge
  assert.equal(orderDirection([...fresh, { sort: 0, rank: "c", lkRank: "c" }], { policy: "lk" }), "merge");
  // reordered existing pages on both sides is a real conflict
  const synced = [{ sort: 1, fSort: 1, rank: "a", lkRank: "a" }, { sort: 2, fSort: 2, rank: "b", lkRank: "b" }];
  assert.equal(orderDirection([{ ...synced[0], sort: 3 }, { ...synced[1], rank: "0" }, { sort: 0, rank: "c", lkRank: "c" }]), "pull");
});

test("mergedOrder slots LK's new pages in after their LK neighbour", () => {
  const lkNew = d => d.startsWith("L");
  assert.deepEqual(mergedOrder(["a", "b", "c", "L1", "L2"], ["L1", "a", "c", "L2", "b"], lkNew), ["L1", "a", "b", "c", "L2"]);
  assert.deepEqual(mergedOrder(["a", "b"], ["a", "L1", "L2", "b"], lkNew), ["a", "L1", "L2", "b"]);
  assert.deepEqual(mergedOrder(["a"], ["a"], lkNew), ["a"]);
  // the two sides disagree about the Foundry pages: LK's new pages still keep LK's order
  assert.deepEqual(mergedOrder(["F1", "F2"], ["F2", "L1", "F1", "L2"], lkNew), ["F1", "F2", "L1", "L2"]);
});

test("displaySorted lists folders shallow first and each folder's contents as Foundry shows them", () => {
  settings.rootSorting = "m";
  const top = folder("Top", { sort: 200 }), first = folder("First", { sort: 100 });
  const abc = folder("Abc", { parent: top, sorting: "a", sort: 0 });
  const kids = [entry("Zeta", { parent: abc, sort: 1 }), entry("Alpha", { parent: abc, sort: 2 })];
  assert.deepEqual(displaySorted(folders).map(d => d.name), ["First", "Top", "Abc"]);
  assert.deepEqual(displaySorted(kids).map(d => d.name), ["Alpha", "Zeta"]);
  assert.ok(first);
});
