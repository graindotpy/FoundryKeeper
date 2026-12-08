/**
 * FoundryKeeper relay, self-hosted variant (Node 18+, no dependencies). Same behaviour as worker.js:
 * forwards /api/v3/* to LegendKeeper and answers CORS (including PATCH) for ALLOWED_ORIGINS.
 *   ALLOWED_ORIGINS="https://foundry.example.com" PORT=3011 node server.mjs
 * Serve it over HTTPS (e.g. behind a Cloudflare Tunnel) if Foundry is served over HTTPS.
 */
import http from "node:http";

const UPSTREAM = process.env.UPSTREAM ?? "https://www.legendkeeper.com";
const PORT = Number(process.env.PORT ?? 3011);
const ALLOWED = (process.env.ALLOWED_ORIGINS ?? "").split(",").map(s => s.trim()).filter(Boolean);
const PASS = ["authorization", "content-type", "if-match", "idempotency-key", "x-request-id"];
const EXPOSE = "x-request-id, etag, retry-after, x-ratelimit-limit, x-ratelimit-remaining, x-ratelimit-reset, idempotent-replay";

http.createServer(async (req, res) => {
  const origin = req.headers.origin ?? "";
  const ok = ALLOWED.includes("*") || ALLOWED.includes(origin);
  const cors = ok ? {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET,POST,PUT,PATCH,DELETE,OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type,Authorization,X-Request-Id,Idempotency-Key,If-Match",
    "Access-Control-Expose-Headers": EXPOSE,
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  } : { Vary: "Origin" };
  const send = (status, body, type = "application/json") => { res.writeHead(status, { "content-type": type, ...cors }); res.end(body); };
  const path = req.url ?? "/";
  if (path === "/" || path === "/health") return send(200, "FoundryKeeper relay: forwards /api/v3/* to LegendKeeper.\n", "text/plain");
  if (path.startsWith("/asset?")) {
    if (!ok) return send(403, "origin not allowed", "text/plain");
    const target = new URL(path, "http://x").searchParams.get("url") ?? "";
    if (!/^https:\/\/assets\.legendkeeper\.com\/[^?#]+$/.test(target)) return send(400, "only LegendKeeper asset URLs", "text/plain");
    try {
      const up = await fetch(target);
      res.writeHead(up.status, { ...cors, "content-type": up.headers.get("content-type") ?? "application/octet-stream" });
      return res.end(Buffer.from(await up.arrayBuffer()));
    } catch (err) { return send(502, `could not fetch asset: ${err.message}`, "text/plain"); }
  }
  if (!path.startsWith("/api/v3/")) return send(404, "Not found", "text/plain");
  if (!ok) return send(403, JSON.stringify({ code: "FORBIDDEN", message: `origin ${origin || "(none)"} is not allowed` }));
  if (req.method === "OPTIONS") { res.writeHead(204, cors); return res.end(); }
  if (!req.headers.authorization) return send(401, JSON.stringify({ code: "UNAUTHENTICATED", message: "missing Authorization" }));
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const headers = {};
  for (const h of PASS) if (req.headers[h]) headers[h] = req.headers[h];
  try {
    const up = await fetch(UPSTREAM + path, { method: req.method, headers, body: ["GET", "HEAD"].includes(req.method) ? undefined : Buffer.concat(chunks) });
    const out = { ...cors };
    for (const [k, v] of up.headers) if (!k.startsWith("access-control-") && !["content-encoding", "content-length", "transfer-encoding", "connection"].includes(k)) out[k] = v;
    res.writeHead(up.status, out);
    res.end(Buffer.from(await up.arrayBuffer()));
  } catch (err) {
    send(502, JSON.stringify({ code: "INTERNAL", message: `relay could not reach LegendKeeper: ${err.message}` }));
  }
}).listen(PORT, () => console.log(`FoundryKeeper relay on :${PORT}, origins: ${ALLOWED.join(", ") || "(none)"}`));
