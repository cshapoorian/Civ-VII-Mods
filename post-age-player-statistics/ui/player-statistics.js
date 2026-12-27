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
const HAIRLINE = "rgba(194,163,107,0.18)";
const TEXT = "#e8e1d3";
const MUTED = "#a39c8e";
const ROW = "display:flex;flex-direction:row;align-items:center;";
const COLUMN = "display:flex;flex-direction:column;";
const LINE = "white-space:nowrap;overflow:hidden;text-overflow:ellipsis;";
const PAGES = ["Turn times", "Actions", "Awards"];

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

  let shown = null; // { age, final, whole, page }
  const root = document.createElement("div");
  root.className = "font-body";
  // The height is fixed so the window doesn't jump between pages.
  root.style.cssText = "position:absolute;top:50%;left:50%;transform:translate(-50%,-50%);z-index:1100;pointer-events:auto;display:none;" +
    "flex-direction:column;box-sizing:border-box;width:66rem;max-width:94vw;height:44rem;max-height:92vh;padding:1.8rem 3rem 1.6rem;" +
    `font-size:1rem;color:${TEXT};background-image:linear-gradient(to bottom, #1d2130 0%, #0d1019 100%);border:1px solid ${GOLD_LINE};`;
  document.body.appendChild(root);

  const add = (parent, css, text) => {
    const el = document.createElement("div");
    el.style.cssText = css;
    if (text !== undefined) el.textContent = text;
    parent.appendChild(el);
    return el;
  };
  const addTitle = (parent, css, text) => {
    const el = add(parent, css, text);
    el.className = "font-title";
    return el;
  };
  const addButton = (parent, label, onClick) => {
    const b = addTitle(parent, `margin-left:1rem;padding:0.4rem 1.4rem;color:${GOLD};border:1px solid ${GOLD_LINE};`, label);
    b.addEventListener("mouseenter", () => { b.style.backgroundColor = "rgba(194,163,107,0.25)"; });
    b.addEventListener("mouseleave", () => { b.style.backgroundColor = "transparent"; });
    b.addEventListener("click", onClick);
  };
  const addDiamond = (parent, css, fill, line) =>
    add(parent, `flex:none;box-sizing:border-box;width:0.7rem;height:0.7rem;transform:rotate(45deg);background-color:${fill};border:1px solid ${line};${css}`);

  const nameOf = (id) => game.names[id] ?? `Player ${Number(id) + 1}`;
  function addPlayer(parent, css, id) {
    let fill = GOLD;
    try { fill = UI.Player.getPrimaryColorValueAsString(Number(id)) || GOLD; } catch (e) { /* the player is gone */ }
    const el = add(parent, `${ROW}${css}`);
    addDiamond(el, "margin:0 0.8rem 0 0.2rem;", fill, TEXT);
    add(el, `flex:1 1 0;min-width:0;${LINE}`, nameOf(id));
  }

  // Columns are [heading, css]; the heading row and every player row share them.
  function addHeadings(body, columns) {
    const row = add(body, `${ROW}flex:none;padding-bottom:0.5rem;font-size:0.85rem;color:${MUTED};border-bottom:1px solid ${GOLD_LINE};`);
    for (const [text, css] of columns) add(row, css, text);
  }
  const addPlayerRow = (body) => add(body, `${ROW}flex:1 1 0;max-height:5.5rem;border-bottom:1px solid ${HAIRLINE};`);
  const NAME = "width:14rem;flex:none;font-size:1.15rem;";
  const BIG = "width:6rem;flex:none;text-align:right;";
  const SMALL = "width:5.5rem;flex:none;text-align:right;";

  function showTimes(body, players) {
    const plot = "flex:1 1 0;margin:0 5rem;";
    addHeadings(body, [["", NAME], ["Average", BIG], ["Shortest to longest turn, average marked", `${plot}text-align:center;`], ["Total", SMALL], ["Turns", SMALL]]);
    const max = Math.max(1, ...players.map(([, p]) => p.longest)); // 1 so an empty scale can't divide by zero
    const percent = (ms) => 100 * ms / max;
    for (const [id, p] of players) {
      const average = p.time / p.turns;
      const row = addPlayerRow(body);
      addPlayer(row, NAME, id);
      addTitle(row, `${BIG}font-size:1.7rem;color:${GOLD};`, formatMs(average));
      const range = add(row, `${plot}position:relative;height:1.2rem;`);
      const label = `position:absolute;top:0;height:1.2rem;line-height:1.2rem;font-size:0.85rem;color:${MUTED};white-space:nowrap;`;
      add(range, `${label}right:${100 - percent(p.shortest)}%;margin-right:0.6rem;`, formatMs(p.shortest));
      add(range, `position:absolute;top:0.55rem;height:0.1rem;background-color:${GOLD_LINE};left:${percent(p.shortest)}%;width:${percent(p.longest - p.shortest)}%;`);
      addDiamond(range, `position:absolute;top:0.25rem;margin-left:-0.35rem;left:${percent(average)}%;`, GOLD, GOLD);
      add(range, `${label}left:${percent(p.longest)}%;margin-left:0.6rem;`, formatMs(p.longest));
      add(row, SMALL, formatMs(p.time));
      add(row, SMALL, String(p.turns));
    }
  }

  function showActions(body, players) {
    const category = "flex:1 1 0;min-width:0;margin-left:2rem;";
    addHeadings(body, [["", NAME], ["Per turn", BIG], ...["Units", "Cities", "Empire", "Diplomacy"].map((c) => [c, category]),
      ["Fewest", SMALL], ["Most", SMALL], ["Total", SMALL]]);
    const max = Math.max(...players.filter(([, p]) => p.counted).flatMap(([, p]) => CATEGORIES.map((c) => p[c] / p.counted)));
    for (const [id, p] of players) {
      const row = addPlayerRow(body);
      addPlayer(row, NAME, id);
      if (!p.counted) {
        add(row, `flex:1 1 0;margin-left:2rem;color:${MUTED};`, "No actions received. Every player needs the mod.");
        continue;
      }
      addTitle(row, `${BIG}font-size:1.7rem;color:${GOLD};`, (p.actions / p.counted).toFixed(1));
      for (const c of CATEGORIES) {
        const value = p[c] / p.counted;
        const cell = add(row, `${COLUMN}${category}`);
        add(cell, "", value.toFixed(1));
        add(cell, `margin-top:0.3rem;height:0.25rem;background-color:${GOLD};width:${max > 0 ? 100 * value / max : 0}%;`);
      }
      for (const n of [p.fewest, p.most, p.actions]) add(row, SMALL, String(n));
    }
  }

  function showAwards(body, players) {
    const list = awards(Object.fromEntries(players));
    for (let i = 0; i < list.length; i += 4) {
      const row = add(body, `${ROW}flex:1 1 0;max-height:8rem;${i ? `border-top:1px solid ${HAIRLINE};` : ""}`);
      for (const a of list.slice(i, i + 4)) {
        const cell = add(row, `${COLUMN}box-sizing:border-box;width:25%;padding-right:1.2rem;`);
        addTitle(cell, `font-size:1.15rem;color:${GOLD};${LINE}`, a.title);
        addPlayer(cell, "margin-top:0.5rem;font-size:1.05rem;", a.id);
        add(cell, `margin-top:0.45rem;font-size:0.85rem;color:${MUTED};${LINE}`, `${a.why}, ${a.value}`);
      }
    }
  }

  function open(a, final) {
    shown = { age: a, final, whole: false, page: 0 };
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
    const byTime = Object.entries(players).sort(([, a], [, b]) => b.time / b.turns - a.time / a.turns);
    const goTo = (page) => { shown.page = page; render(); };

    addTitle(root, `flex:none;text-align:center;font-size:2.2rem;color:${GOLD};`,
      shown.whole ? "The Whole Game" : `${AGES[shown.age] ?? `Age ${shown.age + 1}`} Age`);
    const rule = add(root, `${ROW}flex:none;margin:0.7rem 0 0.9rem;`);
    add(rule, `flex:1 1 0;height:1px;background-image:linear-gradient(to right, rgba(194,163,107,0) 0%, ${GOLD} 100%);`);
    addDiamond(rule, "margin:0 0.8rem;", "transparent", GOLD);
    add(rule, `flex:1 1 0;height:1px;background-image:linear-gradient(to left, rgba(194,163,107,0) 0%, ${GOLD} 100%);`);

    const tabs = add(root, `${ROW}flex:none;justify-content:center;`);
    PAGES.forEach((label, i) => {
      const on = i === shown.page;
      const tab = addTitle(tabs, `margin:0 1.2rem;padding:0.3rem 0.4rem;font-size:1.1rem;color:${on ? TEXT : MUTED};border-bottom:2px solid ${on ? GOLD : "transparent"};`, label);
      tab.addEventListener("click", () => goTo(i));
    });

    const body = add(root, `${COLUMN}flex:1 1 0;min-height:0;justify-content:center;margin:1.2rem 0;`);
    [showTimes, showActions, showAwards][shown.page](body, byTime);

    const foot = add(root, `${ROW}flex:none;justify-content:flex-end;`);
    if (shown.final && ages.length > 1) addButton(foot, shown.whole ? "This age" : "Whole game", () => { shown.whole = !shown.whole; render(); });
    addButton(foot, "Close", close);
    if (shown.page < PAGES.length - 1) addButton(foot, `Next: ${PAGES[shown.page + 1]}`, () => goTo(shown.page + 1));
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
