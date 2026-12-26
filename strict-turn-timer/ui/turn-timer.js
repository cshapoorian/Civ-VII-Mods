// Strict turn timer: the shared turn timer, except that at 0:00 it ends your turn instead of counting overtime.
// Every client runs its own countdown; changes travel as "!timer ..." chat messages.
// Commands carry absolute values (pause 87, set 120) so applying one twice
// (locally, then again when the chat echoes it back) is harmless.

const PREFIX = "!timer";
const WARN_AT_MS = 15000;
const FLASH_AT_MS = 5000;
const PRECISE_MS = 10000; // show milliseconds below this
const HOLD_MS = 3000; // minimum time the final time stays on screen after everyone ends the turn
const RETRY_MS = 1000; // how often to end the turn again if the player takes it back
const STORE_KEY = "strict-turn-timer";
const MIN_S = 10;
const MAX_S = 86400;

export function createTimer(now, saved = {}) {
  const duration = parseDuration(String(saved.duration)) ?? 120;
  return restart({ duration, enabled: saved.enabled !== false }, now);
}

// Stops at zero: there is no overtime, because the turn ends.
export function remaining(t, now) {
  return Math.max(0, t.paused ? t.pausedLeft : t.endsAt - now);
}

// What the clock shows: the frozen end-of-turn time while held, otherwise the live countdown.
export function shown(t, now) {
  return held(t, now) ? t.hold.left : remaining(t, now);
}

// True from the end of a turn until the next one begins, and for at least HOLD_MS.
export function held(t, now) {
  return !!t.hold && (t.hold.waiting || now < t.hold.until);
}

function restart(t, now) {
  return { ...t, paused: false, endsAt: now + t.duration * 1000, second: null, ended: false, nextTry: 0 };
}

// "90" or "1:30" -> seconds; null if malformed or out of range.
export function parseDuration(text) {
  const m = /^\s*(?:(\d{1,4}):([0-5]\d)|(\d{1,5}))\s*$/.exec(text ?? "");
  if (!m) return null;
  const s = m[3] !== undefined ? Number(m[3]) : Number(m[1]) * 60 + Number(m[2]);
  return s >= MIN_S && s <= MAX_S ? s : null;
}

// Chat text comes from other players, so anything malformed is ignored.
export function parse(text) {
  const [prefix, op, ...args] = String(text ?? "").trim().split(/\s+/);
  const arg = args[0];
  if (prefix?.toLowerCase() !== PREFIX || !op) return null;
  const o = op.toLowerCase();
  if (o === "set") {
    const n = parseDuration(arg);
    return n === null ? null : { op: o, n };
  }
  if (o === "start" || o === "stop" || o === "hello") return { op: o };
  // Host's full state: sync <duration s> <enabled 0|1> <left ms> <paused 0|1>
  if (o === "sync") {
    const [d, e, l, p] = args;
    const duration = parseDuration(d);
    const left = Number(l);
    const bit = (v) => v === "1" || v === "0";
    if (duration === null || !bit(e) || !bit(p) || !Number.isFinite(left) || Math.abs(left) > MAX_S * 1000) return null;
    return { op: o, duration, enabled: e === "1", left, paused: p === "1" };
  }
  if (o === "pause" || o === "resume") {
    if (arg === undefined) return { op: o };
    const n = Number(arg);
    return Number.isFinite(n) && Math.abs(n) <= MAX_S ? { op: o, n } : null;
  }
  return null;
}

export function apply(t, cmd, now) {
  const left = remaining(t, now);
  switch (cmd.op) {
    case "turn":
      // The game also reports a turn "beginning" when a player un-readies or a unit gets moves back mid-turn.
      if (cmd.turn === t.turn) return t;
      return restart({ ...t, turn: cmd.turn, hold: t.hold && { ...t.hold, waiting: false } }, now);
    case "turnend": return held(t, now) ? t : { ...t, hold: { left, until: now + HOLD_MS, waiting: true } };
    case "start": return restart({ ...t, enabled: true }, now);
    case "stop": return { ...t, enabled: false };
    case "pause": return { ...t, paused: true, pausedLeft: cmd.n !== undefined ? cmd.n * 1000 : left };
    case "resume": return { ...t, paused: false, endsAt: now + (cmd.n !== undefined ? cmd.n * 1000 : left) };
    case "set": return { ...t, duration: cmd.n }; // takes effect next turn
    case "sync": {
      const s = { ...t, duration: cmd.duration, enabled: cmd.enabled, paused: cmd.paused };
      return cmd.paused ? { ...s, pausedLeft: cmd.left } : { ...s, endsAt: now + cmd.left };
    }
  }
  return t;
}

// Returns [timer, events]; "warn" fires on each of the last 15 seconds, "end" once at zero,
// "endturn" at zero and every second after, so a turn that is taken back is ended again.
export function tick(t, now) {
  if (!t.enabled || t.paused || held(t, now)) return [t, []];
  const left = remaining(t, now);
  const events = [];
  const second = Math.ceil(left / 1000);
  const ended = left <= 0;
  if (left > 0 && left <= WARN_AT_MS && second !== t.second) events.push("warn");
  if (ended && !t.ended) events.push("end");
  const tryEnd = ended && now >= t.nextTry;
  if (tryEnd) events.push("endturn");
  return [{ ...t, second, ended, nextTry: tryEnd ? now + RETRY_MS : t.nextTry }, events];
}

// True for the first half of each of the last 5 seconds.
export function flashing(t, now) {
  const left = remaining(t, now);
  return t.enabled && !t.paused && !held(t, now) && left > 0 && left <= FLASH_AT_MS && (FLASH_AT_MS - left) % 1000 < 500;
}

// m:ss, or m:ss.mmm from the last 10 seconds on (including overtime, shown as -m:ss.mmm).
export function format(ms) {
  const precise = ms < PRECISE_MS;
  const abs = Math.abs(ms);
  const s = precise ? Math.floor(abs / 1000) : Math.ceil(abs / 1000);
  const text = `${ms < 0 ? "-" : ""}${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
  return precise ? `${text}.${String(Math.floor(abs % 1000)).padStart(3, "0")}` : text;
}

// Splits format() output so the clock can keep m:ss still while the sign and milliseconds come and go.
export function clockParts(text) {
  const [, sign, main, ms] = /^(-?)(\d+:\d+)(.*)$/.exec(text);
  return { sign, main, ms };
}

// ---- In-game glue (skipped when loaded outside the game, e.g. by tests) ----

if (typeof engine !== "undefined") engine.whenReady.then(init);

const GOLD = "#e5d2ac";
const GOLD_LINE = "rgba(194,163,107,0.55)";
const PANEL_BG = "rgba(12,16,28,0.55)";
const OVER_BG = "#2f7d4f";
const FLASH_BG = "#c0271a";

// Civ's localStorage misbehaves with more than one key: reads can return another key's value, even for a missing key.
// So mods share a single "modSettings" key. Never read any other key, or its contents could be the whole shared entry.
export function readShared() {
  localStorage.removeItem(STORE_KEY); // left by earlier versions
  const text = localStorage.getItem("modSettings");
  // Unreadable isn't the same as empty: writing now would erase other mods' settings.
  if (text === null && localStorage.length > 0) throw new Error("shared mod storage can't be read");
  return JSON.parse(text ?? "{}");
}

function init() {
  let saved = {};
  try { saved = readShared()[STORE_KEY] ?? {}; } catch (e) { /* first run or storage unavailable */ }
  let t = createTimer(Date.now(), saved);
  let pos = Number.isFinite(saved.pos?.x) && Number.isFinite(saved.pos?.y) ? saved.pos : null;
  let scale = Number.isFinite(saved.scale) ? Math.min(3, Math.max(0.6, saved.scale)) : 1;

  // Sizes inside are in em, so changing the root font-size resizes the whole panel.
  const root = document.createElement("div");
  root.className = "font-body";
  root.style.cssText = "position:absolute;top:5rem;left:50%;transform:translateX(-50%);z-index:1000;" +
    "pointer-events:auto;background-color:" + PANEL_BG + ";border:1px solid " + GOLD_LINE + ";" +
    "border-radius:0.3em;padding:0.4em 0.9em;color:#d8d2c4;" +
    "display:flex;flex-direction:column;align-items:center;";
  const applyScale = () => { root.style.fontSize = `${0.9 * scale}rem`; };
  applyScale();

  const clock = document.createElement("div");
  clock.className = "font-title";
  clock.style.cssText = "font-size:2.1em;min-width:7.2em;display:flex;justify-content:center;";
  // m:ss is centred; the sign and milliseconds hang off its sides, so they never move it.
  const clockMain = document.createElement("div");
  clockMain.style.cssText = "position:relative;display:flex;flex-direction:row;";
  const clockDigits = document.createElement("div");
  clockDigits.style.cssText = "display:flex;flex-direction:row;";
  const clockLeft = document.createElement("div");
  clockLeft.style.cssText = "position:absolute;top:0;bottom:0;right:100%;width:1.6em;display:flex;flex-direction:row;align-items:center;justify-content:flex-end;";
  // Drawn, because the title font's "II" reads as a Roman numeral.
  const pauseIcon = document.createElement("div");
  pauseIcon.style.cssText = "display:none;flex-shrink:0;box-sizing:content-box;width:0.14em;height:0.65em;margin-right:0.3em;" +
    "border-style:solid;border-width:0 0.12em;";
  const clockSign = document.createElement("div");
  clockSign.style.cssText = "display:flex;flex-direction:row;";
  clockLeft.append(pauseIcon, clockSign);
  const clockMs = document.createElement("div");
  clockMs.style.cssText = "position:absolute;top:0;left:100%;width:2.4em;display:flex;flex-direction:row;";
  clockMain.append(clockDigits, clockLeft, clockMs);
  clock.append(clockMain);

  // The title font's digits differ in width, so each character gets a fixed-width cell.
  const setCells = (el, text) => {
    while (el.children.length > text.length) el.removeChild(el.lastChild);
    while (el.children.length < text.length) el.appendChild(document.createElement("div"));
    [...text].forEach((ch, i) => {
      const cell = el.children[i];
      if (cell.textContent === ch) return;
      cell.textContent = ch;
      const width = /\d/.test(ch) ? "0.68em" : /[A-Z]/.test(ch) ? "auto" : "0.3em";
      cell.style.cssText = `width:${width};flex-shrink:0;text-align:center;`;
    });
  };

  const row = document.createElement("div");
  row.style.cssText = "position:relative;display:flex;flex-direction:row;align-items:center;margin-top:0.3em;";

  const lenLabel = document.createElement("div");
  lenLabel.textContent = "Turn";
  lenLabel.style.cssText = "margin-right:0.35em;";

  const input = document.createElement("input");
  input.type = "text";
  input.setAttribute("consume-keyboard-input", "true"); // keep typing from triggering map hotkeys
  input.style.cssText = "width:4em;text-align:center;color:" + GOLD + ";background-color:rgba(0,0,0,0.35);" +
    "border:1px solid " + GOLD_LINE + ";border-radius:0.2em;padding:0.05em 0.2em;font-size:1em;";

  const btn = (label, onClick) => {
    const b = document.createElement("div");
    b.className = "font-title";
    b.textContent = label;
    b.style.cssText = "margin-left:0.4em;padding:0.05em 0.55em;color:" + GOLD + ";border:1px solid " + GOLD_LINE + ";" +
      "border-radius:0.2em;font-size:0.83em;text-transform:uppercase;letter-spacing:0.05em;";
    b.addEventListener("mouseenter", () => { b.style.backgroundColor = "rgba(194,163,107,0.25)"; });
    b.addEventListener("mouseleave", () => { b.style.backgroundColor = "transparent"; });
    b.addEventListener("click", onClick);
    return b;
  };
  const leftS = () => (remaining(t, Date.now()) / 1000).toFixed(3);
  const pauseBtn = btn("Pause", () => send(t.paused ? `resume ${leftS()}` : `pause ${leftS()}`));
  const stopBtn = btn("Reset", () => send(t.enabled ? "stop" : "start"));

  // Covers the controls row between turns, so the panel doesn't change size.
  const over = document.createElement("div");
  over.className = "font-title";
  over.textContent = "Turn over";
  over.style.cssText = "position:absolute;top:0;left:0;right:0;bottom:0;display:none;align-items:center;justify-content:center;" +
    "color:#ffffff;background-color:" + OVER_BG + ";text-transform:uppercase;letter-spacing:0.1em;";

  const grip = document.createElement("div");
  grip.style.cssText = "position:absolute;right:-0.3em;bottom:-0.3em;width:1.1em;height:1.1em;" +
    "border-right:2px solid " + GOLD_LINE + ";border-bottom:2px solid " + GOLD_LINE + ";";

  row.append(lenLabel, input, pauseBtn, stopBtn, over);
  root.append(clock, row, grip);
  document.body.appendChild(root);

  // Covers the screen during a drag: over the bare map, the panel can stop getting mouse movement.
  const shield = document.createElement("div");
  shield.style.cssText = "position:absolute;top:0;left:0;width:100%;height:100%;z-index:1001;pointer-events:auto;display:none;";
  document.body.appendChild(shield);

  function commitInput() {
    const n = parseDuration(input.value);
    if (n !== null && n !== t.duration) send(`set ${n}`);
    input.value = format(t.duration * 1000);
  }
  input.addEventListener("keyup", (e) => {
    if (e.code === "Enter") input.blur();
    if (e.code === "Escape") { input.value = format(t.duration * 1000); input.blur(); }
  });
  input.addEventListener("blur", commitInput);

  // Drag from anywhere on the panel except its controls; resize from the right edge, bottom edge or corner.
  let drag = null;
  let resize = null;
  function place(x, y, w = root.offsetWidth, h = root.offsetHeight) {
    x = Math.max(0, Math.min(x, window.innerWidth - w));
    y = Math.max(0, Math.min(y, window.innerHeight - h));
    root.style.left = `${x}px`;
    root.style.top = `${y}px`;
    root.style.transform = "none";
    pos = { x, y };
  }
  root.addEventListener("mousedown", (e) => {
    if ([input, pauseBtn, stopBtn].includes(e.target)) return;
    const r = root.getBoundingClientRect();
    const edge = r.height * 0.15;
    const right = e.target === grip || e.clientX >= r.right - edge;
    const bottom = e.target === grip || e.clientY >= r.bottom - edge;
    shield.style.display = "block";
    if (right || bottom) {
      place(r.left, r.top); // pin the top-left corner; a centred panel would grow both ways
      resize = { x: e.clientX, y: e.clientY, w: right ? r.width : 0, h: bottom ? r.height : 0, r, scale };
      return;
    }
    drag = { dx: e.clientX - r.left, dy: e.clientY - r.top };
  });
  window.addEventListener("mousemove", (e) => {
    if (drag) place(e.clientX - drag.dx, e.clientY - drag.dy);
    if (resize) {
      // Project the mouse movement onto the panel's diagonal (or onto the one edge being dragged).
      const { x, y, w, h, r } = resize;
      const grow = ((e.clientX - x) * w + (e.clientY - y) * h) / (w * w + h * h);
      scale = Math.min(3, Math.max(0.6, resize.scale * (1 + grow)));
      applyScale();
      const ratio = scale / resize.scale;
      place(r.left, r.top, r.width * ratio, r.height * ratio); // shift inward if it would grow past the screen edge
    }
  }, true);
  const release = () => {
    if (!drag && !resize) return;
    drag = resize = null;
    shield.style.display = "none";
    save();
  };
  // Capture: some game panels stop these from bubbling, which would leave the drag stuck.
  window.addEventListener("mouseup", release, true);
  // The game's own left-button event, in case the button is released off the UI, over the map.
  window.addEventListener("engine-input", (e) => {
    if (e.detail?.name === "mousebutton-left" && e.detail.status === InputActionStatuses.FINISH) release();
  }, true);
  if (pos) place(pos.x, pos.y);

  function save() {
    try {
      const all = readShared();
      all[STORE_KEY] = { duration: t.duration, enabled: t.enabled, pos, scale };
      localStorage.setItem("modSettings", JSON.stringify(all));
    } catch (e) { /* not fatal */ }
  }

  function run(cmd) {
    t = apply(t, cmd, Date.now());
    save();
    render();
  }

  function broadcast(text) {
    try { Network.sendChat(text, ChatTargetTypes.CHATTARGET_ALL, -1); } catch (e) { /* single player: no chat */ }
  }

  function send(body) {
    const text = `${PREFIX} ${body}`;
    run(parse(text));
    broadcast(text);
  }

  // The host's timer is the reference: anyone loading in asks for it, and the host answers.
  const hostId = () => { try { return Network.getHostPlayerId(); } catch (e) { return -1; } };
  const isHost = () => hostId() === GameContext.localPlayerID;
  const syncText = () =>
    `${PREFIX} sync ${t.duration} ${t.enabled ? 1 : 0} ${Math.round(remaining(t, Date.now()))} ${t.paused ? 1 : 0}`;

  function render() {
    const now = Date.now();
    const left = shown(t, now);
    const turnOver = t.enabled && held(t, now);
    const flash = flashing(t, now);
    root.style.backgroundColor = turnOver ? OVER_BG : flash ? FLASH_BG : PANEL_BG;
    over.style.display = turnOver ? "flex" : "none";
    const { sign, main, ms } = t.enabled ? clockParts(format(left)) : { sign: "", main: "OFF", ms: "" };
    pauseIcon.style.display = t.enabled && t.paused && !turnOver ? "block" : "none";
    setCells(clockSign, sign);
    setCells(clockDigits, main);
    setCells(clockMs, ms);
    const color = turnOver || flash ? "#ffffff" : t.enabled && left <= WARN_AT_MS ? "#ff6a5a" : GOLD;
    clock.style.color = color;
    pauseIcon.style.borderColor = color;
    pauseBtn.textContent = t.paused ? "Resume" : "Pause";
    stopBtn.textContent = t.enabled ? "Reset" : "Start";
    if (document.activeElement !== input) input.value = format(t.duration * 1000);
  }

  engine.on("TurnEnd", () => run({ op: "turnend" }));
  engine.on("LocalPlayerTurnBegin", () => run({ op: "turn", turn: Game.turn }));
  let synced = false;
  engine.on("MultiplayerChat", (data) => {
    const cmd = parse(data?.text);
    if (!cmd) return;
    const fromSelf = data.fromPlayer === GameContext.localPlayerID;
    if (cmd.op === "hello") {
      if (isHost() && !fromSelf) broadcast(syncText());
      return;
    }
    if (cmd.op === "sync" && (fromSelf || data.fromPlayer !== hostId())) return;
    if (cmd.op === "sync") synced = true;
    run(cmd);
  });
  // Listener is registered first, so either the host's announcement or its reply to our hello reaches us.
  let multiplayer = false;
  try { multiplayer = Configuration.getGame().isAnyMultiplayer; } catch (e) { /* treat as single player */ }
  if (multiplayer) broadcast(isHost() ? syncText() : `${PREFIX} hello`);

  function endTurn() {
    // The turn check keeps a leftover zero from the last turn from ending a new one.
    if (Game.turn !== t.turn || !Players.get(GameContext.localPlayerID)?.isTurnActive || GameContext.hasSentTurnComplete()) return;
    UI.Player.deselectAllUnits();
    // Called directly because the End Turn button refuses while units or choices are still waiting.
    GameContext.sendTurnComplete();
  }

  let started = false;
  setInterval(() => {
    if (!started) {
      if (UI.getGameLoadingState() !== UIGameLoadingState.GameStarted) return render();
      started = true;
      // Loading time must not use up the turn, unless the host has already told us the time left.
      if (!synced) t = restart(t, Date.now());
      t = { ...t, turn: Game.turn };
      if (multiplayer && isHost()) broadcast(syncText());
    }
    let events;
    [t, events] = tick(t, Date.now());
    if (events.includes("end")) {
      // Mods can't raise a sound's volume, so two are layered to make the alarm louder.
      UI.sendAudioEvent("turn-timer-warning");
      UI.sendAudioEvent("notif-Declare_War_On_You");
    } else if (events.includes("warn")) UI.sendAudioEvent("turn-timer-countdown");
    if (events.includes("endturn")) endTurn();
    render();
  }, 50);
  render();
}
