import { test } from "node:test";
import assert from "node:assert/strict";
import { parseLkUrl, actorLink, linkUrl } from "../scripts/actor-link.js";

test("parseLkUrl reads project and page ids from LegendKeeper links", () => {
  const want = { projectId: "cmxdglxwu00do45rc9es0f43x", resourceId: "abcdefgh12345678abcdefgh" };
  for (const u of [
    "https://www.legendkeeper.com/a/cmxdglxwu00do45rc9es0f43x/abcdefgh12345678abcdefgh",
    "https://www.legendkeeper.com/a/cmxdglxwu00do45rc9es0f43x/abcdefgh12345678abcdefgh/docid0000001",
    "  legendkeeper.com/a/cmxdglxwu00do45rc9es0f43x/abcdefgh12345678abcdefgh?tab=1 ",
    "https://www.legendkeeper.com/a/cmxdglxwu00do45rc9es0f43x/abcdefgh12345678abcdefgh#section",
  ]) assert.deepEqual(parseLkUrl(u), want, u);
});

test("parseLkUrl rejects other text", () => {
  for (const u of ["", null, "Strahd", "https://example.com/a/cmxdglxwu00do45rc9es0f43x/abcdefgh12345678",
    "https://www.legendkeeper.com/a/cmxdglxwu00do45rc9es0f43x", "https://www.legendkeeper.com/a/cmxdglxwu00do45rc9es0f43x/abc/def"])
    assert.equal(parseLkUrl(u), null, String(u));
});

test("actorLink and linkUrl", () => {
  assert.equal(actorLink({ flags: {} }), null);
  assert.equal(actorLink({ flags: { foundrykeeper: { lkPage: { resourceId: "r" } } } }), null);
  const link = { projectId: "p1234567", resourceId: "r1234567", name: "Strahd" };
  assert.deepEqual(actorLink({ flags: { foundrykeeper: { lkPage: link } } }), link);
  assert.equal(linkUrl(link), "https://www.legendkeeper.com/a/p1234567/r1234567");
});
