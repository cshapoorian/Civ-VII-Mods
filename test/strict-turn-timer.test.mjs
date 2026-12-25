import { test } from "node:test";
import assert from "node:assert/strict";
import { createTimer, remaining, shown, parse, apply, tick } from "../strict-turn-timer/ui/turn-timer.js";

test("alarms once at zero, then ends the turn every second", () => {
  let t = createTimer(0, { duration: 20 });
  const fired = { warn: [], end: [], endturn: [] };
  for (let now = 0; now <= 22500; now += 50) {
    let ev;
    [t, ev] = tick(t, now);
    for (const e of ev) fired[e].push(now);
  }
  assert.equal(fired.warn.length, 15);
  assert.deepEqual(fired.end, [20000]);
  assert.deepEqual(fired.endturn, [20000, 21000, 22000]);
});

test("time stops at zero instead of running over", () => {
  const t = createTimer(0, { duration: 30 });
  assert.equal(remaining(t, 42000), 0);
  assert.equal(shown(apply(t, { op: "turnend" }, 42000), 42000), 0);
});

test("a paused, stopped or finished turn is never ended", () => {
  const t = createTimer(0, { duration: 30 });
  for (const cmd of [parse("!timer pause"), parse("!timer stop"), { op: "turnend" }]) {
    assert.deepEqual(tick(apply(t, cmd, 5000), 60000)[1], []);
  }
});

test("a new turn gets the full time and can be ended in turn", () => {
  let t = createTimer(0, { duration: 30 });
  [t] = tick(t, 30000);
  t = apply(t, { op: "turn", turn: 2 }, 30500);
  assert.deepEqual(tick(t, 30500)[1], []);
  assert.ok(tick(t, 60500)[1].includes("endturn"));
});
