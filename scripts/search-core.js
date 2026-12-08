/**
 * Pure helpers for LegendKeeper search (no Foundry globals, so they run under node --test).
 */
import { escapeHtml } from "./convert.js";

/**
 * Turn an LK search highlight into a short HTML snippet with the match wrapped in <mark>.
 * @param {{segment:string, matchStart:number, matchEnd:number}} h
 * @param {number} [radius]  characters kept either side of the match
 */
export function snippetHtml(h, radius = 60) {
  if (!h?.segment) return "";
  const seg = String(h.segment);
  let s = Math.max(0, Math.min(seg.length, Number(h.matchStart) || 0));
  let e = Math.max(s, Math.min(seg.length, Number(h.matchEnd) || s));
  let from = Math.max(0, s - radius), to = Math.min(seg.length, e + radius);
  // don't cut words in half at the edges
  if (from > 0) { const sp = seg.indexOf(" ", from); if (sp !== -1 && sp < s) from = sp + 1; }
  if (to < seg.length) { const sp = seg.lastIndexOf(" ", to); if (sp > e) to = sp; }
  return (from > 0 ? "… " : "") + escapeHtml(seg.slice(from, s)) + "<mark>" + escapeHtml(seg.slice(s, e)) + "</mark>"
    + escapeHtml(seg.slice(e, to)) + (to < seg.length ? " …" : "");
}

/**
 * Shape LK search results for display, and find each one's synced Foundry journal entry and page.
 * @param {Array} data  `data` from GET /projects/{id}/search
 * @param {(resourceId:string, documentId?:string) => ({entry?:object, page?:object}|null)} lookup
 */
export function shapeResults(data, lookup = () => null) {
  const out = [];
  const seen = new Set();
  for (const hit of data ?? []) {
    const r = hit?.resource;
    if (!r?.id) continue;
    const d = hit.document ?? null;
    const key = `${r.id}/${d?.id ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const linked = lookup(r.id, d?.id) ?? {};
    out.push({
      resourceId: r.id,
      documentId: d?.id ?? null,
      name: r.name || "(untitled)",
      // show the document name only where it adds something ("Main" on a one-document page doesn't)
      docName: d && !d.isSolo ? d.name : null,
      path: (r.path ?? []).map(p => p.name).join(" › "),
      icon: r.iconGlyph || "fa-solid fa-file-lines",
      color: r.iconColor || null,
      tags: r.tags ?? [],
      snippet: d?.highlights?.length ? snippetHtml(d.highlights[0]) : "",
      entry: linked.entry ?? null,
      page: linked.page ?? null,
    });
  }
  return out;
}

/** Only allow icon class names (LK sends e.g. "fas fa-cogs"). */
export function safeIconClass(s) {
  return String(s ?? "").split(/\s+/).filter(c => /^[a-z0-9-]+$/i.test(c)).join(" ") || "fa-solid fa-file-lines";
}

/** Only allow #rgb / #rrggbb colours. */
export function safeColor(s) {
  return /^#[0-9a-f]{3}([0-9a-f]{3})?$/i.test(String(s ?? "")) ? s : null;
}
