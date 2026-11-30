# TODO

Feature plans that build on the decks, the 3D ship model, the turbolift, the bridge and the faster
renderer. The general backlog of ideas lives in [ideas.md](ideas.md); this list is what to build next.

Size: `S` a few hours · `M` a day or two · `L` several days.

## Top picks

- [ ] ⭐ **A deck per project** · `L`
  Each project in `office.projects.json` gets its own deck in the ship model, stacked with `stack`, and its
  workers live there. The Main Deck keeps the shared rooms. Most of the work exists already: decks,
  turbolifts, stacked drawing, deck switching and keybinds. Still to do:
  - generate (or template) a deck per project and place its `stack` so the decks don't overlap
  - route a session's rooms to its project's deck (room ids per deck, or a deck-aware room mapping)
  - a deck button per project, and the R / F keys going through them in height order
  - what to do with a project that has no deck yet (new deck opens, or it falls back to the Main Deck)

- [ ] ⭐ **Bridge command screens** · `M`
  Vader's bridge has two crew pits of consoles that show nothing yet. Turn them into the command center:
  - a *Needs you / Working / Done* board across all sessions
  - cost, token and usage-limit gauges (5-hour and 7-day), from the statusline or OTel data
  - E at a console opens it full size
  This turns the backlog's "Command center view" and "Usage-limit gauges" into one place on the bridge.

- [ ] ⭐ **Approve permission requests on the bridge** · `M`
  A worker waiting for permission rides the turbolift up and waits at Vader's desk; walk up, press E and
  choose Allow or Deny. Uses the `PermissionRequest` hook decision. Needs the page's access token and origin
  checks, like the settings terminal.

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
