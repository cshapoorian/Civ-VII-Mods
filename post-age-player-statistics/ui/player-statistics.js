// Records turn times and consequential orders in multiplayer games, and shows them only when an age ends.
// Every client times all players, but each player's own client counts their orders and reports their final numbers as an
// "!agestats ..." chat message, so everyone sees the same table. A player who never reports still gets observed times.
// The UI reloads between ages and players finish loading at different times, so results are sent when the age ends,
// again after loading the next age, and to anyone who says hello.

const PREFIX = "!agestats";
const STORE_KEY = "post-age-player-statistics";
const KEEP_TURNS = 10;
const KEEP_GAMES = 20;
const MAX_STORED = 5e6; // characters
const SAMPLE_MS = 100;
const REPLY_MS = 3000; // one answer covers everyone who said hello meanwhile
const AGES = ["Antiquity", "Exploration", "Modern"];
const APIS = ["UnitOperations", "UnitCommands", "CityOperations", "CityCommands", "PlayerOperations"];
const CATEGORIES = ["units", "cities", "empire", "diplomacy"];
const COUNTS = ["actions", "attacks", "purchases", ...CATEGORIES];
// turns: turns timed; counted: turns whose orders were counted, 0 if the player never reported.
const FIELDS = ["turns", "time", "shortest", "longest", "waitedOn", "unreadies", "pauses", "counted", "fewest", "most", ...COUNTS];

const zeros = (fields) => Object.fromEntries(fields.map((f) => [f, 0]));
const copy = (x) => JSON.parse(JSON.stringify(x));

// --- Orders ---

// Orders that change nothing about the civ: idling, naming, reminders, setup and the game's own housekeeping.
const IGNORED = /SKIP_TURN|SLEEP|ALERT|WAKE|NAME_|PET_THE_DOG|EXECUTE_SCRIPT|^CONSIDER_|^VIEWED_|^ACKNOWLEDGE_|^ADVANCED_START_|^SET_AGE_TRANSITION|^EXTEND_GAME|_ELEMENT$/;
const DIPLOMACY = /DIPLOMATIC|ALLIANCE|DECLARE_WAR|CALL_TO_ARMS|CITY_STATE_BONUS/;

// { category, purchase }, or null if the order doesn't count.
export function classify(api, type) {
  if (IGNORED.test(type)) return null;
  const category = api.startsWith("Unit") ? "units"
    : api.startsWith("City") || type === "ASSIGN_WORKER" ? "cities"
    : DIPLOMACY.test(type) ? "diplomacy" : "empire";
  return { category, purchase: api === "CityCommands" && type === "PURCHASE" };
}

// Picking a tech or civic also sends a target order, clearing the target (-1) or setting it to the same node.
export function isTreeFollowUp(type, args, prev) {
  if (!/TREE_TARGET_NODE$/.test(type)) return false;
  const node = args?.ProgressionTreeNodeType;
  return node === -1 || (/TREE_NODE$/.test(prev?.type ?? "") && prev.args?.ProgressionTreeNodeType === node);
}

// Order types arrive as names, enum numbers or database hashes.
function typeName(api, type) {
  if (typeof type === "string") return type;
  const enums = {
    UnitOperations: () => UnitOperationTypes, UnitCommands: () => UnitCommandTypes, CityOperations: () => CityOperationTypes,
    CityCommands: () => CityCommandTypes, PlayerOperations: () => PlayerOperationTypes,
  };
  try {
    const known = enums[api]();
    for (const key in known) if (known[key] === type) return key;
  } catch (e) { /* fall through to the database */ }
  try {
    const row = GameInfo[api]?.lookup(type);
    if (row) return row.OperationType ?? row.CommandType;
  } catch (e) { /* unknown type */ }
  return `UNKNOWN_${type}`;
}

// --- Recording ---

// me: the player whose orders are counted here. sawStart: recording begins together with a turn, so that turn is a full one.
export function createRecorder(me, players = {}, sawStart = false) {
  return { me, sawStart, turn: null, partial: true, lastAt: null, cur: {}, orders: zeros(COUNTS), players };
}

function player(r, id) {
  return r.players[id] ??= zeros(FIELDS);
}

export function countOrder(r, order) {
  r.orders.actions++;
  r.orders[order.category]++;
  if (order.purchase) r.orders.purchases++;
}

// Attacks are fights this player started, because an attack order doesn't always lead to one. An army attack can be several.
export function countCombat(r, combat) {
  if (combat?.attacker?.owner === r.me) r.orders.attacks++;
}

// Only full turns count: not one already underway when recording began, nor one the player was absent for part of.
export function finishTurn(r) {
  for (const [id, c] of Object.entries(r.cur)) {
    if (r.partial || c.absent || c.ms === 0) continue;
    const p = player(r, id);
    p.shortest = p.turns ? Math.min(p.shortest, c.ms) : c.ms;
    p.longest = Math.max(p.longest, c.ms);
    p.turns++;
    p.time += c.ms;
    if (Number(id) !== r.me) continue;
    p.fewest = p.counted ? Math.min(p.fewest, r.orders.actions) : r.orders.actions;
    p.most = Math.max(p.most, r.orders.actions);
    p.counted++;
    for (const f of COUNTS) p[f] += r.orders[f];
  }
  r.cur = {};
  r.orders = zeros(COUNTS);
}

// Totals as if the current turn ended now, for the last turn of an age.
export function playersNow(r) {
  const c = copy(r);
  finishTurn(c);
  return c.players;
}

// humans: connected human players as [{ id, active }]. Returns true when a full turn was finished.
export function sample(r, { turn, humans, paused }, now) {
  const first = r.lastAt === null;
  const dt = first ? 0 : now - r.lastAt;
  const newTurn = turn !== r.turn;
  let finished = false;
  if (newTurn) {
    if (!first) {
      finished = !r.partial;
      finishTurn(r);
    }
    r.partial = first && !r.sawStart;
    r.turn = turn;
  }
  r.lastAt = now;
  for (const [id, c] of Object.entries(r.cur)) {
    if (!humans.some((h) => String(h.id) === id)) c.absent = true;
  }
  const waiting = humans.filter((h) => h.active);
  for (const { id, active } of humans) {
    const c = r.cur[id] ??= { ms: 0, active: false, absent: !newTurn };
    if (active && !c.active && c.ms > 0) player(r, id).unreadies++;
    c.active = active;
    if (!active || paused) continue;
    c.ms += dt;
    if (humans.length > 1 && waiting.length === 1) player(r, id).waitedOn += dt;
  }
  return finished;
}

// Whether a timer mod's chat message pauses (true), unpauses (false) or changes nothing (null).
export function pauseFromChat(text, fromHost) {
  const [prefix, op, ...args] = String(text ?? "").trim().toLowerCase().split(/\s+/);
  if (prefix !== "!timer") return null;
  if (op === "pause") return true;
  if (op === "resume" || op === "start" || op === "stop") return false;
  if (op === "sync" && fromHost) return args[1] === "1" && args[3] === "1";
  return null;
}

// --- Reports ---

export function toChat(age, p) {
  return [PREFIX, age, ...FIELDS.map((f) => p[f])].join(" ");
}

// { hello: age } or { age, stats }. Chat text comes from other players, so anything malformed is ignored.
export function fromChat(text) {
  const [prefix, ...args] = String(text ?? "").trim().split(/\s+/);
  if (prefix !== PREFIX) return null;
  if (args[0] === "hello") return args.length === 2 && /^\d$/.test(args[1]) ? { hello: Number(args[1]) } : null;
  const [age, ...values] = args;
  if (!/^\d$/.test(age ?? "") || values.length !== FIELDS.length || !values.every((v) => /^\d{1,10}$/.test(v))) return null;
  return { age: Number(age), stats: Object.fromEntries(FIELDS.map((f, i) => [f, Number(values[i])])) };
}

// --- Saved games: { at, leader, from, names, ages: { [age]: { [turn]: players } }, reports: { [age]: { [id]: stats } }, seen } ---

export function newGame() {
  return { at: 0, leader: null, names: {}, ages: {}, reports: {}, seen: {} };
}

// Players are the totals as that turn began, so loading an older save doesn't count replayed turns twice.
export function restorePlayers(game, age, turn) {
  const snaps = game.ages[age] ?? {};
  const last = Math.max(...Object.keys(snaps).map(Number).filter((n) => n <= turn));
  return Number.isFinite(last) ? copy(snaps[last]) : {};
}

// shortcut: going back more than KEEP_TURNS turns restarts that age's stats, keep per-turn records if that matters.
export function savePlayers(game, age, turn, players) {
  const snaps = { ...game.ages[age], [turn]: copy(players) };
  for (const n of Object.keys(snaps).map(Number)) if (n > turn || n <= turn - KEEP_TURNS) delete snaps[n];
  game.ages[age] = snaps;
}

export function newestGames(games) {
  return Object.fromEntries(Object.entries(games).sort(([, a], [, b]) => b.at - a.at).slice(0, KEEP_GAMES));
}

// A new age may come with a new seed, so a continuing game falls back to this leader's latest one from the age before.
export function findGame(games, seed, age, leader, continuing) {
  if (games[seed]) return games[seed];
  const [before] = Object.entries(games)
    .filter(([, g]) => continuing && g.ages[age - 1] && !g.ages[age] && !g.continued && g.leader === leader)
    .sort(([, a], [, b]) => b.at - a.at);
  return before ? { ...copy(before[1]), from: before[0] } : newGame();
}

// Civ's localStorage misbehaves with more than one key: reads can return another key's value, even for a missing key.
// So mods share a single "modSettings" key. Never read any other key, or its contents could be the whole shared entry.
export function readShared() {
  for (const key of ["shared-turn-timer", "strict-turn-timer"]) localStorage.removeItem(key); // left by old timer versions
  const text = localStorage.getItem("modSettings");
  // Unreadable isn't the same as empty: writing now would erase other mods' settings.
  if (text === null && localStorage.length > 0) throw new Error("shared mod storage can't be read");
  return JSON.parse(text ?? "{}");
}

// The game reads all of this at once, so refuse to store an unreasonable amount.
export function writeShared(all) {
  const text = JSON.stringify(all);
  if (text.length > MAX_STORED) throw new Error(`shared mod storage is too big (${text.length})`);
  localStorage.setItem("modSettings", text);
}

// --- Results ---

// Everyone's numbers for an age: their own report, or the times seen from here if they never sent one.
export function ageStats(game, age) {
  const all = { ...restorePlayers(game, age, Infinity) };
  for (const id in all) all[id] = { ...all[id], ...zeros(["counted", "fewest", "most", ...COUNTS]) };
  Object.assign(all, game.reports[age]);
  return Object.fromEntries(Object.entries(all).filter(([, p]) => p.turns > 0));
}

export function combine(list) {
  const out = {};
  for (const [id, p] of list.flatMap(Object.entries)) {
    const t = out[id];
    if (!t) { out[id] = { ...p }; continue; }
    const sum = Object.fromEntries(FIELDS.map((f) => [f, t[f] + p[f]]));
    out[id] = {
      ...sum,
      shortest: Math.min(t.shortest, p.shortest),
      longest: Math.max(t.longest, p.longest),
      fewest: !t.counted ? p.fewest : !p.counted ? t.fewest : Math.min(t.fewest, p.fewest),
      most: Math.max(t.most, p.most),
    };
  }
  return out;
}

// How active a player is next to the group (1 = typical). Each category weighs the same, so a big army can't
// decide it alone. Categories nobody used are left out.
export function activity(p, group) {
  const ratios = CATEGORIES.flatMap((c) => {
    const mean = group.reduce((sum, g) => sum + g[c] / g.counted, 0) / group.length;
    return mean > 0 ? [p[c] / p.counted / mean] : [];
  });
  return ratios.length ? ratios.reduce((a, b) => a + b, 0) / ratios.length : 0;
}

export function awards(players) {
  const everyone = Object.entries(players);
  const counted = everyone.filter(([, p]) => p.counted > 0);
  const group = counted.map(([, p]) => p);
  const average = (p) => p.time / p.turns;
  const score = (p) => activity(p, group);
  const times = (n) => `${n.toFixed(1)}x typical`;
  // [title, reason, candidates, value, 1 for highest or -1 for lowest, display]
  return [
    ["The Procrastinator", "slowest average", everyone, average, 1, formatMs],
    ["Are You Still There?", "longest turn", everyone, (p) => p.longest, 1, formatMs],
    ["Hostage Taker", "kept everyone waiting", everyone, (p) => p.waitedOn, 1, formatMs],
    ["Speedrunner", "fastest average", everyone, average, -1, formatMs],
    ["Did You Even Look?", "shortest turn", everyone, (p) => p.shortest, -1, formatMs],
    ["Commitment Issues", "most un-readies", everyone, (p) => p.unreadies, 1, String],
    ["Bathroom Break", "most pauses", everyone, (p) => p.pauses, 1, String],
    ["All That for This?", "most time per action", counted.filter(([, p]) => p.actions > 0), (p) => p.time / p.actions, 1, formatMs],
    ["The Micromanager", "most active all round", counted, score, 1, times],
    ["Asleep at the Wheel", "least active all round", counted, score, -1, times],
    ["Sir Clicks-a-Lot", "most actions in a turn", counted, (p) => p.most, 1, String],
    ["Warmonger", "most attacks", counted, (p) => p.attacks, 1, String],
    ["Shopaholic", "most purchases", counted, (p) => p.purchases, 1, String],
    ["Helicopter Parent", "most city orders", counted, (p) => p.cities, 1, String],
    ["Armchair Emperor", "most empire orders", counted, (p) => p.empire, 1, String],
    ["Smooth Talker", "most diplomacy orders", counted, (p) => p.diplomacy, 1, String],
  ].flatMap(([title, why, candidates, value, sign, show]) => {
    const [w] = [...candidates].sort(([, a], [, b]) => sign * (value(b) - value(a)));
    return w && (sign < 0 || value(w[1]) > 0) ? [{ title, why, id: w[0], value: show(value(w[1])) }] : [];
  });
}

// m:ss, or h:mm:ss from an hour on
export function formatMs(ms) {
  const s = Math.round(ms / 1000);
  const two = (n) => String(n).padStart(2, "0");
  const m = Math.floor(s / 60);
  return m < 60 ? `${m}:${two(s % 60)}` : `${Math.floor(m / 60)}:${two(m % 60)}:${two(s % 60)}`;
}

// --- Game ---

const GOLD = "#c2a36b";
const GOLD_LINE = "rgba(194,163,107,0.55)";

// Only problems are logged, never stats: they stay secret until the age ends. console.log doesn't reach UI.log.
let lastProblem = "";
function warn(what, e) {
  const text = `[player-statistics] ${what}: ${e} ${e?.stack ?? ""}`;
  if (text !== lastProblem) console.warn(text);
  lastProblem = text;
}

function init() {
  const config = Configuration.getGame();
  if (!config.isAnyMultiplayer || config.isHotseat) return;

  const me = GameContext.localPlayerID;
  const seed = String(config.gameSeed);
  const turnAtLoad = Game.turn;
  let game = null;
  let age = null;
  let r = createRecorder(me);
  let over = false; // the age has ended, so nothing more is recorded
  let timerPaused = false;
  let wantedPause = new Set();
  let prevOrder = null;
  let hooked = true;
  let lastSent = "";
  let closed = false; // results sent for this final turn; un-readying reopens it
  let reply = null; // { at, age }

  const currentAge = () => GameInfo.Ages.lookup(Game.age).ChronologyIndex;

  function store() {
    try {
      game.at = Date.now();
      const all = readShared();
      const games = all[STORE_KEY]?.games ?? {};
      if (games[game.from]) games[game.from].continued = true; // so another game can't pick it up as well
      all[STORE_KEY] = { games: newestGames({ ...games, [seed]: game }) };
      writeShared(all);
    } catch (e) { warn("save failed", e); }
  }

  function chat(text) {
    try { Network.sendChat(text, ChatTargetTypes.CHATTARGET_ALL, -1); } catch (e) { warn("chat failed", e); }
  }

  // Runs once loaded, and again if the age ever changes without a reload.
  function resume(sawStart) {
    age = currentAge();
    if (!game) {
      const leader = String(Players.get(me)?.leaderType);
      let games = {};
      try { games = readShared()[STORE_KEY]?.games ?? {}; } catch (e) { warn("load failed", e); }
      game = findGame(games, seed, age, leader, Configuration.getGame().previousAgeCount > 0);
      game.leader = leader;
      game.continued = false; // it may be an older save of a game that went on under another seed
    }
    // After going back to an older save, later results no longer apply.
    for (const part of [game.reports, game.seen]) for (const a of Object.keys(part)) if (a >= age) delete part[a];
    r = createRecorder(me, restorePlayers(game, age, Game.turn), sawStart);
    over = closed = false;
    lastSent = "";

    const before = age - 1;
    if (!game.ages[before] || game.seen[before]) return;
    const reports = game.reports[before] ??= {};
    const mine = restorePlayers(game, before, Infinity)[me];
    if (mine) reports[me] ??= mine;
    open(before, false);
    try {
      for (const d of Network.getChatHistory() ?? []) if (fromChat(d?.text)?.age === before) onReport(d, true);
    } catch (e) { warn("chat history failed", e); }
    chat(`${PREFIX} hello ${before}`);
    if (reports[me]) chat(toChat(before, reports[me]));
  }

  // Safe to repeat: it reports the totals including the current turn without ending it.
  function closeAge() {
    const players = playersNow(r);
    savePlayers(game, age, r.turn + 1, players);
    const mine = players[me];
    if (mine) {
      if (!hooked) Object.assign(mine, zeros(["counted", "fewest", "most", ...COUNTS]));
      (game.reports[age] ??= {})[me] = mine;
    }
    store();
    const text = mine ? toChat(age, mine) : "";
    if (text && text !== lastSent) chat(text);
    lastSent = text;
  }

  function onReport(data, onlyIfMissing) {
    const { age: a, stats } = fromChat(data.text);
    const reports = game.reports[a] ??= {};
    if (data.fromPlayer === me || (onlyIfMissing && reports[data.fromPlayer])) return;
    reports[data.fromPlayer] = stats;
    noteName(data.fromPlayer);
    store();
    render();
  }

  function noteName(id) {
    const p = Players.get(id);
    const name = Configuration.getPlayer(id)?.nickName_1P || (p ? Locale.compose(p.name) : "");
    if (name) game.names[id] = name;
  }

  // --- Panel ---

  let shown = null; // { age, final, whole }
  const root = document.createElement("div");
  root.className = "font-body";
  root.style.cssText = "position:absolute;top:4rem;left:50%;transform:translateX(-50%);z-index:1100;pointer-events:auto;display:none;" +
    "flex-direction:column;font-size:0.85rem;background-color:rgba(12,16,28,0.95);border:1px solid " + GOLD_LINE + ";" +
    "border-radius:0.3em;padding:1em 1.4em;color:#d8d2c4;";
  document.body.appendChild(root);

  const add = (parent, css, text) => {
    const el = document.createElement("div");
    el.style.cssText = css;
    if (text !== undefined) el.textContent = text;
    parent.appendChild(el);
    return el;
  };
  const addRow = (cells, color) => {
    const row = add(root, `display:flex;flex-direction:row;color:${color};`);
    cells.forEach((text, i) => add(row, i === 0 ? "width:11em;overflow:hidden;white-space:nowrap;" : "width:5.2em;text-align:right;", String(text)));
  };
  const addButton = (parent, label, onClick) => {
    const b = add(parent, `margin-left:0.6em;padding:0.1em 0.7em;color:${GOLD};border:1px solid ${GOLD_LINE};border-radius:0.2em;`, label);
    b.className = "font-title";
    b.addEventListener("mouseenter", () => { b.style.backgroundColor = "rgba(194,163,107,0.25)"; });
    b.addEventListener("mouseleave", () => { b.style.backgroundColor = "transparent"; });
    b.addEventListener("click", onClick);
  };

  function open(a, final) {
    shown = { age: a, final, whole: false };
    render();
  }

  function close() {
    game.seen[shown.age] = true;
    shown = null;
    store();
    render();
  }

  function render() {
    root.style.display = shown ? "flex" : "none";
    while (root.lastChild) root.removeChild(root.lastChild);
    if (!shown) return;
    const ages = Object.keys(game.ages).map(Number).filter((a) => a <= shown.age);
    const players = shown.whole ? combine(ages.map((a) => ageStats(game, a))) : ageStats(game, shown.age);
    const nameOf = (id) => game.names[id] ?? `Player ${Number(id) + 1}`;
    const byTime = Object.entries(players).sort(([, a], [, b]) => b.time / b.turns - a.time / a.turns);

    const head = add(root, "display:flex;flex-direction:row;align-items:center;margin-bottom:0.5em;");
    const title = shown.whole ? "Whole game" : `${AGES[shown.age] ?? `Age ${shown.age + 1}`} Age`;
    add(head, `flex:1 1 auto;font-size:1.4em;color:${GOLD};`, `${title}: player statistics`).className = "font-title";
    if (shown.final && ages.length > 1) addButton(head, shown.whole ? "This age" : "Whole game", () => { shown.whole = !shown.whole; render(); });
    addButton(head, "Close", close);

    addRow(["Time per turn", "Average", "Shortest", "Longest", "Total", "Turns"], GOLD);
    for (const [id, p] of byTime) {
      addRow([nameOf(id), formatMs(p.time / p.turns), formatMs(p.shortest), formatMs(p.longest), formatMs(p.time), p.turns], "#d8d2c4");
    }
    add(root, "height:0.6em;");
    addRow(["Actions per turn", "Average", "Units", "Cities", "Empire", "Diplomacy", "Fewest", "Most", "Total"], GOLD);
    for (const [id, p] of byTime) {
      const cells = p.counted
        ? [...["actions", ...CATEGORIES].map((f) => (p[f] / p.counted).toFixed(1)), p.fewest, p.most, p.actions]
        : Array(8).fill("-");
      addRow([nameOf(id), ...cells], "#d8d2c4");
    }
    add(root, "height:0.6em;");
    const list = awards(players);
    for (let i = 0; i < list.length; i += 2) {
      const row = add(root, "display:flex;flex-direction:row;");
      for (const a of list.slice(i, i + 2)) {
        const cell = add(row, "width:27em;display:flex;flex-direction:row;white-space:nowrap;overflow:hidden;");
        add(cell, `color:${GOLD};margin-right:0.4em;`, `${a.title}:`);
        add(cell, "", `${nameOf(a.id)} (${a.why}, ${a.value})`);
      }
    }
    if (Object.values(players).some((p) => !p.counted)) {
      add(root, "margin-top:0.5em;color:#8f8a7e;", "- means that player's actions haven't arrived. They need this mod too.");
    }
  }

  // --- Events ---

  function guard(what, f) {
    return (...a) => { try { return f(...a); } catch (e) { warn(what, e); } };
  }

  const onOrder = guard("counting failed", (api, target, type, args) => {
    const name = typeName(api, type);
    const order = isTreeFollowUp(name, args, prevOrder) ? null : classify(api, name);
    prevOrder = { type: name, args };
    if (order) countOrder(r, order);
  });
  for (const api of APIS) {
    try {
      const original = Game[api].sendRequest;
      const wrapped = function (...a) {
        onOrder(api, ...a); // never throws, so it can't block the player's order
        return original.apply(this, a);
      };
      Game[api].sendRequest = wrapped;
      if (Game[api].sendRequest !== wrapped) throw new Error("replacement didn't stick");
    } catch (e) {
      hooked = false; // incomplete counts would be misleading, so report none
      warn(`can't count ${api}`, e);
    }
  }
  engine.on("Combat", guard("combat failed", (data) => countCombat(r, data)));

  engine.on("MultiplayerChat", guard("chat message failed", (data) => {
    if (!game) return; // still loading; reports are asked for again afterwards
    const msg = fromChat(data?.text);
    if (msg?.hello !== undefined) {
      if (data.fromPlayer !== me && game.reports[msg.hello]?.[me]) reply ??= { at: Date.now() + REPLY_MS, age: msg.hello };
      return;
    }
    if (msg) return onReport(data, false);
    let hostId = -1;
    try { hostId = Network.getHostPlayerId(); } catch (e) { /* treat as not the host */ }
    const next = pauseFromChat(data?.text, data?.fromPlayer === hostId);
    if (next === null) return;
    if (next && !timerPaused && !over && !/^!timer\s+sync/i.test(data.text.trim())) player(r, data.fromPlayer).pauses++;
    timerPaused = next;
  }));

  const finishAge = guard("ending the age failed", () => {
    if (!game || over || Game.AgeProgressManager.isExtendedGame) return;
    closeAge();
    over = true;
    reply = { at: Date.now() + REPLY_MS, age }; // once more, in case chat was interrupted
    open(age, !!Game.AgeProgressManager.isFinalAge);
  });
  engine.on("GameAgeEnded", finishAge);
  engine.on("TeamVictory", () => { if (Game.AgeProgressManager.isFinalAge) finishAge(); });

  setInterval(guard("tick failed", () => {
    // Loading time isn't turn time.
    if (UI.getGameLoadingState() !== UIGameLoadingState.GameStarted) return;
    if (age === null) resume(Game.turn !== turnAtLoad); // loading often ends by starting the next turn
    else if (currentAge() !== age) resume(true);
    if (reply && Date.now() >= reply.at) {
      const mine = game.reports[reply.age]?.[me];
      if (mine) chat(toChat(reply.age, mine));
      reply = null;
    }
    if (over || Game.AgeProgressManager.isExtendedGame) return;

    const sent = GameContext.hasSentTurnComplete();
    const humans = Players.getAlive()
      .filter((p) => p.isHuman && (p.id === me || Network.isPlayerConnected(p.id)))
      .map((p) => ({ id: p.id, active: !!p.isTurnActive && !(p.id === me && sent) }));
    if (r.turn !== null && Game.turn !== r.turn) timerPaused = false; // the timer mods unpause each turn
    const wants = new Set(humans.filter((h) => Configuration.getPlayer(h.id)?.wantsPause).map((h) => h.id));
    for (const id of wants) if (!wantedPause.has(id)) player(r, id).pauses++;
    wantedPause = wants;

    const paused = timerPaused || !!Configuration.getGame().isPaused;
    if (sample(r, { turn: Game.turn, humans, paused }, Date.now())) {
      for (const h of humans) noteName(h.id);
      savePlayers(game, age, r.turn, r.players);
      store();
    }
    // The UI can go away as soon as the last player ends the final turn, so don't wait for GameAgeEnded.
    // Not in the final age, which can go on after its progress is complete.
    if (!sent) closed = false;
    else if (!closed && Game.AgeProgressManager.isAgeOver && !Game.AgeProgressManager.isFinalAge) {
      closed = true;
      closeAge();
    }
  }), SAMPLE_MS);
}

if (typeof engine !== "undefined") engine.whenReady.then(init);
