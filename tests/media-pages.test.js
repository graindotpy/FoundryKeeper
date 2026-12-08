import { test } from "node:test";
import assert from "node:assert/strict";
import { isMediaPage, mediaSignature, mediaPageBlocks, fileLabel, youtubeId } from "../scripts/media-pages.js";
import { collectImageUrls, mapImageUrls, hashString } from "../scripts/convert.js";

const abs = s => new URL(s, "http://foundry.local:30000/game").href;

test("media page types", () => {
  assert.ok(isMediaPage({ type: "image" }));
  assert.ok(isMediaPage({ type: "pdf" }));
  assert.ok(isMediaPage({ type: "video" }));
  assert.ok(!isMediaPage({ type: "text" }));
  assert.ok(!isMediaPage(null));
});

test("signature changes with file, caption and name only", () => {
  const p = { type: "image", name: "Map", src: "a.png", image: { caption: "c" }, text: { content: "x" } };
  const h = hashString(mediaSignature(p));
  assert.equal(hashString(mediaSignature({ ...p, text: { content: "y" } })), h);
  assert.notEqual(hashString(mediaSignature({ ...p, src: "b.png" })), h);
  assert.notEqual(hashString(mediaSignature({ ...p, image: { caption: "d" } })), h);
  assert.notEqual(hashString(mediaSignature({ ...p, name: "Map 2" })), h);
});

test("image page -> image block plus caption, url swapped for the LK asset", () => {
  const blocks = mediaPageBlocks({ type: "image", name: "Handout", src: "worlds/w/handout.webp", image: { caption: "The letter" } }, { absoluteUrl: abs });
  assert.deepEqual(blocks[0], { kind: "image", url: "worlds/w/handout.webp", alt: "The letter" });
  assert.deepEqual(blocks[1], { kind: "paragraph", align: "center", content: [{ text: "The letter", italic: true }] });
  assert.deepEqual([...collectImageUrls(blocks)], ["worlds/w/handout.webp"]);
  const mapped = mapImageUrls(blocks, () => "https://assets.legendkeeper.com/x.webp");
  assert.equal(mapped[0].url, "https://assets.legendkeeper.com/x.webp");
  // upload failed -> a note instead of a broken image
  assert.equal(mapImageUrls(blocks, () => null)[0].kind, "paragraph");
});

test("image page without caption uses the page name as alt text", () => {
  const blocks = mediaPageBlocks({ type: "image", name: "Handout", src: "h.png", image: {} });
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].alt, "Handout");
});

test("pdf page -> link to the file on the Foundry server", () => {
  const blocks = mediaPageBlocks({ type: "pdf", name: "Player guide", src: "worlds/w/Player%20Guide.pdf" }, { absoluteUrl: abs });
  assert.deepEqual(blocks[0].content[1], { text: "Player guide", link: "http://foundry.local:30000/worlds/w/Player%20Guide.pdf" });
  assert.equal(collectImageUrls(blocks).size, 0);
});

test("video page -> YouTube embed, or a link", () => {
  const yt = mediaPageBlocks({ type: "video", name: "Ambience", src: "https://youtu.be/abc123XYZ_-" });
  assert.equal(yt[0].kind, "embed");
  assert.equal(yt[0].provider, "youtube");
  assert.equal(yt[0].url, "https://www.youtube.com/watch?v=abc123XYZ_-");
  const local = mediaPageBlocks({ type: "video", name: "Intro", src: "worlds/w/intro.mp4" }, { absoluteUrl: abs });
  assert.equal(local[0].content[1].link, "http://foundry.local:30000/worlds/w/intro.mp4");
});

test("empty page -> a placeholder paragraph", () => {
  const blocks = mediaPageBlocks({ type: "pdf", name: "Nothing yet", src: null });
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].kind, "paragraph");
});

test("helpers", () => {
  assert.equal(fileLabel("worlds/w/Map%20of%20X.pdf?v=2"), "Map of X");
  assert.equal(youtubeId("https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=3"), "dQw4w9WgXcQ");
  assert.equal(youtubeId("https://youtube.com/embed/dQw4w9WgXcQ"), "dQw4w9WgXcQ");
  assert.equal(youtubeId("https://vimeo.com/1"), null);
  assert.equal(youtubeId("not a url"), null);
});
