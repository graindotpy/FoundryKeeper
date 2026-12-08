import test from "node:test";
import assert from "node:assert/strict";
import { orderTemplates, nameFromTemplate } from "../scripts/templates.js";

test("nameFromTemplate drops the word Template like LegendKeeper does", () => {
  assert.equal(nameFromTemplate("NPC Template"), "NPC");
  assert.equal(nameFromTemplate("Template: Location"), "Location");
  assert.equal(nameFromTemplate("Faction"), "Faction");
  assert.equal(nameFromTemplate("Templates"), "Templates");
  assert.equal(nameFromTemplate("Villain - Template"), "Villain");
});

test("orderTemplates nests templates under their parent template", () => {
  const out = orderTemplates([
    { id: "b", name: "Location", parentId: "templates", rank: "b" },
    { id: "a", name: "NPC", parentId: "templates", rank: "a" },
    { id: "c", name: "Tavern", parentId: "b", rank: "a" },
  ]);
  assert.deepEqual(out.map(t => [t.name, t.depth]), [["NPC", 0], ["Location", 0], ["Tavern", 1]]);
});
