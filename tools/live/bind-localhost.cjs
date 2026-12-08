// Preload for local test Foundry servers: force every listening socket onto 127.0.0.1,
// so the instance is reachable only from this PC (Foundry itself always binds 0.0.0.0/::).
const net = require("node:net");
const listen = net.Server.prototype.listen;
net.Server.prototype.listen = function (...args) {
  if (typeof args[0] === "number" || (typeof args[0] === "string" && /^\d+$/.test(args[0]))) {
    const port = Number(args[0]);
    const cb = args.find(a => typeof a === "function");
    return cb ? listen.call(this, port, "127.0.0.1", cb) : listen.call(this, port, "127.0.0.1");
  }
  if (args[0] && typeof args[0] === "object" && "port" in args[0]) args[0] = { ...args[0], host: "127.0.0.1" };
  return listen.apply(this, args);
};

// Idle shutdown: with FK_IDLE_LOCKS (lock files, separated by the platform's path delimiter) or
// FK_IDLE_LOCK_DIR (any <dir>/*/test.lock, looked up each time) set, the process exits once no such lock
// has existed for FK_IDLE_MINUTES (default 10). So a server left behind by a killed or forgotten run
// stops on its own instead of using the PC in the background.
if (process.env.FK_IDLE_LOCKS || process.env.FK_IDLE_LOCK_DIR) {
  const fs = require("node:fs"), path = require("node:path");
  const fixed = (process.env.FK_IDLE_LOCKS ?? "").split(path.delimiter).filter(Boolean);
  const dir = process.env.FK_IDLE_LOCK_DIR;
  const locks = () => dir ? [...fixed, ...(fs.existsSync(dir) ? fs.readdirSync(dir).map(n => path.join(dir, n, "test.lock")) : [])] : fixed;
  const idleMs = Number(process.env.FK_IDLE_MINUTES ?? 10) * 60_000;
  let lastBusy = Date.now();
  setInterval(() => {
    if (locks().some(f => fs.existsSync(f))) lastBusy = Date.now();
    else if (Date.now() - lastBusy >= idleMs) { console.log(`no test for ${idleMs / 60_000} min: shutting down`); process.exit(0); }
  }, 30_000).unref();
}
