import { test } from "node:test";
import assert from "node:assert/strict";
import { parseChatCommand, findTimelines, resourceUri, buildEventParams, foundryDateText, DETAIL } from "../scripts/timeline-core.js";

test("chat command", () => {
  assert.deepEqual(parseChatCommand("/lkevent The mill burned"), { name: "The mill burned" });
  assert.deepEqual(parseChatCommand("/LKE  Ambushed at the ford "), { name: "Ambushed at the ford" });
  assert.deepEqual(parseChatCommand("/lkevent"), { name: "" });
  assert.equal(parseChatCommand("/lkeventual"), null);
  assert.equal(parseChatCommand("hello /lkevent x"), null);
  assert.equal(parseChatCommand("/roll 1d20"), null);
});

test("findTimelines picks time documents and names multi-timeline pages", () => {
  const list = findTimelines([
    { id: "r1", name: "World history", documents: [{ id: "d1", type: "page", name: "Main" }, { id: "d2", type: "time", name: "Timeline" }] },
    { id: "r2", name: "Ages", documents: [{ id: "d3", type: "time", name: "First" }, { id: "d4", type: "time", name: "Second" }] },
    { id: "r3", name: "Map", documents: [{ id: "d5", type: "map", name: "Map" }] },
    { id: "r4", name: "No docs" },
  ]);
  assert.deepEqual(list.map(t => t.name), ["Ages › First", "Ages › Second", "World history"]);
  assert.deepEqual(list[2], { resourceId: "r1", documentId: "d2", name: "World history" });
});

test("buildEventParams with calendar minutes", () => {
  const p = buildEventParams({ laneId: "l1", name: "  Battle  ", date: { minutes: 1234.4 }, uri: resourceUri("r9"), hidden: true });
  assert.deepEqual(p, { laneId: "l1", type: "event", name: "Battle", showOnCalendar: true, start: 1234, detail: DETAIL.day, uri: "lk://resources/r9", isHidden: true });
});

test("buildEventParams with a text date", () => {
  const p = buildEventParams({ laneId: "l1", name: "x", date: { text: "Hammer 5, 1492" } });
  assert.equal(p.formattedStart, "Hammer 5, 1492");
  assert.equal(p.start, undefined);
  assert.equal(p.detail, undefined);
  assert.equal(p.uri, undefined);
  assert.equal(buildEventParams({ laneId: "l", name: "", date: { text: "1492" }, detail: 1 }).detail, 1);
  assert.equal(buildEventParams({ laneId: "l", name: "", date: { text: "1492" } }).name, "Event");
});

test("buildEventParams refuses a missing lane or date", () => {
  assert.throws(() => buildEventParams({ name: "x", date: { minutes: 1 } }), /lane/);
  assert.throws(() => buildEventParams({ laneId: "l", name: "x", date: { text: " " } }), /date/);
  assert.throws(() => buildEventParams({ laneId: "l", name: "x", date: { minutes: NaN } }), /date/);
});

test("foundryDateText", () => {
  const calendar = {
    years: { yearZero: 1400 },
    months: { values: [{ name: "CAL.Hammer" }, { name: "CAL.Alturiak" }] },
    timeToComponents: t => ({ year: 92, month: 1, dayOfMonth: t, hour: 0, minute: 0 }),
  };
  assert.equal(foundryDateText(calendar, 4, k => k.replace("CAL.", "")), "Alturiak 5, 1492");
  assert.equal(foundryDateText(null, 0), null);
});
