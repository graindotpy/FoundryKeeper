/**
 * Auto-linking: find page names and LegendKeeper aliases in text and turn them into links.
 *
 * Pure functions: no Foundry globals. HTML parsing uses a DOMParser passed in `opts.DOMParser`
 * (or the global one), so tests can run under linkedom.
 *
 * - `buildMatcher` turns a list of targets ({ key, names }) into one regex. Longer names win
 *   ("Iron Gate Keep" before "Iron Gate"); a name shared by two different targets is ambiguous and
 *   never linked.
 * - `autoLinkHtml` links names in Foundry journal HTML (as `@UUID[...]{text}` or an LK mention <a>).
 * - `autoLinkBlocks` links names in a LegendKeeper block tree (as `mention` runs).
 *
 * Both skip text that is already a link, code, headings, expandable-section titles, image captions and the
 * read-only renderings of LK blocks. By default each target is linked once per page (its first
 * mention), and a target the page already links to is not linked again.
 */

/** Names shorter than this are never matched (too many false hits: "Al", "Io"...). */
export const MIN_TERM_LENGTH = 3;

const escapeRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * @param {Array<{key:string, names:string[]}>} targets  `names[0]` is the page name, the rest aliases
 * @param {object} [opts]
 * @param {boolean} [opts.matchCase=true]  "iron gate" doesn't match "Iron Gate" unless false
 * @param {number} [opts.minLength]
 * @returns {{regex: RegExp|null, lookup: Map<string,object>, ambiguous: string[], matchCase: boolean}}
 */
export function buildMatcher(targets, { matchCase = true, minLength = MIN_TERM_LENGTH } = {}) {
  const norm = s => matchCase ? s : s.toLocaleLowerCase();
  const lookup = new Map();
  const ambiguous = new Set();
  for (const t of targets ?? []) {
    const seen = new Set();
    for (const raw of t.names ?? []) {
      const term = String(raw ?? "").replace(/\s+/g, " ").trim();
      if (term.length < minLength || !/[\p{L}\p{N}]/u.test(term)) continue;
      const k = norm(term);
      if (seen.has(k)) continue;
      seen.add(k);
      if (ambiguous.has(k)) continue;
      const prev = lookup.get(k);
      if (prev && prev.target.key !== t.key) { lookup.delete(k); ambiguous.add(k); continue; }
      lookup.set(k, { term, target: t });
    }
  }
  const terms = [...lookup.values()].map(v => v.term).sort((a, b) => b.length - a.length);
  // whitespace inside a name matches any run of spaces (including the non-breaking ones editors add)
  const body = terms.map(t => escapeRe(t).replace(/ /g, "[\\s\\u00a0]+")).join("|");
  const regex = terms.length ? new RegExp(`(?<![\\p{L}\\p{N}_])(?:${body})(?![\\p{L}\\p{N}_])`, matchCase ? "gu" : "giu") : null;
  return { regex, lookup, ambiguous: [...ambiguous], matchCase };
}

/** Find the target for a matched piece of text. */
function targetFor(matcher, text) {
  const k = text.replace(/[\s ]+/g, " ");
  return matcher.lookup.get(matcher.matchCase ? k : k.toLocaleLowerCase())?.target ?? null;
}

/**
 * Split plain text into pieces: `{ text }` and `{ text, target }` for each match to link.
 * `state.linked` (Set of target keys) is read and updated when `state.firstOnly`.
 */
export function splitText(text, matcher, state) {
  const out = [];
  if (!matcher.regex || !text) return [{ text }];
  const re = new RegExp(matcher.regex.source, matcher.regex.flags);
  let last = 0, m;
  while ((m = re.exec(text))) {
    const target = targetFor(matcher, m[0]);
    if (!target || target.key === state.selfKey || (state.firstOnly && state.linked.has(target.key))) continue;
    if (m.index > last) out.push({ text: text.slice(last, m.index) });
    out.push({ text: m[0], target });
    state.linked.add(target.key);
    state.links.push({ text: m[0], key: target.key });
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push({ text: text.slice(last) });
  return out;
}

function newState({ firstOnly = true, selfKey = null, linked = [] } = {}) {
  return { firstOnly, selfKey, linked: new Set(linked), links: [] };
}

// ------------------------------------------------------------------ Foundry HTML

// Foundry content links written as text, e.g. @UUID[JournalEntry.abc]{Label}
const ENRICHER = /@UUID\[([^\]]+)\](?:\{[^}]*\})?|@(JournalEntry|JournalEntryPage|Actor|Item|Scene|RollTable|Macro)\[([^\]]+)\](?:\{[^}]*\})?/g;
/** The UUID an enricher match points at (shorthand @JournalEntry[id] is JournalEntry.id). */
const enricherUuid = m => m[1] ?? (m[3].includes(".") ? m[3] : `${m[2]}.${m[3]}`);
const SKIP_TAGS = new Set(["A", "CODE", "PRE", "H1", "H2", "H3", "H4", "H5", "H6", "SUMMARY", "FIGCAPTION", "SCRIPT", "STYLE", "TEXTAREA", "BUTTON"]);

function skipped(node, root) {
  for (let el = node.parentNode; el && el !== root; el = el.parentNode) {
    if (SKIP_TAGS.has(el.tagName)) return true;
    if (el.classList?.contains("fk-lk-preserved") || el.classList?.contains("fk-lk-icon")) return true;
  }
  return false;
}

/**
 * Link names in Foundry journal HTML.
 * @param {string} html
 * @param {object} matcher from buildMatcher; each target has `uuid` (a Foundry document) or
 *   `resourceId` + `lkUrl` (a LegendKeeper page with no Foundry entry)
 * @param {object} [opts]
 * @param {boolean} [opts.firstOnly=true]
 * @param {string}  [opts.selfKey]  the page's own target key (never linked)
 * @param {(uuid:string)=>string|null} [opts.keyForUuid]  target key of an existing @UUID link
 * @param {typeof DOMParser} [opts.DOMParser]
 * @returns {{html:string, links:Array<{text:string,key:string}>, changed:boolean}}
 */
export function autoLinkHtml(html, matcher, opts = {}) {
  const state = newState(opts);
  if (!matcher.regex || !html) return { html, links: [], changed: false };
  const Parser = opts.DOMParser ?? globalThis.DOMParser;
  const doc = new Parser().parseFromString(`<!DOCTYPE html><html><body>${html}</body></html>`, "text/html");
  const body = doc.body;

  // existing links count as "already linked" for first-only linking
  const texts = [];
  const walk = n => {
    for (const ch of Array.from(n.childNodes)) {
      if (ch.nodeType === 3) texts.push(ch);
      else if (ch.nodeType === 1) {
        const rid = ch.getAttribute?.("data-lk-resource");
        if (rid) state.linked.add(rid);
        const uuid = ch.getAttribute?.("data-uuid");
        if (uuid) { const k = opts.keyForUuid?.(uuid); if (k) state.linked.add(k); }
        walk(ch);
      }
    }
  };
  walk(body);
  for (const t of texts) {
    ENRICHER.lastIndex = 0;
    let m;
    while ((m = ENRICHER.exec(t.textContent ?? ""))) {
      const k = opts.keyForUuid?.(enricherUuid(m));
      if (k) state.linked.add(k);
    }
  }

  let changed = false;
  for (const t of texts) {
    if (skipped(t, body)) continue;
    const text = t.textContent ?? "";
    // only match in the gaps between existing @UUID[...] links
    const gaps = [];
    let last = 0, m;
    ENRICHER.lastIndex = 0;
    while ((m = ENRICHER.exec(text))) {
      gaps.push({ text: text.slice(last, m.index) }, { keep: m[0] });
      last = m.index + m[0].length;
    }
    gaps.push({ text: text.slice(last) });
    const pieces = [];
    for (const g of gaps) {
      if (g.keep !== undefined) pieces.push({ text: g.keep });
      else pieces.push(...splitText(g.text, matcher, state));
    }
    if (!pieces.some(p => p.target)) continue;
    changed = true;
    const frag = doc.createDocumentFragment();
    let buf = "";
    const flush = () => { if (buf) { frag.appendChild(doc.createTextNode(buf)); buf = ""; } };
    for (const p of pieces) {
      if (!p.target) { buf += p.text; continue; }
      if (p.target.uuid) { buf += `@UUID[${p.target.uuid}]{${p.text.replace(/[{}[\]]/g, "")}}`; continue; }
      flush();
      const a = doc.createElement("a");
      a.setAttribute("class", "fk-lk-mention");
      if (p.target.lkUrl) a.setAttribute("href", p.target.lkUrl);
      a.setAttribute("data-lk-resource", p.target.resourceId);
      a.textContent = p.text;
      frag.appendChild(a);
    }
    flush();
    t.parentNode.replaceChild(frag, t);
  }
  return { html: changed ? body.innerHTML : html, links: state.links, changed };
}

// ------------------------------------------------------------------ LegendKeeper blocks

const SKIP_KINDS = new Set(["heading", "code", "infobox", "keyValue", "meter", "resourceCollection", "resourceLink",
  "map", "embed", "textField", "unsupported", "image", "rule"]);

/** Every resource a block tree already mentions. */
export function mentionedResources(blocks, out = new Set()) {
  for (const b of blocks ?? []) {
    for (const r of b.content ?? []) if (r.mention?.resourceId) out.add(r.mention.resourceId);
    if (Array.isArray(b.children)) mentionedResources(b.children, out);
  }
  return out;
}

/**
 * Link names in a LegendKeeper block tree. Target keys are LK resource ids.
 * @param {Array} blocks
 * @param {object} matcher from buildMatcher; each target: { key: resourceId, names }
 * @param {object} [opts] firstOnly (default true), selfKey (the page's own resource id)
 * @returns {{blocks:Array, links:Array<{text:string,key:string}>, changed:boolean}}
 */
export function autoLinkBlocks(blocks, matcher, opts = {}) {
  const state = newState({ ...opts, linked: [...(opts.linked ?? []), ...mentionedResources(blocks)] });
  if (!matcher.regex) return { blocks, links: [], changed: false };
  let changed = false;
  const linkRuns = runs => {
    const out = [];
    let any = false;
    for (const r of runs) {
      if (!("text" in r) || r.link || r.code) { out.push(r); continue; }
      const pieces = splitText(r.text, matcher, state);
      if (!pieces.some(p => p.target)) { out.push(r); continue; }
      any = true;
      for (const p of pieces) {
        if (!p.target) { out.push({ ...r, text: p.text }); continue; }
        const mention = { resourceId: p.target.key };
        // LK shows the page name for a mention with no text: keep the words as written otherwise
        if (p.text !== p.target.names?.[0]) mention.text = p.text;
        const run = { mention };
        if (r.color) run.color = r.color;
        if (r.highlight) run.highlight = r.highlight;
        out.push(run);
      }
    }
    return any ? out : runs;
  };
  const walk = list => list.map(b => {
    if (SKIP_KINDS.has(b.kind)) return b;
    let nb = b;
    if (Array.isArray(b.content)) {
      const content = linkRuns(b.content);
      if (content !== b.content) { nb = { ...nb, content }; changed = true; }
    }
    if (Array.isArray(b.children)) {
      const children = walk(b.children);
      if (children.some((c, i) => c !== b.children[i])) nb = { ...nb, children };
    }
    return nb;
  });
  const out = walk(blocks ?? []);
  return { blocks: changed ? out : blocks, links: state.links, changed };
}
