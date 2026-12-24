import { test } from "node:test";
import assert from "node:assert/strict";
import { DOMParser } from "linkedom";
import { buildMatcher, autoLinkHtml, autoLinkBlocks, splitText } from "../scripts/autolink.js";
import { htmlToBlocks } from "../scripts/convert.js";

const targets = [
  { key: "r-gate", uuid: "JournalEntry.gate", names: ["Iron Gate"] },
  { key: "r-keep", uuid: "JournalEntry.keep", names: ["Iron Gate Keep", "the Keep"] },
  { key: "r-varn", uuid: "JournalEntry.varn", names: ["Lord Varn", "Varn", "The Red Hand"] },
  { key: "r-lk", resourceId: "r-lk", lkUrl: "https://www.legendkeeper.com/a/p/r-lk", names: ["Saltmarsh"] },
  { key: "r-al", uuid: "JournalEntry.al", names: ["Al"] },          // too short
  { key: "r-dup1", uuid: "JournalEntry.d1", names: ["Twin"] },
  { key: "r-dup2", uuid: "JournalEntry.d2", names: ["Twin"] },      // ambiguous
];
const keyForUuid = u => targets.find(t => t.uuid === u)?.key ?? null;
const opts = { DOMParser, keyForUuid };

test("matcher: longest name wins, short and ambiguous names are dropped", () => {
  const m = buildMatcher(targets);
  assert.deepEqual(m.ambiguous, ["Twin"]);
  const st = { firstOnly: true, linked: new Set(), links: [] };
  const parts = splitText("At Iron Gate Keep, Al met Twin and Varn.", m, st);
  assert.deepEqual(parts.filter(p => p.target).map(p => [p.text, p.target.key]), [["Iron Gate Keep", "r-keep"], ["Varn", "r-varn"]]);
});

test("matcher: word boundaries and case", () => {
  const m = buildMatcher(targets);
  const st = () => ({ firstOnly: false, linked: new Set(), links: [] });
  assert.equal(splitText("Varnish and Varns", m, st()).filter(p => p.target).length, 0);
  assert.equal(splitText("Varn's sword", m, st()).filter(p => p.target).length, 1);
  assert.equal(splitText("the iron gate", m, st()).filter(p => p.target).length, 0);
  const mi = buildMatcher(targets, { matchCase: false });
  assert.deepEqual(splitText("the iron gate", mi, st()).filter(p => p.target).map(p => p.target.key), ["r-gate"]);
  // non-breaking space inside a name
  assert.equal(splitText("Lord Varn", m, st()).filter(p => p.target)[0].target.key, "r-varn");
});

test("html: links first mention, keeps existing links, skips headings and code", () => {
  const html = `<h2>Varn</h2><p>Lord Varn rode to the Iron Gate. Varn waited. @UUID[JournalEntry.keep]{the Keep} stood.</p>` +
    `<p><code>Iron Gate Keep</code> and <a href="x">Saltmarsh</a>, then the Keep and Saltmarsh.</p>`;
  const res = autoLinkHtml(html, buildMatcher(targets), opts);
  assert.ok(res.changed);
  assert.match(res.html, /<h2>Varn<\/h2>/);
  assert.match(res.html, /@UUID\[JournalEntry\.varn\]\{Lord Varn\} rode to the @UUID\[JournalEntry\.gate\]\{Iron Gate\}\. Varn waited\./);
  // the Keep was already linked: not linked again
  assert.equal((res.html.match(/JournalEntry\.keep/g) ?? []).length, 1);
  assert.match(res.html, /<code>Iron Gate Keep<\/code>/);
  // Saltmarsh inside an existing <a> is skipped; the later one becomes an LK mention link
  assert.match(res.html, /the Keep and <a [^>]*data-lk-resource="r-lk"[^>]*>Saltmarsh<\/a>\./);
  assert.match(res.html, /<a [^>]*class="fk-lk-mention"[^>]*>Saltmarsh/);
  assert.deepEqual(res.links.map(l => l.key), ["r-varn", "r-gate", "r-lk"]);
});

test("html: every mention, self link, no change", () => {
  const m = buildMatcher(targets);
  const res = autoLinkHtml("<p>Varn and Varn, at the Iron Gate.</p>", m, { ...opts, firstOnly: false, selfKey: "r-gate" });
  assert.equal(res.links.length, 2);
  assert.match(res.html, /Iron Gate\.<\/p>/);
  const none = autoLinkHtml("<p>Nothing here.</p>", m, opts);
  assert.equal(none.changed, false);
  assert.equal(none.html, "<p>Nothing here.</p>");
  // a caption is plain text in LK, so a link in it would show as link code there
  assert.equal(autoLinkHtml(`<figure><img src="a.png"><figcaption>Lord Varn</figcaption></figure>`, m, opts).changed, false);
});

test("html: data-uuid links count as already linked", () => {
  const res = autoLinkHtml(`<p><a class="content-link" data-uuid="JournalEntry.varn">him</a>, Varn.</p>`, buildMatcher(targets), opts);
  assert.equal(res.changed, false);
});

test("html: shorthand @JournalEntry links count as already linked", () => {
  const res = autoLinkHtml("<p>@JournalEntry[gate]{the gate}, then Iron Gate.</p>", buildMatcher(targets), { ...opts, keyForUuid: u => u === "JournalEntry.gate" ? "r-gate" : null });
  assert.equal(res.changed, false);
});

test("html: linked output converts to LK mentions", () => {
  const res = autoLinkHtml("<p>Ask Varn about Saltmarsh.</p>", buildMatcher(targets), opts);
  const blocks = htmlToBlocks(res.html, {
    DOMParser,
    resolveUuid: u => ({ "JournalEntry.varn": { resourceId: "r-varn" } })[u] ?? null,
  });
  const runs = blocks[0].content;
  assert.deepEqual(runs.filter(r => r.mention).map(r => r.mention), [
    { resourceId: "r-varn", text: "Varn" }, { resourceId: "r-lk", text: "Saltmarsh" },
  ]);
});

test("blocks: mention runs, marks, skipped kinds, existing mentions", () => {
  const lkTargets = targets.map(t => ({ key: t.key, names: t.names }));
  const blocks = [
    { id: "h", kind: "heading", level: 1, content: [{ text: "Lord Varn" }] },
    { id: "p", kind: "paragraph", content: [
      { text: "Lord Varn", bold: true, color: "#FF0000" }, { text: " guards the Iron Gate and " },
      { mention: { resourceId: "r-keep" } }, { text: " near the Keep; " }, { text: "Saltmarsh", link: "https://x" },
    ] },
    { id: "l", kind: "bulletList", children: [{ id: "li", kind: "listItem", children: [
      { id: "lp", kind: "paragraph", content: [{ text: "Saltmarsh and Varn again" }] },
    ] }] },
    { id: "kv", kind: "keyValue", rows: [{ key: "x", content: [{ text: "Iron Gate" }] }] },
  ];
  const res = autoLinkBlocks(blocks, buildMatcher(lkTargets), { selfKey: "r-gate" });
  assert.ok(res.changed);
  assert.equal(res.blocks[0], blocks[0]);
  assert.equal(res.blocks[3], blocks[3]);
  assert.deepEqual(res.blocks[1].content, [
    { mention: { resourceId: "r-varn" }, color: "#FF0000" },
    { text: " guards the Iron Gate and " },
    { mention: { resourceId: "r-keep" } }, { text: " near the Keep; " }, { text: "Saltmarsh", link: "https://x" },
  ]);
  assert.deepEqual(res.blocks[2].children[0].children[0].content, [
    { mention: { resourceId: "r-lk" } }, { text: " and Varn again" },
  ]);
  // input untouched
  assert.equal(blocks[1].content[0].text, "Lord Varn");
});

test("blocks: alias keeps its own words", () => {
  const res = autoLinkBlocks([{ kind: "paragraph", content: [{ text: "Beware The Red Hand." }] }],
    buildMatcher(targets.map(t => ({ key: t.key, names: t.names }))));
  assert.deepEqual(res.blocks[0].content, [{ text: "Beware " }, { mention: { resourceId: "r-varn", text: "The Red Hand" } }, { text: "." }]);
});
