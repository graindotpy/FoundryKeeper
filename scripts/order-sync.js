/**
 * Sort order of pages within folders.
 *
 * LK orders siblings by `rank` (a fractional index compared as a plain string); Foundry orders the
 * entries of a folder, and separately its subfolders, by an integer `sort`. Foundry always lists
 * subfolders before entries, so the two kinds are ordered separately: entries follow the LK order
 * of the entries, folders the LK order of the folders.
 *
 * Change detection: each linked entry/folder records the LK rank (`lkRank`) and Foundry sort
 * (`fSort`) seen at the last sync. A rank that moved means LK was reordered; a sort that moved
 * means Foundry was. If only one side moved it wins; if both did, the conflict policy decides
 * (see orderDirection for new pages and folders without history). A container's content entry (the entry that holds an LK page's own text
 * inside the folder made for its child pages) always sorts first.
 *
 * First push: entries and folders the sync created in LK from Foundry carry `fCreated`, so a folder
 * pushed to LK for the first time keeps Foundry's order (LK's creation order says nothing). An
 * alphabetical Foundry folder shows names, not sorts, so that first pass uses the names.
 */
import { MODULE_ID, syncOpt, S, get, flag } from "./settings.js";
import { dropFlags } from "./compat.js";

/** LK pre-order position of every in-scope resource (siblings by rank, then id). */
export function lkPositions(scope) {
  // plain string comparison, as LK does (localeCompare would fold case)
  const cmp = (a, b) => {
    const ra = String(a.rank ?? ""), rb = String(b.rank ?? "");
    if (ra !== rb) return ra < rb ? -1 : 1;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  };
  const roots = [...scope.inScope.values()].filter(r => !r.parentId || !scope.inScope.has(r.parentId)).sort(cmp);
  const pos = new Map();
  const stack = roots.reverse();
  while (stack.length) {
    const r = stack.pop();
    pos.set(r.id, pos.size);
    const kids = [...(scope.children.get(r.id) ?? [])].sort(cmp).reverse();
    stack.push(...kids);
  }
  return pos;
}

/** Indices (into `values`) of one longest strictly increasing subsequence. */
export function lisIndices(values) {
  const tails = [], prev = new Array(values.length).fill(-1);
  for (let i = 0; i < values.length; i++) {
    let lo = 0, hi = tails.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (values[tails[m]] < values[i]) lo = m + 1; else hi = m; }
    if (lo > 0) prev[i] = tails[lo - 1];
    tails[lo] = i;
  }
  const out = new Set();
  for (let i = tails.length ? tails[tails.length - 1] : -1; i >= 0; i = prev[i]) out.add(i);
  return out;
}

/**
 * The fewest LK moves that make the LK order of `ids` match their order in the array.
 * @param {string[]} ids  in the wanted (Foundry) order
 * @param {Map<string, number>} pos  current LK positions
 * @returns {{id: string, after?: string, before?: string}[]}  apply in order
 */
export function planMoves(ids, pos) {
  const keep = lisIndices(ids.map(id => pos.get(id)));
  const firstKept = ids.find((_, i) => keep.has(i));
  const moves = [];
  ids.forEach((id, i) => {
    if (keep.has(i)) return;
    moves.push(i === 0 ? { id, before: firstKept } : { id, after: ids[i - 1] });
  });
  return moves;
}

/**
 * Which side's order wins for one folder's siblings: "push" (Foundry -> LK) or "pull" (LK -> Foundry).
 * Each sibling carries its current Foundry `sort` and LK `rank`, and what was recorded at the last
 * order sync (`fSort`, `lkRank`; undefined if never). A page imported from LK records its `lkRank`
 * but no `fSort` yet, so its LK position counts as the newer one; an entry created in Foundry has
 * neither, so its Foundry position does. A folder with no history at all takes Foundry's order if
 * any of it was created in LK by the sync (`fromFoundry`: a first push); otherwise (linked by an
 * older version) LK's order, unless its Foundry entries were ordered by hand (distinct sorts), when
 * the conflict policy decides. When the only changes are new pages on both sides, "merge" keeps
 * both (see mergedOrder).
 * @param {{sort: number, fSort?: number, rank: string, lkRank?: string, fromFoundry?: boolean}[]} sibs
 * @param {{mode?: "sync"|"pull"|"push", policy?: "lk"|"foundry"}} [opts]
 */
export function orderDirection(sibs, { mode = "sync", policy = "lk" } = {}) {
  if (mode !== "sync") return mode;
  const hasF = s => s.fSort !== undefined, hasL = s => s.lkRank !== undefined;
  const byPolicy = policy === "foundry" ? "push" : "pull";
  if (!sibs.some(s => hasF(s) || hasL(s) || s.fromFoundry)) return new Set(sibs.map(s => s.sort ?? 0)).size > 1 ? byPolicy : "pull";
  // a page new to one side (no record from that side yet) counts as a move on the side it came from
  const fShift = sibs.some(s => hasF(s) && s.sort !== s.fSort);
  const lkShift = sibs.some(s => hasF(s) && hasL(s) && s.rank !== s.lkRank);
  const fMoved = fShift || sibs.some(s => !hasF(s) && !hasL(s));
  const lkMoved = lkShift || sibs.some(s => !hasF(s) && hasL(s));
  if (fMoved !== lkMoved) return fMoved ? "push" : "pull";
  // only new pages on both sides (say a first sync of a folder with content in both): keep each
  // side's pages in that side's order
  if (fMoved && !fShift && !lkShift) return "merge";
  return byPolicy;
}

/**
 * One order for a folder whose pages are new on both sides: Foundry's order of everything Foundry
 * placed, with each page that is new from LK slotted in after the page LK has before it (and
 * after the LK page before it, so they stay in LK's order).
 * @param {T[]} fOrder  in Foundry's order
 * @param {T[]} lkOrder  the same items in LK's order
 * @param {(d: T) => boolean} lkNew  pages only LK has placed
 * @template T
 */
export function mergedOrder(fOrder, lkOrder, lkNew) {
  const merged = fOrder.filter(d => !lkNew(d));
  // never before the previous LK page, so LK's new pages keep their own order even where Foundry
  // and LK disagree about the pages between them
  let prev = null, last = -1;
  for (const d of lkOrder) {
    if (lkNew(d)) {
      last = Math.max(prev ? merged.indexOf(prev) + 1 : 0, last + 1);
      merged.splice(last, 0, d);
    }
    prev = d;
  }
  return merged;
}

/** Foundry's manual order within a folder: `sort`, then name. */
export const foundryOrder = (a, b) => (a.sort ?? 0) - (b.sort ?? 0) || a.name.localeCompare(b.name);
const byName = (a, b) => a.name.localeCompare(b.name);

/** How Foundry sorts the contents of a folder (or of the journal root): "a" (by name) or "m" (manual). */
export function sortingModeOf(folder) {
  if (folder) return folder.sorting ?? "a";
  try {
    return game.journal?.sortingMode ?? game.settings.get("core", "collectionSortingModes")?.JournalEntry ?? "a";
  } catch { return "a"; }
}

/**
 * The order Foundry shows a set of folders or entries in, grouped by their parent folder (shallow
 * folders first): the order to create them in LK, so LK's order starts out close to Foundry's.
 */
export function displaySorted(docs) {
  const key = d => {
    const parent = d.folder ?? null;
    return { depth: d.documentName === "Folder" ? d.depth ?? 0 : 0, parent: parent?.id ?? "", alpha: sortingModeOf(parent) === "a" };
  };
  return [...docs].map(d => [d, key(d)]).sort(([a, ka], [b, kb]) =>
    ka.depth - kb.depth || (ka.parent < kb.parent ? -1 : ka.parent > kb.parent ? 1 : 0) ||
    (ka.alpha ? byName(a, b) : foundryOrder(a, b))).map(([d]) => d);
}

export class OrderSync {
  constructor(journals) { this.J = journals; }
  get E() { return this.J.E; }

  /**
   * Bring the order of every synced folder's entries and subfolders in step with LK.
   * @param {object} scope  from JournalSync.computeScope
   * @param {"sync"|"pull"|"push"} mode  pull/push force a direction (the one-off copies)
   */
  async reconcile(scope, { mode = "sync" } = {}) {
    if (!get(S.syncOrder)) return;
    const pos = lkPositions(scope);
    const groups = new Map();
    const add = (doc, kind) => {
      const rid = flag(doc, "resourceId");
      if (!rid || !scope.inScope.has(rid) || !this.J.inFoundryScope(doc)) return;
      const key = `${kind}:${doc.folder?.id ?? ""}`;
      if (!groups.has(key)) groups.set(key, { kind, folder: doc.folder ?? null, docs: [] });
      groups.get(key).docs.push(doc);
    };
    for (const f of game.folders) if (f.type === "JournalEntry") add(f, "Folder");
    for (const e of game.journal) add(e, "JournalEntry");
    for (const g of groups.values()) {
      try { await this.reconcileGroup(g, scope, pos, mode); }
      catch (err) { this.E.warn(`could not sync the order of pages in "${g.folder?.name ?? "the journal root"}"`, err); }
    }
  }

  async reconcileGroup({ kind, folder, docs }, scope, pos, mode) {
    const rid = d => flag(d, "resourceId");
    const folderRid = folder ? flag(folder, "resourceId") : null;
    // the folder's own content entry sorts first and is not one of the LK siblings
    const isTwin = d => kind === "JournalEntry" && folderRid && rid(d) === folderRid;
    const twin = docs.find(isTwin) ?? null;
    const sibs = docs.filter(d => !isTwin(d));
    const rankOf = d => scope.inScope.get(rid(d))?.rank ?? "";

    // never synced: a first push takes the order Foundry shows (by name in an alphabetical folder)
    const fresh = sibs.every(d => flag(d, "fSort") === undefined);
    const shownByName = fresh && sortingModeOf(folder) === "a";
    const bySort = [...docs].sort(foundryOrder);
    const fOrder = shownByName ? [...docs].sort(byName) : bySort;
    const lkOrder = [...sibs].sort((a, b) => pos.get(rid(a)) - pos.get(rid(b)));
    if (twin) lkOrder.unshift(twin);
    const same = fOrder.every((d, i) => d === lkOrder[i]);

    let sorts = null; // new Foundry sorts, by doc id
    if (!same) {
      let dir = orderDirection(sibs.map(d => ({ sort: d.sort, fSort: flag(d, "fSort"), rank: rankOf(d), lkRank: flag(d, "lkRank"), fromFoundry: !!flag(d, "fCreated") })),
        { mode, policy: get(S.conflictPolicy) });
      // a push needs every sibling under one LK parent (pages deeper than Foundry's folder limit
      // share the deepest folder) and is never done by the pull-only copy
      const parents = new Set(sibs.map(d => scope.inScope.get(rid(d))?.parentId ?? null));
      if ((dir === "push" || dir === "merge") && (parents.size > 1 || this.E.pullOnly)) dir = mode === "push" ? null : "pull";

      let wantedDocs = fOrder.filter(d => !isTwin(d));
      if (dir === "merge") {
        const lkNew = d => flag(d, "fSort") === undefined && flag(d, "lkRank") !== undefined;
        wantedDocs = mergedOrder(wantedDocs, lkOrder.filter(d => !isTwin(d)), lkNew);
        dir = "push";
        sorts = this.spread(twin ? [twin, ...wantedDocs] : wantedDocs);
      }
      if (dir === "push") {
        const wanted = wantedDocs.map(rid);
        const moves = planMoves(wanted, pos);
        for (const m of moves) {
          const { id, ...anchor } = m;
          const res = await this.J.client.reorderResource(id, anchor);
          const r = scope.inScope.get(id);
          if (r && res?.rank) r.rank = res.rank;
          if (this.J.resources.get(id) && res?.rank) this.J.resources.get(id).rank = res.rank;
        }
        if (moves.length) this.E.log(`reordered ${moves.length} page(s) in LegendKeeper to match "${folder?.name ?? "the journal root"}"`);
        // the twin still goes first if it was dragged down
        if (!sorts && twin && fOrder[0] !== twin) sorts = this.spread([twin, ...fOrder.filter(d => d !== twin)]);
      } else if (dir === "pull") {
        sorts = this.spread(lkOrder);
        this.E.log(`reordered "${folder?.name ?? "the journal root"}" to match LegendKeeper`);
      }
    }
    // an alphabetical folder ignores sorts: store the order it shows, so later passes (which compare
    // sorts) see the two sides as the same
    if (!sorts && shownByName) {
      const shown = twin ? [twin, ...fOrder.filter(d => d !== twin)] : fOrder;
      if (shown.some((d, i) => d !== bySort[i])) sorts = this.spread(shown);
    }

    // record what both sides look like now
    const updates = [];
    for (const d of docs) {
      const u = { _id: d.id };
      const sort = sorts?.get(d.id) ?? d.sort;
      if (sort !== d.sort) u.sort = sort;
      if (!isTwin(d)) {
        if (flag(d, "fSort") !== sort) u[`flags.${MODULE_ID}.fSort`] = sort;
        if (flag(d, "lkRank") !== rankOf(d)) u[`flags.${MODULE_ID}.lkRank`] = rankOf(d);
      }
      // the first push is over once both sides are recorded
      if (flag(d, "fCreated") !== undefined) Object.assign(u, dropFlags("fCreated"));
      if (Object.keys(u).length > 1) updates.push(u);
    }
    if (updates.length) {
      const cls = kind === "Folder" ? Folder : JournalEntry;
      await cls.updateDocuments(updates, syncOpt());
    }
  }

  spread(ordered) {
    const step = CONST.SORT_INTEGER_DENSITY ?? 100000;
    return new Map(ordered.map((d, i) => [d.id, (i + 1) * step]));
  }
}
