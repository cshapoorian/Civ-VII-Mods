# Civ VII Mods

- [Shared Turn Timer](#shared-turn-timer-civ-vii-mod): a turn timer everyone shares
- [Strict Turn Timer](#strict-turn-timer-civ-vii-mod): the same timer, but it ends your turn at 0:00
- [Post-Age Player Statistics](#post-age-player-statistics-civ-vii-mod): turn times, actions and awards, shown when each age ends

Use only one of the timers at a time.

---

# Shared Turn Timer (Civ VII mod)

A turn timer that resets every turn. Anyone can pause it, change it or stop it, and the change reaches every player through multiplayer chat. DO NOT HAVE BOTH ACTIVE IN GAME AT THE SAME TIME

## Install (every player)

Subscribe on the Steam Workshop: **[Shared Turn Timer](https://steamcommunity.com/sharedfiles/filedetails/?id=3863254166)**

Or install it by hand (not both, or you'll have two copies). On Windows, copy the `shared-turn-timer` folder to:

```
%LOCALAPPDATA%\Firaxis Games\Sid Meier's Civilization VII\Mods\
```

Then enable **Shared Turn Timer** under Additional Content → Mods.

## Use

The timer panel starts at the top-centre of the screen. Drag it from any spot that isn't a control, and resize it from the right edge, bottom edge or bottom-right corner. It keeps its position and size.

- In the last 10 seconds, the timer shows milliseconds (`0:09.512`).
- When time runs out, it keeps counting into negatives with milliseconds (`-0:12.345`), so you can see how far over the turn ran.
- When every player has ended the turn, it turns green, says **Turn over** and freezes on the final time until the next turn begins (at least 3 seconds). The new countdown still starts on time.
- To change the turn length, type it into the box as `90` or `1:30` and press Enter. The new length starts next turn.

The panel's controls send chat messages, and you can also type the same commands into chat yourself:

| Command | Effect |
|---|---|
| `!timer pause` / `!timer resume` | Pause or resume the current turn |
| `!timer set 1:30` | Set the turn length as `m:ss` or seconds (minimum 10s). Takes effect next turn |
| `!timer stop` / `!timer start` | Turn the timer off or on. It stays off until someone starts it again |

At 15 seconds left, the time turns red and a tick plays every second. In the last 5 seconds, the panel also flashes red once per second. At 0:00, a louder alarm plays. The timer never ends your turn for you.

The host's timer is the reference. When anyone loads into a multiplayer game, their mod sends `!timer hello` and the host's mod replies with `!timer sync ...` (turn length, on/off, time left, paused). Everyone then matches the host, even after a late join or a reload. Expect a few of these lines in chat when a game loads.

## Test

```
node --test test/*.test.mjs
```

# Strict Turn Timer (Civ VII mod)

Subscribe on the Steam Workshop: **[Strict Turn Timer](https://steamcommunity.com/sharedfiles/filedetails/?id=3863260080)**

A separate mod in `strict-turn-timer`. It looks and works exactly like Shared Turn Timer, with one difference: at 0:00 it ends your turn instead of counting overtime. It does this even if units or choices are still waiting, and again if you take the turn back.

Pausing or stopping the timer also stops it from ending turns. Every player needs the mod, because each copy only ends its own player's turn. Use one timer mod at a time.

---

# Post-Age Player Statistics (Civ VII mod)

Multiplayer only. Records how long each player takes and how much they do every turn, keeps it secret, then shows everyone the numbers and some awards when the age ends. After the final age it also shows totals for the whole game.

- Every player needs the mod. Without it, a player's turn times still show, but not their actions.
- An action is an order that affects the game, such as moving a unit, choosing production or picking a tech. Skipping, sleeping and renaming don't count.
- Paused time doesn't count, whether the pause comes from the game or from either turn timer above. It works with or without a timer.
- When an age ends, each player's copy sends its totals as an `!agestats` chat message.
