/**
 * End-to-end test against a live Foundry world and a scratch LegendKeeper project.
 * Drives a Chromium tab over CDP (playwright-core), logs in as a GM, and checks both sides.
 *
 * Env: CDP_URL (optional, http://<ip>:9223; default launches local headless Chromium), PLAYWRIGHT_MODULE, FOUNDRY_URL, FOUNDRY_WORLD (must match the active world),
 *      FOUNDRY_USER, FOUNDRY_PW_FILE, LK_KEY_FILE, LK_PROJECT, RELAY_URL (a relay the browser can reach),
 *      ONLY (optional comma-separated step ids, e.g. configure,bulk-to-lk),
 *      BROWSER_CHANNEL (optional, e.g. "chrome": launch that installed browser with its real GPU instead of SwiftShader),
 *      FK_E2E_ROOT (optional LK root page name, default "FK E2E Root": give each parallel run its own)
 * Never point this at a real campaign: it creates and deletes journals, scenes and LK pages.
 * Everything it makes lives under its own scope (LK page "FK E2E Root" with the synced maps under its child
 * "FK E2E Scenes", journal folder "FK E2E Root", scene folder "FK E2E Scenes"); the module's world settings are put back when it finishes, so it can
 * share a test world with other work. Only one GM client syncs per world: if another GM with an API
 * key is the sync leader, the run stops at the first step.
 */
import { readFileSync } from "node:fs";
import { deflateSync, crc32 } from "node:zlib";
import assert from "node:assert/strict";

const env = k => { const v = process.env[k]; if (!v) throw new Error(`set ${k}`); return v; };
const FOUNDRY = env("FOUNDRY_URL"), WORLD = env("FOUNDRY_WORLD"), PROJECT = env("LK_PROJECT");
const KEY = readFileSync(env("LK_KEY_FILE"), "utf8").trim();
const PW = process.env.FOUNDRY_PW_FILE ? readFileSync(process.env.FOUNDRY_PW_FILE, "utf8").trim() : "";
const ONLY = process.env.ONLY ? new Set(process.env.ONLY.split(",")) : null;
const ROOT_NAME = process.env.FK_E2E_ROOT || "FK E2E Root";
let LK_ROOT = null, LK_MAPS = null, savedSettings = null;
const SHARED_SETTINGS = ["enabled", "projectId", "relayUrl", "lkRootId", "mapsParentId", "syncFolderId", "sceneFolderId", "pollSeconds",
  "syncJournals", "syncScenes", "syncPins", "pushNotes", "lkDeleteAction", "foundryDeleteAction", "sceneDeleteAction",
  "playerOwnership", "createHidden", "conflictPolicy", "state"];

// parallel runs share the key's rate limits: wait out a 429 like the module's own client does
const lk = async (method, path, body) => {
  let r;
  for (let attempt = 0; ; attempt++) {
    r = await fetch(`https://www.legendkeeper.com/api/v3/projects/${PROJECT}${path}`, {
      method, headers: { Authorization: `Bearer ${KEY}`, ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (r.status !== 429 || attempt >= 6) break;
    await new Promise(res => setTimeout(res, (Number(r.headers.get("retry-after")) || 2 ** attempt) * 1000));
  }
  const t = await r.text();
  if (!r.ok) throw new Error(`${method} ${path} ${r.status} ${t}`);
  return t ? JSON.parse(t) : null;
};
/** Every LK resource under this run's root page (other runs share the project). */
const lkList = async () => {
  const out = []; let c; do { const r = await lk("GET", `/resources?limit=100${c ? `&cursor=${c}` : ""}`); out.push(...r.data); c = r.hasMore ? r.nextCursor : null; } while (c);
  const byId = new Map(out.map(r => [r.id, r]));
  const mine = r => { for (let p = byId.get(r.parentId); p; p = byId.get(p.parentId)) if (p.id === LK_ROOT) return true; return false; };
  return out.filter(mine);
};
const sleep = ms => new Promise(r => setTimeout(r, ms));
/** A w x h gradient PNG, for test map images. */
function testPng(w = 512, h = 384) {
  const rows = [];
  for (let y = 0; y < h; y++) { const row = Buffer.alloc(1 + w * 3); for (let x = 0; x < w; x++) row.set([x * 255 / w, y * 255 / h, 120], 1 + x * 3); rows.push(row); }
  const chunk = (t, d) => { const len = Buffer.alloc(4); len.writeUInt32BE(d.length); const td = Buffer.concat([Buffer.from(t), d]); const c = Buffer.alloc(4); c.writeUInt32BE(crc32(td)); return Buffer.concat([len, td, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(Buffer.concat(rows))), chunk("IEND", Buffer.alloc(0))]);
}

const status = await (await fetch(`${FOUNDRY}/api/status`)).json();
if (status.world !== WORLD) throw new Error(`active world is ${status.world}, expected ${WORLD}`);
const projects = await (await fetch("https://www.legendkeeper.com/api/v3/projects", { headers: { Authorization: `Bearer ${KEY}` } })).json();
if (!projects.data.some(p => p.id === PROJECT) || projects.data.length !== 1) throw new Error("the LK key must reach exactly the scratch project");

// CDP_URL: drive an existing Chromium; otherwise launch a local headless one (WebGL via SwiftShader,
// which Foundry's canvas needs). PLAYWRIGHT_MODULE picks the playwright build matching that browser.
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE ?? "playwright-core");
const browser = process.env.CDP_URL ? await chromium.connectOverCDP(process.env.CDP_URL)
  : process.env.BROWSER_CHANNEL ? await chromium.launch({ channel: process.env.BROWSER_CHANNEL, args: ["--enable-gpu", "--ignore-gpu-blocklist"] })
  : await chromium.launch({ args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist"] });
const context = browser.contexts()[0] ?? await browser.newContext({ viewport: { width: 1600, height: 1000 } });
const page = await context.newPage();
page.on("console", m => { if (/FoundryKeeper/.test(m.text())) console.log("   [fk]", m.text().replace("FoundryKeeper | ", "")); });
page.on("pageerror", e => console.log("   [pageerror]", e.message));
// Foundry warns with a stack trace when a module uses something a later version removes
const deprecations = new Set();
page.on("console", m => { if (/deprecated|Backwards-compatible support will be removed/i.test(m.text()) && /modules\/foundrykeeper\//.test(m.text())) deprecations.add(m.text().slice(0, 1500)); });
const ev = (fn, arg) => page.evaluate(fn, arg);
const results = [];
let aborted = false;
async function step(name, fn) {
  if (aborted || (ONLY && !ONLY.has(name.split(":")[0]))) return;
  process.stdout.write(`• ${name}\n`);
  try { await fn(); results.push([name, "ok"]); console.log("  ✔"); }
  catch (e) { results.push([name, e.message]); console.log("  ✖", e.message); if (name.startsWith("configure")) aborted = true; }
}
async function idle(timeout = 90000) {
  await sleep(300);
  await page.waitForFunction(() => { const e = game.foundrykeeper.engine; return e.pending === 0 && e.debounces.size === 0; }, null, { timeout, polling: 250 });
}
async function syncNow() { await ev(() => game.foundrykeeper.engine.syncNow()); await idle(); }
const entryByName = name => ev(n => { const e = game.journal.getName(n); return e && { id: e.id, uuid: e.uuid, flags: e.flags.foundrykeeper, folder: e.folder?.name ?? null, pages: e.pages.map(p => ({ id: p.id, name: p.name, html: p.text.content, flags: { documentId: p.flags.foundrykeeper?.documentId, version: p.flags.foundrykeeper?.version } })) }; }, name);

try {
  await page.goto(`${FOUNDRY}/join`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector('select[name="userid"], select[name="userId"]', { timeout: 30000 });
  await page.selectOption('select[name="userid"], select[name="userId"]', { label: env("FOUNDRY_USER") });
  if (PW) await page.fill('input[name="password"]', PW);
  await page.click('button[name="join"]');
  await page.waitForURL(/\/game/, { timeout: 30000 });
  await page.waitForFunction(() => window.game?.ready === true && !!game.foundrykeeper, null, { timeout: 120000 });
  // the module's own helpers for what differs between Foundry versions, for building fixtures
  console.log(await ev(async () => {
    window.FKC = await import(foundry.utils.getRoute("modules/foundrykeeper/scripts/compat.js"));
    return `Foundry ${game.version}, ${game.system.id} ${game.system.version}`;
  }));

  // the test's own scope
  const roots = (await lk("GET", "/resources?parentId=root&limit=100")).data;
  LK_ROOT = roots.find(r => r.name === ROOT_NAME)?.id ?? (await lk("POST", "/resources", { name: ROOT_NAME })).id;
  // synced maps go under the run's root too (the module skips its maps parent when syncing journals)
  const kids = (await lk("GET", `/resources?parentId=${LK_ROOT}&limit=100`)).data;
  LK_MAPS = kids.find(r => r.name === "FK E2E Scenes")?.id ?? (await lk("POST", "/resources", { parentId: LK_ROOT, name: "FK E2E Scenes", iconGlyph: "map" })).id;
  await ev(async () => {
    window.FK_ROOT = (game.folders.find(f => f.type === "JournalEntry" && f.name === "FK E2E Root" && !f.folder)
      ?? await Folder.create({ name: "FK E2E Root", type: "JournalEntry" })).id;
    window.FK_SCENES = (game.folders.find(f => f.type === "Scene" && f.name === "FK E2E Scenes" && !f.folder)
      ?? await Folder.create({ name: "FK E2E Scenes", type: "Scene" })).id;
  });
  savedSettings = await ev(keys => Object.fromEntries(keys.map(k => [k, game.settings.get("foundrykeeper", k)])), SHARED_SETTINGS);

  await step("configure: connect and run the first sync", async () => {
    await ev(async ({ key, project, relay, root, maps }) => {
      await game.settings.set("foundrykeeper", "lkRootId", root);
      await game.settings.set("foundrykeeper", "mapsParentId", maps);
      await game.settings.set("foundrykeeper", "syncFolderId", window.FK_ROOT);
      await game.settings.set("foundrykeeper", "sceneFolderId", window.FK_SCENES);
      await game.settings.set("foundrykeeper", "apiKey", key);
      await game.settings.set("foundrykeeper", "projectId", project);
      await game.settings.set("foundrykeeper", "pollSeconds", 600);
      for (const [k, v] of Object.entries({ lkDeleteAction: "archive", foundryDeleteAction: "delete", playerOwnership: 0, conflictPolicy: "lk", syncJournals: true, syncScenes: true, syncPins: true, pushNotes: true, createHidden: false })) await game.settings.set("foundrykeeper", k, v);
      await game.settings.set("foundrykeeper", "relayUrl", relay);
      await game.settings.set("foundrykeeper", "enabled", true);
      await game.foundrykeeper.engine.refresh();
    }, { key: KEY, project: PROJECT, relay: process.env.RELAY_URL ?? "", root: LK_ROOT, maps: LK_MAPS });
    const leader = await ev(() => game.foundrykeeper.engine.constructor.leader()?.name);
    if (leader !== process.env.FOUNDRY_USER) throw new Error(`another GM (${leader}) is the sync leader in this world; not running`);
    await page.waitForFunction(() => game.foundrykeeper.engine.running, null, { timeout: 10000 });
    await idle(240000);
    const st = await ev(() => game.foundrykeeper.engine.status());
    assert.equal(st.isLeader, true);
    assert.ok(st.lastSync, "first sync finished");
    assert.equal(st.lastError, null, JSON.stringify(st.lastError));
  });

  await step("lk2f: LK page created via API appears in Foundry with content", async () => {
    await lk("POST", "/resources", { parentId: LK_ROOT, name: "FK E2E Innkeeper", documents: [{ type: "page", blocks: [
      { kind: "heading", level: 2, content: [{ text: "Marta" }] },
      { kind: "paragraph", content: [{ text: "Runs the " }, { text: "Gilded Goose", bold: true }, { text: "." }] },
      { kind: "secret", children: [{ kind: "paragraph", content: [{ text: "Is secretly a spy." }] }] },
    ] }] });
    await syncNow();
    const e = await entryByName("FK E2E Innkeeper");
    assert.ok(e, "entry imported");
    assert.match(e.pages[0].html, /<strong>Gilded Goose<\/strong>/);
    assert.match(e.pages[0].html, /class="secret"/);
  });

  await step("f2lk: Foundry journal created appears in LK", async () => {
    await ev(async () => {
      const marta = game.journal.getName("FK E2E Innkeeper");
      await JournalEntry.create({ folder: window.FK_ROOT, name: "FK E2E Tavern", pages: [{ name: "Overview", type: "text", text: { content:
        `<h2>The Gilded Goose</h2><p>A <em>cosy</em> inn run by @UUID[${marta.uuid}]{Marta}.</p><ul><li><p>Ale: 4cp</p></li><li><p>Room: 5sp</p></li></ul>` } }] });
    });
    await idle();
    const e = await entryByName("FK E2E Tavern");
    assert.ok(e.flags?.resourceId, "linked to LK");
    const marta = await entryByName("FK E2E Innkeeper");
    const blocks = await lk("GET", `/resources/${e.flags.resourceId}/docs/${e.pages[0].flags.documentId}/blocks`);
    assert.deepEqual(blocks.blocks.map(b => b.kind), ["heading", "paragraph", "bulletList"]);
    const mention = blocks.blocks[1].content.find(r => r.mention);
    assert.equal(mention?.mention.resourceId, marta.flags.resourceId, "mention points at the LK page of the linked entry");
  });

  await step("f2lk-edit: editing in Foundry updates LK", async () => {
    await ev(async () => {
      const p = game.journal.getName("FK E2E Tavern").pages.contents[0];
      await p.update({ "text.content": p.text.content.replace("Room: 5sp", "Room: 7sp") });
    });
    await idle();
    const e = await entryByName("FK E2E Tavern");
    const blocks = await lk("GET", `/resources/${e.flags.resourceId}/docs/${e.pages[0].flags.documentId}/blocks`);
    assert.match(blocks.text, /Room: 7sp/);
  });

  await step("lk2f-edit: editing in LK updates Foundry", async () => {
    const e = await entryByName("FK E2E Tavern");
    const cur = await lk("GET", `/resources/${e.flags.resourceId}/docs/${e.pages[0].flags.documentId}/blocks`);
    const blocks = [...cur.blocks, { kind: "paragraph", content: [{ text: "Closed on holy days." }] }];
    await lk("PUT", `/resources/${e.flags.resourceId}/docs/${e.pages[0].flags.documentId}/blocks`, { blocks });
    await syncNow();
    const after = await entryByName("FK E2E Tavern");
    assert.match(after.pages[0].html, /Closed on holy days/);
    assert.match(after.pages[0].html, /Room: 7sp/);
    assert.match(after.pages[0].html, /@UUID\[JournalEntry\.[^\]]+\]\{Marta\}/, "mention survives as a Foundry link");
  });

  await step("rename: both directions", async () => {
    const e = await entryByName("FK E2E Innkeeper");
    await lk("PATCH", `/resources/${e.flags.resourceId}`, { name: "FK E2E Innkeeper Marta" });
    await syncNow();
    assert.ok(await entryByName("FK E2E Innkeeper Marta"), "renamed in Foundry");
    await ev(() => game.journal.getName("FK E2E Tavern").update({ name: "FK E2E Gilded Goose" }));
    await idle();
    const t = await entryByName("FK E2E Gilded Goose");
    const r = await lk("GET", `/resources/${t.flags.resourceId}`);
    assert.equal(r.name, "FK E2E Gilded Goose");
  });

  await step("folders: a Foundry folder becomes a parent page in LK", async () => {
    await ev(async () => {
      const f = await Folder.create({ name: "FK E2E Region", type: "JournalEntry", folder: window.FK_ROOT });
      await JournalEntry.create({ folder: window.FK_ROOT, name: "FK E2E Village", folder: f.id, pages: [{ name: "Village", type: "text", text: { content: "<p>Small.</p>" } }] });
    });
    await idle();
    const v = await entryByName("FK E2E Village");
    const fr = await ev(() => game.folders.getName("FK E2E Region")?.flags.foundrykeeper?.resourceId);
    assert.ok(fr, "folder linked");
    const r = await lk("GET", `/resources/${v.flags.resourceId}`);
    assert.equal(r.parentId, fr);
  });

  await step("lk-tree: LK child pages import inside a folder", async () => {
    const parent = await lk("POST", "/resources", { parentId: LK_ROOT, name: "FK E2E Kingdom", documents: [{ type: "page", blocks: [{ kind: "paragraph", content: [{ text: "A kingdom." }] }] }] });
    await lk("POST", "/resources", { parentId: LK_ROOT, name: "FK E2E Capital", parentId: parent.id, documents: [{ type: "page", blocks: [{ kind: "paragraph", content: [{ text: "The capital." }] }] }] });
    await syncNow();
    const k = await entryByName("FK E2E Kingdom"), c = await entryByName("FK E2E Capital");
    assert.equal(k.folder, "FK E2E Kingdom", "parent content sits in its own folder");
    assert.equal(c.folder, "FK E2E Kingdom");
  });

  await step("order: page order within a folder follows LK, and Foundry reorders go to LK", async () => {
    const parent = await lk("POST", "/resources", { parentId: LK_ROOT, name: "FK E2E Order" });
    const kids = [];
    for (const n of ["A", "B", "C"]) kids.push(await lk("POST", "/resources", { name: `FK E2E Order ${n}`, parentId: parent.id, documents: [{ type: "page" }] })); // LK now rejects an empty block list
    const foundryOrder = () => ev(() => game.folders.find(f => f.flags.foundrykeeper?.resourceId && f.name === "FK E2E Order")
      .contents.sort((a, b) => a.sort - b.sort || a.name.localeCompare(b.name)).map(e => e.name.replace("FK E2E Order ", "")));
    const lkOrder = async () => (await lk("GET", `/resources?parentId=${parent.id}&limit=100`)).data
      .sort((a, b) => (a.rank < b.rank ? -1 : a.rank > b.rank ? 1 : 0)).map(r => r.name.replace("FK E2E Order ", ""));
    try {
      await syncNow();
      assert.deepEqual(await foundryOrder(), ["A", "B", "C"], "imported in LK order");
      // reorder in LK: C first
      await lk("POST", `/resources/${kids[2].id}/move`, { before: kids[0].id });
      await syncNow();
      assert.deepEqual(await foundryOrder(), ["C", "A", "B"], "LK reorder reaches Foundry");
      // reorder in Foundry: B to the top (as a sidebar drag does)
      await ev(async () => {
        const f = game.folders.find(x => x.flags.foundrykeeper?.resourceId && x.name === "FK E2E Order");
        const b = f.contents.find(e => e.name === "FK E2E Order B");
        const top = Math.min(...f.contents.map(e => e.sort));
        await b.update({ sort: top - 1 });
      });
      await idle();
      assert.deepEqual(await lkOrder(), ["B", "C", "A"], "Foundry reorder reaches LK");
      await syncNow();
      assert.deepEqual(await foundryOrder(), ["B", "C", "A"], "stable after a sync");
    } finally {
      await lk("DELETE", `/resources/${parent.id}?cascade=true`).catch(() => {});
      await syncNow().catch(() => {});
      await ev(async () => {
        for (const e of game.journal.filter(x => x.name.startsWith("FK E2E Order"))) await e.delete({ foundrykeeper: true });
        for (const f of game.folders.filter(x => x.name.startsWith("FK E2E Order"))) await f.delete({ foundrykeeper: true, deleteSubfolders: true, deleteContents: true });
      });
    }
  });

  await step("first-push: content made in Foundry before syncing keeps Foundry's order in both places", async () => {
    const P = "FK E2E First";
    // made while no sync leader is online, in an order unlike the one Foundry shows (creation order
    // is what LK gets by default): a manual folder, a nested manual folder, an alphabetical folder
    await ev(() => game.foundrykeeper.engine.stop());
    await ev(async P => {
      const top = await Folder.create({ name: `${P} Top`, type: "JournalEntry", folder: window.FK_ROOT, sorting: "m" });
      const inner = await Folder.create({ name: `${P} Inner`, type: "JournalEntry", folder: top.id, sorting: "m", sort: 200 });
      await Folder.create({ name: `${P} Early`, type: "JournalEntry", folder: top.id, sorting: "m", sort: 100 });
      const abc = await Folder.create({ name: `${P} Abc`, type: "JournalEntry", folder: top.id, sorting: "a", sort: 300 });
      const page = n => [{ name: "Main", type: "text", text: { content: `<p>${n}</p>` } }];
      for (const [n, sort] of [["C", 300], ["A", 100], ["D", 400], ["B", 200]]) await JournalEntry.create({ name: `${P} ${n}`, folder: top.id, sort, pages: page(n) });
      for (const [n, sort] of [["Y", 100], ["X", 200]]) await JournalEntry.create({ name: `${P} ${n}`, folder: inner.id, sort, pages: page(n) });
      for (const [n, sort] of [["Kilo", 100], ["Bravo", 300], ["Mike", 200]]) await JournalEntry.create({ name: `${P} ${n}`, folder: abc.id, sort, pages: page(n) });
    }, P);
    const short = n => n.replace(`${P} `, "");
    const foundryOrder = name => ev(({ name }) => {
      const f = game.folders.find(x => x.name === name);
      const alpha = f.sorting === "a";
      const by = (a, b) => (alpha ? 0 : a.sort - b.sort) || a.name.localeCompare(b.name);
      return { folders: game.folders.filter(x => x.folder?.id === f.id).sort(by).map(x => x.name), entries: f.contents.filter(e => e.flags.foundrykeeper?.resourceId !== f.flags.foundrykeeper?.resourceId).sort(by).map(e => e.name) };
    }, { name });
    const lkOrder = async name => {
      const id = await ev(n => game.folders.find(x => x.name === n).flags.foundrykeeper.resourceId, name);
      return (await lk("GET", `/resources?parentId=${id}&limit=100`)).data
        .sort((a, b) => (a.rank < b.rank ? -1 : a.rank > b.rank ? 1 : 0)).map(r => r.name);
    };
    const check = async (name, folders, entries, label) => {
      const f = await foundryOrder(`${P} ${name}`);
      assert.deepEqual(f.folders.map(short), folders, `${label}: Foundry folders in ${name}`);
      assert.deepEqual(f.entries.map(short), entries, `${label}: Foundry entries in ${name}`);
      const l = (await lkOrder(`${P} ${name}`)).map(short);
      assert.deepEqual(l.filter(n => folders.includes(n)), folders, `${label}: LK folders in ${name}`);
      assert.deepEqual(l.filter(n => entries.includes(n)), entries, `${label}: LK pages in ${name}`);
    };
    try {
      await ev(() => game.foundrykeeper.engine.start());
      await idle(240000);
      await check("Top", ["Early", "Inner", "Abc"], ["A", "B", "C", "D"], "first push");
      await check("Inner", [], ["Y", "X"], "first push");
      await check("Abc", [], ["Bravo", "Kilo", "Mike"], "first push");
      // the next pulls keep it
      await syncNow(); await syncNow();
      await check("Top", ["Early", "Inner", "Abc"], ["A", "B", "C", "D"], "after two syncs");
      await check("Abc", [], ["Bravo", "Kilo", "Mike"], "after two syncs");
      // later: a page made in each place at once keeps its own place
      const topId = await ev(n => game.folders.find(x => x.name === n).flags.foundrykeeper.resourceId, `${P} Top`);
      const lkB = (await lk("GET", `/resources?parentId=${topId}&limit=100`)).data.find(r => r.name === `${P} B`);
      const lkNew = await lk("POST", "/resources", { name: `${P} LkNew`, parentId: topId, documents: [{ type: "page" }] });
      await lk("POST", `/resources/${lkNew.id}/move`, { after: lkB.id });
      await ev(() => game.foundrykeeper.engine.stop());
      await ev(async P => { await JournalEntry.create({ name: `${P} FNew`, folder: game.folders.find(x => x.name === `${P} Top`).id, sort: 350, pages: [{ name: "Main", type: "text", text: { content: "<p>new</p>" } }] }); }, P);
      await ev(() => game.foundrykeeper.engine.start());
      await idle(240000);
      await syncNow();
      await check("Top", ["Early", "Inner", "Abc"], ["A", "B", "LkNew", "C", "FNew", "D"], "new on both sides");
    } finally {
      await ev(() => game.foundrykeeper.engine.running || game.foundrykeeper.engine.start());
      await idle().catch(() => {});
      const ids = await ev(P => game.folders.filter(x => x.name === `${P} Top`).map(f => f.flags.foundrykeeper?.resourceId).filter(Boolean), P);
      for (const id of ids) await lk("DELETE", `/resources/${id}?cascade=true`).catch(() => {});
      await syncNow().catch(() => {});
      await ev(async P => {
        for (const e of game.journal.filter(x => x.name.startsWith(P))) await e.delete({ foundrykeeper: true });
        for (const f of game.folders.filter(x => x.name.startsWith(P))) if (f.id && game.folders.has(f.id)) await f.delete({ foundrykeeper: true, deleteSubfolders: true, deleteContents: true });
      }, P);
    }
  });

  await step("scene: a Foundry scene creates an LK map", async () => {
    await ev(() => Scene.create({ folder: window.FK_SCENES, name: "FK E2E Map", width: 3840, height: 1920, padding: 0.25, ...FKC.sceneImageData("nue/defaultscene/fvtt-background.webp", "Ground") }));
    await idle(180000);
    const f = await ev(() => game.scenes.getName("FK E2E Map").flags.foundrykeeper);
    assert.ok(f?.resourceId && f?.documentId && f?.mapImage, JSON.stringify(f));
    const doc = await lk("GET", `/resources/${f.resourceId}/docs/${f.documentId}`);
    assert.equal(doc.type, "map");
    assert.equal(doc.mapImage.width, 3840);
  });

  await step("pins: an LK pin becomes a linked map note", async () => {
    const f = await ev(() => game.scenes.getName("FK E2E Map").flags.foundrykeeper);
    const goose = await entryByName("FK E2E Gilded Goose");
    // image centre: pixel (1920, 960)
    const [[s, w], [n, e]] = f.mapImage.bounds;
    const pos = [n - 960 * (n - s) / 1920, w + 1920 * (e - w) / 3840];
    await lk("POST", `/resources/${f.resourceId}/docs/${f.documentId}/features`, { type: "pin", name: "Goose", pos, uri: `lk://resources/${goose.flags.resourceId}` });
    await syncNow();
    const notes = await ev(() => game.scenes.getName("FK E2E Map").notes.map(n => ({ x: n.x, y: n.y, entryId: n.entryId, fid: n.flags.foundrykeeper?.featureId })));
    const dims = await ev(() => { const d = game.scenes.getName("FK E2E Map").dimensions; return { sx: d.sceneX, sy: d.sceneY }; });
    assert.equal(notes.length, 1);
    assert.equal(notes[0].entryId, goose.id);
    assert.ok(Math.abs(notes[0].x - (dims.sx + 1920)) <= 1 && Math.abs(notes[0].y - (dims.sy + 960)) <= 1, JSON.stringify({ notes, dims }));
  });

  await step("pins-move: moving the pin in LK moves the note", async () => {
    const f = await ev(() => game.scenes.getName("FK E2E Map").flags.foundrykeeper);
    const feats = (await lk("GET", `/resources/${f.resourceId}/docs/${f.documentId}/features`)).data;
    const [[s, w], [n, e]] = f.mapImage.bounds;
    const pos = [n - 100 * (n - s) / 1920, w + 200 * (e - w) / 3840];
    await lk("PATCH", `/resources/${f.resourceId}/docs/${f.documentId}/features/${feats[0].id}`, { pos });
    await syncNow();
    const note = await ev(() => { const n = game.scenes.getName("FK E2E Map").notes.contents[0]; const d = n.parent.dimensions; return { x: n.x - d.sceneX, y: n.y - d.sceneY }; });
    assert.deepEqual(note, { x: 200, y: 100 });
  });

  await step("notes: a Foundry note becomes an LK pin", async () => {
    await ev(async () => {
      const s = game.scenes.getName("FK E2E Map"); const d = s.dimensions;
      const marta = game.journal.getName("FK E2E Innkeeper Marta");
      await s.createEmbeddedDocuments("Note", [{ x: d.sceneX + 3000, y: d.sceneY + 1500, entryId: marta.id }]);
    });
    await idle();
    const f = await ev(() => game.scenes.getName("FK E2E Map").flags.foundrykeeper);
    const feats = (await lk("GET", `/resources/${f.resourceId}/docs/${f.documentId}/features`)).data;
    const marta = await entryByName("FK E2E Innkeeper Marta");
    const pin = feats.find(x => x.linkedResourceId === marta.flags.resourceId);
    assert.ok(pin, JSON.stringify(feats));
    const x = (pin.pos[1] - f.mapImage.bounds[0][1]) * 3840 / (f.mapImage.bounds[1][1] - f.mapImage.bounds[0][1]);
    assert.ok(Math.abs(x - 3000) < 1, `x=${x}`);
  });

  await step("delete-f: deleting in Foundry deletes in LK", async () => {
    const v = await entryByName("FK E2E Village");
    await ev(() => game.journal.getName("FK E2E Village").delete());
    await idle();
    const all = await lkList();
    assert.ok(!all.some(r => r.id === v.flags.resourceId));
  });

  await step("delete-lk: deleting in LK archives in Foundry", async () => {
    const c = await entryByName("FK E2E Capital");
    await lk("DELETE", `/resources/${c.flags.resourceId}`);
    await syncNow();
    const after = await entryByName("FK E2E Capital");
    assert.equal(after.folder, "LegendKeeper (deleted)");
    assert.ok(!after.flags.resourceId);
  });


  await step("region: an emptied Foundry folder stays a folder", async () => {
    assert.ok(!(await entryByName("FK E2E Region")), "no entry created for the emptied folder");
  });

  await step("image: a Foundry image is uploaded as an LK asset", async () => {
    await ev(() => JournalEntry.create({ folder: window.FK_ROOT, name: "FK E2E Picture", pages: [{ name: "Pic", type: "text", text: { content: `<p>Look:</p><p><img src="icons/svg/castle.svg"></p>` } }] }));
    await idle();
    const e = await entryByName("FK E2E Picture");
    const blocks = await lk("GET", `/resources/${e.flags.resourceId}/docs/${e.pages[0].flags.documentId}/blocks`);
    const img = blocks.blocks.find(b => b.kind === "image");
    assert.match(img?.url ?? "", /^https:\/\/assets\.legendkeeper\.com\//, JSON.stringify(blocks.blocks));
  });

  await step("caption: an image caption syncs, and stays a caption on Foundry 14", async () => {
    await ev(() => JournalEntry.create({ folder: window.FK_ROOT, name: "FK E2E Caption", pages: [{ name: "Pic", type: "text", text: { content: `<figure><img src="icons/svg/castle.svg" alt="Castle"><figcaption>The old keep</figcaption></figure><p>After.</p>` } }] }));
    await idle();
    const e = await entryByName("FK E2E Caption");
    const img = async () => (await lk("GET", `/resources/${e.flags.resourceId}/docs/${e.pages[0].flags.documentId}/blocks`)).blocks.find(b => b.kind === "image");
    const b = await img();
    assert.equal(b?.title, "The old keep", JSON.stringify(b));
    const v14 = await ev(() => game.release.generation >= 14);
    assert.match(e.pages[0].html, v14 ? /<figcaption>The old keep<\/figcaption>/ : /title="The old keep"/);
    // through Foundry's editor with an edit elsewhere: the image keeps its caption, and on v14 its block id
    // (v13's editor drops the id: issue #28)
    await ev(async () => {
      const p = game.journal.getName("FK E2E Caption").pages.contents[0], PM = foundry.prosemirror;
      await p.update({ "text.content": PM.dom.serializeString(PM.dom.parseString(p.text.content).content).replace("After.", "After that.") });
    });
    await idle();
    const after = await img();
    assert.equal(after?.title, "The old keep");
    if (v14) assert.equal(after.id, b.id);
  });

  await step("conflict: both sides edited, LK wins and Foundry text is kept as a copy", async () => {
    const e = await entryByName("FK E2E Gilded Goose");
    await ev(() => game.foundrykeeper.engine.stop());
    await ev(async () => { const p = game.journal.getName("FK E2E Gilded Goose").pages.contents[0]; await p.update({ "text.content": p.text.content + "<p>Foundry edit.</p>" }); });
    const cur = await lk("GET", `/resources/${e.flags.resourceId}/docs/${e.pages[0].flags.documentId}/blocks`);
    await lk("PUT", `/resources/${e.flags.resourceId}/docs/${e.pages[0].flags.documentId}/blocks`, { blocks: [...cur.blocks, { kind: "paragraph", content: [{ text: "LK edit." }] }] });
    await ev(() => game.foundrykeeper.engine.start());
    await idle();
    const after = await entryByName("FK E2E Gilded Goose");
    assert.match(after.pages[0].html, /LK edit\./);
    assert.doesNotMatch(after.pages[0].html, /Foundry edit\./);
    const copy = after.pages.find(p => /Foundry copy/.test(p.name));
    assert.ok(copy && /Foundry edit\./.test(copy.html), "Foundry version kept");
  });

  await step("status-panel: lists the conflict and \"keep this one\" sends the kept version to LK", async () => {
    await ev(() => game.foundrykeeper.openStatus());
    await page.waitForSelector("#foundrykeeper-status .fk-conflict", { timeout: 15000 });
    const listed = await page.locator("#foundrykeeper-status .fk-conflict").filter({ hasText: "FK E2E Gilded Goose" }).count();
    assert.ok(listed >= 1, "conflict listed");
    await page.locator("#foundrykeeper-status .fk-conflict").filter({ hasText: "FK E2E Gilded Goose" }).first().locator("[data-action=toggleConflict]").click();
    await page.waitForSelector('#foundrykeeper-status .fk-text[data-side="copy"]', { timeout: 15000 });
    assert.match(await page.locator('#foundrykeeper-status .fk-text[data-side="copy"]').innerText(), /Foundry edit\./);
    assert.ok(await page.locator("#foundrykeeper-status .fk-text .fk-diff").count() >= 1, "differences highlighted");
    await page.locator("#foundrykeeper-status [data-action=keepCopy]").click();
    await page.locator(".application.dialog button[data-action=yes]").click();
    await page.waitForFunction(() => !game.journal.getName("FK E2E Gilded Goose").pages.some(p => /Foundry copy/.test(p.name)), null, { timeout: 15000 });
    await idle();
    const e = await entryByName("FK E2E Gilded Goose");
    assert.match(e.pages[0].html, /Foundry edit\./);
    const blocks = await lk("GET", `/resources/${e.flags.resourceId}/docs/${e.pages[0].flags.documentId}/blocks`);
    assert.match(blocks.text, /Foundry edit\./, "kept version pushed to LK");
    // a failed task is listed, can be retried, and dismissed
    await ev(() => { let n = 0; game.foundrykeeper.engine.enqueue("FK E2E failing task", async () => { if (n++ < 1) throw new Error("boom"); }); });
    await idle();
    const errRow = label => page.locator("#foundrykeeper-status .fk-list > li").filter({ hasText: label });
    const errCount = () => ev(() => game.foundrykeeper.engine.errors.filter(e => e.label.startsWith("FK E2E failing")).length);
    await errRow("FK E2E failing task").locator("[data-action=retry]").waitFor({ timeout: 15000 });
    await errRow("FK E2E failing task").locator("[data-action=retry]").click();
    await idle();
    assert.equal(await errCount(), 0, "retry succeeded and cleared the error");
    await ev(() => game.foundrykeeper.engine.enqueue("FK E2E failing task 2", async () => { throw new Error("boom"); }));
    await idle();
    await errRow("FK E2E failing task 2").locator("[data-action=dismiss]").waitFor({ timeout: 15000 });
    await errRow("FK E2E failing task 2").locator("[data-action=dismiss]").click();
    assert.equal(await errCount(), 0, "dismissed");
    await ev(() => foundry.applications.instances.get("foundrykeeper-status")?.close());
  });

  await step("offline: changes made while no sync leader was online are pushed on start", async () => {
    await ev(() => game.foundrykeeper.engine.stop());
    await ev(async () => {
      const p = game.journal.getName("FK E2E Picture").pages.contents[0];
      await p.update({ "text.content": "<p>Edited offline.</p>" });
      await game.journal.getName("FK E2E Picture").update({ name: "FK E2E Picture Renamed" });
      await JournalEntry.create({ folder: window.FK_ROOT, name: "FK E2E Offline New", pages: [{ name: "Main", type: "text", text: { content: "<p>Made offline.</p>" } }] });
    });
    await ev(() => game.foundrykeeper.engine.start());
    await idle();
    const e = await entryByName("FK E2E Picture Renamed");
    const r = await lk("GET", `/resources/${e.flags.resourceId}`);
    assert.equal(r.name, "FK E2E Picture Renamed");
    const blocks = await lk("GET", `/resources/${e.flags.resourceId}/docs/${e.pages[0].flags.documentId}/blocks`);
    assert.match(blocks.text, /Edited offline/);
    const n = await entryByName("FK E2E Offline New");
    assert.ok(n.flags?.resourceId);
  });

  await step("scene-rename: renaming a scene renames its LK map", async () => {
    await ev(() => game.scenes.getName("FK E2E Map").update({ name: "FK E2E Map Renamed" }));
    await idle();
    const f = await ev(() => game.scenes.getName("FK E2E Map Renamed").flags.foundrykeeper);
    assert.equal((await lk("GET", `/resources/${f.resourceId}`)).name, "FK E2E Map Renamed");
  });

  await step("pin-delete: deleting a pin in LK removes the note", async () => {
    const f = await ev(() => game.scenes.getName("FK E2E Map Renamed").flags.foundrykeeper);
    const feats = (await lk("GET", `/resources/${f.resourceId}/docs/${f.documentId}/features`)).data;
    const goose = feats.find(x => x.name === "Goose");
    await lk("DELETE", `/resources/${f.resourceId}/docs/${f.documentId}/features/${goose.id}`);
    await syncNow();
    const n = await ev(() => game.scenes.getName("FK E2E Map Renamed").notes.size);
    assert.equal(n, 1);
  });


  await step("editor: saving through Foundry's editor keeps LK block ids and writes nothing", async () => {
    const before = await ev(() => game.foundrykeeper.engine.client.stats.writes);
    const ids = await ev(async () => {
      const p = game.journal.getName("FK E2E Innkeeper Marta").pages.contents[0];
      const PM = foundry.prosemirror;
      const html = PM.dom.serializeString(PM.dom.parseString(p.text.content).content);
      await p.update({ "text.content": html });
      return (html.match(/data-lk-id=/g) ?? []).length;
    });
    assert.ok(ids >= 3, `ids kept: ${ids}`);
    await idle();
    await syncNow();
    const after = await ev(() => game.foundrykeeper.engine.client.stats.writes);
    assert.equal(after - before, 0);
  });

  await step("ui: config window and a synced journal render", async () => {
    await ev(() => { new game.foundrykeeper.FoundryKeeperConfig().render(true); });
    await page.waitForSelector("#foundrykeeper-config", { timeout: 10000 });
    await sleep(800);
    if (process.env.SHOT_DIR) await page.locator("#foundrykeeper-config").screenshot({ path: `${process.env.SHOT_DIR}/config.png` });
    await ev(() => ui.windows && Object.values(ui.windows).forEach(w => w.close?.()));
    await ev(() => foundry.applications.instances.get("foundrykeeper-config")?.close());
    await ev(() => game.journal.getName("FK E2E Gilded Goose").sheet.render(true));
    await sleep(2500);
    if (process.env.SHOT_DIR) await page.screenshot({ path: `${process.env.SHOT_DIR}/journal.png` });
    await ev(() => game.journal.getName("FK E2E Gilded Goose").sheet.close());
  });


  await step("inflight: an edit made while a push is in flight is not lost", async () => {
    await ev(async () => {
      const e = game.journal.getName("FK E2E Gilded Goose"); const p = e.pages.contents[0];
      const E = game.foundrykeeper.engine;
      await p.update({ "text.content": "<p>Version A.</p>" }, { foundrykeeper: true });
      E.enqueue("test push", () => E.journals.pushPage(p));
      await new Promise(r => setTimeout(r, 30));
      await p.update({ "text.content": "<p>Version B.</p>" });
    });
    await sleep(3500);
    await idle();
    const e = await entryByName("FK E2E Gilded Goose");
    assert.match(e.pages[0].html, /Version B/);
    const blocks = await lk("GET", `/resources/${e.flags.resourceId}/docs/${e.pages[0].flags.documentId}/blocks`);
    assert.match(blocks.text, /Version B/);
  });

  await step("hidden: hiding a page in LK removes the player access the import gave", async () => {
    await ev(() => game.settings.set("foundrykeeper", "playerOwnership", 2));
    const r = await lk("POST", "/resources", { parentId: LK_ROOT, name: "FK E2E Rumour", documents: [{ type: "page", blocks: [{ kind: "paragraph", content: [{ text: "Public rumour." }] }] }] });
    await syncNow();
    assert.equal(await ev(() => game.journal.getName("FK E2E Rumour").ownership.default), 2);
    await lk("PATCH", `/resources/${r.id}`, { isHidden: true });
    await syncNow();
    assert.equal(await ev(() => game.journal.getName("FK E2E Rumour").ownership.default), 0);
    await lk("PATCH", `/resources/${r.id}`, { isHidden: false });
    await syncNow();
    assert.equal(await ev(() => game.journal.getName("FK E2E Rumour").ownership.default), 2);
    await ev(() => game.settings.set("foundrykeeper", "playerOwnership", 0));
  });


  await step("doc-hidden: hiding one document of a visible LK page hides that Foundry page", async () => {
    await ev(() => game.settings.set("foundrykeeper", "playerOwnership", 2));
    const r = await lk("POST", "/resources", { parentId: LK_ROOT, name: "FK E2E Two Tabs", documents: [
      { type: "page", name: "Public", blocks: [{ kind: "paragraph", content: [{ text: "Everyone." }] }] },
      { type: "page", name: "GM notes", blocks: [{ kind: "paragraph", content: [{ text: "Secret plans." }] }] }] });
    await syncNow();
    const pages = () => ev(() => game.journal.getName("FK E2E Two Tabs").pages.map(p => [p.name, p.ownership.default]));
    assert.deepEqual(Object.fromEntries(await pages())["GM notes"], -1, "inherits the entry's access");
    await lk("PATCH", `/resources/${r.id}/docs/${r.documents[1].id}`, { isHidden: true });
    await syncNow();
    assert.equal(Object.fromEntries(await pages())["GM notes"], 0);
    assert.equal(Object.fromEntries(await pages())["Public"], -1);
    await ev(() => game.settings.set("foundrykeeper", "playerOwnership", 0));
  });


  await step("pin-page: retargeting a pin to another document of the same page updates the note", async () => {
    const f = await ev(() => game.scenes.getName("FK E2E Map Renamed").flags.foundrykeeper);
    const two = (await lkList()).find(r => r.name === "FK E2E Two Tabs");
    const [d0, d1] = two.documents.filter(d => d.type === "page");
    const [[s, w], [n, e]] = f.mapImage.bounds;
    const feat = await lk("POST", `/resources/${f.resourceId}/docs/${f.documentId}/features`, { type: "pin", name: "Tabs", pos: [n - 50 * (n - s) / 1920, w + 50 * (e - w) / 3840], uri: `lk://resources/${two.id}/docs/${d0.id}` });
    await syncNow();
    const pageOf = () => ev(fid => { const n = game.scenes.getName("FK E2E Map Renamed").notes.find(x => x.flags.foundrykeeper?.featureId === fid); return n?.page?.flags.foundrykeeper?.documentId ?? null; }, feat.id);
    assert.equal(await pageOf(), d0.id);
    await lk("PATCH", `/resources/${f.resourceId}/docs/${f.documentId}/features/${feat.id}`, { uri: `lk://resources/${two.id}/docs/${d1.id}` });
    await syncNow();
    assert.equal(await pageOf(), d1.id);
  });


  await step("note-retarget: a note retargeted in Foundry while offline keeps its target and updates the pin", async () => {
    const goose = await entryByName("FK E2E Gilded Goose");
    const noteInfo = await ev(() => { const n = game.scenes.getName("FK E2E Map Renamed").notes.find(x => x.entry?.name === "FK E2E Innkeeper Marta"); return n && { id: n.id, fid: n.flags.foundrykeeper.featureId }; });
    assert.ok(noteInfo, "Marta note exists");
    await ev(() => game.foundrykeeper.engine.stop());
    await ev(({ id, gid }) => game.scenes.getName("FK E2E Map Renamed").notes.get(id).update({ entryId: gid }), { id: noteInfo.id, gid: goose.id });
    await ev(() => game.foundrykeeper.engine.start());
    await idle();
    assert.equal(await ev(id => game.scenes.getName("FK E2E Map Renamed").notes.get(id)?.entryId, noteInfo.id), goose.id, "Foundry target kept");
    const f = await ev(() => game.scenes.getName("FK E2E Map Renamed").flags.foundrykeeper);
    const feat = (await lk("GET", `/resources/${f.resourceId}/docs/${f.documentId}/features`)).data.find(x => x.id === noteInfo.fid);
    assert.equal(feat?.linkedResourceId, goose.flags.resourceId, "LK pin retargeted");
    // clearing the note's journal link removes the pin's link too, and it stays cleared
    await ev(id => game.scenes.getName("FK E2E Map Renamed").notes.get(id).update({ entryId: null, text: "Unlinked" }), noteInfo.id);
    await idle();
    await syncNow();
    assert.equal(await ev(id => game.scenes.getName("FK E2E Map Renamed").notes.get(id)?.entryId ?? null, noteInfo.id), null, "still unlinked in Foundry");
    const fid2 = await ev(id => game.scenes.getName("FK E2E Map Renamed").notes.get(id).flags.foundrykeeper.featureId, noteInfo.id);
    const feat2 = (await lk("GET", `/resources/${f.resourceId}/docs/${f.documentId}/features`)).data.find(x => x.id === fid2);
    assert.ok(feat2 && !feat2.linkedResourceId && !feat2.uri, "LK pin unlinked");
  });

  await step("offline-note-delete: a note deleted while offline deletes its LK pin", async () => {
    const f = await ev(() => game.scenes.getName("FK E2E Map Renamed").flags.foundrykeeper);
    const n = await ev(() => { const x = game.scenes.getName("FK E2E Map Renamed").notes.find(n => n.flags.foundrykeeper?.featureId); return { id: x.id, fid: x.flags.foundrykeeper.featureId }; });
    await ev(() => game.foundrykeeper.engine.stop());
    await ev(id => game.scenes.getName("FK E2E Map Renamed").notes.get(id).delete(), n.id);
    await ev(() => game.foundrykeeper.engine.start());
    await idle();
    const feats = (await lk("GET", `/resources/${f.resourceId}/docs/${f.documentId}/features`)).data;
    assert.ok(!feats.some(x => x.id === n.fid), "LK pin deleted");
    assert.ok(!(await ev(fid => game.scenes.getName("FK E2E Map Renamed").notes.some(x => x.flags.foundrykeeper?.featureId === fid), n.fid)), "note not re-created");
  });

  await step("scene-exclude: an excluded scene's notes and pins are left alone", async () => {
    await ev(() => game.scenes.getName("FK E2E Map Renamed").setFlag("foundrykeeper", "exclude", true));
    await idle();
    const f = await ev(() => game.scenes.getName("FK E2E Map Renamed").flags.foundrykeeper);
    const before = await ev(() => game.scenes.getName("FK E2E Map Renamed").notes.size);
    const featsBefore = (await lk("GET", `/resources/${f.resourceId}/docs/${f.documentId}/features`)).data.length;
    const [[s0, w0], [n0, e0]] = f.mapImage.bounds;
    await lk("POST", `/resources/${f.resourceId}/docs/${f.documentId}/features`, { type: "pin", name: "Ignored", pos: [n0 - 10 * (n0 - s0) / 1920, w0 + 10 * (e0 - w0) / 3840] });
    await ev(async () => { const sc = game.scenes.getName("FK E2E Map Renamed"); await game.foundrykeeper.engine.maps.syncPins(sc); await sc.createEmbeddedDocuments("Note", [{ x: sc.dimensions.sceneX + 20, y: sc.dimensions.sceneY + 20, text: "Local" }]); });
    await idle();
    await syncNow();
    assert.equal(await ev(() => game.scenes.getName("FK E2E Map Renamed").notes.size), before + 1, "LK pin not imported");
    assert.equal((await lk("GET", `/resources/${f.resourceId}/docs/${f.documentId}/features`)).data.length, featsBefore + 1, "Foundry note not pushed");
  });


  await step("links-kept: links LK can't express survive a push unchanged", async () => {
    await ev(() => JournalEntry.create({ folder: window.FK_ROOT, name: "FK E2E Links", pages: [{ name: "Main", type: "text", text: { content: "<p>Beware the @UUID[Actor.notARealActor1]{Goblin}.</p>" } }] }));
    await idle();
    const e = await entryByName("FK E2E Links");
    assert.match(e.pages[0].html, /@UUID\[Actor\.notARealActor1\]\{Goblin\}/, "Foundry keeps the link");
    const blocks = await lk("GET", `/resources/${e.flags.resourceId}/docs/${e.pages[0].flags.documentId}/blocks`);
    assert.match(blocks.text, /@UUID\[Actor\.notARealActor1\]\{Goblin\}/, "LK holds the link text");
  });

  await step("late-links: links to pages that reach the other side later become real links", async () => {
    const P = "FK E2E Late";
    const blocksOf = async name => { const e = await entryByName(name); return (await lk("GET", `/resources/${e.flags.resourceId}/docs/${e.pages[0].flags.documentId}/blocks`)).blocks; };
    // LK adds the target's name to a mention it returns; compare what the sync sets
    const mentionIn = blocks => { const m = blocks.flatMap(b => b.content ?? []).find(r => r.mention)?.mention; return m && { resourceId: m.resourceId, documentId: m.documentId, text: m.text }; };
    try {
      // 1. first push: A links to B's page but is sent first, before B has an LK page
      await ev(() => game.foundrykeeper.engine.stop());
      await ev(async P => {
        const folder = await Folder.create({ name: `${P} Folder`, type: "JournalEntry", folder: window.FK_ROOT, sorting: "m" });
        const b = await JournalEntry.create({ name: `${P} B`, folder: folder.id, sort: 200, pages: [{ name: "Main", type: "text", text: { content: "<p>Lord of bones.</p>" } }] });
        await JournalEntry.create({ name: `${P} A`, folder: folder.id, sort: 100, pages: [{ name: "Main", type: "text", text: { content: `<p>Ask @UUID[${b.pages.contents[0].uuid}]{Lord Marrowgar's} herald.</p>` } }] });
      }, P);
      await ev(() => game.foundrykeeper.engine.start());
      await idle(240000);
      const b = await entryByName(`${P} B`);
      assert.deepEqual(mentionIn(await blocksOf(`${P} A`)), { resourceId: b.flags.resourceId, documentId: b.pages[0].flags.documentId, text: "Lord Marrowgar's" }, "LK link after the first sync");
      // 2. a page that LK already holds with the raw link text (as older versions left it) is repaired
      const a = await entryByName(`${P} A`);
      await lk("PUT", `/resources/${a.flags.resourceId}/docs/${a.pages[0].flags.documentId}/blocks`, { blocks: [
        { kind: "paragraph", content: [{ text: `Ask @UUID[${b.uuid}.JournalEntryPage.${b.pages[0].id}]{Lord Marrowgar's} herald.` }] }] });
      await syncNow(); // pulls the LK version
      await syncNow(); // sends the link back as an LK link
      assert.deepEqual(mentionIn(await blocksOf(`${P} A`)), { resourceId: b.flags.resourceId, documentId: b.pages[0].flags.documentId, text: "Lord Marrowgar's" }, "repaired in LK");
      assert.match((await entryByName(`${P} A`)).pages[0].html, /@UUID\[JournalEntry\.[^\]]+\]\{Lord Marrowgar's\}/, "Foundry keeps the link");
      // 3. an LK page linking to a page that isn't synced yet gets a LegendKeeper link, then a Foundry link once it is
      const target = await lk("POST", "/resources", { parentId: LK_MAPS, name: `${P} Target`, documents: [{ type: "page", blocks: [{ kind: "paragraph", content: [{ text: "Far away." }] }] }] });
      await lk("POST", "/resources", { parentId: LK_ROOT, name: `${P} Linker`, documents: [{ type: "page", blocks: [{ kind: "paragraph", content: [{ text: "Go to " }, { mention: { resourceId: target.id } }, { text: "." }] }] }] });
      await syncNow();
      assert.match((await entryByName(`${P} Linker`)).pages[0].html, new RegExp(`data-lk-resource="${target.id}"`), "LegendKeeper link while the target isn't synced");
      await lk("POST", `/resources/${target.id}/move`, { parentId: LK_ROOT });
      await syncNow();
      const t = await entryByName(`${P} Target`);
      assert.ok(t, "target imported");
      const linker = (await entryByName(`${P} Linker`)).pages[0];
      assert.match(linker.html, new RegExp(`@UUID\\[${t.uuid.replace(/\./g, "\\.")}\\]\\{${P} Target\\}`), "Foundry link once the target is synced");
      // 4. it settles
      const before = await ev(() => game.foundrykeeper.engine.client.stats.writes);
      await syncNow();
      assert.equal(await ev(() => game.foundrykeeper.engine.client.stats.writes) - before, 0, "no LK writes once links are fixed");
    } finally {
      await ev(() => game.foundrykeeper.engine.running || game.foundrykeeper.engine.start());
      await idle().catch(() => {});
      const ids = await ev(P => [...game.folders.filter(x => x.name.startsWith(P)), ...game.journal.filter(x => x.name.startsWith(P))].map(d => d.flags.foundrykeeper?.resourceId).filter(Boolean), P);
      for (const id of ids) await lk("DELETE", `/resources/${id}?cascade=true`).catch(() => {});
      for (const r of [...(await lkList())].filter(r => r.name?.startsWith(P))) await lk("DELETE", `/resources/${r.id}?cascade=true`).catch(() => {});
      await syncNow().catch(() => {});
      await ev(async P => {
        for (const e of game.journal.filter(x => x.name.startsWith(P))) await e.delete({ foundrykeeper: true });
        for (const f of game.folders.filter(x => x.name.startsWith(P))) if (f.id && game.folders.has(f.id)) await f.delete({ foundrykeeper: true, deleteSubfolders: true, deleteContents: true });
      }, P);
    }
  });

  await step("image-fail: an image that can't be uploaded stays in Foundry", async () => {
    await ev(() => JournalEntry.create({ folder: window.FK_ROOT, name: "FK E2E Broken Image", pages: [{ name: "Main", type: "text", text: { content: `<p>Map:</p><p><img src="https://example.invalid/nope.png"></p>` } }] }));
    await idle(180000);
    const e = await entryByName("FK E2E Broken Image");
    assert.match(e.pages[0].html, /<img src="https:\/\/example\.invalid\/nope\.png"/, "image kept in Foundry");
    const pending = await ev(() => game.journal.getName("FK E2E Broken Image").pages.contents[0].flags.foundrykeeper.imagePending);
    assert.equal(pending, true);
    const blocks = await lk("GET", `/resources/${e.flags.resourceId}/docs/${e.pages[0].flags.documentId}/blocks`);
    assert.match(blocks.text, /\[image: /, "LK got a placeholder");
  });

  await step("offline-page-rename: a page renamed while offline is renamed in LK", async () => {
    const g = await entryByName("FK E2E Gilded Goose");
    await ev(() => game.foundrykeeper.engine.stop());
    await ev(() => game.journal.getName("FK E2E Gilded Goose").pages.contents[0].update({ name: "Summary" }));
    await ev(() => game.foundrykeeper.engine.start());
    await idle();
    const d = await lk("GET", `/resources/${g.flags.resourceId}/docs/${g.pages[0].flags.documentId}`);
    assert.equal(d.name, "Summary");
  });

  await step("queue: tasks skipped by a stop don't block later polls", async () => {
    await ev(async () => {
      const E = game.foundrykeeper.engine;
      for (let i = 0; i < 3; i++) E.enqueue("noop", async () => new Promise(r => setTimeout(r, 200)));
      E.stop(); E.start();
    });
    await idle();
    assert.equal(await ev(() => game.foundrykeeper.engine.pending), 0);
  });


  await step("fail-closed: a page whose LK visibility can't be read imports GM-only", async () => {
    await ev(() => game.settings.set("foundrykeeper", "playerOwnership", 2));
    await ev(() => { const c = game.foundrykeeper.engine.client; c.getDocument = async () => { throw new Error("simulated outage"); }; });
    await lk("POST", "/resources", { parentId: LK_ROOT, name: "FK E2E Murky", documents: [{ type: "page", blocks: [{ kind: "paragraph", content: [{ text: "Unknown visibility." }] }] }] });
    await syncNow();
    assert.equal(await ev(() => game.journal.getName("FK E2E Murky").pages.contents[0].ownership.default), 0);
    await ev(() => { delete game.foundrykeeper.engine.client.getDocument; });
    await syncNow();
    assert.equal(await ev(() => game.journal.getName("FK E2E Murky").pages.contents[0].ownership.default), -1, "access restored once visibility is confirmed");
    await ev(() => game.settings.set("foundrykeeper", "playerOwnership", 0));
  });

  await step("folder-retained: deleting an LK container doesn't re-create it from the kept folder", async () => {
    const duchy = await lk("POST", "/resources", { parentId: LK_ROOT, name: "FK E2E Duchy" });
    await lk("POST", "/resources", { parentId: LK_ROOT, name: "FK E2E Hamlet", parentId: duchy.id, documents: [{ type: "page", blocks: [{ kind: "paragraph", content: [{ text: "Tiny." }] }] }] });
    await syncNow();
    assert.ok(await ev(() => !!game.folders.getName("FK E2E Duchy")));
    await lk("DELETE", `/resources/${duchy.id}?cascade=true`);
    await syncNow();
    await syncNow();
    const all = await lkList();
    assert.equal(all.filter(r => r.name === "FK E2E Duchy").length, 0);
  });

  await step("offline-page-delete: a page deleted in Foundry while offline is deleted in LK", async () => {
    const two = await entryByName("FK E2E Two Tabs");
    const pub = two.pages.find(p => p.name === "Public");
    await ev(() => game.foundrykeeper.engine.stop());
    await ev(id => game.journal.getName("FK E2E Two Tabs").pages.get(id).delete(), pub.id);
    await ev(() => game.foundrykeeper.engine.start());
    await idle();
    const r = await lk("GET", `/resources/${two.flags.resourceId}`);
    assert.ok(!r.documents.some(d => d.id === pub.flags.documentId), "deleted in LK");
    assert.ok(!(await entryByName("FK E2E Two Tabs")).pages.some(p => p.name === "Public"), "not re-created in Foundry");
  });

  await step("exclude: an excluded entry stops syncing both ways", async () => {
    const e = await entryByName("FK E2E Rumour");
    await ev(() => game.journal.getName("FK E2E Rumour").setFlag("foundrykeeper", "exclude", true));
    await idle();
    await lk("PUT", `/resources/${e.flags.resourceId}/docs/${e.pages[0].flags.documentId}/blocks`, { blocks: [{ kind: "paragraph", content: [{ text: "Changed in LK." }] }] });
    await ev(async () => { const p = game.journal.getName("FK E2E Rumour").pages.contents[0]; await p.update({ "text.content": "<p>Changed in Foundry.</p>" }); });
    await sleep(3000);
    await syncNow();
    const after = await entryByName("FK E2E Rumour");
    assert.match(after.pages[0].html, /Changed in Foundry/);
    const blocks = await lk("GET", `/resources/${e.flags.resourceId}/docs/${e.pages[0].flags.documentId}/blocks`);
    assert.match(blocks.text, /Changed in LK/);
    // deleting the excluded entry in Foundry leaves the LK page alone
    await ev(() => game.journal.getName("FK E2E Rumour").delete());
    await idle();
    const still = await lk("GET", `/resources/${e.flags.resourceId}`);
    assert.equal(still.id, e.flags.resourceId, "LK page kept");
  });

  await step("ignore: 'keep it unsynced' doesn't re-create the page in LK", async () => {
    await ev(() => game.settings.set("foundrykeeper", "lkDeleteAction", "ignore"));
    const r = await lk("POST", "/resources", { parentId: LK_ROOT, name: "FK E2E Ephemeral", documents: [{ type: "page", blocks: [{ kind: "paragraph", content: [{ text: "Soon gone." }] }] }] });
    await syncNow();
    assert.ok(await entryByName("FK E2E Ephemeral"));
    await lk("DELETE", `/resources/${r.id}`);
    await syncNow();
    await syncNow();
    const kept = await entryByName("FK E2E Ephemeral");
    assert.ok(kept && !kept.flags.resourceId, "kept in Foundry, unlinked");
    const all = await lkList();
    assert.equal(all.filter(x => x.name === "FK E2E Ephemeral").length, 0, "not re-created in LK");
    await ev(() => game.settings.set("foundrykeeper", "lkDeleteAction", "archive"));
  });

  await step("idle: a quiet sync changes nothing", async () => {
    const before = await ev(() => game.foundrykeeper.engine.client.stats.writes);
    await syncNow();
    const after = await ev(() => game.foundrykeeper.engine.client.stats.writes);
    assert.equal(after - before, 0, "no LK writes when nothing changed");
  });

  await step("scene-image: changing a scene's image re-uploads its LK map", async () => {
    // on v14 the image belongs to the level the scene opens on, and other levels don't count
    await ev(async () => {
      const make = async (name, w, h) => {
        const c = Object.assign(document.createElement("canvas"), { width: w, height: h });
        const g = c.getContext("2d"); g.fillStyle = "#446688"; g.fillRect(0, 0, w, h);
        const blob = await new Promise(r => c.toBlob(r, "image/png"));
        const FP = foundry.applications.apps.FilePicker.implementation;
        return (await FP.upload("data", `worlds/${game.world.id}`, new File([blob], name, { type: "image/png" }), {}, { notify: false })).path;
      };
      window.FK_IMG = [await make("fk-e2e-a.png", 600, 400), await make("fk-e2e-b.png", 900, 500), await make("fk-e2e-c.png", 700, 300)];
      await Scene.create({ folder: window.FK_SCENES, name: "FK E2E Image", width: 600, height: 400, padding: 0, ...FKC.sceneImageData(FK_IMG[0], "Ground") });
    });
    await idle();
    const size = async () => {
      const f = await ev(() => game.scenes.getName("FK E2E Image").flags.foundrykeeper);
      const { mapImage } = await lk("GET", `/resources/${f.resourceId}/docs/${f.documentId}`);
      return [mapImage.width, mapImage.height];
    };
    assert.deepEqual(await size(), [600, 400]);
    await ev(async () => {
      const scene = game.scenes.getName("FK E2E Image");
      if (!scene.levels) return scene.update({ "background.src": FK_IMG[1] });
      await scene.createEmbeddedDocuments("Level", [{ name: "Upstairs", elevation: { bottom: 20, top: 40 }, background: { src: FK_IMG[2] } }]);
      await FKC.mainLevel(scene).update({ "background.src": FK_IMG[1] });
    });
    await idle();
    assert.deepEqual(await size(), [900, 500]);
    if (!await ev(() => !!game.scenes.getName("FK E2E Image").levels)) return;
    await ev(async () => { const scene = game.scenes.getName("FK E2E Image"); await scene.update({ initialLevel: scene.levels.getName("Upstairs").id }); });
    await idle();
    assert.deepEqual(await size(), [700, 300], "the map follows the level the scene opens on");
  });

  await step("scene-offset: notes misplaced by the image offset before 0.2 are lined up once, without moving their pins", async () => {
    await ev(() => Scene.create({ folder: window.FK_SCENES, name: "FK E2E Offset", width: 3840, height: 1920, padding: 0.25,
      ...foundry.utils.mergeObject(FKC.sceneImageData("nue/defaultscene/fvtt-background.webp", "Ground"), game.release.generation >= 14 ? { shiftX: 60, shiftY: -40 } : { background: { offsetX: 60, offsetY: -40 } }) }));
    await idle(180000);
    const f = await ev(() => game.scenes.getName("FK E2E Offset").flags.foundrykeeper);
    const goose = await entryByName("FK E2E Gilded Goose");
    const [[so, w], [n, e]] = f.mapImage.bounds;
    const syncPins = async () => { await ev(() => { const E = game.foundrykeeper.engine; return E.enqueue("pins", () => E.maps.syncPins(game.scenes.getName("FK E2E Offset"))); }); await idle(); };
    const pos = [n - 960 * (n - so) / 1920, w + 1920 * (e - w) / 3840];
    const pin = await lk("POST", `/resources/${f.resourceId}/docs/${f.documentId}/features`, { type: "pin", name: "Goose", pos, uri: `lk://resources/${goose.flags.resourceId}` });
    await syncPins();
    const rel = () => ev(() => { const s = game.scenes.getName("FK E2E Offset"), d = s.dimensions, x = s.notes.contents[0]; return x && [x.x - d.sceneX, x.y - d.sceneY]; });
    assert.deepEqual(await rel(), [1920, 960], "a new pin lands on its spot on the image");
    // what an older version left behind: the note off by the offset, both sides thinking it's in step
    const offset = await ev(async () => {
      const s = game.scenes.getName("FK E2E Offset"), d = s.dimensions, pad = s.grid.calculateDimensions(s.width, s.height, s.padding), note = s.notes.contents[0];
      const o = [pad.x - d.sceneX, pad.y - d.sceneY];
      await note.update({ x: note.x + o[0], y: note.y + o[1] }, { foundrykeeper: true });
      await s.update({ "flags.foundrykeeper.pinsAligned": false }, { foundrykeeper: true });
      return o;
    });
    assert.ok(offset[0] && offset[1], `the scene has an image offset: ${offset}`);
    if (await ev(() => game.release.generation) === 13) assert.deepEqual(offset, [60, -40], "the worked-out offset is the one older versions added");
    await syncPins();
    assert.deepEqual(await rel(), [1920, 960], "the note is back on its pin");
    const feats = (await lk("GET", `/resources/${f.resourceId}/docs/${f.documentId}/features`)).data;
    assert.deepEqual(feats.map(x => x.id), [pin.id]);
    assert.ok(Math.abs(feats[0].pos[0] - pos[0]) < 1e-6 && Math.abs(feats[0].pos[1] - pos[1]) < 1e-6, "the pin didn't move");
  });

  await step("menus: the module's entries are in the journal and scene right-click menus", async () => {
    for (const [tab, name] of [["journal", "FK E2E Gilded Goose"], ["scenes", "FK E2E Map Renamed"]]) {
      const items = await ev(async ({ tab, name }) => {
        const wait = ms => new Promise(r => setTimeout(r, ms));
        const app = ui[tab]; app.activate?.(); await wait(300);
        const id = app.collection.getName(name).id;
        const li = app.element.querySelector(`[data-entry-id="${id}"]`);
        for (let f = li.closest(".folder"); f; f = f.parentElement.closest(".folder")) f.classList.add("expanded");
        const r = li.getBoundingClientRect();
        li.dispatchEvent(new PointerEvent("contextmenu", { bubbles: true, cancelable: true, view: window, button: 2, clientX: r.x + 5, clientY: r.y + 5 }));
        await wait(600);
        const out = [...document.querySelectorAll("#context-menu .context-item, .context-menu .context-item")].map(x => x.textContent.trim());
        await ui.context?.close?.({ animate: false });
        return out;
      }, { tab, name });
      assert.ok(items.includes("Open in LegendKeeper") && items.includes("Toggle LegendKeeper sync"), `${tab}: ${JSON.stringify(items)}`);
    }
  });

  await step("bulk-to-lk: one-off copy Foundry → LK with ongoing sync off", async () => {
    await ev(async () => { await game.settings.set("foundrykeeper", "enabled", false); await game.foundrykeeper.engine.refresh(); });
    await page.waitForFunction(() => !game.foundrykeeper.engine.running, null, { timeout: 10000 });
    await ev(async () => {
      const f = await Folder.create({ name: "FK Bulk Folder", type: "JournalEntry", folder: window.FK_ROOT });
      const e = await JournalEntry.create({ folder: window.FK_ROOT, name: "FK Bulk Foundry Lore", folder: f.id, pages: [{ name: "Lore", type: "text", text: { content: "<p>Old Foundry lore.</p>" } }] });
      const s = await Scene.create({ folder: window.FK_SCENES, name: "FK Bulk Scene", width: 3840, height: 1920, padding: 0, ...FKC.sceneImageData("nue/defaultscene/fvtt-background.webp", "Ground") });
      await s.createEmbeddedDocuments("Note", [{ x: 1000, y: 500, entryId: e.id }]);
    });
    await sleep(1500);
    assert.ok(!(await entryByName("FK Bulk Foundry Lore")).flags?.resourceId, "sync is off, so nothing was pushed yet");
    // a linked page changed on both sides: the Foundry → LK copy must not pull LK's text into Foundry
    const goose = await entryByName("FK E2E Gilded Goose");
    const gcur = await lk("GET", `/resources/${goose.flags.resourceId}/docs/${goose.pages[0].flags.documentId}/blocks`);
    await lk("PUT", `/resources/${goose.flags.resourceId}/docs/${goose.pages[0].flags.documentId}/blocks`, { blocks: [...gcur.blocks, { kind: "paragraph", content: [{ text: "LK side edit." }] }] });
    await ev(async () => { const p = game.journal.getName("FK E2E Gilded Goose").pages.contents[0]; await p.update({ "text.content": "<p>Foundry side edit.</p>" }); });
    const gpages = (await entryByName("FK E2E Gilded Goose")).pages.length;
    // a linked scene whose LK pin was deleted: the copy must not delete the Foundry note
    const ms = await ev(() => game.scenes.getName("FK E2E Map Renamed").flags.foundrykeeper);
    const notesBefore = await ev(() => game.scenes.getName("FK E2E Map Renamed").notes.size);
    const mfeats = (await lk("GET", `/resources/${ms.resourceId}/docs/${ms.documentId}/features`)).data;
    await lk("DELETE", `/resources/${ms.resourceId}/docs/${ms.documentId}/features/${mfeats[0].id}`);
    const out = await ev(() => game.foundrykeeper.importToLegendKeeper());
    assert.ok(out, "copy returned a result");
    assert.equal(await ev(() => game.scenes.getName("FK E2E Map Renamed").notes.size), notesBefore, "no Foundry notes deleted");
    const gafter = await entryByName("FK E2E Gilded Goose");
    assert.match(gafter.pages[0].html, /Foundry side edit/, "source text untouched");
    assert.equal(gafter.pages.length, gpages, "no conflict copy page created");
    // conflict backups are GM-only
    await ev(async () => { const E = game.foundrykeeper.engine; const p = game.journal.getName("FK E2E Gilded Goose").pages.contents[0];
      await E.journals.resolveConflict(p, await E.client.getBlocks(game.journal.getName("FK E2E Gilded Goose").flags.foundrykeeper.resourceId, p.flags.foundrykeeper.documentId), E.journals.converterContext()); });
    const copies = await ev(() => game.journal.getName("FK E2E Gilded Goose").pages.filter(p => /Foundry copy/.test(p.name)).map(p => p.ownership.default));
    assert.ok(copies.length && copies.every(o => o === 0), JSON.stringify(copies));
    const e = await entryByName("FK Bulk Foundry Lore");
    const folderRid = await ev(() => game.folders.getName("FK Bulk Folder").flags.foundrykeeper?.resourceId);
    const r = await lk("GET", `/resources/${e.flags.resourceId}`);
    assert.equal(r.parentId, folderRid);
    const sf = await ev(() => game.scenes.getName("FK Bulk Scene").flags.foundrykeeper);
    assert.ok(sf?.mapImage, "scene has an LK map with an image");
    const feats = (await lk("GET", `/resources/${sf.resourceId}/docs/${sf.documentId}/features`)).data;
    assert.equal(feats.length, 1);
    assert.equal(feats[0].linkedResourceId, e.flags.resourceId);
  });

  await step("bulk-from-lk: one-off copy LK → Foundry, including LK maps as scenes", async () => {
    const lore = await lk("POST", "/resources", { parentId: LK_ROOT, name: "FK Bulk LK Lore", documents: [{ type: "page", blocks: [{ kind: "paragraph", content: [{ text: "LK-born lore." }] }] }] });
    // an LK map with an uploaded image and a pin
    const png = testPng();
    const up = await lk("POST", "/assets/uploads", { contentType: "image/png", contentLength: png.length });
    const put = await fetch(up.uploadUrl, { method: "PUT", headers: up.headers, body: png });
    assert.ok(put.ok, "S3 upload");
    const asset = await lk("POST", "/assets/images", { uploadKey: up.uploadKey, name: "fk-bulk-map.png" });
    const map = await lk("POST", "/resources", { parentId: LK_ROOT, name: "FK Bulk LK Map", documents: [{ type: "map", name: "Map" }] });
    const doc = await lk("PATCH", `/resources/${map.id}/docs/${map.documents[0].id}`, { mapImage: { assetId: asset.id } });
    const [[s0, w0], [n0, e0]] = doc.mapImage.bounds;
    const pos = [n0 - 100 * (n0 - s0) / doc.mapImage.height, w0 + 300 * (e0 - w0) / doc.mapImage.width];
    await lk("POST", `/resources/${map.id}/docs/${map.documents[0].id}/features`, { type: "pin", name: "Lore pin", pos, uri: `lk://resources/${lore.id}` });
    // a local-only Foundry edit on a linked page must not be sent to LK by this one-way copy
    await ev(async () => { const p = game.journal.getName("FK Bulk Foundry Lore").pages.contents[0]; await p.update({ "text.content": "<p>Local only edit.</p>" }); });
    // the one-off copy must not delete a Foundry page whose LK document went away
    await ev(() => game.settings.set("foundrykeeper", "lkDeleteAction", "delete"));
    const tabs = await entryByName("FK E2E Two Tabs");
    const gmNotes = tabs.pages.find(p => p.name === "GM notes");
    await lk("DELETE", `/resources/${tabs.flags.resourceId}/docs/${gmNotes.flags.documentId}`);
    // a stale client from an earlier configuration must not be reused while sync is off
    await ev(() => { game.foundrykeeper.engine.client.projectId = "staleproject"; });
    const writes0 = await ev(() => game.foundrykeeper.engine.client.stats.writes);
    const out = await ev(() => game.foundrykeeper.importFromLegendKeeper());
    assert.ok(out?.scenes >= 1, JSON.stringify(out));
    assert.equal(await ev(() => game.foundrykeeper.engine.client.projectId), PROJECT, "client rebuilt from current settings");
    assert.ok((await entryByName("FK E2E Two Tabs")).pages.some(p => p.name === "GM notes"), "page kept by the one-off copy");
    await ev(() => game.settings.set("foundrykeeper", "lkDeleteAction", "archive"));
    const localLore = await entryByName("FK Bulk Foundry Lore");
    assert.match(localLore.pages[0].html, /Local only edit/, "local edit kept in Foundry");
    const e = await entryByName("FK Bulk LK Lore");
    assert.match(e.pages[0].html, /LK-born lore/);
    const sc = await ev(() => { const s = game.scenes.getName("FK Bulk LK Map"); return s && { src: FKC.sceneImage(s), w: s.width, h: s.height,
      notes: s.notes.map(n => ({ x: n.x - s.dimensions.sceneX, y: n.y - s.dimensions.sceneY, entryId: n.entryId })) }; });
    assert.ok(sc, "scene created");
    assert.match(sc.src, /^worlds\/[^/]+\/foundrykeeper\//);
    assert.deepEqual([sc.w, sc.h], [doc.mapImage.width, doc.mapImage.height]);
    assert.deepEqual(sc.notes, [{ x: 300, y: 100, entryId: e.id }]);
    const ok = await ev(async src => (await fetch(src)).ok, sc.src);
    assert.ok(ok, "map image is served by Foundry");
    // nothing new went back to LK as a duplicate map
    const all = await lkList();
    assert.equal(all.filter(r => r.name === "FK Bulk LK Map").length, 1);
  });


  await step("imported-scene-delete: deleting a scene imported from LK deletes only its map document", async () => {
    await ev(() => game.settings.set("foundrykeeper", "sceneDeleteAction", "delete"));
    await ev(async () => { await game.settings.set("foundrykeeper", "enabled", true); await game.foundrykeeper.engine.refresh(); });
    await page.waitForFunction(() => game.foundrykeeper.engine.running, null, { timeout: 10000 });
    await idle();
    const f = await ev(() => game.scenes.getName("FK Bulk LK Map").flags.foundrykeeper);
    assert.ok(f.importedMap);
    await ev(() => game.scenes.getName("FK Bulk LK Map").delete());
    await idle();
    const r = await lk("GET", `/resources/${f.resourceId}`);
    assert.ok(r, "LK page kept");
    assert.ok(!r.documents.some(d => d.id === f.documentId), "its map document deleted");
    await ev(() => game.settings.set("foundrykeeper", "sceneDeleteAction", "ignore"));
  });

  await step("project: links that belong to the configured project are adopted when the project record is missing", async () => {
    const before = await ev(() => ({ n: game.journal.size, links: game.foundrykeeper.engine.constructor.countLinks() }));
    assert.ok(before.links > 0);
    // unrecorded project, links belong to the configured one: adopt them
    await ev(async () => { const E = game.foundrykeeper.engine; E.state.projectId = undefined; await E.ensureProject(); });
    assert.equal(await ev(() => game.foundrykeeper.engine.constructor.countLinks()), before.links);
    // a recorded project that differs, but the links still resolve in the configured one: adopt, never unlink
    await ev(async () => { const E = game.foundrykeeper.engine; E.state.projectId = "someotherproject"; await E.ensureProject(); });
    assert.equal(await ev(() => game.foundrykeeper.engine.constructor.countLinks()), before.links, "nothing unlinked");
    assert.equal(await ev(() => game.foundrykeeper.engine.state.projectId), PROJECT);
    // (a real switch, which unlinks every link in the world, isn't exercised in this shared world)
  });

  await step("deprecations: FoundryKeeper uses nothing this Foundry version is about to remove", async () => {
    assert.deepEqual([...deprecations], []);
  });
} finally {
  if (savedSettings) {
    await ev(async saved => {
      await game.settings.set("foundrykeeper", "enabled", false);
      for (const [k, v] of Object.entries(saved)) await game.settings.set("foundrykeeper", k, v);
    }, savedSettings).catch(e => console.log("could not restore settings:", e.message));
    console.log("module world settings restored");
  }
  console.log("\nResults:");
  for (const [n, r] of results) console.log(`${r === "ok" ? "✔" : "✖"} ${n}${r === "ok" ? "" : ` — ${r}`}`);
  if (!process.env.KEEP) { await page.evaluate(() => game.logOut()).catch(() => {}); await sleep(1500); await page.close().catch(() => {}); }
  await browser.close().catch(() => {});
  process.exitCode = results.every(([, r]) => r === "ok") ? 0 : 1;
}
