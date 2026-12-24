#!/usr/bin/env node
/**
 * Private, parallel live-test servers for FoundryKeeper on a workstation (Adam-PC).
 *
 * Each "instance" is its own Foundry server (own data folder, own copy of the test world, own port,
 * listening on 127.0.0.1 only), so sync tests in different instances can't see each other's world
 * settings, sync leader or documents. On the LegendKeeper side every instance uses its own root page
 * ("FK E2E Root <name>") in the shared scratch project.
 *
 *   node tools/live/fk-live.mjs seed                     copy Foundry app, dnd5e and the test world from Zima
 *   node tools/live/fk-live.mjs init <name> [--module <dir>] [--project <lk id> --key-file <file>]
 *                                                        new instance (module: this checkout; LK: Claude Testing)
 *   node tools/live/fk-live.mjs start|stop <name>
 *   node tools/live/fk-live.mjs down                     stop every idle instance (and the local relay when none is left)
 *   node tools/live/fk-live.mjs status
 *   node tools/live/fk-live.mjs reset <name>              delete this instance's test data (Foundry + its LK root)
 *   node tools/live/fk-live.mjs run <name> [e2e|calendar] [--module <dir>]   lock, start, reset, run the test
 *   node tools/live/fk-live.mjs sessions <name> [n]       log in n GM users at once and report the WebGL renderer
 *
 * Env: FK_LIVE_HOME (default ~/Documents/FoundryKeeper/live-test: foundry-app/, seed/, instances/, node_modules/),
 *      FK_SECRETS (default ~/.foundrykeeper/secrets: lkAPIKey.txt), FOUNDRY_LICENSE (default: the local Foundry
 *      install's Config/license.json), ZIMA (default admin@192.168.4.148), plus ONLY/KEEP passed through to e2e.
 * For Foundry v14, set FK_LIVE_HOME to live-test-v14 (its home.json sets its own ports and Node; see README.md).
 */
import { spawn, execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync, rmSync, readdirSync, openSync, renameSync, symlinkSync, lstatSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { createHash } from "node:crypto";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const CHECKOUT = resolve(HERE, "../..");
const HOME = resolve(process.env.FK_LIVE_HOME ?? join(homedir(), "Documents/FoundryKeeper/live-test"));
const SECRETS = resolve(process.env.FK_SECRETS ?? join(homedir(), ".foundrykeeper/secrets"));
const LICENSE = process.env.FOUNDRY_LICENSE ?? join(process.env.LOCALAPPDATA ?? join(homedir(), ".local/share"), "FoundryVTT/Config/license.json");
const ZIMA = process.env.ZIMA ?? "admin@192.168.4.148";
const WORLD = "legendkeeper-testing-world";
const PROJECT = "cmxdglxwu00do45rc9es0f43x"; // LK "Claude Testing" (scratch)
// A second home (e.g. live-test-v14, another Foundry generation) says in its home.json which ports and which
// Node its servers use, so it can run beside the default one: { "basePort": 30300, "node": "node/node.exe" }
const HOME_JSON = join(HOME, "home.json");
const homeConf = existsSync(HOME_JSON) ? JSON.parse(readFileSync(HOME_JSON, "utf8")) : {};
const BASE_PORT = homeConf.basePort ?? 30100;
const NODE = homeConf.node ? resolve(HOME, homeConf.node) : process.execPath; // runs Foundry itself
const RELAY_PORT = BASE_PORT + 99; // local copy of relay/server.mjs: the public relay only answers CORS for the real Foundry origins
const win = process.platform === "win32";

const die = m => { console.error(m); process.exit(1); };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const instDir = name => { if (!/^[a-z0-9-]{1,20}$/.test(name ?? "")) die("instance name: lower-case letters, digits, dashes"); return join(HOME, "instances", name); };
const meta = name => { const f = join(instDir(name), "instance.json"); if (!existsSync(f)) die(`no instance "${name}": run init first`); return JSON.parse(readFileSync(f, "utf8")); };
const url = m => `http://127.0.0.1:${m.port}`;
/** A lock file's text, or null if it went away between a failed create and this read. */
const readLock = f => { try { return readFileSync(f, "utf8"); } catch (e) { if (e.code === "ENOENT") return null; throw e; } };
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
const status = async m => { try { return await (await fetch(`${url(m)}/api/status`, { signal: AbortSignal.timeout(2000) })).json(); } catch { return null; } };
// each instance may use its own scratch LK project and key (own hourly budget); default: Claude Testing
const keyFile = m => m?.keyFile ?? join(SECRETS, "lkAPIKey.txt");
const projectOf = m => m?.project ?? PROJECT;
const lkKey = m => readFileSync(keyFile(m), "utf8").trim();
// identifies the key itself (two files holding one key share one budget) without writing the key anywhere
const keyId = m => createHash("sha256").update(lkKey(m)).digest("hex").slice(0, 12);
const rootName = name => `FK E2E Root ${name}`;

/** Directory link: a junction on Windows (no admin needed), a symlink elsewhere. */
function link(target, at) {
  try { if (lstatSync(at)) unlinkDir(at); } catch {}
  symlinkSync(resolve(target), at, win ? "junction" : "dir");
}

const unlinkDir = at => win ? rmSync(at, { recursive: false, force: true }) : unlinkSync(at);
/** Delete a folder that may hold directory links, without ever following one into its target. */
function rmTree(d) {
  if (!existsSync(d)) return;
  for (const e of readdirSync(d)) if (lstatSync(join(d, e)).isSymbolicLink()) unlinkDir(join(d, e));
  rmSync(d, { recursive: true, force: true });
}

/**
 * Give an instance its own dnd5e folder. Only one Foundry server can open a compendium database at a time,
 * so packs/ is a real copy (as are the top-level files); the other folders never change and stay links.
 * Replaces the plain link that instances used to share, and a copy of another version after a new seed.
 */
function ownSystem(name) {
  const from = join(HOME, "seed/Data/systems/dnd5e"), at = join(instDir(name), "Data/systems/dnd5e"), tmp = `${at}.new`;
  const version = d => { try { return JSON.parse(readFileSync(join(d, "system.json"), "utf8")).version; } catch { return null; } };
  let shared = false; try { shared = lstatSync(at).isSymbolicLink(); } catch {}
  if (!shared && version(at) && version(at) === version(from)) return;
  rmTree(tmp); mkdirSync(tmp, { recursive: true });
  for (const e of readdirSync(from, { withFileTypes: true })) {
    if (e.isDirectory() && e.name !== "packs") link(join(from, e.name), join(tmp, e.name));
    else cpSync(join(from, e.name), join(tmp, e.name), { recursive: true, filter: f => !/[\\/]LOCK$/.test(f) }); // LOCK: held while open
  }
  if (shared) unlinkDir(at); else rmTree(at);
  renameSync(tmp, at);
}

function seed() {
  if (existsSync(HOME_JSON)) die(`${HOME} has its own Foundry version (home.json): seeding from Zima would replace it. See tools/live/README.md`);
  // the test world is LevelDB: copy it only while Zima's Foundry is stopped
  const up = spawnSync("curl", ["-s", "-m", "3", "http://192.168.4.148:25530/api/status"]).stdout?.toString();
  if (up && !process.argv.includes("--force")) die("Zima's Foundry is running: copy the world while it is stopped (or pass --force)");
  for (const [dest, dir, paths] of [["foundry-app", "/DATA/AppData/foundryvtt/app", ["."]],
    ["seed/Data", "/DATA/AppData/foundryvtt/data/Data", ["systems/dnd5e", `worlds/${WORLD}`]]]) {
    const out = join(HOME, dest);
    for (const p of paths) if (p !== ".") rmSync(join(out, p), { recursive: true, force: true });
    mkdirSync(out, { recursive: true });
    execFileSync("sh", ["-c", `ssh ${ZIMA} 'tar -C ${dir} -cf - ${paths.join(" ")}' | tar -C '${out.replace(/\\/g, "/")}' -xf -`], { stdio: "inherit" });
  }
  console.log("seeded", HOME);
}

function init(name, moduleDir = CHECKOUT, project, keyFileArg) {
  const d = instDir(name);
  if (existsSync(join(d, "instance.json"))) die(`instance "${name}" exists (stop it and delete ${d} to start over)`);
  if (!existsSync(join(HOME, "foundry-app/main.js"))) die("no Foundry app: run seed first");
  if (!existsSync(LICENSE)) die(`no Foundry license at ${LICENSE} (set FOUNDRY_LICENSE)`);
  for (const p of ["Config", "Data/modules", "Data/systems", "Data/worlds", "Logs"]) mkdirSync(join(d, p), { recursive: true });
  cpSync(LICENSE, join(d, "Config/license.json"));
  ownSystem(name);
  cpSync(join(HOME, "seed/Data/worlds", WORLD), join(d, "Data/worlds", WORLD), { recursive: true });
  link(moduleDir, join(d, "Data/modules/foundrykeeper"));
  // pick the port last, right before it is recorded, so inits running at the same time don't choose the same one
  // (folders without instance.json are inits still running, or ones that failed part-way)
  const used = (existsSync(join(HOME, "instances")) ? readdirSync(join(HOME, "instances")) : [])
    .map(n => { try { return JSON.parse(readFileSync(join(HOME, "instances", n, "instance.json"), "utf8")).port; } catch { return 0; } });
  let port = BASE_PORT + 1; while (used.includes(port)) port++;
  writeFileSync(join(d, "instance.json"), JSON.stringify({ name, port, module: resolve(moduleDir), fresh: true,
    ...(project ? { project, keyFile: resolve(keyFileArg ?? die("--project needs --key-file")) } : {}) }, null, 1));
  console.log(`instance ${name}: ${url({ port })}, module ${resolve(moduleDir)}`);
}

async function start(name) {
  const m = meta(name), d = instDir(name);
  if (await status(m)) return m;
  ownSystem(name);
  const log = openSync(join(d, "Logs/server.log"), "a");
  const child = spawn(NODE, ["-r", join(HERE, "bind-localhost.cjs"), join(HOME, "foundry-app/main.js"),
    `--dataPath=${d}`, `--port=${m.port}`, "--noupnp", `--world=${WORLD}`], { detached: true, stdio: ["ignore", log, log], windowsHide: true,
    env: { ...process.env, FK_IDLE_LOCKS: join(d, "test.lock") } }); // stops itself after 10 min without a test
  child.unref();
  writeFileSync(join(d, "server.pid"), String(child.pid));
  for (let i = 0; i < 120; i++) {
    const s = await status(m);
    if (s?.active && s.world === WORLD) { console.log(`${name} up on ${url(m)} (pid ${child.pid})`); return m; }
    if (!alive(child.pid)) die(`${name} exited: see ${join(d, "Logs/server.log")}`);
    await sleep(1000);
  }
  die(`${name} did not come up in 2 min: see ${join(d, "Logs/server.log")}`);
}

function kill(f, what) {
  if (!existsSync(f)) return console.log(`${what} not running`);
  const pid = Number(readFileSync(f, "utf8"));
  if (alive(pid)) win ? spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"]) : process.kill(pid, "SIGINT");
  rmSync(f, { force: true });
  console.log(`${what} stopped`);
}
const stop = name => kill(join(instDir(name), "server.pid"), name);
/** Stop every instance that no test holds, and the local relay once none is left running. */
function down() {
  const dir = join(HOME, "instances"); let busy = 0;
  for (const n of existsSync(dir) ? readdirSync(dir) : []) {
    const lockFile = join(dir, n, "test.lock");
    const holder = Number(/pid (\d+)/.exec(readLock(lockFile) ?? "")?.[1]);
    if (holder && !alive(holder)) rmSync(lockFile, { force: true }); // left by a run that was killed
    if (existsSync(lockFile)) { busy++; console.log(`${n} in use, left running`); } else stop(n);
  }
  if (!busy) kill(join(HOME, "relay.pid"), "relay");
}


async function statusAll() {
  const dir = join(HOME, "instances");
  for (const n of existsSync(dir) ? readdirSync(dir) : []) {
    if (!existsSync(join(dir, n, "instance.json"))) continue;
    const m = meta(n), s = await status(m), lock = join(dir, n, "test.lock");
    console.log(`${n.padEnd(8)} ${url(m)}  ${s ? `up, ${s.users} user(s)` : "down"}  module ${m.module}${existsSync(lock) ? `  LOCKED: ${readFileSync(lock, "utf8").trim()}` : ""}`);
  }
}

/** Per-instance lock: one test at a time per instance; any number of instances in parallel. */
function lock(name, holder) {
  meta(name); // reports a missing instance before any locking
  const f = join(instDir(name), "test.lock");
  for (;;) {
    try { writeFileSync(f, `${holder} pid ${process.pid} ${new Date().toISOString()}\n`, { flag: "wx" }); break; }
    catch (e) {
      if (e.code !== "EEXIST") throw e; // only an existing lock is contention
      const text = readLock(f);
      if (text === null) continue; // released meanwhile: try again
      const pid = Number(/pid (\d+)/.exec(text)?.[1]);
      if (pid && !alive(pid)) { rmSync(f, { force: true }); continue; }
      die(`instance ${name} is in use: ${text.trim()}`);
    }
  }
  const release = () => rmSync(f, { force: true });
  process.on("exit", release); process.on("SIGINT", () => process.exit(130));
  return release;
}

/**
 * After a command: stop every idle instance and, once nothing is running, the relay, so test servers
 * never sit in the background. KEEP_UP=1 leaves them running (e.g. to look at a failure in a browser).
 */
function cleanUp(release) {
  release?.();
  if (process.env.KEEP_UP) return console.log("KEEP_UP set: left running (stop with fk-live down)");
  down();
}

async function browser() {
  const { chromium } = await import(pathToFileURL(join(HOME, "node_modules/playwright-core/index.mjs")).href);
  return chromium.launch({ channel: "chrome", headless: !process.env.HEADED, args: ["--enable-gpu", "--ignore-gpu-blocklist"] });
}
async function gmPage(b, m, user = "claude2", needsModule = true) {
  const ctx = await b.newContext({ viewport: { width: 1600, height: 1000 } }), page = await ctx.newPage();
  await page.goto(`${url(m)}/join`);
  await page.selectOption('select[name="userid"], select[name="userId"]', { label: user }); // renamed in v14
  await page.click('button[name="join"]');
  await page.waitForFunction(() => window.game?.ready === true, null, { timeout: 120000 });
  if (needsModule) {
    // the v14 seed world has no active modules: switch ours on in this instance's private world
    const state = await page.evaluate(async () => {
      const mod = game.modules.get("foundrykeeper");
      if (!mod) return "missing";
      if (mod.active) return "active";
      await game.settings.set("core", "moduleConfiguration", { ...game.settings.get("core", "moduleConfiguration"), foundrykeeper: true });
      return "enabled";
    });
    if (state === "missing") throw new Error("Foundry doesn't list FoundryKeeper: check the module link and its compatibility in module.json");
    if (state === "enabled") { console.log("  switched FoundryKeeper on in this world"); await page.reload(); }
    await page.waitForFunction(() => window.game?.ready === true && !!game.foundrykeeper, null, { timeout: 120000 });
  }
  return { ctx, page };
}

async function lkReq(m, method, path) {
  const r = await fetch(`https://www.legendkeeper.com/api/v3/projects/${projectOf(m)}${path}`, { method, headers: { Authorization: `Bearer ${lkKey(m)}` } });
  if (!r.ok && r.status !== 404) throw new Error(`${method} ${path} ${r.status}`);
  return r.status === 204 || method === "DELETE" ? null : r.json();
}

/**
 * The key's hourly budget (LK: 6,000 requests an hour per key, shared by every run and thread using it).
 * LK's headers describe whichever window is tighter, so the hourly balance is only known while the
 * 6,000/h window is the one reported (`known: false` otherwise).
 */
async function lkBudget(m) {
  const r = await fetch("https://www.legendkeeper.com/api/v3/projects", { headers: { Authorization: `Bearer ${lkKey(m)}` } });
  const limit = Number(r.headers.get("x-ratelimit-limit")), left = Number(r.headers.get("x-ratelimit-remaining"));
  const known = limit >= 1000;
  return { known, remaining: known ? (r.status === 429 ? 0 : left) : null, reset: new Date(Number(r.headers.get("x-ratelimit-reset")) * 1000) };
}

/**
 * Full sync runs started on this key in the last hour, from a ledger every run on this PC appends to
 * (lk-runs.log, beside the instances). It can't see other machines using the key.
 */
const RUNS_PER_HOUR = Number(process.env.FK_LK_RUNS_PER_HOUR ?? 2);
function recentRuns(m) {
  const f = join(HOME, "lk-runs.log"), since = Date.now() - 3600_000;
  const lines = existsSync(f) ? readFileSync(f, "utf8").split("\n").filter(Boolean) : [];
  return { f, n: lines.map(l => l.split("\t")).filter(([t, k]) => k === keyId(m) && Date.parse(t) > since).length };
}

async function reset(name) {
  const m = await start(name);
  // LK: everything under this instance's own root page (never anything else in the project)
  const root = (await lkReq(m, "GET", "/resources?parentId=root&limit=100")).data.find(r => r.name === rootName(name));
  if (root) for (const r of (await lkReq(m, "GET", `/resources?parentId=${root.id}&limit=100`)).data) {
    await lkReq(m, "DELETE", `/resources/${r.id}?cascade=true`); console.log(`  LK deleted ${r.name}`);
  }
  // Foundry: this private world only
  const b = await browser();
  try {
    const { page } = await gmPage(b, m);
    const out = await page.evaluate(async fresh => {
      const opt = { foundrykeeper: true };
      const top = (type, n) => game.folders.find(f => f.type === type && f.name === n && !f.folder);
      const inTree = (f, t) => f && (f.id === t.id || f.ancestors.some(a => a.id === t.id));
      let n = 0;
      for (const [type, coll, nm] of [["JournalEntry", game.journal, "FK E2E Root"], ["Scene", game.scenes, "FK E2E Scenes"]]) {
        const t = top(type, nm); if (!t) continue;
        const ids = coll.filter(d => inTree(d.folder, t)).map(d => d.id); n += ids.length;
        await coll.documentClass.deleteDocuments(ids, opt);
        await Folder.deleteDocuments(game.folders.filter(f => f.type === type && f.id !== t.id && inTree(f, t)).sort((a, b) => b.depth - a.depth).map(f => f.id), opt);
      }
      const arch = game.journal.filter(e => e.folder?.name === "LegendKeeper (deleted)" && /^FK /.test(e.name)).map(e => e.id);
      n += arch.length; await JournalEntry.deleteDocuments(arch, opt);
      // a fresh copy of the shared world still carries links to Zima's runs: drop them once
      if (fresh) { await game.settings.set("foundrykeeper", "enabled", false); await game.foundrykeeper.engine.constructor.resetLinks();
        for (const k of ["state", "mapsParentId", "lkRootId"]) { const s = game.settings.settings.get(`foundrykeeper.${k}`); if (s) await game.settings.set("foundrykeeper", k, s.default); } }
      await game.logOut();
      return n;
    }, !!m.fresh);
    console.log(`  Foundry deleted ${out} document(s)${m.fresh ? ", cleared copied links" : ""}`);
    if (m.fresh) writeFileSync(join(instDir(name), "instance.json"), JSON.stringify({ ...m, fresh: false }, null, 1));
  } finally { await b.close(); }
}

/** Start the local PATCH relay (127.0.0.1 only, any local instance's origin) unless it is already up. */
async function relay() {
  const base = `http://127.0.0.1:${RELAY_PORT}`;
  const up = async () => { try { await fetch(`${base}/api/v3/`, { signal: AbortSignal.timeout(2000) }); return true; } catch { return false; } };
  if (process.env.RELAY_URL) return process.env.RELAY_URL;
  if (await up()) return base;
  const origins = Array.from({ length: 98 }, (_, i) => `http://127.0.0.1:${BASE_PORT + 1 + i}`).join(",");
  const log = openSync(join(HOME, "relay.log"), "a");
  const child = spawn(process.execPath, ["-r", join(HERE, "bind-localhost.cjs"), join(CHECKOUT, "relay/server.mjs")], { detached: true, windowsHide: true,
    stdio: ["ignore", log, log], env: { ...process.env, PORT: String(RELAY_PORT), ALLOWED_ORIGINS: origins,
      FK_IDLE_LOCK_DIR: join(HOME, "instances") } }); // stops itself once no instance has run a test for 10 min
  child.unref(); writeFileSync(join(HOME, "relay.pid"), String(child.pid));
  for (let i = 0; i < 20 && !(await up()); i++) await sleep(250);
  return base;
}

async function run(name, which = "e2e", moduleDir) {
  const tests = { e2e: "tests/e2e/e2e.mjs", calendar: "tests/e2e/calendar-e2e.mjs" };
  if (!tests[which]) die(`test: ${Object.keys(tests).join(" | ")}`);
  const release = lock(name, `${which} (${process.env.FK_HOLDER ?? "unnamed"})`);
  process.on("exit", () => cleanUp(release)); // also when the run dies part-way
  if (moduleDir) { // point this instance at another checkout (e.g. a worktree of the branch under test)
    link(moduleDir, join(instDir(name), "Data/modules/foundrykeeper"));
    writeFileSync(join(instDir(name), "instance.json"), JSON.stringify({ ...meta(name), module: resolve(moduleDir) }, null, 1));
  }
  const m = meta(name);
  // one full e2e run uses roughly 1,000-2,000 LK requests: don't start one that would run the key dry
  const before = await lkBudget(m), need = Number(process.env.FK_LK_MIN ?? 2500);
  if (before.known && before.remaining < need) die(`LK key has ${before.remaining} of its hourly requests left (need ${need}); it resets at ${before.reset.toLocaleTimeString()}`);
  if (which === "e2e") { // the hourly balance is usually hidden behind the per-minute window: count our own runs too
    // count and reserve under one lock, so runs starting together can't both take the last slot
    const guard = join(HOME, "lk-runs.lock");
    for (let i = 0; ; i++) {
      try { writeFileSync(guard, String(process.pid), { flag: "wx" }); break; }
      catch (e) {
        if (e.code !== "EEXIST") throw e;
        const text = readLock(guard);
        if (text === null) continue; // released meanwhile: try again
        const holder = Number(text); // empty: its holder hasn't written its pid yet
        if ((holder && !alive(holder)) || i >= 100) rmSync(guard, { force: true }); // left by a dead process
        else await sleep(100);
      }
    }
    let n;
    try {
      const r = recentRuns(m); n = r.n;
      if (n < RUNS_PER_HOUR) writeFileSync(r.f, `${new Date().toISOString()}\t${keyId(m)}\t${name}\n`, { flag: "a" });
    } finally { rmSync(guard, { force: true }); }
    if (n >= RUNS_PER_HOUR) die(`${n} full e2e run(s) already started on this LK key in the last hour (limit ${RUNS_PER_HOUR}, FK_LK_RUNS_PER_HOUR)`);
  }
  await start(name); await reset(name);
  const r = spawnSync(process.execPath, [join(m.module, tests[which])], { stdio: "inherit", env: { ...process.env,
    FOUNDRY_URL: url(m), FOUNDRY_WORLD: WORLD, FOUNDRY_USER: process.env.FOUNDRY_USER ?? "claude2",
    LK_KEY_FILE: keyFile(m), LK_PROJECT: projectOf(m), RELAY_URL: await relay(), FK_E2E_ROOT: rootName(name),
    BROWSER_CHANNEL: "chrome", PLAYWRIGHT_MODULE: pathToFileURL(join(HOME, "node_modules/playwright-core/index.mjs")).href } });
  process.exitCode = r.status ?? 1;
  const after = await lkBudget(m).catch(() => null);
  if (after) console.log(`LK requests left this hour: ${after.known ? after.remaining : "not reported (the per-minute window is tighter)"}`);
}

async function sessions(name, n = 4) {
  const m = await start(name), b = await browser(), t0 = Date.now();
  try {
    const res = await Promise.all(Array.from({ length: n }, async (_, i) => {
      const { ctx, page } = await gmPage(b, m, `claude${i + 2}`, false);
      const r = await page.evaluate(() => { const gl = canvas.app.renderer.gl, x = gl.getExtension("WEBGL_debug_renderer_info"); return `${game.user.name}: Foundry ${game.version}, ${game.system.id} ${game.system.version}, ${gl.getParameter(x.UNMASKED_RENDERER_WEBGL)}`; });
      await page.evaluate(() => game.logOut()).catch(() => {}); await ctx.close(); return r;
    }));
    console.log(res.join("\n"), `\n${n} GM sessions in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  } finally { await b.close(); }
}

const [cmd, name, ...rest] = process.argv.slice(2);
const opt = k => { const i = rest.indexOf(k); return i >= 0 ? rest.splice(i, 2)[1] : undefined; };
const mod = opt("--module");
switch (cmd) {
  case "seed": seed(); break;
  case "init": init(name, mod, opt("--project"), opt("--key-file")); break;
  case "start": await start(name); break;
  case "stop": stop(name); break;
  case "down": down(); break;
  case "status": await statusAll(); break;
  case "reset": { const release = lock(name, "reset"); process.on("exit", () => cleanUp(release)); await reset(name); break; }
  case "run": await run(name, rest[0], mod); break;
  case "sessions": { const release = lock(name, "sessions"); process.on("exit", () => cleanUp(release)); await sessions(name, Number(rest[0] ?? 4)); break; }
  default: console.log(readFileSync(fileURLToPath(import.meta.url), "utf8").split("*/")[0]);
}
