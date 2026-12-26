import { test } from "node:test";
import assert from "node:assert/strict";
import {
  activity, ageStats, awards, classify, combine, countCombat, countOrder, createRecorder, findGame, finishTurn, formatMs, fromChat,
  isTreeFollowUp, newestGames, newGame, pauseFromChat, playersNow, readShared, restorePlayers, sample, savePlayers, toChat, writeShared,
} from "../post-age-player-statistics/ui/player-statistics.js";

const humans = (a, b) => [{ id: 0, active: a }, { id: 1, active: b }];
const step = (r, turn, h, now, paused = false) => sample(r, { turn, humans: h, paused }, now);
const stats = (o) => ({
  turns: 10, time: 100000, shortest: 5000, longest: 20000, waitedOn: 0, unreadies: 0, pauses: 0, counted: 10, fewest: 0, most: 5,
  actions: 0, attacks: 0, purchases: 0, units: 0, cities: 0, empire: 0, diplomacy: 0, ...o,
});

test("orders that matter count once, the rest are ignored", () => {
  assert.equal(classify("UnitOperations", "UNITOPERATION_MOVE_TO").category, "units");
  assert.deepEqual(classify("CityCommands", "PURCHASE"), { category: "cities", purchase: true });
  assert.equal(classify("PlayerOperations", "SET_TECH_TREE_NODE").category, "empire");
  assert.equal(classify("PlayerOperations", "DECLARE_WAR").category, "diplomacy");
  for (const type of ["SKIP_TURN", "UNITCOMMAND_NAME_UNIT", "CONSIDER_ASSIGN_TRADITIONS", "VIEWED_ADVISOR_WARNING"]) assert.equal(classify("PlayerOperations", type), null);
  const node = (n) => ({ ProgressionTreeNodeType: n });
  assert.equal(isTreeFollowUp("SET_TECH_TREE_TARGET_NODE", node(-1), null), true);
  assert.equal(isTreeFollowUp("SET_TECH_TREE_TARGET_NODE", node(7), { type: "SET_TECH_TREE_NODE", args: node(7) }), true);
  assert.equal(isTreeFollowUp("SET_TECH_TREE_TARGET_NODE", node(9), null), false);
});

test("a turn's time and orders are recorded together, only when seen in full", () => {
  const r = createRecorder(0);
  const move = classify("UnitOperations", "MOVE_TO");
  assert.equal(step(r, 1, humans(true, true), 0), false);
  countOrder(r, move);
  assert.equal(step(r, 2, humans(true, true), 1000), false); // turn 1 was already underway
  assert.deepEqual(r.players, {});
  countOrder(r, move);
  countCombat(r, { attacker: { owner: 0 } });
  countCombat(r, { attacker: { owner: 1 } });
  step(r, 2, humans(true, true), 3000);
  step(r, 2, humans(true, true), 63000, true); // paused
  step(r, 2, humans(false, true), 68000);
  assert.equal(playersNow(r)[1].time, 1000 + 2000 + 5000);
  assert.equal(r.players[0], undefined); // looking ahead didn't end the turn
  assert.equal(step(r, 3, humans(true, true), 69000), true);
  const [a, b] = [r.players[0], r.players[1]];
  assert.deepEqual([a.turns, a.time, a.counted, a.actions, a.attacks], [1, 3000, 1, 1, 1]);
  assert.deepEqual([b.turns, b.time, b.counted, b.waitedOn], [1, 8000, 0, 5000]);
  assert.equal(createRecorder(0, {}, true).sawStart, true);
});

test("a turn seen from its start counts, one the player missed part of doesn't", () => {
  const r = createRecorder(0, {}, true);
  step(r, 1, humans(true, true), 0);
  step(r, 1, [{ id: 0, active: true }], 1000);
  step(r, 1, humans(true, true), 2000);
  finishTurn(r);
  assert.equal(r.players[0].turns, 1);
  assert.equal(r.players[1]?.turns ?? 0, 0);
});

test("reports survive chat and junk is rejected", () => {
  const s = stats({ actions: 40, units: 40 });
  assert.deepEqual(fromChat(toChat(1, s)), { age: 1, stats: s });
  assert.ok(toChat(2, stats(Object.fromEntries(Object.keys(s).map((k) => [k, 99999999])))).length < 255);
  assert.deepEqual(fromChat("!agestats hello 0"), { hello: 0 });
  for (const t of ["hi", undefined, "!agestats", "!agestats hello", "!agestats hello x", "!agestats 0 1 2", toChat(1, { ...s, time: "-5" }), toChat("__proto__", s)]) assert.equal(fromChat(t), null);
});

test("timer pauses are followed", () => {
  assert.deepEqual(["pause 5", "resume 5", "stop", "set 90", "sync 120 1 5000 1"].map((c) => pauseFromChat(`!timer ${c}`, true)), [true, false, false, null, true]);
  assert.equal(pauseFromChat("!timer sync 120 1 5000 1", false), null);
});

test("loading an older save goes back to its totals", () => {
  const g = newGame();
  for (let t = 2; t <= 20; t++) savePlayers(g, 0, t, { 0: { time: t } });
  assert.equal(restorePlayers(g, 0, 15)[0].time, 15);
  assert.equal(Object.keys(g.ages[0]).length, 10);
  savePlayers(g, 0, 16, { 0: { time: 999 } });
  assert.equal(restorePlayers(g, 0, 20)[0].time, 999);
  assert.deepEqual(restorePlayers(g, 1, 20), {});
});

test("a game is found by seed, or as the same leader's continued game", () => {
  const g = (o) => ({ ...newGame(), leader: "A", ages: { 0: {} }, at: 1, ...o });
  const games = { 11: g({ at: 5 }), 12: g({ at: 9, leader: "B" }), 13: g({ at: 7, continued: true }) };
  assert.equal(findGame(games, "12", 1, "A", true), games[12]);
  assert.equal(findGame(games, "99", 1, "A", true).from, "11");
  assert.equal(findGame(games, "99", 1, "A", false).at, 0); // a new game that starts in a later age
  assert.equal(findGame(games, "99", 0, "A", false).at, 0);
  assert.equal(findGame(games, "99", 2, "A", true).at, 0);
  assert.equal(Object.keys(newestGames(Object.fromEntries(Array.from({ length: 25 }, (_, i) => [i, { at: i }])))).length, 20);
});

test("ages combine into game totals, and unreported players keep only their times", () => {
  const g = newGame();
  savePlayers(g, 0, 5, { 0: stats(), 1: stats({ time: 50000, counted: 10, actions: 3 }) });
  g.reports[0] = { 0: stats({ actions: 30, units: 30, fewest: 1 }) };
  const age = ageStats(g, 0);
  assert.deepEqual([age[0].actions, age[1].time, age[1].counted, age[1].actions], [30, 50000, 0, 0]);
  const all = combine([age, { 0: stats({ shortest: 3000, longest: 90000, most: 12, fewest: 2 }), 1: stats({ fewest: 4 }) }]);
  assert.deepEqual([all[0].turns, all[0].shortest, all[0].longest, all[0].most, all[0].fewest, all[1].fewest], [20, 3000, 90000, 12, 1, 4]);
});

test("each playstyle has an award and a huge army alone doesn't win Micromanager", () => {
  const p = (units, cities, empire, diplomacy) => stats({ actions: units + cities + empire + diplomacy, units, cities, empire, diplomacy });
  const by = Object.fromEntries(awards({ 0: p(200, 10, 5, 5), 1: p(20, 30, 30, 10), 2: p(20, 10, 10, 30), 3: stats({ counted: 0, time: 900000 }) }).map((a) => [a.title, a.id]));
  assert.deepEqual([by["The Micromanager"], by["Helicopter Parent"], by["Armchair Emperor"], by["Smooth Talker"], by["The Procrastinator"]], ["1", "1", "1", "2", "3"]);
  assert.deepEqual(awards({}), []);
  assert.equal(activity(p(4, 2, 0, 0), [p(4, 2, 0, 0)]), 1);
});

test("shared storage never nests, is never erased when unreadable, and is limited in size", () => {
  const mem = { modSettings: '{"other":1}' };
  globalThis.localStorage = { get length() { return Object.keys(mem).length; }, getItem: () => Object.values(mem)[0] ?? null, setItem: (k, v) => { mem[k] = v; }, removeItem: (k) => { delete mem[k]; } };
  for (let i = 0; i < 50; i++) writeShared({ ...readShared(), mine: 1 });
  assert.deepEqual(readShared(), { other: 1, mine: 1 });
  assert.throws(() => writeShared({ big: "x".repeat(6e6) }));
  globalThis.localStorage = { length: 1, getItem: () => null, removeItem() {} };
  assert.throws(() => readShared());
  delete globalThis.localStorage;
});

test("times read as m:ss, or h:mm:ss", () => {
  assert.deepEqual([59960, 5000, 3725000].map(formatMs), ["1:00", "0:05", "1:02:05"]);
});
