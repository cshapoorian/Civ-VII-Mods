import { test } from "node:test";
import assert from "node:assert/strict";
import { readShared, createTimer, remaining, shown, held, parse, parseDuration, apply, tick, format, clockParts, flashing } from "../shared-turn-timer/ui/turn-timer.js";

test("parseDuration accepts seconds or m:ss within range", () => {
  assert.equal(parseDuration("90"), 90);
  assert.equal(parseDuration(" 1:30 "), 90);
  assert.equal(parseDuration("10:00"), 600);
  assert.equal(parseDuration("5"), null);
  assert.equal(parseDuration("1:75"), null);
  assert.equal(parseDuration("abc"), null);
  assert.equal(parseDuration("-60"), null);
  assert.equal(parseDuration(undefined), null);
});

test("parse accepts commands and rejects junk", () => {
  assert.deepEqual(parse("!timer pause 87"), { op: "pause", n: 87 });
  assert.deepEqual(parse("!TIMER set 2:00"), { op: "set", n: 120 });
  assert.deepEqual(parse("!timer stop"), { op: "stop" });
  assert.equal(parse("hello"), null);
  assert.equal(parse("!timer set 5"), null);
  assert.deepEqual(parse("!timer pause -5"), { op: "pause", n: -5 });
  assert.equal(parse("!timer pause 1e9"), null);
  assert.equal(parse("!timer +30"), null);
  assert.equal(parse("!timer autoend on"), null);
  assert.equal(parse(undefined), null);
});

test("countdown, pause, resume", () => {
  let t = createTimer(0, { duration: 60 });
  assert.equal(remaining(t, 10000), 50000);
  t = apply(t, parse("!timer pause"), 10000);
  assert.equal(remaining(t, 99999), 50000);
  t = apply(t, parse("!timer resume"), 20000);
  assert.equal(remaining(t, 30000), 40000);
});

test("set changes next turn only and is idempotent", () => {
  let t = createTimer(0, { duration: 60 });
  const cmd = parse("!timer set 90");
  t = apply(apply(t, cmd, 10000), cmd, 10000);
  assert.equal(t.duration, 90);
  assert.equal(remaining(t, 10000), 50000);
  t = apply(t, { op: "turn", turn: 2 }, 20000);
  assert.equal(remaining(t, 20000), 90000);
});

test("new turn resets and unpauses", () => {
  let t = apply(createTimer(0, { duration: 60 }), parse("!timer pause"), 5000);
  t = apply(t, { op: "turn", turn: 2 }, 100000);
  assert.equal(t.paused, false);
  assert.equal(remaining(t, 100000), 60000);
});

test("warn fires every second from 15, end fires once", () => {
  let t = createTimer(0, { duration: 20 });
  const fired = [];
  for (let now = 0; now <= 23000; now += 50) {
    let ev;
    [t, ev] = tick(t, now);
    for (const e of ev) fired.push([e, now]);
  }
  assert.equal(fired.length, 16);
  fired.slice(0, 15).forEach(([e, now], i) => {
    assert.equal(e, "warn");
    assert.ok(Math.abs(now - (5000 + i * 1000)) <= 50);
  });
  assert.deepEqual(fired[15], ["end", 20000]);
});

test("flashes once per second for the last 5 seconds only", () => {
  const t = createTimer(0, { duration: 20 });
  assert.equal(flashing(t, 14900), false);
  for (const at of [15000, 16000, 19000]) {
    assert.equal(flashing(t, at), true);
    assert.equal(flashing(t, at + 600), false);
  }
  assert.equal(flashing(t, 20000), false);
  assert.equal(flashing(apply(t, parse("!timer pause"), 16000), 16000), false);
  assert.equal(flashing(apply(t, { op: "turnend" }, 16000), 16000), false);
});

test("stopped timer fires nothing; bad saved settings fall back", () => {
  let t = apply(createTimer(0, { duration: 10 }), parse("!timer stop"), 0);
  assert.deepEqual(tick(t, 60000)[1], []);
  assert.equal(createTimer(0, { duration: "garbage" }).duration, 120);
});

test("counts into negative after time is up", () => {
  const t = createTimer(0, { duration: 30 });
  assert.equal(remaining(t, 42000), -12000);
});

test("everyone ending the turn freezes the shown time while the next turn runs", () => {
  let t = createTimer(0, { duration: 30 });
  t = apply(t, { op: "turnend" }, 27500);
  t = apply(t, { op: "turnend" }, 28000); // a second end event doesn't overwrite the frozen value
  t = apply(t, { op: "turn", turn: 2 }, 29000);
  assert.equal(shown(t, 30000), 2500);
  assert.equal(remaining(t, 30000), 29000);
  assert.equal(shown(t, 30600), 28400);
});

test("un-readying mid-turn does not restart the countdown", () => {
  let t = apply(createTimer(0, { duration: 60 }), { op: "turn", turn: 49 }, 0);
  t = apply(t, { op: "turn", turn: 49 }, 56000);
  assert.equal(remaining(t, 56000), 4000);
  t = apply(t, { op: "turn", turn: 50 }, 70000);
  assert.equal(remaining(t, 70000), 60000);
});

test("turn stays over, silently, until the next turn begins", () => {
  let t = apply(createTimer(0, { duration: 30 }), { op: "turnend" }, 29000);
  assert.equal(shown(t, 34000), 1000); // next turn is slow to start
  assert.deepEqual(tick(t, 34000)[1], []);
  t = apply(t, { op: "turn", turn: 2 }, 34000);
  assert.equal(held(t, 34000), false);
  assert.equal(shown(t, 34000), 30000);
});

test("format", () => {
  assert.equal(format(90000), "1:30");
  assert.equal(format(10000), "0:10");
  assert.equal(format(9512), "0:09.512");
  assert.equal(format(500), "0:00.500");
  assert.equal(format(0), "0:00.000");
  assert.equal(format(-400), "-0:00.400");
  assert.equal(format(-75250), "-1:15.250");
});

test("host sync message round-trips and overwrites local state", () => {
  assert.deepEqual(parse("!timer hello"), { op: "hello" });
  assert.deepEqual(parse("!timer sync 90 1 42500 0"), { op: "sync", duration: 90, enabled: true, left: 42500, paused: false });
  assert.equal(parse("!timer sync 90 1 abc 0"), null);
  assert.equal(parse("!timer sync 90 yes 1000 0"), null);
  assert.equal(parse("!timer sync 90 1 1000"), null);

  let t = createTimer(0, { duration: 300 }); // a player with a different saved length
  t = apply(t, parse("!timer sync 90 1 42500 0"), 5000);
  assert.equal(t.duration, 90);
  assert.equal(remaining(t, 5000), 42500);
  t = apply(t, parse("!timer sync 90 1 -3000 1"), 6000);
  assert.equal(t.paused, true);
  assert.equal(remaining(t, 99999), -3000);
});

test("millisecond pause value is kept exactly", () => {
  const t = apply(createTimer(0, { duration: 60 }), parse("!timer pause 9.437"), 0);
  assert.equal(remaining(t, 0), 9437);
});

test("clockParts keeps m:ss separate from sign and milliseconds", () => {
  assert.deepEqual(clockParts(format(90000)), { sign: "", main: "1:30", ms: "" });
  assert.deepEqual(clockParts(format(9512)), { sign: "", main: "0:09", ms: ".512" });
  assert.deepEqual(clockParts(format(-75250)), { sign: "-", main: "1:15", ms: ".250" });
});

// Like Civ's: any read returns whichever value comes first, whatever key was asked for.
const civStorage = (mem) => ({ mem, get length() { return Object.keys(mem).length; }, getItem: () => Object.values(mem)[0] ?? null, setItem: (k, v) => { mem[k] = v; }, removeItem: (k) => { delete mem[k]; } });

test("reading shared settings never nests or erases them", () => {
  globalThis.localStorage = civStorage({ modSettings: '{"other":{"x":1}}' });
  for (let i = 0; i < 50; i++) {
    const all = readShared();
    all["shared-turn-timer"] = { duration: 90 };
    localStorage.setItem("modSettings", JSON.stringify(all));
  }
  assert.deepEqual(readShared(), { other: { x: 1 }, "shared-turn-timer": { duration: 90 } });
  globalThis.localStorage = civStorage({ "shared-turn-timer": '{"duration":300}' });
  assert.deepEqual(readShared(), {});
  globalThis.localStorage = { length: 1, getItem: () => null, removeItem() {} };
  assert.throws(() => readShared());
  delete globalThis.localStorage;
});
