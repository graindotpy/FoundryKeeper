/**
 * Live test of calendar sync: drives a Foundry tab over CDP and checks LegendKeeper over its API.
 *
 * The tab is served this checkout's module scripts (Playwright route on /modules/foundrykeeper/),
 * so the shared module folder is never touched. Only the calendar part of the sync runs: the
 * test never saves the API key in the browser and disables leader election in its tab, then marks
 * the engine as running without its poll timer, so no journal or map sync can run from it.
 * Everything it creates is named "calendar-sync test..." and removed at the end; the world time
 * and calendar settings are restored.
 *
 * Env: CDP_URL (optional: without it a local headless Chromium is launched, CHROMIUM_PATH optional; BROWSER_CHANNEL=chrome uses installed Chrome and its GPU), FOUNDRY_URL, FOUNDRY_WORLD, FOUNDRY_USER, FOUNDRY_PW_FILE (optional), LK_KEY_FILE, LK_PROJECT,
 *      RELAY_URL (optional), SHOT (optional path for a screenshot of the calendar window)
 */
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE ?? "playwright-core");
import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import assert from "node:assert/strict";
import { LKCalendar } from "../../scripts/lk-calendar.js";

const env = k => { const v = process.env[k]; if (!v) throw new Error(`set ${k}`); return v; };
const FOUNDRY = env("FOUNDRY_URL"), WORLD = env("FOUNDRY_WORLD"), PROJECT = env("LK_PROJECT");
const KEY = readFileSync(env("LK_KEY_FILE"), "utf8").trim();
const PW = process.env.FOUNDRY_PW_FILE ? readFileSync(process.env.FOUNDRY_PW_FILE, "utf8").trim() : ""; // extra test GMs have no password
const RELAY = process.env.RELAY_URL ?? "";
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
const sleep = ms => new Promise(r => setTimeout(r, ms));
const lk = async (method, path, body) => {
  const r = await fetch(`https://www.legendkeeper.com/api/v3/projects/${PROJECT}${path}`, {
    method, headers: { Authorization: `Bearer ${KEY}`, ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const t = await r.text();
  if (!r.ok) throw Object.assign(new Error(`${method} ${path} ${r.status} ${t}`), { status: r.status });
  return t ? JSON.parse(t) : null;
};

const status = await (await fetch(`${FOUNDRY}/api/status`)).json();
if (status.world !== WORLD) throw new Error(`active world is ${status.world}, expected ${WORLD}`);
const projects = await (await fetch("https://www.legendkeeper.com/api/v3/projects", { headers: { Authorization: `Bearer ${KEY}` } })).json();
if (projects.data.length !== 1 || projects.data[0].id !== PROJECT) throw new Error("the LK key must reach exactly the scratch project");
const calendars = (await lk("GET", "/calendars")).data;

// CDP_URL: drive an existing browser; otherwise launch a local headless Chromium (CHROMIUM_PATH optional)
const browser = process.env.CDP_URL ? await chromium.connectOverCDP(process.env.CDP_URL)
  : process.env.BROWSER_CHANNEL ? await chromium.launch({ channel: process.env.BROWSER_CHANNEL, args: ["--enable-gpu", "--ignore-gpu-blocklist"] })
  : await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined, args: ["--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist"] });
const context = process.env.CDP_URL ? browser.contexts()[0] : await browser.newContext({ viewport: { width: 1600, height: 1000 } });
const page = await context.newPage();
// serve this checkout's module code to this tab only
await page.route(/\/modules\/foundrykeeper\/(scripts|styles|lang)\/.*/, async route => {
  const path = new URL(route.request().url()).pathname.replace(/^.*\/modules\/foundrykeeper\//, "");
  const file = join(ROOT, path);
  if (!existsSync(file)) return route.fulfill({ status: 404, body: "" });
  const type = path.endsWith(".js") ? "text/javascript" : path.endsWith(".css") ? "text/css" : "application/json";
  return route.fulfill({ status: 200, contentType: type, body: readFileSync(file) });
});
page.on("console", m => { if (/FoundryKeeper/.test(m.text())) console.log("   [fk]", m.text().replace("FoundryKeeper | ", "")); });
page.on("pageerror", e => console.log("   [pageerror]", e.message));
const ev = (fn, arg) => page.evaluate(fn, arg);
const results = [];
async function step(name, fn) {
  process.stdout.write(`• ${name}\n`);
  try { await fn(); results.push([name, "ok"]); console.log("  ✔"); }
  catch (e) { results.push([name, e.message]); console.log("  ✖", e.message); }
}
async function idle(timeout = 60000) {
  await sleep(300);
  await page.waitForFunction(() => { const e = game.foundrykeeper.engine; return e.pending === 0 && e.debounces.size === 0; }, null, { timeout, polling: 250 });
}
async function login() {
  await page.goto(`${FOUNDRY}/join`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector('select[name="userid"], select[name="userId"]', { timeout: 30000 });
  await page.selectOption('select[name="userid"], select[name="userId"]', { label: env("FOUNDRY_USER") });
  await page.fill('input[name="password"]', PW);
  await page.click('button[name="join"]');
  await page.waitForURL(/\/game/, { timeout: 30000 });
  await page.waitForFunction(() => window.game?.ready === true && !!game.foundrykeeper?.calendar, null, { timeout: 180000 });
}
/** Engine on, calendar only: client and state set, hooks live, no poll timer or journal sync. */
async function arm(relay = RELAY) {
  await ev(async ({ key, project, relay }) => {
    const E = game.foundrykeeper.engine;
    // The key is NOT saved in the browser's settings: that would make this client a candidate sync leader
    // and could start a full journal sync. The calendar part only needs this client object.
    E.refresh = async () => {}; // and never let leader election start the full sync in this tab
    E.isConfigured = () => true; // the calendar window lists timelines only for a configured engine
    // the calendar sync only uses this client, so the world's own sync settings are left alone
    E.stop?.();
    E.client = new (E.makeClient().constructor)({ apiKey: key, projectId: project, relayUrl: relay || null });
    // keep the test's own bookkeeping across re-arms (saveState is disabled, so the world setting lacks it)
    if (!E._calendarTestArmed) E.state = foundry.utils.deepClone(game.settings.get("foundrykeeper", "state") ?? {});
    E._calendarTestArmed = true;
    E.saveState = async () => {}; // never overwrite the world's shared sync state from this test
    E.running = true;
  }, { key: KEY, project: PROJECT, relay });
}
const reconcile = () => ev(() => game.foundrykeeper.engine.enqueue("test calendar", () => game.foundrykeeper.engine.calendar.reconcile())).then(() => idle());
const marker = async (tl) => {
  const st = await ev(() => game.foundrykeeper.engine.state.calendar);
  return st?.eventId ? lk("GET", `/resources/${tl.resourceId}/docs/${tl.documentId}/events/${st.eventId}`) : null;
};

let tl = null, original = null, root = null;
try {
  await login();
  original = await ev(() => ({ time: game.time.worldTime, spec: game.settings.get("foundrykeeper", "calendarSpec"), timeline: game.settings.get("foundrykeeper", "calendarTimeline"), calendar: CONFIG.time.worldCalendarConfig.name }));
  console.log(`world time ${original.time}, calendar ${original.calendar}`);
  if (original.timeline) throw new Error("this world already has a linked calendar: unlink it before testing");
  await arm();

  await step("link: a new Harptos timeline becomes the world calendar", async () => {
    root = (await lk("POST", "/resources", { name: "calendar-sync test" })).id; // keep test data under our own root page
    tl = await ev(async (parentId) => {
      const E = game.foundrykeeper.engine;
      const t = await E.calendar.createTimeline(E.client, "calendar-sync test: Campaign timeline", "harptos", parentId);
      await E.calendar.link(t, E.client);
      return t;
    }, root);
    await idle();
    const s = await ev(() => ({ name: CONFIG.time.worldCalendarConfig.name, cls: game.time.calendar.constructor.name, id: game.foundrykeeper.calendar.calendarId, months: game.time.calendar.months.values.length, dnd5e: game.time.calendar instanceof (globalThis.dnd5e?.dataModels?.calendar?.CalendarData5e ?? Object) }));
    assert.deepEqual(s, { name: "Harptos", cls: "LegendKeeperCalendarData", id: "harptos", months: 17, dnd5e: true });
  });

  await step("marker: the Current date event is created at Foundry's date", async () => {
    await ev(() => game.foundrykeeper.calendar.setDate({ year: 1492, monthOrdinal: 3, day: 4, hour: 9, minute: 30 }));
    await sleep(2600);
    await idle();
    await reconcile();
    const e = await marker(tl);
    const cal = new LKCalendar(calendars.find(c => c.id === "harptos"));
    assert.equal(e?.name, "Current date");
    assert.equal(e.start, cal.toMinutes({ year: 1492, monthOrdinal: 3, day: 4, hour: 9, minute: 30 }));
    assert.equal(e.formattedStart, "Alturiak 4th, 1492, 09:30");
    const shown = await ev(() => ({ api: game.foundrykeeper.calendar.format(undefined, "time"), core: game.time.calendar.format(game.time.worldTime, "formatLegendKeeperTime"), dnd5e: game.time.calendar.format(game.time.components, "formatMonthDay") }));
    assert.equal(shown.api, e.formattedStart);
    assert.equal(shown.core, e.formattedStart);
    console.log(`   dnd5e month/day: ${shown.dnd5e}`);
  });

  await step("f2lk: advancing Foundry time moves the event (relay PATCH)", async () => {
    const before = await marker(tl);
    await ev(() => game.time.advance(5 * 3600 + 15 * 60));
    await sleep(2600);
    await idle();
    const after = await marker(tl);
    assert.equal(after.id, before.id, "same event");
    assert.equal(after.start, before.start + 315);
  });

  await step("lk2f: moving the event in LegendKeeper sets Foundry time", async () => {
    const e = await marker(tl);
    const cal = new LKCalendar(calendars.find(c => c.id === "harptos"));
    const target = cal.toMinutes({ year: 1492, monthOrdinal: 7, day: 10, hour: 18 });
    await lk("PATCH", `/resources/${tl.resourceId}/docs/${tl.documentId}/events/${e.id}`, { start: target });
    await reconcile();
    const t = await ev(() => game.foundrykeeper.calendar.now());
    assert.equal(t, target);
    assert.equal(await ev(() => game.foundrykeeper.calendar.format()), "Mirtul 10th, 1492");
  });

  await step("conflict: both changed, Foundry wins", async () => {
    const e = await marker(tl);
    await lk("PATCH", `/resources/${tl.resourceId}/docs/${tl.documentId}/events/${e.id}`, { start: e.start + 1440 });
    await ev(() => { const E = game.foundrykeeper.engine; E.running = false; }); // no hook push
    await ev(() => game.time.advance(60 * 60));
    await ev(() => { game.foundrykeeper.engine.running = true; });
    await reconcile();
    const after = await marker(tl);
    assert.equal(after.start, e.start + 60);
    assert.equal(await ev(() => game.foundrykeeper.calendar.now()), e.start + 60);
  });

  await step("no relay: the event is re-created instead of patched", async () => {
    const before = await marker(tl);
    await arm("");
    await ev(() => game.time.advance(24 * 3600));
    await sleep(2600);
    await idle();
    const after = await marker(tl);
    assert.notEqual(after.id, before.id);
    assert.equal(after.start, before.start + 1440);
    await assert.rejects(lk("GET", `/resources/${tl.resourceId}/docs/${tl.documentId}/events/${before.id}`), e => e.status === 404);
    await arm();
  });

  await step("re-link: an existing Current date event is adopted and LegendKeeper's date wins", async () => {
    const e = await marker(tl);
    await ev(async () => { const st = game.foundrykeeper.engine.state.calendar; st.eventId = null; st.minutes = null; });
    await ev(() => game.time.advance(-3 * 24 * 3600));
    // dnd5e 6 recovers items and advances bastions when days pass; lining up the clocks must not count
    await ev(() => { window.FK_DAYS = []; window.FK_DAYS_HOOK = Hooks.on("updateWorldTime", (t, dt, o) => FK_DAYS.push({ dt, deltas: { ...o?.dnd5e?.deltas } })); });
    await reconcile();
    const passed = await ev(() => { Hooks.off("updateWorldTime", FK_DAYS_HOOK); return FK_DAYS; });
    assert.equal(passed.length, 1);
    assert.ok(passed[0].dt >= 3 * 24 * 3600 - 60);
    assert.ok(Object.values(passed[0].deltas).every(d => d === 0), JSON.stringify(passed));
    const st = await ev(() => game.foundrykeeper.engine.state.calendar);
    assert.equal(st.eventId, e.id);
    assert.equal(await ev(() => game.foundrykeeper.calendar.now()), e.start);
  });

  await step("dnd5e set date (jumpToDate) uses LegendKeeper months", async () => {
    // month index 9 is Midsummer, a one-day festival (two days in leap years)
    await ev(() => game.time.calendar.jumpToDate({ year: 1492, month: 9, day: 2 }));
    const d = await ev(() => game.foundrykeeper.calendar.date());
    assert.deepEqual([d.year, d.monthName, d.day], [1492, "Midsummer", 2]);
    await ev(() => game.time.calendar.jumpToDate({ year: 1493, month: 9, day: 2 }));
    const d2 = await ev(() => game.foundrykeeper.calendar.date());
    assert.deepEqual([d2.year, d2.monthName, d2.day], [1493, "Eleasis", 1], "1493 is not a leap year, so day 2 rolls into Eleasis");
  });

  await step("calendar change in LegendKeeper reaches Foundry", async () => {
    await lk("PATCH", `/resources/${tl.resourceId}/docs/${tl.documentId}`, { calendarId: "greyhawk" });
    await reconcile();
    const s = await ev(() => ({ name: CONFIG.time.worldCalendarConfig.name, id: game.foundrykeeper.calendar.calendarId, fmt: game.foundrykeeper.calendar.format() }));
    assert.equal(s.name, "Greyhawk");
    assert.equal(s.id, "greyhawk");
    const e = await marker(tl);
    assert.equal(s.fmt, new LKCalendar(calendars.find(c => c.id === "greyhawk")).formatDate(e.start));
  });

  await step("reload: the LegendKeeper calendar is the world calendar from startup", async () => {
    const before = await ev(() => game.time.worldTime);
    const st = await ev(() => game.foundrykeeper.engine.state);
    await page.reload({ waitUntil: "commit", timeout: 120000 });
    await page.waitForFunction(() => window.game?.ready === true && !!game.foundrykeeper?.calendar, null, { timeout: 180000 });
    const s = await ev(() => ({ cls: game.time.calendar.constructor.name, name: game.time.calendar.name, t: game.time.worldTime, c: game.time.components, now: game.foundrykeeper.calendar.now() }));
    assert.equal(s.cls, "LegendKeeperCalendarData");
    assert.equal(s.name, "Greyhawk");
    assert.equal(s.t, before);
    assert.equal(s.now, Math.floor(before / 60));
    await arm();
    await ev(st => { game.foundrykeeper.engine.state = st; }, st);
  });

  await step("ui: the calendar window renders", async () => {
    await ev(() => game.foundrykeeper.calendar.configure());
    await page.waitForFunction(() => [...document.querySelectorAll("#foundrykeeper-calendar select[name=timeline] option")].some(o => /calendar-sync test/.test(o.textContent)), null, { timeout: 30000 });
    const txt = await page.textContent("#foundrykeeper-calendar");
    assert.match(txt, /calendar-sync test: Campaign timeline/);
    assert.match(txt, /Greyhawk/);
    if (process.env.SHOT) {
      // a page screenshot clipped to the window skips the element-stability wait, which headless SwiftShader can stall
      const box = await page.locator("#foundrykeeper-calendar").boundingBox();
      await page.screenshot({ path: process.env.SHOT, clip: box ?? undefined, animations: "disabled", timeout: 60000 })
        .catch(e => console.log(`   (screenshot skipped: ${e.message.split("\n")[0]})`));
    }
    await ev(() => foundry.applications.instances.get("foundrykeeper-calendar")?.close());
  });
} finally {
  // restore: unlink, world time back, delete the test timeline
  try {
    if (original && !(await ev(() => !!globalThis.game?.ready).catch(() => false))) {
      console.log("page has no game: logging in again to restore");
      await login();
    }
    if (original) {
      await ev(async (o) => {
        const E = game.foundrykeeper.engine;
        E.running = false;
        await game.settings.set("foundrykeeper", "calendarTimeline", o.timeline ?? "");
        await game.settings.set("foundrykeeper", "calendarSpec", o.spec ?? {});
        await game.time.set(o.time);
      }, original);
      const after = await ev(() => ({ name: CONFIG.time.worldCalendarConfig.name, t: game.time.worldTime }));
      console.log(`restored: calendar ${after.name}, world time ${after.t}`);
    }
  } catch (e) { console.log("restore failed:", e.message); }
  if (root) await lk("DELETE", `/resources/${root}?cascade=true`).then(() => console.log("deleted the test timeline")).catch(e => console.log("cleanup failed:", e.message));
  await page.close();
  await browser.close();
}
const failed = results.filter(([, r]) => r !== "ok");
console.log(`\n${results.length - failed.length}/${results.length} passed`);
for (const [n, r] of failed) console.log(`  ✖ ${n}: ${r}`);
process.exitCode = failed.length ? 1 : 0;
