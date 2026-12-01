import falcon from '../map.json';
import starDestroyer from '../map.star-destroyer.json';
import { DEFAULT_ROOM, ROOM_IDS, type RoomId } from '../../../shared/rooms.config';

interface RawMap {
  tileSize: number;
  walkable: string[];
  entrance: number[];
  rooms: Record<string, RoomDef>;
  tiles: string[];
  /** Several decks side by side in the one grid, each a range of columns. Omitted: one deck. */
  decks?: Deck[];
  /** Turbolift pairs [ax, ay, bx, by]: stepping onto one `U` tile takes you to the other. */
  lifts?: number[][];
  /** Labelled floor that belongs to no room (e.g. a hangar): painted on the floor like a room name. */
  areas?: AreaDef[];
  /** Sunken floor [x0, y0, x1, y1] (inclusive tiles), e.g. a bridge's crew pits: drawn recessed, walkable as ever. */
  pits?: Array<[number, number, number, number]>;
  /**
   * The room that stands in for any room this map's main decks don't have (default: openOffice). With
   * project decks the main deck needn't have the work rooms: a project with a deck works there, and one
   * without (all decks taken) works in this room.
   */
  fallbackRoom?: RoomId;
  /** The ship's look: 'imperial' (grey and black, Star Destroyer) or 'freighter' (worn tan, Falcon). */
  theme?: ShipTheme;
  /** Decks that projects get, copied from a template (see map.star-destroyer.json). */
  projectDecks?: {
    count: number;
    /** the Main Deck turbolift pad every project deck's pad links to */
    hub: [number, number];
    /** the template's turbolift pad */
    lift: [number, number];
    /** deck 0's top-left corner in Main Deck tiles and its height [x, y, z]; each next deck adds `step` */
    place: [number, number, number];
    step: [number, number, number];
    rooms: Record<string, RoomDef>;
    areas?: AreaDef[];
    tiles: string[];
  };
}

export type ShipTheme = 'imperial' | 'freighter';

/** The separator in a project deck's room keys: `workshop@3` is deck 3's Dev Room. */
export const DECK_ROOM_SEP = '@';
/** A room on a project deck, or a Main Deck room (plain RoomId). */
export type RoomKey = string;
export const deckRoomKey = (room: RoomId, deck: number): RoomKey => `${room}${DECK_ROOM_SEP}${deck}`;

/** One deck of a ship: the tile columns x0..x1 (inclusive) of the grid. */
export interface Deck {
  id: string;
  label: string;
  x0: number;
  x1: number;
  /**
   * Where the deck sits in the 3D model of the ship: shifted by [dx, dy] tiles and raised z art units
   * (16 = one tile) above the first deck. Omitted: [0, 0, 0].
   */
  stack?: [number, number, number];
  /** A project deck slot (label = the project's name while one is assigned). */
  project?: boolean;
  /**
   * A raised deck's tower footprint [x0, y0, x1, y1] in its own tiles (default: its whole hull): the
   * stepped superstructure under it in the ship model is built up from this.
   */
  tower?: [number, number, number, number];
  /** Domes on the deck's roof in the outside view: [x, y, radius] in its own tiles (shield generators). */
  domes?: Array<[number, number, number]>;
  /** Thrusters glowing at the deck's stern (its left edge) in the outside view: [row, radius] in tiles. */
  engines?: Array<[number, number]>;
}

export interface AreaDef {
  label: string;
  rect: [number, number, number, number];
  /** Show this deck's label instead (an area labelled `{project}` on a project deck). */
  deck?: number;
  /** Lay this room kind's floor instead of corridor grating (an area that is a room in all but name). */
  floor?: RoomId;
}

/** The office layouts you can pick from (Layout in the header). The first one is the default. */
export const LAYOUTS = {
  falcon: { label: 'Millennium Falcon', map: falcon as unknown as RawMap },
  starDestroyer: { label: 'Star Destroyer', map: starDestroyer as unknown as RawMap },
} as const;
export type LayoutId = keyof typeof LAYOUTS;
export const DEFAULT_LAYOUT: LayoutId = 'falcon';

const LAYOUT_KEY = 'claude-office.layout';

/** The layout picked in this browser (falls back to the default). */
export function readLayout(): LayoutId {
  try {
    const v = localStorage.getItem(LAYOUT_KEY);
    if (v && v in LAYOUTS) return v as LayoutId;
  } catch {
    /* storage blocked: use the default */
  }
  return DEFAULT_LAYOUT;
}

export function writeLayout(id: LayoutId) {
  try {
    if (id === DEFAULT_LAYOUT) localStorage.removeItem(LAYOUT_KEY);
    else localStorage.setItem(LAYOUT_KEY, id);
  } catch {
    /* storage blocked: the choice lasts until reload */
  }
}

export type Tile = [x: number, y: number];

export interface RoomDef {
  label: string;
  /** Inclusive wall rectangle [x0, y0, x1, y1]; the interior is strictly inside. */
  rect: [number, number, number, number];
}

export interface OfficeMap {
  w: number;
  h: number;
  tileSize: number;
  tiles: string[];
  /** Rooms by key: every RoomId (Main Deck), plus project decks' rooms as `room@deck` (deckRoomKey). */
  rooms: Record<RoomId, RoomDef> & Record<RoomKey, RoomDef>;
  entrance: Tile;
  /** Tiles where workers stand in each room: next to furniture (desks, shelves, racks...). */
  spots: Record<RoomId, Tile[]> & Record<RoomKey, Tile[]>;
  /** Desk chairs: floor tiles with a desk directly above. Workers sit here first, facing the monitor. */
  seats: Record<RoomId, Tile[]> & Record<RoomKey, Tile[]>;
  /** Other free floor in each room, used when every furniture spot is taken. */
  overflow: Record<RoomId, Tile[]> & Record<RoomKey, Tile[]>;
  at(x: number, y: number): string;
  isWalkable(x: number, y: number): boolean;
  /** Temporarily block floor tiles (holiday decorations), replacing any earlier set. */
  setBlocked(tiles: Tile[]): void;
  /** The room (its RoomId, also on a project deck) a floor tile is in. */
  roomAt(x: number, y: number): RoomId | undefined;
  /** The room key a floor tile is in (`room@deck` on a project deck). */
  roomKeyAt(x: number, y: number): RoomKey | undefined;
  /** The decks, left to right (always at least one). */
  decks: Deck[];
  /** Index into `decks` of the deck column x is on. */
  deckAt(x: number): number;
  /** Index into `decks` of the deck a room (key) is on. */
  deckOfRoom(id: RoomKey): number;
  /** The turbolift tiles linked to (x, y), if (x, y) is a lift (a hub pad links to several decks). */
  linkAt(x: number, y: number): Tile[] | undefined;
  /** Every lift link, both ways, keyed by `y * w + x`. */
  links: Map<number, Tile[]>;
  areas: AreaDef[];
  /** Sunken floor (crew pits), inclusive tile rects [x0, y0, x1, y1]. */
  pits: Array<[number, number, number, number]>;
  /** The ship's look (floors, walls, hull colours). */
  theme: ShipTheme;
  /** Rooms that only exist as aliases here (the map has none of its own): they stand in for `fallback`. */
  isAlias(id: RoomKey): boolean;
}

const FURNITURE_FREE = new Set(['.', 'D', 'E', 'X', 'U', '#', 'V', '%', ' ']);
/** Furniture tall enough to hide someone standing just north of it. */
const TALL = new Set(['B', 'S', 'M', 'K', 'F', 'J', 'W', 'A', 'R', 'Z', 'Y', '#', 'V', '%']); // walls rise too

export function loadMap(layout: LayoutId = DEFAULT_LAYOUT): OfficeMap {
  const raw = LAYOUTS[layout].map;
  raw.tiles.forEach((row, y) => {
    if (row.length !== raw.tiles[0].length) throw new Error(`${layout} map: row ${y} has ${row.length} tiles, expected ${raw.tiles[0].length}`);
  });

  // Project decks: copies of the template, added to the right of the grid with 2 columns of space between.
  const pd = raw.projectDecks;
  const extraDecks: Deck[] = [];
  const extraRooms: Record<RoomKey, RoomDef> = {};
  const extraAreas: AreaDef[] = [];
  const extraLifts: number[][] = [];
  let grid = raw.tiles.map((r) => [...r]);
  if (pd && pd.count > 0) {
    const tw = pd.tiles[0].length;
    const th = pd.tiles.length;
    const ROW0 = 1;
    const baseDecks = raw.decks?.length ?? 1;
    for (let k = 0; k < pd.count; k++) {
      const gx = grid[0].length + 2;
      while (grid.length < ROW0 + th + 1) grid.push([]);
      grid = grid.map((r) => [...r, ...' '.repeat(gx + tw - r.length)].slice(0, gx + tw));
      pd.tiles.forEach((row, y) => [...row].forEach((c, x) => (grid[ROW0 + y][gx + x] = c)));
      const deck = baseDecks + k;
      const [px, py, pz] = pd.place;
      const [sx, sy, sz] = pd.step;
      extraDecks.push({
        id: `project${k}`, label: `Project deck ${k + 1}`, x0: gx, x1: gx + tw - 1, project: true,
        stack: [px + k * sx - gx, py + k * sy - ROW0, pz + k * sz],
      });
      for (const [id, r] of Object.entries(pd.rooms)) {
        const [x0, y0, x1, y1] = r.rect;
        extraRooms[deckRoomKey(id as RoomId, deck)] = { label: r.label, rect: [gx + x0, ROW0 + y0, gx + x1, ROW0 + y1] };
      }
      for (const a of pd.areas ?? []) {
        const [x0, y0, x1, y1] = a.rect;
        extraAreas.push({ label: a.label, rect: [gx + x0, ROW0 + y0, gx + x1, ROW0 + y1], deck: a.label === '{project}' ? deck : undefined });
      }
      extraLifts.push([pd.hub[0], pd.hub[1], gx + pd.lift[0], ROW0 + pd.lift[1]]);
    }
  }
  const tiles: string[] = grid.map((r) => r.join(''));
  const h = tiles.length;
  const w = tiles[0].length;
  const walkable = new Set<string>(raw.walkable);
  const at = (x: number, y: number) => (x >= 0 && y >= 0 && x < w && y < h ? tiles[y][x] : '#');
  let blocked = new Set<string>();
  const isWalkable = (x: number, y: number) => walkable.has(at(x, y)) && !blocked.has(`${x},${y}`);
  const setBlocked = (tiles: Tile[]) => {
    blocked = new Set(tiles.map(([x, y]) => `${x},${y}`));
  };

  const rooms = {} as OfficeMap['rooms'];
  const rawRooms = raw.rooms;
  const fallback: RoomId = raw.fallbackRoom ?? DEFAULT_ROOM;
  // rooms only the project decks have are expected missing on the main decks (no warning for those)
  const onProjectDecks = new Set(Object.keys(pd?.rooms ?? {}));
  for (const id of ROOM_IDS) {
    if (rawRooms[id]) rooms[id] = rawRooms[id];
    else if (!onProjectDecks.has(id)) console.warn(`${layout} map has no room "${id}"; those workers will use "${fallback}"`);
  }
  if (!rooms[fallback]) throw new Error(`${layout} map must define its fallback room "${fallback}"`);
  for (const id of ROOM_IDS) rooms[id] ??= rooms[fallback];
  Object.assign(rooms, extraRooms);
  /** Every real room (no aliases), with its key. */
  const realRooms: Array<[RoomKey, RoomDef]> = [
    ...ROOM_IDS.filter((id) => rawRooms[id]).map((id) => [id, rawRooms[id]] as [RoomKey, RoomDef]),
    ...Object.entries(extraRooms),
  ];

  const roomKeyAt = (x: number, y: number): RoomKey | undefined => {
    for (const [key, r] of realRooms) {
      const [x0, y0, x1, y1] = r.rect;
      if (x > x0 && x < x1 && y > y0 && y < y1) return key;
    }
    return undefined;
  };
  const roomAt = (x: number, y: number): RoomId | undefined => roomKeyAt(x, y)?.split(DECK_ROOM_SEP)[0] as RoomId | undefined;

  const nearDoor = (x: number, y: number) => {
    for (let dy = -1; dy <= 1; dy++)
      for (let dx = -1; dx <= 1; dx++) {
        const c = at(x + dx, y + dy);
        if (c === 'D' || c === 'E' || c === 'X' || c === 'U') return true;
      }
    return false;
  };
  const nextToFurniture = (x: number, y: number) =>
    [[1, 0], [-1, 0], [0, 1], [0, -1]].some(([dx, dy]) => !FURNITURE_FREE.has(at(x + dx, y + dy)));

  const spots = {} as OfficeMap['spots'];
  const overflow = {} as OfficeMap['overflow'];
  const seats = {} as OfficeMap['seats'];
  for (const id of [...ROOM_IDS, ...Object.keys(extraRooms)]) {
    const [x0, y0, x1, y1] = rooms[id].rect;
    const good: Tile[] = [];
    const other: Tile[] = [];
    for (let y = y0 + 1; y < y1; y++)
      for (let x = x0 + 1; x < x1; x++) {
        if (at(x, y) !== '.' || nearDoor(x, y)) continue;
        // Standing right behind something tall hides you (3/4 view), so those tiles are a last resort.
        const hidden = TALL.has(at(x, y + 1));
        (nextToFurniture(x, y) && !hidden ? good : other).push([x, y]);
      }
    seats[id] = good.filter(([x, y]) => at(x, y - 1) === 'd');
    spots[id] = good.length ? good : other;
    overflow[id] = good.length ? other : [];
  }

  // copies, so labels can change (a project deck shows its project's name) without touching the JSON
  const decks: Deck[] = [
    ...(raw.decks?.length ? raw.decks.map((d) => ({ ...d })) : [{ id: 'main', label: 'Main Deck', x0: 0, x1: w - 1 }]),
    ...extraDecks,
  ];
  const deckAt = (x: number) => {
    const i = decks.findIndex((d) => x >= d.x0 && x <= d.x1);
    return i < 0 ? 0 : i;
  };
  const deckOfRoom = (id: RoomKey) => deckAt((rooms[id] ?? rooms[fallback]).rect[0] + 1);

  const links = new Map<number, Tile[]>();
  const link = (a: Tile, b: Tile) => {
    const k = a[1] * w + a[0];
    links.set(k, [...(links.get(k) ?? []), b]);
  };
  for (const l of [...(raw.lifts ?? []), ...extraLifts]) {
    const [ax, ay, bx, by] = l;
    if (at(ax, ay) !== 'U' || at(bx, by) !== 'U') {
      console.warn(`${layout} map: lift ${l.join(',')} must link two U tiles`);
      continue;
    }
    link([ax, ay], [bx, by]);
    link([bx, by], [ax, ay]);
  }
  const linkAt = (x: number, y: number) => (x >= 0 && y >= 0 && x < w && y < h ? links.get(y * w + x) : undefined);

  return {
    w, h, tileSize: raw.tileSize, tiles, rooms, entrance: [raw.entrance[0], raw.entrance[1]], spots, seats, overflow,
    at, isWalkable, setBlocked, roomAt, roomKeyAt, decks, deckAt, deckOfRoom, linkAt, links, areas: [...(raw.areas ?? []), ...extraAreas],
    pits: (raw.pits ?? []).map((p) => [p[0], p[1], p[2], p[3]] as [number, number, number, number]),
    theme: raw.theme ?? (layout === 'starDestroyer' ? 'imperial' : 'freighter'),
    isAlias: (id: RoomKey) => !extraRooms[id] && !rawRooms[id],
  };
}

/** Small deterministic hash, used for stable per-tile / per-worker variation. */
export function hash(...parts: Array<string | number>): number {
  let h = 2166136261;
  for (const p of parts) {
    const s = String(p);
    for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
    h = Math.imul(h ^ 0x9e3779b9, 16777619);
  }
  return h >>> 0;
}
