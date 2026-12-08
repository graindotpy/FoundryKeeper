import { test } from "node:test";
import assert from "node:assert/strict";

// Minimal Foundry stubs so the search window's logic runs under node.
globalThis.foundry = { applications: { api: { ApplicationV2: class { constructor() {} async close() {} } } } };
const settings = { apiKey: "k", projectId: "proj" };
globalThis.game = {
  user: { isGM: true },
  settings: { get: (m, k) => settings[k] },
  journal: { find: () => null, get: () => null },
};
const { LegendKeeperSearch } = await import("../scripts/search.js");

const tick = ms => new Promise(r => setTimeout(r, ms));

/** A search window whose LK client answers each query after `delays[q]` ms. */
function makeApp(delays = {}) {
  const app = new LegendKeeperSearch();
  app.element = null;
  const opened = [];
  app.openResult = (r, o) => opened.push([r.name, !!o?.lk]);
  app.client = () => ({
    p: x => x,
    get: async (path, { query }) => {
      await tick(delays[query.q] ?? 5);
      return { data: [1, 2, 3].map(i => ({ resource: { id: `${query.q}${i}`, name: `${query.q} ${i}`, tags: [] } })) };
    },
  });
  return { app, opened };
}
const key = (app, k, shiftKey = false) => app._onKey({ key: k, shiftKey, preventDefault() {}, stopPropagation() {} });

test("ArrowDown twice then Enter opens the third result", async () => {
  const { app, opened } = makeApp();
  app._schedule("goose");
  await tick(300);
  key(app, "ArrowDown"); key(app, "ArrowDown"); key(app, "Enter");
  assert.deepEqual(opened, [["goose 3", false]]);
});

test("Enter before the debounce fires opens the top hit of the typed query", async () => {
  const { app, opened } = makeApp();
  app._schedule("marta");
  key(app, "Enter", true);
  await tick(50);
  assert.deepEqual(opened, [["marta 1", true]]);
});

test("Enter while the current search is in flight waits for it, not the old results", async () => {
  const { app, opened } = makeApp({ new: 100 });
  app._schedule("old");
  await tick(300);
  app._schedule("new");
  await tick(270); // debounce fired, request still in flight
  key(app, "Enter");
  assert.deepEqual(opened, []);
  await tick(150);
  assert.deepEqual(opened, [["new 1", false]]);
});

test("a pending Enter is dropped if the user keeps typing", async () => {
  const { app, opened } = makeApp({ first: 100 });
  app._schedule("first");
  key(app, "Enter");
  await tick(20);
  app._schedule("second");
  await tick(400);
  assert.deepEqual(opened, []);
  assert.equal(app.results[0].name, "second 1");
});

test("Enter on a cleared input opens nothing", async () => {
  const { app, opened } = makeApp();
  app._schedule("goose");
  await tick(300);
  app._schedule("  ");
  key(app, "Enter");
  await tick(20);
  assert.deepEqual(opened, []);
});

test("closing the window cancels a pending Enter", async () => {
  const { app, opened } = makeApp({ slow: 100 });
  app._schedule("slow");
  key(app, "Enter");
  await tick(20);
  await app.close();
  await tick(150);
  assert.deepEqual(opened, []);
});

test("Enter after typing and undoing a character waits for a fresh search", async () => {
  const { app, opened } = makeApp({ abc: 60 });
  app._schedule("abc");
  await tick(270); // search for "abc" in flight
  app._schedule("abcd");
  app._schedule("abc");
  key(app, "Enter");
  await tick(150);
  assert.deepEqual(opened, [["abc 1", false]]);
});
