// Links to pages that weren't synced yet when a page was sent or pulled, and how later checks
// turn them into real links (JournalSync against a small in-memory Foundry and LK).
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { DOMParser } from "linkedom";
import { JournalSync } from "../scripts/journal-sync.js";
import { LKError } from "../scripts/lk-client.js";
import { blocksToHtml, hashString, resolvableRawLinks, resolvableLkMentions } from "../scripts/convert.js";

const M = "foundrykeeper";
globalThis.DOMParser = DOMParser;
globalThis.CONST = { DOCUMENT_OWNERSHIP_LEVELS: { INHERIT: -1, NONE: 0, LIMITED: 1, OBSERVER: 2, OWNER: 3 }, JOURNAL_ENTRY_PAGE_FORMATS: { HTML: 1 } };
const settings = { conflictPolicy: "lk", syncFolderId: "", lkRootId: "", syncMediaPages: true, playerOwnership: 0 };
globalThis.game = { settings: { get: (_m, k) => settings[k] }, journal: [], folders: [] };

/** Apply a Foundry-style update ("a.b.c" keys, "-=key" deletions) to a plain object. */
function applyUpdate(doc, data) {
  for (const [path, v] of Object.entries(data)) {
    const keys = path.split(".");
    let o = doc;
    for (const k of keys.slice(0, -1)) o = (o[k] ??= {});
    const last = keys.at(-1);
    if (last.startsWith("-=")) delete o[last.slice(2)];
    else o[last] = v;
  }
}

function makeEntry(id, name, rid, pages = []) {
  const entry = { id, name, documentName: "JournalEntry", uuid: `JournalEntry.${id}`, folder: null, ownership: {}, flags: { [M]: rid ? { resourceId: rid, hidden: false } : {} } };
  entry.update = async d => applyUpdate(entry, d);
  const list = pages.map(p => {
    const page = { sort: 0, ownership: {}, documentName: "JournalEntryPage", type: "text", ...p, parent: entry, uuid: `JournalEntry.${id}.JournalEntryPage.${p.id}` };
    page.update = async d => applyUpdate(page, d);
    return page;
  });
  entry.pages = Object.assign(list, { size: list.length, contents: list });
  return entry;
}

const docs = () => [...game.journal].flatMap(e => [e, ...e.pages]);
globalThis.fromUuidSync = (uuid, { relative } = {}) => {
  if (uuid.startsWith(".")) {
    const id = uuid.split(".").at(-1);
    return relative?.parent?.pages.find(p => p.id === id) ?? null;
  }
  return docs().find(d => d.uuid === uuid) ?? null;
};

/** A fake LK: documents by "rid/did", each { version, blocks }; counts calls. */
function makeLk() {
  const store = new Map();
  const calls = { get: 0, put: 0 };
  const client = {
    canPatch: false,
    appUrl: rid => `https://lk/${rid}`,
    getResource: async rid => ({ id: rid, isHidden: false, documents: [...store.keys()].filter(k => k.startsWith(rid + "/")).map(k => ({ id: k.split("/")[1], isHidden: false })) }),
    getBlocks: async (rid, did) => { calls.get++; const d = store.get(`${rid}/${did}`); return { version: d.version, blocks: structuredClone(d.blocks) }; },
    putBlocks: async (rid, did, blocks, version) => {
      calls.put++;
      const d = store.get(`${rid}/${did}`);
      if (version !== undefined && version !== d.version) throw new LKError(412, { code: "VERSION_MISMATCH" }, "PUT", "blocks");
      d.version++; d.blocks = structuredClone(blocks);
      return { version: d.version, blocks: structuredClone(d.blocks) };
    },
  };
  return { store, calls, client };
}

let lk, sync;
const engine = () => ({ client: lk.client, state: {}, log() {}, warn(msg) { throw new Error(`unexpected warning: ${msg}`); }, debounce() {}, saveState: async () => {}, assetUrl: async u => u });

/** A page as the sync leaves it after a push or pull: LK holds `blocks`, Foundry the matching HTML. */
function linkedPage(id, rid, did, blocks, html) {
  lk.store.set(`${rid}/${did}`, { version: 3, blocks: structuredClone(blocks) });
  return { id, name: "Main", text: { content: html }, flags: { [M]: { documentId: did, version: 3, blocks: structuredClone(blocks), hash: hashString(html), docHidden: false } } };
}

beforeEach(() => {
  lk = makeLk();
  sync = new JournalSync(engine());
  game.journal = [];
});

test("resolvableRawLinks counts only raw links whose target now has an LK page", () => {
  const blocks = [{ kind: "paragraph", content: [{ text: "See @UUID[JournalEntry.B]{Bee}, @UUID[Actor.x]{Gob} and @JournalEntry[C]{Sea}" }] },
    { kind: "table", children: [{ kind: "tableRow", children: [{ kind: "tableCell", children: [{ kind: "paragraph", content: [{ text: "@UUID[.P2]{sib}", bold: true }] }] }] }] }];
  const resolve = (uuid, rel) => uuid === "JournalEntry.B" || uuid === "JournalEntry.C" || (uuid === ".P2" && rel) ? { resourceId: "r" } : null;
  assert.equal(resolvableRawLinks(blocks, resolve, { id: "P1" }), 3);
  assert.equal(resolvableRawLinks(blocks, () => null), 0);
  assert.equal(resolvableRawLinks([{ kind: "paragraph", content: [{ mention: { resourceId: "r", text: "x" } }] }], resolve), 0);
});

test("resolvableLkMentions finds LK links whose target is now in Foundry", () => {
  const html = `<p><a class="fk-lk-mention" href="https://lk/rB" data-lk-resource="rB">Bee</a> and <a data-lk-document="d1" data-lk-resource="rC" href="#">Sea</a></p>`;
  assert.equal(resolvableLkMentions(html, rid => rid === "rB" ? "JournalEntry.B" : null), 1);
  assert.equal(resolvableLkMentions(html, (rid, did) => rid === "rC" && did === "d1" ? "JournalEntry.C" : null), 1);
  assert.equal(resolvableLkMentions("<p>no links</p>", () => "x"), 0);
});

test("a link sent before its target reached LK is sent again as an LK link", async () => {
  const raw = [{ id: "b1", kind: "paragraph", content: [{ text: "Ask @UUID[JournalEntry.B.JournalEntryPage.PB]{Lord Marrowgar's} herald." }] }];
  const html = blocksToHtml(raw, {});
  const a = makeEntry("A", "Alpha", "rA", [linkedPage("PA", "rA", "dA", raw, html)]);
  const b = makeEntry("B", "Lord Marrowgar", "rB", [linkedPage("PB", "rB", "dB", [{ id: "x", kind: "paragraph", content: [{ text: "Bones." }] }], "<p>Bones.</p>")]);
  game.journal = [a, b];
  const ctx = sync.converterContext();
  assert.equal(sync.rawLinksDue(a.pages[0], ctx), true);
  assert.equal(sync.rawLinksDue(b.pages[0], ctx), false);
  await sync.checkContent(0, sync.index(), ctx);
  assert.equal(lk.calls.put, 1, "one push");
  const run = lk.store.get("rA/dA").blocks[0].content[1];
  assert.deepEqual(run, { mention: { resourceId: "rB", documentId: "dB", text: "Lord Marrowgar's" } });
  assert.equal(a.pages[0].flags[M].version, 4);
  assert.match(a.pages[0].text.content, /@UUID\[JournalEntry\.B\.JournalEntryPage\.PB\]\{Lord Marrowgar's\}/, "Foundry keeps the link");
  // and it settles: the next check does nothing
  lk.calls.get = lk.calls.put = 0;
  await sync.checkContent(0, sync.index(), sync.converterContext());
  assert.deepEqual(lk.calls, { get: 0, put: 0 });
});

test("links to sibling pages (@UUID[.id]) become LK links too", async () => {
  const raw = [{ id: "b1", kind: "paragraph", content: [{ text: "See @UUID[.P2]{the other page}." }] }];
  const html = blocksToHtml(raw, {});
  const a = makeEntry("A", "Alpha", "rA", [linkedPage("P1", "rA", "d1", raw, html), linkedPage("P2", "rA", "d2", [], "")]);
  game.journal = [a];
  await sync.checkContent(0, sync.index(), sync.converterContext());
  assert.deepEqual(lk.store.get("rA/d1").blocks[0].content[1], { mention: { resourceId: "rA", documentId: "d2", text: "the other page" } });
});

test("links LK can't express (actors, unsynced entries) stay as they are and cost nothing", async () => {
  const raw = [{ id: "b1", kind: "paragraph", content: [{ text: "@UUID[Actor.gob]{Goblin} and @UUID[JournalEntry.U]{Unsynced}" }] }];
  const html = blocksToHtml(raw, {});
  game.journal = [makeEntry("A", "Alpha", "rA", [linkedPage("PA", "rA", "dA", raw, html)]), makeEntry("U", "Unsynced", null, [])];
  await sync.checkContent(0, sync.index(), sync.converterContext());
  assert.deepEqual(lk.calls, { get: 0, put: 0 });
  assert.equal(game.journal[0].pages[0].text.content, html);
});

test("an LK edit since the raw link was sent is pulled first, and the link is fixed on the next check", async () => {
  const raw = [{ id: "b1", kind: "paragraph", content: [{ text: "Ask @UUID[JournalEntry.B]{Bee}." }] }];
  const html = blocksToHtml(raw, {});
  const a = makeEntry("A", "Alpha", "rA", [linkedPage("PA", "rA", "dA", raw, html)]);
  game.journal = [a, makeEntry("B", "Bee", "rB", [])];
  const edited = [...raw, { id: "b2", kind: "paragraph", content: [{ text: "Added in LK." }] }];
  lk.store.set("rA/dA", { version: 7, blocks: structuredClone(edited) });
  await sync.checkContent(0, sync.index(), sync.converterContext());
  assert.equal(lk.calls.put, 0, "no push over the LK edit");
  assert.match(a.pages[0].text.content, /Added in LK/);
  assert.equal(a.pages.length, 1, "no conflict copy");
  await sync.checkContent(0, sync.index(), sync.converterContext());
  assert.equal(lk.calls.put, 1);
  const blocks = lk.store.get("rA/dA").blocks;
  assert.deepEqual(blocks[0].content[1], { mention: { resourceId: "rB", text: "Bee" } });
  assert.equal(blocks[1].content[0].text, "Added in LK.");
});

test("an LK link pulled before its target was in Foundry becomes a Foundry link, with no LK calls", async () => {
  const blocks = [{ id: "b1", kind: "paragraph", content: [{ text: "Ask " }, { mention: { resourceId: "rB" } }, { text: "." }] }];
  game.journal = [];
  sync.resources = new Map([["rB", { id: "rB", name: "Bee" }]]);
  const html = blocksToHtml(blocks, sync.converterContext());
  assert.match(html, /data-lk-resource="rB"/);
  const a = makeEntry("A", "Alpha", "rA", [linkedPage("PA", "rA", "dA", blocks, html)]);
  game.journal = [a];
  await sync.checkContent(0, sync.index(), sync.converterContext());
  assert.equal(a.pages[0].text.content, html, "target still not in Foundry: unchanged");
  game.journal = [a, makeEntry("B", "Bee", "rB", [])];
  await sync.checkContent(0, sync.index(), sync.converterContext());
  assert.match(a.pages[0].text.content, /@UUID\[JournalEntry\.B\]\{Bee\}/);
  assert.equal(a.pages[0].flags[M].hash, hashString(a.pages[0].text.content));
  assert.deepEqual(lk.calls, { get: 0, put: 0 });
  // a page edited in Foundry since the pull is left to the normal sync
  const b2 = makeEntry("C", "Gamma", "rC", [linkedPage("PC", "rC", "dC", blocks, html)]);
  b2.pages[0].text.content = html + "<p>edited</p>";
  game.journal = [b2, makeEntry("B", "Bee", "rB", [])];
  await sync.relinkFoundry(b2.pages[0], sync.converterContext());
  assert.match(b2.pages[0].text.content, /data-lk-resource="rB"/);
});

test("an LK edit racing the relink push is pulled, not treated as a conflict", async () => {
  const raw = [{ id: "b1", kind: "paragraph", content: [{ text: "Ask @UUID[JournalEntry.B]{Bee}." }] }];
  const html = blocksToHtml(raw, {});
  const a = makeEntry("A", "Alpha", "rA", [linkedPage("PA", "rA", "dA", raw, html)]);
  game.journal = [a, makeEntry("B", "Bee", "rB", [])];
  // LK changes right after the version check
  const getBlocks = lk.client.getBlocks;
  let first = true;
  lk.client.getBlocks = async (rid, did) => {
    const res = await getBlocks(rid, did);
    if (first) { first = false; lk.store.set("rA/dA", { version: 9, blocks: [...structuredClone(raw), { id: "b2", kind: "paragraph", content: [{ text: "Racing LK edit." }] }] }); }
    return res;
  };
  settings.conflictPolicy = "foundry";
  try {
    await sync.checkContent(0, sync.index(), sync.converterContext());
  } finally { settings.conflictPolicy = "lk"; }
  assert.equal(a.pages.length, 1, "no conflict copy");
  assert.match(a.pages[0].text.content, /Racing LK edit/, "the LK edit is pulled");
  assert.equal(lk.store.get("rA/dA").version, 9, "LK's edit is not overwritten");
  await sync.checkContent(0, sync.index(), sync.converterContext());
  assert.deepEqual(lk.store.get("rA/dA").blocks[0].content[1], { mention: { resourceId: "rB", text: "Bee" } });
  assert.equal(lk.store.get("rA/dA").blocks[1].content[0].text, "Racing LK edit.");
});
