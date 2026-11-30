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
}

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
}

export interface AreaDef {
  label: string;
  rect: [number, number, number, number];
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
  rooms: Record<RoomId, RoomDef>;
  entrance: Tile;
  /** Tiles where workers stand in each room: next to furniture (desks, shelves, racks...). */
  spots: Record<RoomId, Tile[]>;
  /** Desk chairs: floor tiles with a desk directly above. Workers sit here first, facing the monitor. */
  seats: Record<RoomId, Tile[]>;
  /** Other free floor in each room, used when every furniture spot is taken. */
  overflow: Record<RoomId, Tile[]>;
  at(x: number, y: number): string;
  isWalkable(x: number, y: number): boolean;
  /** Temporarily block floor tiles (holiday decorations), replacing any earlier set. */
  setBlocked(tiles: Tile[]): void;
  roomAt(x: number, y: number): RoomId | undefined;
  /** The decks, left to right (always at least one). */
  decks: Deck[];
  /** Index into `decks` of the deck column x is on. */
  deckAt(x: number): number;
  /** Index into `decks` of the deck a room is on. */
  deckOfRoom(id: RoomId): number;
  /** The turbolift tile linked to (x, y), if (x, y) is a lift. */
  linkAt(x: number, y: number): Tile | undefined;
  /** Every lift link, both ways, keyed by `y * w + x`. */
  links: Map<number, Tile>;
  areas: AreaDef[];
}

const FURNITURE_FREE = new Set(['.', 'D', 'E', 'X', 'U', '#', 'V', ' ']);
/** Furniture tall enough to hide someone standing just north of it. */
const TALL = new Set(['B', 'S', 'M', 'K', 'F', 'J', 'W', 'A', 'R', 'Z', '#', 'V']); // walls rise too

export function loadMap(layout: LayoutId = DEFAULT_LAYOUT): OfficeMap {
  const raw = LAYOUTS[layout].map;
  const tiles: string[] = raw.tiles;
  const h = tiles.length;
  const w = tiles[0].length;
  tiles.forEach((row, y) => {
    if (row.length !== w) throw new Error(`${layout} map: row ${y} has ${row.length} tiles, expected ${w}`);
  });
  const walkable = new Set<string>(raw.walkable);
  const at = (x: number, y: number) => (x >= 0 && y >= 0 && x < w && y < h ? tiles[y][x] : '#');
  let blocked = new Set<string>();
  const isWalkable = (x: number, y: number) => walkable.has(at(x, y)) && !blocked.has(`${x},${y}`);
  const setBlocked = (tiles: Tile[]) => {
    blocked = new Set(tiles.map(([x, y]) => `${x},${y}`));
  };

  const rooms = {} as Record<RoomId, RoomDef>;
  const rawRooms = raw.rooms;
  for (const id of ROOM_IDS) {
    if (rawRooms[id]) rooms[id] = rawRooms[id];
    else console.warn(`${layout} map has no room "${id}"; those workers will use "${DEFAULT_ROOM}"`);
  }
  if (!rooms[DEFAULT_ROOM]) throw new Error(`${layout} map must define the default room "${DEFAULT_ROOM}"`);
  for (const id of ROOM_IDS) rooms[id] ??= rooms[DEFAULT_ROOM];

  const roomAt = (x: number, y: number): RoomId | undefined => {
    for (const id of ROOM_IDS) {
      const [x0, y0, x1, y1] = rawRooms[id]?.rect ?? [];
      if (x0 === undefined) continue;
      if (x > x0 && x < x1 && y > y0 && y < y1) return id;
    }
    return undefined;
  };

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

  const spots = {} as Record<RoomId, Tile[]>;
  const overflow = {} as Record<RoomId, Tile[]>;
  const seats = {} as Record<RoomId, Tile[]>;
  for (const id of ROOM_IDS) {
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

  const decks: Deck[] = raw.decks?.length ? raw.decks : [{ id: 'main', label: 'Main Deck', x0: 0, x1: w - 1 }];
  const deckAt = (x: number) => {
    const i = decks.findIndex((d) => x >= d.x0 && x <= d.x1);
    return i < 0 ? 0 : i;
  };
  const deckOfRoom = (id: RoomId) => deckAt(rooms[id].rect[0] + 1);

  const links = new Map<number, Tile>();
  for (const l of raw.lifts ?? []) {
    const [ax, ay, bx, by] = l;
    if (at(ax, ay) !== 'U' || at(bx, by) !== 'U') {
      console.warn(`${layout} map: lift ${l.join(',')} must link two U tiles`);
      continue;
    }
    links.set(ay * w + ax, [bx, by]);
    links.set(by * w + bx, [ax, ay]);
  }
  const linkAt = (x: number, y: number) => (x >= 0 && y >= 0 && x < w && y < h ? links.get(y * w + x) : undefined);

  return {
    w, h, tileSize: raw.tileSize, tiles, rooms, entrance: [raw.entrance[0], raw.entrance[1]], spots, seats, overflow,
    at, isWalkable, setBlocked, roomAt, decks, deckAt, deckOfRoom, linkAt, links, areas: raw.areas ?? [],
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
