# TODO

Feature plans that build on the decks, the 3D ship model, the turbolift, the bridge and the faster
renderer. The general backlog of ideas lives in [ideas.md](ideas.md); this list is what to build next.

Size: `S` a few hours · `M` a day or two · `L` several days.

## Top picks

- [x] ⭐ **A deck per project** · `L`
  Done: projects get a deck from the `projectDecks` template when their first session comes aboard (4 on
  the Star Destroyer, hanging below the Main Deck), work rooms per project deck, a turbolift hub with a
  deck chooser, deck buttons and R / F through them, decks freed when a project leaves, and the Main Deck
  as the fallback when all are taken. Open:
  - [ ] check the ship model in the browser (where the project decks hang in the outside view)
  - [ ] rooms on a project deck can't be clicked or hovered yet (picking skips them)
  - [ ] a project deck on the Falcon (it has no `projectDecks` yet)

- [x] ⭐ **Bridge command screens** · `M`
  Done: E at a bridge console (or 🛰 Command in the header) opens a *Needs you / Working / Done* board,
  today's spend per model, and 5-hour / 7-day limit gauges plus per-session context from the statusline
  bridge (`npm run install-hooks -- --statusline`). Open:
  - [ ] token counts (not only cost) in the spend gauge
  - [ ] show the gauges on the bridge consoles themselves (glowing bars in the world)

- [x] ⭐ **Approve permission requests on the bridge** · `M`
  Done: the `PermissionRequest` hook (`hooks/office-permission.js`) sends the request to the office and
  the worker waits at the Manager's desk (🔐 on his tag). Press E there or use 🔐 Approvals to choose
  Allow, Always allow (the suggested rule), Deny (with a reason) or Answer in terminal. Decisions need the
  access token and a localhost origin. Open:
  - [ ] check whether the terminal also shows its prompt while the hook waits (undocumented)

## Deck system

- [ ] **Deck status in the outside view** · `S`
  In the Full ship view each deck's hull glows: red when someone there needs you, amber when busy, dark when
  everyone sleeps. The state of every deck at a glance, without going inside.

- [ ] **The lift carries your orders** · `S`
  When you send a prompt or answer a question, the worker visibly rides the lift from the bridge down to
  their room with a "📨 new orders" sign and the beam, so you see your instruction arrive.

- [ ] **Hangar arrivals and departures** · `M`
  New sessions arrive in a shuttle that lands in the Hangar Bay; finished or dismissed sessions leave the same
  way, instead of walking through the airlock.

- [ ] **Layout editor and validator in Settings** · `M`–`L`
  The map format now has decks, lifts, areas and `stack`. Start with a validator: rooms that can't be reached
  from the entrance (following lifts), lifts that don't link two `U` tiles, a missing manager's desk (`.`
  with `R` below in `reception`), rows of unequal length. Then a small editor on top.

- [ ] **More ships** · `S` each
  The layout picker and decks make a new ship mostly a map file: a Republic cruiser, a Death Star segment, a
  space station with its rings as decks and lifts at the hub.

## Using the faster renderer

- [ ] **Cinematic camera mode** · `M`
  An idle or screensaver mode: the camera slowly orbits the full ship and dips into the decks where something
  happens (a report handed in, tests failing), reusing the deck transition. Good on a second monitor or a TV.

- [ ] **Weekly recap on the bridge** · `M`
  The backlog's "wrapped" idea as a report Vader hands you: busiest worker, top tools, longest session, lines
  changed. Reports render Markdown now, so it's mostly gathering the numbers (and keeping history across
  server restarts, see ideas.md).

## Not now

XP, achievements and moodlets (ideas.md) are fun, but they use none of the new pieces and add a lot of
interface. Pick them up after the above.

## Follow-ups from the performance work

- [ ] Profile the deck change again in the browser and confirm the Main Deck no longer stutters. In
  development, frames over 50 ms are logged in the console as `[office] long frame …ms` (Chrome 123+).
- [ ] Compare screenshots before and after for the decorations (now baked once at a fixed resolution), the
  name-tag and bubble shadows (now pre-blurred) and the scan-line glow (now stacked strokes).
