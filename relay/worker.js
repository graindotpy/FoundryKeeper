/**
 * FoundryKeeper relay (Cloudflare Worker).
 *
 * LegendKeeper's API allows browser calls (CORS) for GET, POST, PUT and DELETE but not PATCH, and
 * renames, map images and pin moves need PATCH. This Worker forwards requests to
 * https://www.legendkeeper.com/api/v3 unchanged and answers CORS for the Foundry origins listed in
 * ALLOWED_ORIGINS (comma-separated). It stores nothing: the caller's own API key is passed through.
 * GET /asset?url=https://assets.legendkeeper.com/... returns an LK image with CORS headers (LK's
 * asset host sends none), for importing LK maps as Foundry scenes.
 */
const UPSTREAM = "https://www.legendkeeper.com";
const PASS_HEADERS = ["authorization", "content-type", "if-match", "idempotency-key", "x-request-id"];
const EXPOSE = "x-request-id, etag, retry-after, x-ratelimit-limit, x-ratelimit-remaining, x-ratelimit-reset, idempotent-replay";

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const origin = request.headers.get("Origin") ?? "";
    const allowed = (env.ALLOWED_ORIGINS ?? "").split(",").map(s => s.trim()).filter(Boolean);
    const ok = allowed.includes("*") || allowed.includes(origin);
    const cors = ok ? {
      "Access-Control-Allow-Origin": origin,
      "Access-Control-Allow-Methods": "GET,POST,PUT,PATCH,DELETE,OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type,Authorization,X-Request-Id,Idempotency-Key,If-Match",
      "Access-Control-Expose-Headers": EXPOSE,
      "Access-Control-Max-Age": "86400",
      "Vary": "Origin",
    } : { "Vary": "Origin" };

    if (url.pathname === "/" || url.pathname === "/health") {
      return new Response("FoundryKeeper relay: forwards /api/v3/* to LegendKeeper.\n", { headers: { "content-type": "text/plain", ...cors } });
    }
    if (url.pathname === "/asset") {
      if (!ok) return new Response("origin not allowed", { status: 403, headers: cors });
      if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
      const target = url.searchParams.get("url") ?? "";
      if (!/^https:\/\/assets\.legendkeeper\.com\/[^?#]+$/.test(target)) return new Response("only LegendKeeper asset URLs", { status: 400, headers: cors });
      const up = await fetch(target);
      const h = new Headers(cors);
      h.set("content-type", up.headers.get("content-type") ?? "application/octet-stream");
      return new Response(up.body, { status: up.status, headers: h });
    }
    if (!url.pathname.startsWith("/api/v3/")) return new Response("Not found", { status: 404, headers: cors });
    if (!ok) return new Response(JSON.stringify({ code: "FORBIDDEN", message: `origin ${origin || "(none)"} is not allowed` }), { status: 403, headers: { "content-type": "application/json", ...cors } });
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    if (!request.headers.get("authorization")) return new Response(JSON.stringify({ code: "UNAUTHENTICATED", message: "missing Authorization" }), { status: 401, headers: { "content-type": "application/json", ...cors } });

    const headers = new Headers();
    for (const h of PASS_HEADERS) { const v = request.headers.get(h); if (v) headers.set(h, v); }
    const upstream = await fetch(UPSTREAM + url.pathname + url.search, {
      method: request.method,
      headers,
      body: ["GET", "HEAD"].includes(request.method) ? undefined : await request.arrayBuffer(),
    });
    const out = new Headers();
    for (const [k, v] of upstream.headers) if (!k.toLowerCase().startsWith("access-control-")) out.set(k, v);
    for (const [k, v] of Object.entries(cors)) out.set(k, v);
    return new Response(upstream.body, { status: upstream.status, headers: out });
  },
};
