import { test } from "node:test";
import assert from "node:assert/strict";
import { DOMParser } from "linkedom";
import {
  blocksToHtml, htmlToBlocks, indexBlocks, canonicalBlocks, normaliseRuns, mapImageUrls, hashString,
} from "../scripts/convert.js";

const ctx = {
  DOMParser,
  mentionUuid: (rid, did) => rid === "synced01" ? (did ? `JournalEntry.E1.JournalEntryPage.P1` : "JournalEntry.E1") : null,
  lkUrl: rid => `https://www.legendkeeper.com/a/proj/${rid}`,
  resolveUuid: uuid => uuid === "JournalEntry.E1" ? { resourceId: "synced01" } :
    uuid === "JournalEntry.E1.JournalEntryPage.P1" ? { resourceId: "synced01", documentId: "doc00001" } : null,
};

const roundTrip = blocks => {
  const html = blocksToHtml(blocks, ctx);
  return htmlToBlocks(html, { ...ctx, cache: indexBlocks(blocks) });
};

const sample = [
  { id: "h1", kind: "heading", level: 2, content: [{ text: "Title" }] },
  { id: "p1", kind: "paragraph", content: [
    { text: "Plain " }, { text: "bold", bold: true }, { text: " and " }, { text: "both", bold: true, italic: true },
    { text: " link", link: "https://example.com" }, { break: true }, { text: "code", code: true },
    { text: " red", color: "#FF0000" },
  ] },
  { id: "p2", kind: "paragraph", align: "center", background: "#112233", content: [{ text: "centered" }] },
  { id: "q1", kind: "quote", children: [{ id: "qp", kind: "paragraph", content: [{ text: "quoted" }] }] },
  { id: "c1", kind: "callout", tone: "warning", children: [{ id: "cp", kind: "paragraph", content: [{ text: "careful" }] }] },
  { id: "cb", kind: "code", language: "js", text: "let x = 1 < 2;\n  y();" },
  { id: "hr", kind: "rule" },
  { id: "ul", kind: "bulletList", children: [
    { id: "li1", kind: "listItem", children: [{ id: "lp1", kind: "paragraph", content: [{ text: "one" }] },
      { id: "ol", kind: "orderedList", start: 3, children: [
        { id: "li2", kind: "listItem", children: [{ id: "lp2", kind: "paragraph", content: [{ text: "nested" }] }] }] }] },
  ] },
  { id: "tl", kind: "taskList", children: [
    { id: "t1", kind: "taskItem", checked: true, content: [{ text: "done" }] },
    { id: "t2", kind: "taskItem", checked: false, content: [{ text: "todo" }] }] },
  { id: "tb", kind: "table", children: [
    { id: "tr1", kind: "tableRow", children: [
      { id: "th1", kind: "tableCell", header: true, children: [{ id: "thp", kind: "paragraph", content: [{ text: "H" }] }] },
      { id: "td1", kind: "tableCell", colspan: 2, children: [{ id: "tdp", kind: "paragraph", content: [{ text: "D" }] }] }] }] },
  { id: "ex", kind: "expand", title: "More", children: [{ id: "exp", kind: "paragraph", content: [{ text: "hidden" }] }] },
  { id: "sec", kind: "secret", layout: "default", children: [{ id: "sp", kind: "paragraph", content: [{ text: "GM only" }] }] },
  { id: "img", kind: "image", url: "https://assets.legendkeeper.com/x.png", alt: "pic" },
  { id: "mx", kind: "paragraph", content: [{ text: "See " }, { mention: { resourceId: "synced01", text: "Bob" } },
    { text: " and " }, { mention: { resourceId: "other001", name: "Alice" } }] },
  { id: "ib", kind: "infobox", layout: "wrapRight", width: 40, rows: [{ kind: "textField", title: "Age", children: [] }] },
  { id: "mt", kind: "meter", mode: "bar", items: [{ id: "m1", name: "HP", current: 3, max: 10 }] },
];

test("blocks -> html -> blocks round-trips structure and ids", () => {
  const back = roundTrip(sample);
  assert.equal(canonicalBlocks(back), canonicalBlocks(sample));
  // ids survive
  assert.deepEqual([...indexBlocks(back).keys()].sort(), [...indexBlocks(sample).keys()].filter(k => k !== "m1").sort());
});

test("lossy attributes are merged back from the cache", () => {
  const back = roundTrip(sample);
  const p2 = back.find(b => b.id === "p2");
  assert.equal(p2.background, "#112233");
  assert.equal(p2.align, "center");
});

test("preserved blocks are re-emitted unchanged, even if edited in Foundry", () => {
  let html = blocksToHtml(sample, ctx);
  html = html.replace("HP: 3 / 10", "HP: 9 / 10");
  const back = htmlToBlocks(html, { ...ctx, cache: indexBlocks(sample) });
  assert.deepEqual(back.find(b => b.id === "mt"), sample.find(b => b.id === "mt"));
});

test("mentions: synced -> @UUID, unsynced -> LK link; both parse back", () => {
  const html = blocksToHtml([sample.find(b => b.id === "mx")], ctx);
  assert.match(html, /@UUID\[JournalEntry\.E1\]\{Bob\}/);
  assert.match(html, /data-lk-resource="other001"/);
  const back = htmlToBlocks(html, ctx);
  assert.deepEqual(back[0].content[1], { mention: { resourceId: "synced01", text: "Bob" } });
  assert.deepEqual(back[0].content[3], { mention: { resourceId: "other001" } });
});

test("Foundry-authored HTML converts sensibly", () => {
  const html = `<h1>Inn</h1><p>The <strong>Prancing</strong> <em>Pony</em> &amp; co.<br>Line two</p>
    <p>Link to @UUID[JournalEntry.E1.JournalEntryPage.P1]{Bob's page} and @UUID[Actor.xyz]{Goblin}</p>
    <ul><li><p>a</p></li><li><p>b</p><ul><li><p>c</p></li></ul></li></ul>
    <section class="secret" id="secret-abc123"><p>Secret!</p></section>
    <p><img src="worlds/test/map.webp"></p>
    loose text`;
  const b = htmlToBlocks(html, ctx);
  assert.deepEqual(b.map(x => x.kind), ["heading", "paragraph", "paragraph", "bulletList", "secret", "image", "paragraph"]);
  assert.deepEqual(b[1].content, [{ text: "The " }, { text: "Prancing", bold: true }, { text: " " }, { text: "Pony", italic: true },
    { text: " & co." }, { break: true }, { text: "Line two" }]);
  assert.deepEqual(b[2].content[1], { mention: { resourceId: "synced01", documentId: "doc00001", text: "Bob's page" } });
  assert.equal(b[2].content[2].text, " and @UUID[Actor.xyz]{Goblin}", "unresolvable links are kept verbatim");
  assert.equal(b[3].children[1].children[1].kind, "bulletList");
  assert.equal(b[5].url, "worlds/test/map.webp");
  assert.equal(b[6].content[0].text, "loose text");
});

test("rendered content links (<a data-uuid>) become mentions", () => {
  const b = htmlToBlocks(`<p><a class="content-link" data-uuid="JournalEntry.E1">Bob</a></p>`, ctx);
  assert.deepEqual(b[0].content, [{ mention: { resourceId: "synced01", text: "Bob" } }]);
});

test("inline icons survive a round trip", () => {
  const blocks = [{ kind: "paragraph", content: [{ text: "Love " }, { icon: { name: "fas fa-heart" } }] }];
  const html = blocksToHtml(blocks, ctx);
  assert.deepEqual(htmlToBlocks(html, ctx)[0].content, blocks[0].content);
  // after Foundry's editor drops the empty <i>
  assert.deepEqual(htmlToBlocks(html.replace(/<i[^>]*><\/i>/, ""), ctx)[0].content, blocks[0].content);
});

test("secrets inside tables and list items stay secret (lifted out, never flattened)", () => {
  const html = `<table><tbody><tr><td><p>Open</p><section class="secret" id="secret-a1"><p>GM table note</p></section></td></tr></tbody></table>
    <ul><li><p>Item</p><section class="secret"><p>GM list note</p></section></li></ul>`;
  const b = htmlToBlocks(html, ctx);
  assert.deepEqual(b.map(x => x.kind), ["table", "secret", "bulletList", "secret"]);
  const visible = JSON.stringify([b[0], b[2]]);
  assert.ok(!visible.includes("GM table note") && !visible.includes("GM list note"), "no secret text outside secret blocks");
  assert.equal(b[1].children[0].content[0].text, "GM table note");
});

test("secrets inside task items stay secret", () => {
  const b = htmlToBlocks(`<ul><li>\u2610 Riddle <section class="secret"><p>GM-only answer</p></section></li><li>\u2611 Done</li></ul>`, ctx);
  assert.deepEqual(b.map(x => x.kind), ["taskList", "secret"]);
  assert.ok(!JSON.stringify(b[0]).includes("GM-only answer"));
  assert.equal(b[1].children[0].content[0].text, "GM-only answer");
});

test("task items keep extra paragraphs and nested content", () => {
  const b = htmlToBlocks(`<ul class="fk-tasks"><li><p>\u2610 Investigate</p><p>Supporting details</p><ul><li><p>sub</p></li></ul></li></ul>`, ctx);
  assert.deepEqual(b.map(x => x.kind), ["taskList", "bulletList"]);
  assert.deepEqual(b[0].children[0].content, [{ text: "Investigate" }, { break: true }, { text: "Supporting details" }]);
});

test("removing an HTML-expressible property isn't undone by the cache", () => {
  const blocks = [{ id: "p1", kind: "paragraph", align: "center", background: "#112233", content: [{ text: "x" }] },
    { id: "t", kind: "table", children: [{ id: "r", kind: "tableRow", children: [{ id: "c", kind: "tableCell", colspan: 2, children: [{ id: "cp", kind: "paragraph", content: [{ text: "y" }] }] }] }] }];
  const html = blocksToHtml(blocks, ctx).replace(' style="text-align: center"', "").replace(' colspan="2"', "");
  const back = htmlToBlocks(html, { ...ctx, cache: indexBlocks(blocks) });
  assert.equal(back[0].align, undefined);
  assert.equal(back[0].background, "#112233", "non-HTML properties still kept");
  assert.equal(back[1].children[0].children[0].colspan, undefined);
});

test("images and code inside list items are kept (lifted after the list)", () => {
  const b = htmlToBlocks(`<ul><li>Clue<img src="clue.png"></li><li><p>Run</p><pre><code>x()</code></pre></li></ul>`, ctx);
  assert.deepEqual(b.map(x => x.kind), ["bulletList", "image", "code"]);
  assert.equal(b[1].url, "clue.png");
  assert.equal(b[2].text, "x()");
});

test("custom labels on unsynced mentions survive; default labels stay implicit", () => {
  const blocks = [{ kind: "paragraph", content: [{ mention: { resourceId: "other001", text: "the old mill" } }, { text: " and " }, { mention: { resourceId: "other002", name: "Bob" } }] }];
  const back = htmlToBlocks(blocksToHtml(blocks, ctx), ctx);
  assert.deepEqual(back[0].content[0], { mention: { resourceId: "other001", text: "the old mill" } });
  assert.deepEqual(back[0].content[2], { mention: { resourceId: "other002" } });
});

test("normaliseRuns merges and strips like LK", () => {
  assert.deepEqual(normaliseRuns([{ text: " a" }, { text: "b" }, { text: "", bold: true }, { text: "c ", code: true, bold: true }]),
    [{ text: "ab" }, { text: "c", code: true }]);
});

test("spans with colours become color/highlight runs", () => {
  const b = htmlToBlocks(`<p><span style="color: rgb(255, 0, 0); background-color: #00ff00">x</span></p>`, ctx);
  assert.deepEqual(b[0].content, [{ text: "x", color: "#FF0000", highlight: "#00FF00" }]);
});

test("an image caption stays a caption where Foundry has them (v14), and a tooltip where it doesn't", () => {
  const html = `<figure><img src="map.png" alt="A map"><figcaption>The old mill &amp; yard</figcaption></figure>`;
  const [b] = htmlToBlocks(html, ctx);
  assert.deepEqual(b, { kind: "image", url: "map.png", alt: "A map", title: "The old mill & yard" });
  b.id = "img1";
  const v14 = blocksToHtml([b], { ...ctx, captions: true });
  assert.equal(v14, `<figure data-lk-id="img1"><img src="map.png" alt="A map"><figcaption>The old mill &amp; yard</figcaption></figure>`);
  const cache = indexBlocks([b]);
  assert.deepEqual(htmlToBlocks(v14, { ...ctx, cache }), [b], "round trip keeps the block and its id");
  assert.deepEqual(htmlToBlocks(v14.replace(/<figcaption>.*<\/figcaption>/, ""), { ...ctx, cache }), [{ id: "img1", kind: "image", url: "map.png", alt: "A map" }], "caption removed");
  assert.equal(blocksToHtml([b], ctx), `<p data-lk-id="img1"><img src="map.png" alt="A map" title="The old mill &amp; yard"></p>`);
  assert.doesNotMatch(blocksToHtml([{ kind: "image", url: "a.png" }], { captions: true }), /figure/);
});

test("mapImageUrls rewrites and drops", () => {
  const out = mapImageUrls([{ kind: "image", url: "a" }, { kind: "quote", children: [{ kind: "image", url: "b" }] }],
    u => u === "a" ? "A" : null);
  assert.equal(out[0].url, "A");
  assert.equal(out[1].children[0].kind, "paragraph");
});

test("hashString is stable and discriminating", () => {
  assert.equal(hashString("abc"), hashString("abc"));
  assert.notEqual(hashString("abc"), hashString("abd"));
});

test("empty input", () => {
  assert.deepEqual(htmlToBlocks("", ctx), []);
  assert.equal(blocksToHtml([], ctx), "");
});
