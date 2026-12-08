import { test } from "node:test";
import assert from "node:assert/strict";
import { snippetHtml, shapeResults, safeIconClass, safeColor } from "../scripts/search-core.js";

test("snippet marks the match and escapes HTML", () => {
  const h = { segment: "The <b>dragon</b> sleeps", matchStart: 4, matchEnd: 13, index: 0 };
  assert.equal(snippetHtml(h), "The <mark>&lt;b&gt;dragon</mark>&lt;/b&gt; sleeps");
});

test("snippet trims long segments at word boundaries", () => {
  const seg = "alpha ".repeat(30) + "needle" + " omega".repeat(30);
  const start = seg.indexOf("needle");
  const out = snippetHtml({ segment: seg, matchStart: start, matchEnd: start + 6 }, 20);
  assert.match(out, /^… (alpha )+<mark>needle<\/mark>( omega)+ …$/);
  assert.ok(out.length < 80);
});

test("snippet survives bad offsets", () => {
  assert.equal(snippetHtml(null), "");
  assert.equal(snippetHtml({ segment: "abc", matchStart: 99, matchEnd: -1 }), "abc<mark></mark>");
});

test("shapeResults dedupes, builds paths and links synced entries", () => {
  const data = [
    { resource: { id: "r1", name: "Strahd", tags: [], iconGlyph: "fas fa-user", path: [{ id: "a", name: "NPCs" }, { id: "b", name: "Vampires" }] } },
    { resource: { id: "r1", name: "Strahd", tags: [] } },
    { resource: { id: "r2", name: "Castle", tags: [] }, document: { id: "d2", name: "History", isSolo: false, highlights: [{ segment: "built by Strahd", matchStart: 9, matchEnd: 15, index: 0 }] } },
    { resource: { id: "r3", name: "Village", tags: [] }, document: { id: "d3", name: "Main", isSolo: true } },
  ];
  const lookup = (rid, did) => rid === "r2" ? { entry: { id: "E2" }, page: did === "d2" ? { id: "P2" } : null } : null;
  const out = shapeResults(data, lookup);
  assert.equal(out.length, 3);
  assert.equal(out[0].path, "NPCs › Vampires");
  assert.equal(out[0].entry, null);
  assert.equal(out[1].docName, "History");
  assert.equal(out[1].snippet, "built by <mark>Strahd</mark>");
  assert.deepEqual([out[1].entry.id, out[1].page.id], ["E2", "P2"]);
  assert.equal(out[2].docName, null);
});

test("icon classes and colours are sanitised", () => {
  assert.equal(safeIconClass("fas fa-cogs"), "fas fa-cogs");
  assert.equal(safeIconClass('x" onload="y'), "fa-solid fa-file-lines");
  assert.equal(safeIconClass(null), "fa-solid fa-file-lines");
  assert.equal(safeColor("#C49454"), "#C49454");
  assert.equal(safeColor("red;background:url(x)"), null);
});
