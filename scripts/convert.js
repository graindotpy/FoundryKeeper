/**
 * LegendKeeper block tree <-> Foundry journal HTML.
 *
 * Pure functions: no Foundry globals. HTML parsing uses a DOMParser passed in `ctx.DOMParser`
 * (or the global one), so tests can run under linkedom.
 *
 * Round-trip strategy
 * - Every block element written to Foundry carries `data-lk-id` with the LK block id, so a later
 *   push back to LK keeps block ids, and properties HTML can't hold (backgrounds, layouts...) are
 *   merged back from the cached LK block with that id.
 * - Blocks with no faithful HTML form (infobox, meter, key-value, collections, map, layout, embed,
 *   text field, unsupported) are written as a read-only "preserved" <div> showing a readable
 *   rendering. Pushing back re-emits the cached LK block untouched, so they survive edits in
 *   Foundry; edit them in LegendKeeper.
 */

export const PRESERVED_KINDS = new Set([
  "infobox", "keyValue", "meter", "resourceCollection", "resourceLink", "map", "layout",
  "embed", "textField", "unsupported",
]);

const TASK_OPEN = "☐ ";   // ☐
const TASK_DONE = "☑ ";   // ☑

// ------------------------------------------------------------------ helpers

export function escapeHtml(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
const attr = (name, value) => (value === undefined || value === null || value === "") ? "" : ` ${name}="${escapeHtml(value)}"`;

/** Strip ids and normalise so two trees can be compared for meaningful equality. */
export function canonicalBlocks(blocks) {
  const strip = v => {
    if (Array.isArray(v)) return v.map(strip);
    if (v && typeof v === "object") {
      const o = {};
      for (const k of Object.keys(v).sort()) {
        if (k === "id" || k === "version" || k === "rank" || k === "name") continue;
        o[k] = strip(v[k]);
      }
      return o;
    }
    return v;
  };
  return JSON.stringify(strip(mergeRunsDeep(blocks)));
}

function mergeRunsDeep(blocks) {
  return (blocks ?? []).map(b => {
    const o = { ...b };
    if (Array.isArray(o.content)) o.content = normaliseRuns(o.content);
    if (Array.isArray(o.children)) o.children = mergeRunsDeep(o.children);
    return o;
  });
}

const MARKS = ["bold", "italic", "underline", "strike", "code", "link", "sub", "sup", "color", "highlight"];
const sameMarks = (a, b) => MARKS.every(m => (a[m] ?? null) === (b[m] ?? null));

/** LK normalises runs on write: empty text dropped, adjacent identical-mark text runs merged. */
export function normaliseRuns(runs) {
  const out = [];
  for (const r of runs ?? []) {
    if ("text" in r) {
      if (!r.text) continue;
      const clean = {};
      for (const [k, v] of Object.entries(r)) if (v !== false && v !== undefined && v !== null) clean[k] = v;
      if (clean.code) for (const m of ["bold", "italic", "underline", "strike", "color", "highlight", "sub", "sup"]) delete clean[m];
      if (clean.sub && clean.sup) delete clean.sup;
      const prev = out[out.length - 1];
      if (prev && "text" in prev && sameMarks(prev, clean)) { prev.text += clean.text; continue; }
      out.push(clean);
    } else out.push(r);
  }
  // trim leading/trailing whitespace of the run list
  if (out.length && "text" in out[0]) { out[0].text = out[0].text.replace(/^\s+/, ""); if (!out[0].text) out.shift(); }
  const last = out[out.length - 1];
  if (last && "text" in last) { last.text = last.text.replace(/\s+$/, ""); if (!last.text) out.pop(); }
  return out;
}

// ------------------------------------------------------------------ LK -> HTML

/**
 * @param {Array} blocks LK blocks
 * @param {object} ctx
 * @param {(resourceId:string, documentId?:string)=>string|null} [ctx.mentionUuid]  Foundry UUID for a synced resource
 * @param {(resourceId:string, documentId?:string)=>string} [ctx.lkUrl]  LK app URL for unsynced mentions
 * @param {(resourceId:string)=>string} [ctx.resourceName]
 * @param {boolean} [ctx.captions]  show an image's title as a caption (Foundry v14's editor has them), not a tooltip
 */
export function blocksToHtml(blocks, ctx = {}) {
  return (blocks ?? []).map(b => blockToHtml(b, ctx)).join("");
}

function runsToHtml(runs, ctx) {
  return (runs ?? []).map(r => runToHtml(r, ctx)).join("");
}

function styleOf(r) {
  const s = [];
  if (r.color) s.push(`color: ${r.color}`);
  if (r.highlight) s.push(`background-color: ${r.highlight}`);
  return s.join("; ");
}

function runToHtml(r, ctx) {
  if (r.break) return "<br>";
  if (r.mention) {
    const m = r.mention;
    const label = m.text || m.name || ctx.resourceName?.(m.resourceId) || "link";
    const uuid = ctx.mentionUuid?.(m.resourceId, m.documentId);
    let html;
    if (uuid) html = `@UUID[${uuid}]{${label.replace(/[{}\]]/g, "")}}`;
    else {
      const href = ctx.lkUrl?.(m.resourceId, m.documentId) ?? "#";
      // data-lk-default marks a label that is just the target's name (no custom text in LK)
      html = `<a class="fk-lk-mention" href="${escapeHtml(href)}"${attr("data-lk-resource", m.resourceId)}${attr("data-lk-document", m.documentId)}${m.text ? "" : attr("data-lk-default", label)}>${escapeHtml(label)}</a>`;
    }
    const st = styleOf(r);
    return st ? `<span style="${st}">${html}</span>` : html;
  }
  // the zero-width space keeps the span alive through Foundry's editor, which drops empty <i>s
  if (r.icon) return `<span class="fk-lk-icon"${attr("data-lk-icon", r.icon.name)}><i class="${escapeHtml(r.icon.name)}"></i>\u200b</span>`;
  let h = escapeHtml(r.text ?? "");
  if (r.code) return wrapLink(`<code>${h}</code>`, r.link);
  if (r.sub) h = `<sub>${h}</sub>`;
  if (r.sup) h = `<sup>${h}</sup>`;
  if (r.strike) h = `<s>${h}</s>`;
  if (r.underline) h = `<u>${h}</u>`;
  if (r.italic) h = `<em>${h}</em>`;
  if (r.bold) h = `<strong>${h}</strong>`;
  const st = styleOf(r);
  if (st) h = `<span style="${st}">${h}</span>`;
  return wrapLink(h, r.link);
}
const wrapLink = (h, link) => link ? `<a href="${escapeHtml(link)}">${h}</a>` : h;

function idAttr(b) { return attr("data-lk-id", b.id); }

function blockToHtml(b, ctx) {
  const kids = () => blocksToHtml(b.children, ctx);
  switch (b.kind) {
    case "paragraph": {
      const st = b.align && b.align !== "left" ? ` style="text-align: ${b.align}"` : "";
      return `<p${idAttr(b)}${st}>${runsToHtml(b.content, ctx)}</p>`;
    }
    case "heading": {
      const l = Math.min(Math.max(b.level ?? 1, 1), 6);
      const st = b.align && b.align !== "left" ? ` style="text-align: ${b.align}"` : "";
      return `<h${l}${idAttr(b)}${st}>${runsToHtml(b.content, ctx)}</h${l}>`;
    }
    case "quote": return `<blockquote${idAttr(b)}>${kids()}</blockquote>`;
    case "callout":
      return `<blockquote class="fk-callout fk-callout-${escapeHtml(b.tone ?? "info")}"${idAttr(b)}${attr("data-lk-tone", b.tone ?? "info")}>${kids()}</blockquote>`;
    case "code":
      return `<pre${idAttr(b)}><code${b.language ? ` class="language-${escapeHtml(b.language)}"` : ""}>${escapeHtml(b.text ?? "")}</code></pre>`;
    case "rule": return `<hr${idAttr(b)}>`;
    case "bulletList": return `<ul${idAttr(b)}>${kids()}</ul>`;
    case "orderedList": return `<ol${idAttr(b)}${b.start && b.start !== 1 ? ` start="${b.start}"` : ""}>${kids()}</ol>`;
    case "listItem": return `<li${idAttr(b)}>${kids()}</li>`;
    case "taskList": return `<ul class="fk-tasks"${idAttr(b)}>${kids()}</ul>`;
    case "taskItem":
      return `<li${idAttr(b)}><p>${b.checked ? TASK_DONE : TASK_OPEN}${runsToHtml(b.content, ctx)}</p></li>`;
    case "table": return `<table${idAttr(b)}><tbody>${kids()}</tbody></table>`;
    case "tableRow": return `<tr${idAttr(b)}>${kids()}</tr>`;
    case "tableCell": {
      const tag = b.header ? "th" : "td";
      return `<${tag}${idAttr(b)}${b.colspan > 1 ? ` colspan="${b.colspan}"` : ""}${b.rowspan > 1 ? ` rowspan="${b.rowspan}"` : ""}>${kids()}</${tag}>`;
    }
    case "expand":
      return `<details${idAttr(b)}><summary>${escapeHtml(b.title ?? "")}</summary>${kids()}</details>`;
    case "secret":
      return `<section class="secret" id="secret-${escapeHtml(b.id ?? randomId())}"${idAttr(b)}>${kids()}</section>`;
    case "image":
      if (ctx.captions && b.title) {
        return `<figure${idAttr(b)}><img src="${escapeHtml(b.url)}"${attr("alt", b.alt)}><figcaption>${escapeHtml(b.title)}</figcaption></figure>`;
      }
      return `<p${idAttr(b)}><img src="${escapeHtml(b.url)}"${attr("alt", b.alt)}${attr("title", b.title)}></p>`;
    default:
      return preservedHtml(b, ctx);
  }
}

function randomId() { return Math.random().toString(36).slice(2, 12); }

/** A read-only rendering of a block HTML can't edit faithfully. */
function preservedHtml(b, ctx) {
  const inner = preservedInner(b, ctx);
  return `<div class="fk-lk-preserved"${idAttr(b)}${attr("data-lk-kind", b.kind)}>${inner}</div>`;
}

function preservedInner(b, ctx) {
  const label = k => `<p class="fk-lk-preserved-label">LegendKeeper ${escapeHtml(k)} (edit in LegendKeeper)</p>`;
  switch (b.kind) {
    case "keyValue":
      return label("key/value") + `<table><tbody>${(b.rows ?? []).map(r =>
        `<tr><th>${escapeHtml(r.key ?? "")}</th><td>${runsToHtml(r.content, ctx)}</td></tr>`).join("")}</tbody></table>`;
    case "infobox":
      return label("infobox") + `<table><tbody>${(b.rows ?? []).map(r => propertyRowHtml(r, ctx)).join("")}</tbody></table>`;
    case "meter":
      return label("meter") + `<ul>${(b.items ?? []).map(i =>
        `<li>${escapeHtml(i.name ?? "")}: ${i.current ?? 0} / ${i.max ?? 0}</li>`).join("")}</ul>`;
    case "resourceCollection":
    case "resourceLink":
      return label(b.title || (b.kind === "resourceLink" ? "links" : "collection")) + `<ul>${(b.items ?? []).map(i =>
        `<li>${runToHtml({ mention: { resourceId: i.resourceId, documentId: i.documentId } }, ctx)}</li>`).join("")}</ul>`;
    case "map":
      return label("map") + (b.resourceId ? `<p>${runToHtml({ mention: { resourceId: b.resourceId, documentId: b.documentId, text: b.title || undefined } }, ctx)}</p>` : "");
    case "embed":
      return label("embed") + (b.url ? `<p><a href="${escapeHtml(b.url)}">${escapeHtml(b.title || b.url)}</a></p>` : "");
    case "layout":
      return label("columns") + (b.children ?? []).map(c => `<div class="fk-lk-column">${blocksToHtml(c.children, ctx)}</div>`).join("");
    case "textField":
      return label(b.title || "text") + blocksToHtml(b.children, ctx);
    default:
      return label(b.kind);
  }
}

function propertyRowHtml(r, ctx) {
  const title = escapeHtml(r.title ?? r.name ?? r.kind ?? "");
  let val = "";
  if (Array.isArray(r.rows)) val = r.rows.map(x => `${escapeHtml(x.key ?? "")} ${runsToHtml(x.content, ctx)}`).join("<br>");
  else if (Array.isArray(r.content)) val = runsToHtml(r.content, ctx);
  else if (Array.isArray(r.children)) val = blocksToHtml(r.children, ctx);
  else if (Array.isArray(r.items)) val = r.items.map(i => i.resourceId ? runToHtml({ mention: { resourceId: i.resourceId } }, ctx) : `${escapeHtml(i.name ?? "")} ${i.current ?? ""}/${i.max ?? ""}`).join(", ");
  else if (r.url) val = `<img src="${escapeHtml(r.url)}">`;
  return `<tr><th>${title}</th><td>${val}</td></tr>`;
}

// ------------------------------------------------------------------ HTML -> LK

/**
 * @param {string} html Foundry journal page HTML
 * @param {object} ctx
 * @param {Map<string,object>|object} [ctx.cache] previous LK blocks indexed by id (see indexBlocks)
 * @param {(uuid:string, relative?:object)=>{resourceId:string, documentId?:string}|null} [ctx.resolveUuid]
 * @param {object} [ctx.relative] the page being converted, for relative links such as @UUID[.pageId]
 * @param {typeof DOMParser} [ctx.DOMParser]
 * @returns {Array} LK blocks
 */
export function htmlToBlocks(html, ctx = {}) {
  const Parser = ctx.DOMParser ?? globalThis.DOMParser;
  const doc = new Parser().parseFromString(`<!DOCTYPE html><html><body>${html ?? ""}</body></html>`, "text/html");
  const cache = ctx.cache instanceof Map ? ctx.cache : new Map(Object.entries(ctx.cache ?? {}));
  const c = { ...ctx, cache, used: new Set(), lateSecrets: [] };
  const blocks = parseBlockChildren(doc.body, c);
  return [...blocks, ...c.lateSecrets];
}

/** Index every block in a tree by id. */
export function indexBlocks(blocks, map = new Map()) {
  for (const b of blocks ?? []) {
    if (b.id) map.set(b.id, b);
    if (Array.isArray(b.children)) indexBlocks(b.children, map);
  }
  return map;
}

const BLOCK_TAGS = new Set(["P", "H1", "H2", "H3", "H4", "H5", "H6", "BLOCKQUOTE", "PRE", "HR", "UL", "OL", "TABLE",
  "DETAILS", "SECTION", "DIV", "FIGURE", "ASIDE", "ARTICLE", "HEADER", "FOOTER", "NAV", "IMG", "DL", "TBODY", "THEAD"]);

function isBlockEl(n) { return n.nodeType === 1 && BLOCK_TAGS.has(n.tagName); }

/** Parse the children of a container into blocks; stray inline content becomes paragraphs. */
function parseBlockChildren(el, c) {
  const out = [];
  let inline = [];
  const flush = () => {
    if (!inline.length) return;
    const runs = normaliseRuns(inline.flatMap(n => inlineRuns(n, {}, c)));
    inline = [];
    if (runs.length) out.push({ kind: "paragraph", content: runs });
  };
  for (const n of Array.from(el.childNodes)) {
    if (n.nodeType === 3 || (n.nodeType === 1 && !isBlockEl(n))) { inline.push(n); continue; }
    if (n.nodeType !== 1) continue;
    flush();
    out.push(...parseBlockEl(n, c));
  }
  flush();
  return out;
}

/**
 * Properties the HTML form expresses itself: when the HTML no longer carries one (e.g. alignment
 * reset to left, a cell un-merged), it was removed on purpose and must not come back from the cache.
 */
const HTML_KEYS = new Set(["align", "level", "start", "header", "colspan", "rowspan", "language", "alt", "title", "url", "tone", "checked", "text"]);

function withId(el, b, c) {
  const id = el.getAttribute?.("data-lk-id");
  if (id && !c.used.has(id)) {
    c.used.add(id);
    b.id = id;
    const old = c.cache.get(id);
    if (old && old.kind === b.kind) {
      // keep properties HTML can't express (background, layout, width, tone colour, ...)
      for (const [k, v] of Object.entries(old)) {
        if (k === "content" || k === "children" || k === "version" || k in b || HTML_KEYS.has(k)) continue;
        b[k] = v;
      }
    }
  }
  return b;
}

function alignOf(el) {
  const m = /text-align:\s*(center|right|left)/i.exec(el.getAttribute("style") ?? "");
  return m && m[1].toLowerCase() !== "left" ? m[1].toLowerCase() : undefined;
}

function parseBlockEl(el, c) {
  const tag = el.tagName;
  switch (tag) {
    case "P": {
      // a paragraph holding only an image is an image block
      const imgs = el.querySelectorAll("img");
      const text = (el.textContent ?? "").trim();
      if (imgs.length && !text) {
        return Array.from(imgs).map((img, i) => withId(i === 0 ? el : img, imageBlock(img), c)).filter(Boolean);
      }
      const runs = normaliseRuns(inlineRuns(el, {}, c, true));
      const b = { kind: "paragraph", content: runs };
      const a = alignOf(el); if (a) b.align = a;
      const extra = Array.from(imgs).map(imageBlock).filter(Boolean);
      return [withId(el, b, c), ...extra];
    }
    case "H1": case "H2": case "H3": case "H4": case "H5": case "H6": {
      const b = { kind: "heading", level: Number(tag[1]), content: normaliseRuns(inlineRuns(el, {}, c, true)) };
      const a = alignOf(el); if (a) b.align = a;
      return [withId(el, b, c)];
    }
    case "BLOCKQUOTE": {
      const tone = el.getAttribute("data-lk-tone") ?? (/\bfk-callout-(\w+)/.exec(el.className ?? "")?.[1]);
      const children = parseBlockChildren(el, c);
      if (tone) return [withId(el, { kind: "callout", tone, children: ensureChildren(children) }, c)];
      return [withId(el, { kind: "quote", children: ensureChildren(children) }, c)];
    }
    case "PRE": {
      const code = el.querySelector("code");
      const lang = /language-([\w+-]+)/.exec(code?.className ?? "")?.[1];
      const b = { kind: "code", text: (code ?? el).textContent ?? "" };
      if (lang) b.language = lang;
      return [withId(el, b, c)];
    }
    case "HR": return [withId(el, { kind: "rule" }, c)];
    case "UL": case "OL": return withHoisted(c, () => parseList(el, c));
    case "TABLE": case "TBODY": case "THEAD": return withHoisted(c, () => parseTable(el, c));
    case "DETAILS": {
      const sum = Array.from(el.children).find(x => x.tagName === "SUMMARY");
      const title = (sum?.textContent ?? "").trim();
      if (sum) sum.remove();
      return [withId(el, { kind: "expand", title, children: ensureChildren(parseBlockChildren(el, c)) }, c)];
    }
    case "SECTION": {
      if (el.classList.contains("secret")) {
        const b = { kind: "secret", children: ensureChildren(parseBlockChildren(el, c)) };
        if (!el.getAttribute("data-lk-id")) {
          // Foundry ids secrets as secret-<id>; reuse it when it looks like an LK id we wrote
          const sid = /^secret-(.+)$/.exec(el.id ?? "")?.[1];
          if (sid && c.cache.has(sid)) el.setAttribute("data-lk-id", sid);
        }
        return [withId(el, b, c)];
      }
      return parseBlockChildren(el, c);
    }
    case "DIV": {
      if (el.classList.contains("fk-lk-preserved")) {
        const id = el.getAttribute("data-lk-id");
        const old = id && c.cache.get(id);
        if (old && !c.used.has(id)) { c.used.add(id); return [old]; }
        return []; // a preserved block we no longer know (copied from elsewhere): drop the rendering
      }
      return parseBlockChildren(el, c);
    }
    case "IMG": { const b = imageBlock(el); return b ? [withId(el, b, c)] : []; }
    case "FIGURE": {
      const img = el.querySelector("img");
      const b = img ? imageBlock(img) : null;
      const cap = el.querySelector("figcaption")?.textContent?.trim();
      if (b && cap) b.title = cap;
      return b ? [withId(el, b, c)] : parseBlockChildren(el, c);
    }
    case "DL": {
      const rows = [];
      for (const ch of Array.from(el.children)) {
        const runs = normaliseRuns(inlineRuns(ch, ch.tagName === "DT" ? { bold: true } : {}, c, true));
        if (runs.length) rows.push({ kind: "paragraph", content: runs });
      }
      return rows;
    }
    default:
      return parseBlockChildren(el, c);
  }
}

function ensureChildren(children) {
  return children.length ? children : [{ kind: "paragraph", content: [] }];
}

function imageBlock(img) {
  const url = img.getAttribute("src");
  if (!url) return null;
  const b = { kind: "image", url };
  const alt = img.getAttribute("alt"); if (alt) b.alt = alt;
  const title = img.getAttribute("title"); if (title) b.title = title;
  return b;
}

function parseList(el, c) {
  const items = Array.from(el.children).filter(x => x.tagName === "LI");
  const isTask = el.classList.contains("fk-tasks") ||
    (items.length > 0 && items.every(li => /^\s*[☐☑☒]/.test(li.textContent ?? "")));
  if (isTask && el.tagName === "UL") {
    const children = items.map(li => {
      // LK task items hold one line of runs: later paragraphs join it as new lines; anything else
      // (nested lists, secrets, tables...) is lifted out after the task list rather than dropped
      const blocks = parseBlockChildren(li, c);
      let runs = [];
      blocks.forEach((b, i) => {
        if (b.kind === "paragraph" || b.kind === "heading") {
          if (runs.length) runs.push({ break: true });
          runs.push(...(b.content ?? []));
        } else (c.hoisted ?? c.lateSecrets).push(b);
      });
      runs = normaliseRuns(runs);
      let checked = false;
      if (runs.length && "text" in runs[0]) {
        const m = /^\s*([☐☑☒])\s?/.exec(runs[0].text);
        if (m) { checked = m[1] !== "☐"; runs[0] = { ...runs[0], text: runs[0].text.slice(m[0].length) }; runs = normaliseRuns(runs); }
      }
      return withId(li, { kind: "taskItem", checked, content: runs }, c);
    });
    return withId(el, { kind: "taskList", children }, c);
  }
  const children = items.map(li => {
    const kids = parseBlockChildren(li, c);
    if (!kids.length || kids[0].kind !== "paragraph") kids.unshift({ kind: "paragraph", content: [] });
    // a list item holds a paragraph followed by nested lists only; flatten anything else into paragraphs
    const fixed = [kids[0], ...kids.slice(1).flatMap(k => (k.kind === "bulletList" || k.kind === "orderedList") ? [k] : flattenToParagraphs(k, c))];
    return withId(li, { kind: "listItem", children: fixed }, c);
  });
  const b = { kind: el.tagName === "OL" ? "orderedList" : "bulletList", children };
  if (el.tagName === "OL") { const s = Number(el.getAttribute("start")); if (s && s !== 1) b.start = s; }
  return withId(el, b, c);
}

/**
 * Lists and tables can't hold every block kind in LK. Secrets found where they can't stay are
 * lifted out and placed right after the list/table, never flattened into visible text.
 */
function withHoisted(c, parse) {
  const saved = c.hoisted;
  c.hoisted = [];
  try { const b = parse(); return [b, ...c.hoisted]; }
  finally { c.hoisted = saved; }
}

function flattenToParagraphs(b, c) {
  if (b.kind === "secret") { (c?.hoisted ?? []).push(b); return []; }
  if (b.kind === "paragraph") return [b];
  if (b.kind === "heading") return [{ kind: "paragraph", content: (b.content ?? []).map(r => ("text" in r ? { ...r, bold: true } : r)) }];
  if (Array.isArray(b.children)) return b.children.flatMap(k => flattenToParagraphs(k, c));
  if (Array.isArray(b.content)) return [{ kind: "paragraph", content: b.content }];
  // images, code, rules and other leaf blocks can't sit here: lift them out rather than drop them
  (c?.hoisted ?? c?.lateSecrets ?? []).push(b);
  return [];
}

function parseTable(el, c) {
  const rows = [];
  const collect = node => {
    for (const ch of Array.from(node.children)) {
      if (ch.tagName === "TR") rows.push(ch);
      else if (["TBODY", "THEAD", "TFOOT"].includes(ch.tagName)) collect(ch);
    }
  };
  collect(el);
  const children = rows.map(tr => withId(tr, {
    kind: "tableRow",
    children: Array.from(tr.children).filter(x => x.tagName === "TD" || x.tagName === "TH").map(td => {
      const kids = parseBlockChildren(td, c).flatMap(k => (k.kind === "paragraph" || k.kind === "heading" || k.kind === "bulletList" || k.kind === "orderedList" || k.kind === "image") ? [k] : flattenToParagraphs(k, c));
      const b = { kind: "tableCell", children: kids.length ? kids : [{ kind: "paragraph", content: [] }] };
      if (td.tagName === "TH") b.header = true;
      const cs = Number(td.getAttribute("colspan")); if (cs > 1) b.colspan = cs;
      const rs = Number(td.getAttribute("rowspan")); if (rs > 1) b.rowspan = rs;
      return withId(td, b, c);
    }),
  }, c));
  return withId(el, { kind: "table", children }, c);
}

const ENRICHER = /@UUID\[([^\]]+)\](?:\{([^}]*)\})?|@(JournalEntry|JournalEntryPage)\[([^\]]+)\](?:\{([^}]*)\})?/g;

function textToRuns(text, marks, c) {
  const runs = [];
  let last = 0;
  ENRICHER.lastIndex = 0;
  let m;
  while ((m = ENRICHER.exec(text))) {
    if (m.index > last) runs.push({ ...marks, text: text.slice(last, m.index) });
    const uuid = m[1] ?? `${m[3]}.${m[4]}`;
    const label = m[2] ?? m[5];
    const target = c.resolveUuid?.(uuid, c.relative);
    if (target?.resourceId) {
      const mention = { resourceId: target.resourceId };
      if (target.documentId) mention.documentId = target.documentId;
      if (label) mention.text = label;
      const run = { mention };
      if (marks.color) run.color = marks.color;
      if (marks.highlight) run.highlight = marks.highlight;
      runs.push(run);
    } else {
      // keep links we can't express in LK (actors, items, unsynced entries) as the enricher text,
      // so a round trip never turns them into plain labels
      runs.push({ ...marks, text: m[0] });
    }
    last = m.index + m[0].length;
  }
  if (last < text.length) runs.push({ ...marks, text: text.slice(last) });
  return runs;
}

/**
 * How many Foundry links in LK blocks are still raw enricher text (their target had no LK page
 * when the page was sent) but would now become LK mentions.
 * @param {Array} blocks LK blocks
 * @param {(uuid:string, relative?:object)=>{resourceId:string}|null} resolveUuid
 * @param {object} [relative] the page the blocks belong to
 */
export function resolvableRawLinks(blocks, resolveUuid, relative) {
  if (!resolveUuid) return 0;
  let n = 0;
  const re = new RegExp(ENRICHER.source, "g");
  const walk = v => {
    if (Array.isArray(v)) { for (const x of v) walk(x); return; }
    if (!v || typeof v !== "object") return;
    if (typeof v.text === "string" && v.text.includes("@")) {
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(v.text))) if (resolveUuid(m[1] ?? `${m[3]}.${m[4]}`, relative)?.resourceId) n++;
    }
    for (const [k, x] of Object.entries(v)) if (k !== "text" && x && typeof x === "object") walk(x);
  };
  walk(blocks);
  return n;
}

/**
 * How many LegendKeeper links in Foundry HTML (pulled while their target wasn't in Foundry) now
 * have a Foundry journal entry or page to point at instead.
 * @param {string} html Foundry page HTML
 * @param {(resourceId:string, documentId?:string)=>string|null} mentionUuid
 */
export function resolvableLkMentions(html, mentionUuid) {
  if (!mentionUuid || !html || !html.includes("data-lk-resource")) return 0;
  let n = 0;
  const unq = s => s?.replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
  for (const [tag] of html.matchAll(/<a\b[^>]*\bdata-lk-resource\s*=\s*"[^"]*"[^>]*>/gi)) {
    const rid = unq(/\bdata-lk-resource\s*=\s*"([^"]*)"/i.exec(tag)?.[1]);
    const did = unq(/\bdata-lk-document\s*=\s*"([^"]*)"/i.exec(tag)?.[1]);
    if (rid && mentionUuid(rid, did || undefined)) n++;
  }
  return n;
}

function cssColorToHex(v) {
  if (!v) return undefined;
  v = v.trim();
  if (/^#[0-9a-f]{6}$/i.test(v)) return v.toUpperCase();
  if (/^#[0-9a-f]{3}$/i.test(v)) return ("#" + v.slice(1).split("").map(x => x + x).join("")).toUpperCase();
  const m = /^rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)/i.exec(v);
  if (m) return "#" + [m[1], m[2], m[3]].map(x => Number(x).toString(16).padStart(2, "0")).join("").toUpperCase();
  return undefined;
}

/** Inline content -> runs. `top` means `el` itself is the container, so its own tag adds no mark. */
function inlineRuns(el, marks, c, top = false) {
  if (el.nodeType === 3) {
    const t = (el.textContent ?? "").replace(/[\s ]+/g, m => m.includes(" ") ? m.replace(/[^ ]/g, " ") : " ");
    return t ? textToRuns(t, marks, c) : [];
  }
  if (el.nodeType !== 1) return [];
  const tag = el.tagName;
  // a secret reached from inline content (e.g. inside a task item) is never turned into text:
  // it is lifted out as a secret block (see withHoisted)
  if (tag === "SECTION" && el.classList?.contains("secret")) {
    const [secret] = parseBlockEl(el, c);
    if (secret) (c.hoisted ?? c.lateSecrets).push(secret);
    return [];
  }
  const m = { ...marks };
  if (!top) {
    switch (tag) {
      case "BR": return [{ break: true }];
      case "IMG": return [];
      case "STRONG": case "B": m.bold = true; break;
      case "EM": case "I":
        if (el.classList.contains("fk-lk-icon") || el.getAttribute("data-lk-icon")) {
          const name = el.getAttribute("data-lk-icon") ?? el.className.replace("fk-lk-icon", "").trim();
          return name ? [{ icon: { name } }] : [];
        }
        m.italic = true; break;
      case "U": case "INS": m.underline = true; break;
      case "S": case "DEL": case "STRIKE": m.strike = true; break;
      case "CODE": m.code = true; break;
      case "SUB": m.sub = true; break;
      case "SUP": m.sup = true; break;
      case "A": {
        const rid = el.getAttribute("data-lk-resource");
        if (rid) {
          const mention = { resourceId: rid };
          const did = el.getAttribute("data-lk-document"); if (did) mention.documentId = did;
          // keep a custom label (or one edited in Foundry); a label that is just the name stays implicit
          const label = (el.textContent ?? "").trim();
          if (label && label !== el.getAttribute("data-lk-default")) mention.text = label;
          const run = { mention };
          if (m.color) run.color = m.color;
          if (m.highlight) run.highlight = m.highlight;
          return [run];
        }
        // Foundry renders enriched content links as <a class="content-link" data-uuid=...>
        const uuid = el.getAttribute("data-uuid");
        if (uuid) {
          const target = c.resolveUuid?.(uuid, c.relative);
          if (target?.resourceId) return [{ mention: { resourceId: target.resourceId, ...(target.documentId ? { documentId: target.documentId } : {}), text: (el.textContent ?? "").trim() || undefined } }];
        }
        const href = el.getAttribute("href");
        if (href && !href.startsWith("#") && !/^javascript:/i.test(href)) m.link = href;
        break;
      }
      case "SPAN":
        if (el.getAttribute("data-lk-icon")) return [{ icon: { name: el.getAttribute("data-lk-icon") } }];
        break;
      case "FONT": case "MARK": break;
      default: break;
    }
    const style = el.getAttribute("style") ?? "";
    const col = cssColorToHex(/(?:^|;)\s*color:\s*([^;]+)/i.exec(style)?.[1] ?? el.getAttribute("color"));
    if (col) m.color = col;
    const bg = cssColorToHex(/background(?:-color)?:\s*([^;]+)/i.exec(style)?.[1]);
    if (bg) m.highlight = bg;
    if (tag === "MARK" && !m.highlight) m.highlight = "#FFF59D";
    if (/font-weight:\s*(bold|[6-9]00)/i.test(style)) m.bold = true;
    if (/font-style:\s*italic/i.test(style)) m.italic = true;
    if (/text-decoration[^;]*underline/i.test(style)) m.underline = true;
    if (/text-decoration[^;]*line-through/i.test(style)) m.strike = true;
  }
  const out = [];
  for (const ch of Array.from(el.childNodes)) out.push(...inlineRuns(ch, m, c));
  return out;
}

// ------------------------------------------------------------------ misc

/** Collect every image URL in a block tree (for asset upload/rewrite). */
export function collectImageUrls(blocks, out = new Set()) {
  for (const b of blocks ?? []) {
    if (b.kind === "image" && b.url) out.add(b.url);
    if (Array.isArray(b.children)) collectImageUrls(b.children, out);
  }
  return out;
}

/** Return a copy of the tree with image URLs mapped (drop the image when map returns null). */
export function mapImageUrls(blocks, fn) {
  const out = [];
  for (const b of blocks ?? []) {
    if (b.kind === "image") {
      const url = fn(b.url);
      if (url) out.push({ ...b, url });
      else out.push({ kind: "paragraph", content: [{ text: `[image: ${b.alt || b.url}]`, italic: true }] });
      continue;
    }
    if (Array.isArray(b.children)) out.push({ ...b, children: mapImageUrls(b.children, fn) });
    else out.push(b);
  }
  return out;
}

/** 53-bit string hash (cyrb53): cheap change detection for HTML. */
export function hashString(str, seed = 0) {
  let h1 = 0xdeadbeef ^ seed, h2 = 0x41c6ce57 ^ seed;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}
