import { test } from "node:test";
import assert from "node:assert/strict";
import { parseChatCommand, resourceUri, buildEventParams, foundryDateText, rankAfter, laneParams, DETAIL } from "../scripts/timeline-core.js";

test("chat command", () => {
  assert.deepEqual(parseChatCommand("/lkevent The mill burned"), { name: "The mill burned" });
  assert.deepEqual(parseChatCommand("/LKE  Ambushed at the ford "), { name: "Ambushed at the ford" });
  assert.deepEqual(parseChatCommand("/lkevent"), { name: "" });
  assert.equal(parseChatCommand("/lkeventual"), null);
  assert.equal(parseChatCommand("hello /lkevent x"), null);
  assert.equal(parseChatCommand("/roll 1d20"), null);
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
  // LK ignores detail next to formattedStart, so it isn't sent (logEvent fixes it afterwards)
  assert.equal(buildEventParams({ laneId: "l", name: "", date: { text: "1492" }, detail: 1 }).detail, undefined);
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

test("lane params carry the rank and size LK requires", () => {
  assert.deepEqual(laneParams("From Foundry", []), { name: "From Foundry", rank: "a0", size: "sm" });
  assert.equal(rankAfter(["a0", "a2", "a1"]), "a2V");
  assert.ok(rankAfter(["a0", "a2"]) > "a2");
  assert.equal(rankAfter([undefined]), "a0");
});
