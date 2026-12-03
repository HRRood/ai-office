// Checks every office layout (web/src/map*.json) the way the renderer will use it.
// Run: npm run check:maps   (exit code 1 when a layout has errors)
//
// Errors: the map doesn't load (rows of unequal length, a missing fallback room), the entrance isn't an
// E tile, a room has no floor to stand on or can't be reached from the entrance (turbolifts included,
// every project deck copy too), no seat for the Manager (a '.' right above an 'R', away from doors, in
// the reception room), a U pad that links nowhere, tiles outside every deck.
// Warnings: rooms the renderer needs but the main decks don't have (they fall back), no archive terminal
// G, few places to stand in a room.
import { DEFAULT_ROOM, ROOM_IDS } from '../shared/rooms.config';
import { LAYOUTS, loadMap, type LayoutId, type Tile } from '../web/src/engine/map';

let failed = false;

for (const layout of Object.keys(LAYOUTS) as LayoutId[]) {
  const errors: string[] = [];
  const warnings: string[] = [];
  let map;
  try {
    map = loadMap(layout);
  } catch (e) {
    console.log(`✗ ${layout}: does not load: ${(e as Error).message}`);
    failed = true;
    continue;
  }
  const { w, h } = map;
  const at = map.at;

  // the entrance and reachability (flood fill from the entrance through walkable tiles and lifts)
  const [ex, ey] = map.entrance;
  if (at(ex, ey) !== 'E') errors.push(`entrance ${ex},${ey} is '${at(ex, ey)}', not an E tile`);
  const seen = new Uint8Array(w * h);
  const queue: Tile[] = [[ex, ey]];
  seen[ey * w + ex] = 1;
  while (queue.length) {
    const [x, y] = queue.pop()!;
    for (const [nx, ny] of [[x + 1, y], [x - 1, y], [x, y + 1], [x, y - 1], ...(map.linkAt(x, y) ?? [])] as Tile[]) {
      if (nx < 0 || ny < 0 || nx >= w || ny >= h || seen[ny * w + nx] || !map.isWalkable(nx, ny)) continue;
      seen[ny * w + nx] = 1;
      queue.push([nx, ny]);
    }
  }

  // rooms: real ones (not stand-ins) need floor to stand on, reachable
  const rooms = Object.keys(map.rooms).filter((k) => !map.isAlias(k));
  const summary: string[] = [];
  for (const key of rooms) {
    const spots = map.spots[key] ?? [];
    const reach = spots.filter(([x, y]) => seen[y * w + x]).length;
    if (!spots.length) errors.push(`room ${key} has no floor to stand on (needs '.' tiles inside, away from doors)`);
    else if (!reach) errors.push(`room ${key} can't be reached from the entrance`);
    else if (reach < spots.length) warnings.push(`room ${key}: ${spots.length - reach} of ${spots.length} spots unreachable`);
    if (spots.length && spots.length < 4) warnings.push(`room ${key} has only ${spots.length} places to stand`);
    if (!key.includes('@')) summary.push(`${key}(${spots.length})`);
  }

  // rooms the renderer relies on
  const real = (id: string) => !map.isAlias(id);
  if (!real('reception')) errors.push('no reception room (the Manager sits there)');
  else {
    const [x0, y0, x1, y1] = map.rooms.reception.rect;
    const nearDoor = (x: number, y: number) => [-1, 0, 1].some((dx) => [-1, 0, 1].some((dy) => 'DEU'.includes(at(x + dx, y + dy))));
    let seat = false;
    // behind an east-west desk (a '.' right above an 'R'), or east of a north-south one (a '.' right of an
    // 'R' that has another 'R' above or below it)
    for (let x = x1 - 1; x > x0; x--)
      for (let y = y0 + 1; y < y1; y++) {
        if (at(x, y) !== '.' || nearDoor(x, y)) continue;
        if (at(x, y + 1) === 'R' || (at(x - 1, y) === 'R' && (at(x - 1, y - 1) === 'R' || at(x - 1, y + 1) === 'R'))) seat = true;
      }
    if (!seat) errors.push("reception: no seat for the Manager (a '.' right above an 'R', or right of a north-south run of 'R', away from doors)");
  }
  for (const [id, what] of [['dorm', 'the guard and the sleepers'], ['lounge', 'idle crew and the evening cantina'], ['archive', 'the settings terminal']] as const)
    if (!real(id)) warnings.push(`no ${id} room (${what}): stands in with the fallback room`);
  if (real('archive')) {
    const [x0, y0, x1, y1] = map.rooms.archive.rect;
    let g = false;
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) if (at(x, y) === 'G') g = true;
    if (!g) warnings.push("archive has no terminal 'G' (press E there for Claude settings)");
  }
  const missingWork = ROOM_IDS.filter((id) => !real(id) && !rooms.some((k) => k.startsWith(`${id}@`)) && id !== DEFAULT_ROOM);
  if (missingWork.length) warnings.push(`no room anywhere for: ${missingWork.join(', ')} (they fall back)`);

  // House rule: wherever a deck has both a Dev Room and a Server Room, a secret door ('X') joins them
  // directly (floor of one on one side, floor of the other on the opposite side). See README.
  const keys = Object.keys(map.rooms).filter((k) => !map.isAlias(k));
  for (const dev of keys.filter((k) => k.split('@')[0] === 'workshop')) {
    const srv = dev.replace(/^workshop/, 'serverRoom');
    if (!keys.includes(srv)) continue;
    let joined = false;
    for (let y = 0; y < h && !joined; y++)
      for (let x = 0; x < w && !joined; x++) {
        if (at(x, y) !== 'X') continue;
        for (const [dx, dy] of [[1, 0], [0, 1]]) {
          const a = map.roomKeyAt(x - dx, y - dy);
          const b = map.roomKeyAt(x + dx, y + dy);
          if ((a === dev && b === srv) || (a === srv && b === dev)) joined = true;
        }
      }
    if (!joined) errors.push(`${dev} and ${srv}: no secret door 'X' between the Dev Room and the Server Room (house rule)`);
  }

  // lifts, decks
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const c = at(x, y);
      if (c === 'U' && !(map.linkAt(x, y)?.length)) errors.push(`turbolift pad ${x},${y} links nowhere (add it to "lifts")`);
      if (c !== ' ' && !map.decks.some((d) => x >= d.x0 && x <= d.x1)) errors.push(`tile ${x},${y} '${c}' is outside every deck`);
    }

  const status = errors.length ? '✗' : '✓';
  console.log(`${status} ${layout}: ${w}x${h}, decks ${map.decks.map((d) => d.id).join('/')}, rooms ${summary.join(' ')}`);
  for (const e of errors) console.log(`    error: ${e}`);
  for (const wn of warnings) console.log(`    warning: ${wn}`);
  if (errors.length) failed = true;
}

process.exit(failed ? 1 : 0);
