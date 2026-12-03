// Canvas renderer: owns worker entities, moves them along A* paths, runs the camera,
// and draws the office through the angled orthographic camera of mesh.ts. All camera math goes through
// its constants (ISO_MATRIX, SKEW, ZK, ISO_ZSCALE) and iso()/unIso()/isoOf(); nothing here assumes an angle.
//
// Spaces used below:
//   plan      art units, project() of a world point: (x + SKEW·z, y − ZK·z); the floor is the tile grid
//             (16 per tile).
//   screen    art units, iso(u, v) (= ISO_MATRIX). The camera centre (cx, cy) lives here.
//   device    canvas pixels: ox + screenX * s, oy + screenY * s, with s = the zoom scale.
// World-plane things (floor glows, highlights, animated furniture) are drawn in "plan mode": the canvas
// transform maps plan * s (what px()/py() return) to device px. Billboards (sprites, text, bubbles) are
// drawn in "screen mode" (identity transform) at device points from toScreen()/worldScreen().
import { ENTRANCE_ROOM, SLEEP_ROOM, type RoomId } from '../../../shared/rooms.config';
import { REPORT_ACTION, type SessionState, type WorkerStatus } from '../../../shared/types';
import { displayName, shorten } from '../../../shared/names';
import { Application } from 'pixi.js';
import { deckRoomKey, hash, loadMap, type AreaDef, type LayoutId, type OfficeMap, type RoomKey, type Tile } from './map';
import { PixiCtx } from './pixiCtx';
import { HOLIDAY_INFO, HolidayDecor, currentDate, currentHoliday, giftsUnderTree, santaHat, type DecorView, type Holiday } from './holidays';
import { findPath } from './pathfinding';
import { ARCHETYPES, CHAR_SCALE, SESSION_COLORS, SKINS, SPRITE_FEET, SPRITE_HEAD, SPRITE_UNITS, getSprite, type Dir, type Frame, type Look } from './sprites';
import { DOOR_BOX, DOOR_STEPS, MAX_RISE, RACK_LEDS, STRIP_PAD, WALL_IN, WALL_RISE, doorImage, renderLayers, windowGlass, type MapLayers } from './tiles';
import { JUKE_BANDS, JUKE_RECORD } from './furniture';
import { ART_RES, poly, shade, softShadow, type Pt } from './lowpoly';
import { ISO_MATRIX, ISO_ZSCALE, Mesh, SKEW, ZK, iso, isoOf, unIso, type V3 } from './mesh';

/** UI font stack for every bit of canvas text. */
const UI_FONT = 'Inter, ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif';

/**
 * Cached radial glow sprites ("r,g,b" + falloff), drawn with drawImage + globalAlpha instead of creating
 * a gradient per light per frame. `soft` falls off linearly; `hot` has a bright core.
 */
const glowCache = new Map<string, HTMLCanvasElement>();
function glowSprite(rgb: string, kind: 'soft' | 'hot' = 'soft'): HTMLCanvasElement {
  const key = `${rgb}|${kind}`;
  let c = glowCache.get(key);
  if (!c) {
    c = document.createElement('canvas');
    c.width = c.height = 128;
    const g2 = c.getContext('2d')!;
    const g = g2.createRadialGradient(64, 64, 0, 64, 64, 64);
    g.addColorStop(0, `rgba(${rgb},1)`);
    if (kind === 'hot') {
      g.addColorStop(0.18, `rgba(${rgb},0.7)`);
      g.addColorStop(0.5, `rgba(${rgb},0.18)`);
    }
    g.addColorStop(1, `rgba(${rgb},0)`);
    g2.fillStyle = g;
    g2.fillRect(0, 0, 128, 128);
    glowCache.set(key, c);
  }
  return c;
}

/** One cached contact shadow (full alpha), scaled and faded per character. */
let shadowSprite: HTMLCanvasElement | null = null;
function contactShadow(): HTMLCanvasElement {
  if (!shadowSprite) {
    shadowSprite = document.createElement('canvas');
    shadowSprite.width = 128;
    shadowSprite.height = 64;
    softShadow(shadowSprite.getContext('2d')!, 64, 32, 64, 32, 1);
  }
  return shadowSprite;
}

/** Map sprite-unit coordinates (0..16 across the sprite box) to screen points. */
function unitPts(x: number, y: number, u: number, pts: Array<[number, number]>): Pt[] {
  return pts.map(([a, b]) => [x + a * u, y + b * u]);
}

function hexRgb(hex: string): string {
  const n = parseInt(hex.slice(1), 16);
  return `${n >> 16},${(n >> 8) & 255},${n & 255}`;
}

/** Where a worker's feet stand inside its tile (fraction of a tile, plan x / y). */
const FOOT_X = 0.5;
const FOOT_Y = 0.5;
/** Sub-agent helpers are drawn at 12/16 of full size. */
const SUB_SCALE = 12 / 16;

/**
 * Plan-space lean of a point `z` art units up: (SKEW·z, −ZK·z), as in mesh.ts project(). In this camera
 * both components are negative (things lean up and left in plan).
 */
const leanU = (z: number) => SKEW * z;
const leanV = (z: number) => -ZK * z;
/**
 * A circle of radius r on the floor shows on screen as an axis-aligned ellipse r wide and r·FLOOR_RY
 * tall: ISO_MATRIX is a turn about the vertical followed by a vertical squash, so its top row has unit
 * length and the bottom row's length is the squash. (Drawing it as a screen ellipse keeps line widths
 * and dashes even, which a stroke in plan mode wouldn't.)
 */
const FLOOR_RY = Math.hypot(ISO_MATRIX[1], ISO_MATRIX[3]);
/** Screen-space depth of a tile position (larger = nearer the viewer), for front-most-first ordering. */
const depthOf = (x: number, y: number) => {
  const [, sy] = iso(x, y);
  return sy;
};

/** World → screen for the props built around a character (scaled like the characters themselves). */
const charProj = (v: V3): [number, number] => {
  const [sx, sy] = isoOf(v);
  return [sx * CHAR_SCALE, sy * CHAR_SCALE];
};

/**
 * A vertical fade in `rgb`: transparent at the top, opaque at the bottom (1 x 64 px, cached). Stretched
 * over a rect or through a transform it replaces a linear gradient fill (the WebGL drawing path has no
 * gradients, and a cached image is cheaper on either path).
 */
const fadeCache = new Map<string, HTMLCanvasElement>();
function vFade(rgb: string): HTMLCanvasElement {
  let c = fadeCache.get(rgb);
  if (!c) {
    c = document.createElement('canvas');
    c.width = 1;
    c.height = 64;
    const g = c.getContext('2d')!;
    const grad = g.createLinearGradient(0, 0, 0, 64);
    grad.addColorStop(0, `rgba(${rgb},0)`);
    grad.addColorStop(1, `rgba(${rgb},1)`);
    g.fillStyle = grad;
    g.fillRect(0, 0, 1, 64);
    fadeCache.set(rgb, c);
  }
  return c;
}

/** A radial gradient disc baked once (stops: [offset, "r,g,b", alpha]), drawn with drawImage. */
const discCache = new Map<string, HTMLCanvasElement>();
function radialDisc(key: string, stops: Array<[number, string, number]>): HTMLCanvasElement {
  let c = discCache.get(key);
  if (!c) {
    c = document.createElement('canvas');
    c.width = c.height = 128;
    const g = c.getContext('2d')!;
    const grad = g.createRadialGradient(64, 64, 0, 64, 64, 64);
    for (const [o, rgb, a] of stops) grad.addColorStop(o, `rgba(${rgb},${a})`);
    g.fillStyle = grad;
    g.fillRect(0, 0, 128, 128);
    discCache.set(key, c);
  }
  return c;
}

/**
 * A soft drop shadow under a rounded box (x, y, w, h, corner radius r; device px), looking like a
 * shadowBlur of `blur` px at `alpha` black, without blurring every frame: the shadow of a short box of
 * that height is blurred once and cached, then drawn in three slices with the middle stretched to width.
 */
const pillShadows = new Map<string, { c: HTMLCanvasElement; pad: number; cap: number }>();
function pillShadow(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, blur: number, alpha: number, r = h / 2) {
  const hh = Math.max(2, Math.round(h));
  const rr = Math.max(0, Math.min(Math.round(r), hh >> 1));
  const key = `${hh}|${rr}|${Math.round(blur)}`;
  let s = pillShadows.get(key);
  if (!s) {
    const pad = Math.ceil(blur * 1.5) + 2;
    const cap = rr + pad; // the slices: [0, cap) and [cap + 2, width) are the ends, 2 px in between stretch
    const c = document.createElement('canvas');
    c.width = cap * 2 + 2;
    c.height = hh + pad * 2;
    const g = c.getContext('2d')!;
    // draw the box far off to the left and throw only its shadow onto the canvas
    g.shadowColor = '#000';
    g.shadowBlur = blur;
    g.shadowOffsetX = 10000;
    g.beginPath();
    g.roundRect(pad - 10000, pad, rr * 2 + 2, hh, rr);
    g.fill();
    if (pillShadows.size > 64) pillShadows.clear();
    s = { c, pad, cap };
    pillShadows.set(key, s);
  }
  const { c, pad, cap } = s;
  const k = h / hh; // tiny rounding difference in height
  const dy = y - pad * k;
  const dh = c.height * k;
  const left = x - pad;
  const midW = Math.max(0, w + pad * 2 - cap * 2);
  const a = ctx.globalAlpha;
  ctx.globalAlpha = a * alpha;
  ctx.drawImage(c, 0, 0, cap, c.height, left, dy, cap, dh);
  if (midW > 0) ctx.drawImage(c, cap, 0, 2, c.height, left + cap, dy, midW, dh);
  ctx.drawImage(c, cap + 2, 0, cap, c.height, left + cap + midW, dy, cap, dh);
  ctx.globalAlpha = a;
}

/**
 * Bake a mesh built around a character's feet (world origin) into a SPRITE_UNITS canvas aligned like
 * the character sprites (origin at SPRITE_FEET), so it can be drawn with the same box.
 */
const propCache = new Map<string, HTMLCanvasElement>();
function propSprite(key: string, build: (m: Mesh) => void): HTMLCanvasElement {
  let c = propCache.get(key);
  if (!c) {
    c = document.createElement('canvas');
    c.width = c.height = SPRITE_UNITS * ART_RES;
    const g = c.getContext('2d')!;
    g.scale(ART_RES, ART_RES);
    const m = new Mesh(7);
    build(m);
    m.draw(g, SPRITE_FEET[0], SPRITE_FEET[1], charProj);
    if (propCache.size > 64) propCache.clear();
    propCache.set(key, c);
  }
  return c;
}

/** Office chair seen from behind a typing worker (who faces -y): backrest, post and star base at +y. */
function officeChair(color: string): HTMLCanvasElement {
  return propSprite(`chair:${color}`, (m) => {
    const back = '#2a2f3b';
    m.cylinder(0, 2.6, 0, 2.7, 2.4, 0.45, 5, '#232833', { rot: 0.3, topColor: '#3a4150' });
    m.cylinder(0, 2.6, 0.45, 0.4, 0.4, 3.6, 6, '#1c2029');
    m.box(-3, 2.2, 3.6, 6, 1.3, 5.4, back, { chamfer: 0.5, bevel: 0.45, bevelH: 0.35, topColor: '#444b5c' });
    // a stripe in the session colour across the back of the backrest
    m.face([[-2.1, 3.52, 6.6], [2.1, 3.52, 6.6], [2.1, 3.52, 7.3], [-2.1, 3.52, 7.3]], color, { emissive: true, layer: 1, alpha: 0.75 });
  });
}

/** The manager's high-backed leather chair, behind him (he faces +y). */
function bossChair(): HTMLCanvasElement {
  return propSprite('bosschair', (m) => {
    const frame = '#1c1820';
    const leather = '#3a2a3a';
    m.box(-3.6, -2.6, 0, 7.2, 6, 3.4, frame, { chamfer: 0.6 });
    m.box(-4.6, -4.4, 0, 9.2, 1.8, 15, frame, { chamfer: 0.5, bevel: 0.5, bevelH: 0.4, topColor: '#4a3a4a' });
    // tufted cushions on the front of the back, lit by the room
    for (const [z0, z1] of [[3.6, 7.6], [7.8, 11.4], [11.6, 14.2]]) {
      m.box(-3.8, -2.7, z0, 3.7, 0.5, z1 - z0, leather, { chamfer: 0.2, layer: 1 });
      m.box(0.1, -2.7, z0, 3.7, 0.5, z1 - z0, shade(leather, -0.05), { chamfer: 0.2, layer: 1 });
    }
    for (const [bx, bz] of [[-2, 7.7], [2, 7.7], [-2, 11.5], [2, 11.5]])
      m.ball(bx, -2.1, bz, 0.45, 0.3, 0.45, '#c8a96a', { layer: 2, jitter: 0 });
  });
}

const WALK_SPEED = 4.2; // tiles per second
const STEP_FRAMES = [1, 0, 2, 0] as const; // walk cycle
const FRESH_BUBBLE_MS = 8000; // bubbles fade back after this long
const MIN_ZOOM = 0.5; // 1 = whole office fits; below that you get space around it
/** The outside view lays every deck out side by side, so it may need to zoom out further. */
const MIN_ZOOM_OUTSIDE = 0.2;
const NO_TOWERS: never[] = [];
/** The highest frame rate drawn (see start()). */
const FRAME_CAP_FPS = 60;
const RACK_COLORS = ['88,224,122', '242,209,61', '58,167,224', '232,83,74'];

/**
 * A rack LED (2x2 art units, centred), baked once per colour (`null`: off) at 16 px per unit, leaning with
 * the rack's front face like the live-drawn LED it replaces.
 */
const ledSprites = new Map<string, HTMLCanvasElement>();
function ledSprite(rgb: string | null): HTMLCanvasElement {
  const key = rgb ?? 'off';
  let c = ledSprites.get(key);
  if (!c) {
    const R = 16;
    c = document.createElement('canvas');
    c.width = c.height = 2 * R;
    const g = c.getContext('2d')!;
    g.translate(R, R);
    g.scale(R, R);
    g.transform(1, 0, -SKEW, 1, 0, 0); // on the front face
    const dot = (x: number, y: number, r: number, fill: string) => {
      g.fillStyle = fill;
      g.beginPath();
      g.arc(x, y, r, 0, Math.PI * 2);
      g.fill();
    };
    if (rgb) {
      dot(0, 0, 0.42, `rgb(${rgb})`);
      dot(-0.1, -0.1, 0.17, 'rgba(255,255,255,0.75)');
    } else dot(0, 0, 0.4, 'rgba(16,20,28,0.85)');
    ledSprites.set(key, c);
  }
  return c;
}
/** Back to front: by row, then along the row. */
const byDepth = (a: { x: number; y: number }, b: { x: number; y: number }) => a.y - b.y || a.x - b.x;
const MAX_ZOOM = 6;
const POKE_MS = 650;
/** Rooms where seated workers type at their desk (the code-writing room). */
const TYPING_ROOMS: ReadonlySet<RoomId> = new Set<RoomId>(['workshop']);
const CODE_CHARS = ['{', '}', ';', '<', '>', '(', ')', '=', '/', '[', ']', '*'];
/** After hours, workers with nothing to do head to the cantina (the lounge, transformed). */
const CANTINA: RoomId = 'lounge';
const CANTINA_FROM = 16.5; // 16:30
const CANTINA_UNTIL = 24; // midnight
const BEAT_MS = 480; // ~125 bpm
const NOTE_CHARS = ['♪', '♫', '♩', '♬'];
const DISCO = ['255,80,160', '80,200,255', '255,220,80', '140,255,120'];
/** The Sinterklaas visitor: a non-session character who strolls around during the Sinterklaas period. */
const SINT_ID = 'npc:sint';
/** Roetveegpieten: helpers who stroll around with Sinterklaas and hand out pepernoten. */
const PIETEN = [
  { id: 'npc:piet:0', name: 'Piet', color: '#2f6fd6', skin: '#f1c27d' },
  { id: 'npc:piet:1', name: 'Piet', color: '#d42a2a', skin: '#c68642' },
];
const PIET_LINES = ['Pepernoten! 🍪', 'Wie wil er een cadeautje? 🎁', 'Hup hup! 🏃', 'Waar is de Sint gebleven?', 'Even door de schoorsteen…'];
const PIET_SPEED = 1.1; // a touch quicker than everyone else
/** Holiday visitors keep to the background: short bubbles, long pauses, one hello per worker per 10 min. */
const NPC_BUBBLE_MS = 3200;
const GREET_COOLDOWN_MS = 10 * 60_000;
const VISITORS_KEY = 'claude-office.visitors';
/** The manager: an original armored station commander who sits behind the desk in the manager's office. */
const BOSS_ID = 'npc:boss';
const BOSS_ROOM: RoomId = 'reception';
const BOSS_ASSIGN = [
  (n: string) => `${n}. You have your orders.`,
  (n: string) => `${n}, this task will be finished. On time.`,
  (n: string) => `Report to me when it is done, ${n}.`,
  (n: string) => `${n}… I expect nothing less than perfection.`,
];
const BOSS_IDLE = [
  'Your progress is… insufficient.',
  'This sprint will not slip.',
  'I expect a green build. Today.',
  'The deadline is not a suggestion.',
  'Excuses are not deliverables.',
  'Silence. I am reviewing the metrics.',
];
const BOSS_RECEIVE = [
  (n: string) => `Your report is noted, ${n}.`,
  (n: string) => `${n}. I will review this personally.`,
  (n: string) => `Finally. Leave it on the desk, ${n}.`,
  (n: string) => `Adequate work, ${n}. Dismissed.`,
];
const BOSS_SPEAK_MS = 3000; // lights stay dimmed this long after he speaks
/** The guard: keeps watch over the Sleeping Quarters and fetches sleepers when the Manager asks. */
const GUARD_ID = 'npc:guard';
const GUARD_IDLE = ['All quiet.', 'Lights out means lights out.', 'Nobody sleeps on my watch… except them.', 'Shh. They’re resting.'];
/** What the guard says on his rounds (`where` is the room he's heading to, or the cockpit / a corridor). */
const GUARD_PATROL: Array<(where: string) => string> = [
  (w) => `Checking the ${w}.`,
  (w) => `Patrolling the ${w}.`,
  (w) => `${w[0].toUpperCase()}${w.slice(1)}: secure.`,
  () => 'Nothing to report.',
  () => 'Keep it moving, people.',
];
/** Rest at the post between rounds (ms), and how many stops one round has. */
const GUARD_REST_MS: [number, number] = [20_000, 40_000];
const GUARD_STOPS: [number, number] = [3, 5];
/** The guard's walking pace on patrol, as a fraction of the normal walking speed. */
const GUARD_PATROL_SPEED = 0.4;
/** You: walk around with the arrow keys / WASD and press E to talk to someone. */
export const PLAYER_ID = 'npc:you';
/** Default names of the non-session characters (for the rename card). */
export const NPC_INFO: Record<string, { name: string; role: string }> = {
  'npc:you': { name: 'You', role: 'That\'s you. Walk with the arrow keys / WASD, press E to talk.' },
  'npc:boss': { name: 'The Manager', role: 'Runs the Manager\'s Office, hands out new tasks and collects the reports. Press E next to him to read them, or to wake a sleeper.' },
  'npc:guard': { name: 'Captain Rex', role: 'The guard: watches the Sleeping Quarters, patrols the ship every so often, and fetches sleepers when the Manager sends him.' },
  'npc:sint': { name: 'Sinterklaas', role: 'Holiday visitor (15 Nov – 5 Dec).' },
  'npc:piet:0': { name: 'Piet', role: 'Holiday visitor (15 Nov – 5 Dec).' },
  'npc:piet:1': { name: 'Piet', role: 'Holiday visitor (15 Nov – 5 Dec).' },
};
const PLAYER_SPEED = 4.8; // tiles per second
const TALK_RANGE = 1.8; // tiles
const MOVE_KEYS: Record<string, [number, number]> = {
  ArrowUp: [0, -1], ArrowDown: [0, 1], ArrowLeft: [-1, 0], ArrowRight: [1, 0],
  w: [0, -1], s: [0, 1], a: [-1, 0], d: [1, 0], W: [0, -1], S: [0, 1], A: [-1, 0], D: [1, 0],
};
const isNpc = (id: string) => id.startsWith('npc:');
const SINT_LINES = ['Dag allemaal! 🎁', 'Pepernoten, iemand? 🍪', 'Wat een harde werkers!', 'Heb je je schoen al gezet? 👞'];

export interface Worker {
  id: string;
  sessionId: string;
  isSub: boolean;
  name: string;
  look: Look;
  room: RoomId;
  spot: Tile;
  /** Position in tiles (fractional while walking). */
  x: number;
  y: number;
  path: Tile[];
  dir: Dir;
  /** Distance walked, drives the walk cycle. */
  walked: number;
  status: WorkerStatus;
  action: string;
  actionAt: number;
  /** Walking out; removed on arrival. */
  leaving: boolean;
  /** Moving under keyboard control (the player). */
  moving?: boolean;
  /** Prompts from you waiting in this session's mailbox. */
  mail?: number;
  /** Asleep, and the guard is on the way to wake them. */
  waking?: boolean;
  /** The name before any nickname you gave them. */
  baseName?: string;
  /**
   * Fetching a new task from the Manager: they finish the walk to his desk and stand there for a moment
   * before following the session to its next room (`pendingRoom`). `briefedAt` is when they arrived.
   */
  errand?: { pendingRoom?: RoomId; briefedAt?: number };
  /** When they last stepped out of a turbolift (they fade in and wait a moment on the pad). */
  liftAt?: number;
  /** The player: the lift pad they just arrived on (no ride back until they step off it). */
  liftLock?: Tile;
}

/** A turbolift ride: the rider fades in on the far pad over this long, then walks on. */
const LIFT_MS = 650;
/**
 * Changing decks: how long the transition takes, how far (art units of height) a deck drops away or
 * swoops in from, and how far the camera dollies out halfway (a fraction of the zoom).
 */
const DECK_TRANS_MS = 1250;
const DECK_DROP = 110;
const DECK_DOLLY = 0.2;

const clamp01 = (v: number) => Math.max(0, Math.min(1, v));
const easeInCubic = (t: number) => t * t * t;
const easeOutCubic = (t: number) => 1 - (1 - t) ** 3;
const easeInOutCubic = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2);
/** Ease out with a small overshoot past the end, then settling back. */
const easeOutBack = (t: number) => {
  const c = 1.4;
  return 1 + (c + 1) * (t - 1) ** 3 + c * (t - 1) ** 2;
};

/** How long a worker stands at the Manager's desk to get their new task before heading off. */
const BRIEFING_MS = 2200;

/** What's under the pointer. Worker ids: session id for the main worker, `${sessionId}:${agentId}` for helpers. */
export type Pick = { kind: 'worker'; sessionId: string; workerId: string } | { kind: 'room'; roomId: RoomId } | null;

export interface Selection {
  sessionId: string | null;
  workerId: string | null;
  roomId: RoomId | null;
}

export interface CameraState {
  zoom: number;
  following: string | null;
  /** Index of the deck on view (see `decks`). */
  deck: number;
  /** The outside view: the whole ship, every deck in place. */
  full: boolean;
}

interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Where a worker's name tag and bubble go this frame (after overlap avoidance). */
interface Callout {
  w: Worker;
  head: { x: number; y: number };
  tag: { text: string; fs: number; w: number; h: number };
  bubble?: { text: string; fs: number; w: number; h: number; waiting: boolean; alpha: number };
  box: Rect;
}

export class OfficeRenderer {
  readonly map: OfficeMap;
  /** Baked floor and row strips, one set per deck. */
  private readonly layers: MapLayers[];
  /** Where drawing goes: the canvas, or the offscreen fade canvas while a deck fades in or out. */
  private ctx: CanvasRenderingContext2D;
  private workers = new Map<string, Worker>();
  /** Sliding doors, by row: how far open each one is (0 = shut, 1 = open). */
  private doors = new Map<number, Array<{ x: number; y: number; open: number }>>();
  private doorClock = 0;
  /** "x,y" -> worker id */
  private occupied = new Map<string, string>();
  private raf = 0;
  private last = 0;
  private dpr = 1;
  private synced = false;
  private sel: Selection = { sessionId: null, workerId: null, roomId: null };
  private hover: Pick = null;
  /** Index of the deck on view from inside (see fullView). */
  private viewDeck = 0;
  /** The outside view: the whole ship with every deck in place (multi-deck layouts start here). */
  private fullView = false;
  /** How visible each deck is (0..1), its extra height while dropping away or swooping in, and how much of
   * it the build-up scan has drawn (1 = all). Set every frame by updateDeckTransition. */
  private deckAlpha: number[] = [1];
  private deckSlide: number[] = [0];
  private deckReveal: number[] = [1];
  /** The running deck transition: start time, which decks were shown, where the camera was. */
  private deckTrans: {
    t0: number;
    from: number[];
    oldFocus: number;
    dir: 1 | -1;
    cam: [number, number, number] | null;
  } | null = null;
  /** Each deck's bounding box of tiles on board. */
  private deckBoxes: Array<{ x0: number; y0: number; x1: number; y1: number }> = [];
  /** Upper decks' towers: drawn on the bottom deck, in the row of their front edge. */
  private towers: Array<{
    upper: number;
    lower: number;
    x0: number;
    y0: number;
    x1: number;
    y1: number;
    /** The superstructure's tiers, bottom first (one: a plain block). */
    tiers: Array<{ x0: number; y0: number; x1: number; y1: number }>;
  }> = [];
  /** Project name -> its project deck (index into map.decks), and session id -> project name. */
  private projectDeck = new Map<string, number>();
  private sessionProject = new Map<string, string>();
  /** An offscreen canvas for drawing a deck that is fading in or out. */
  private fadeCanvas: HTMLCanvasElement | null = null;
  private fadeCtx: CanvasRenderingContext2D | null = null;
  /** Workers per row while drawing a deck, all workers by depth, and per deck (reused every frame). */
  private rowBuckets: Worker[][] = [];
  private ledScratch: Array<{ cx: number; cy: number; c: string; on: boolean }> = [];
  private sortedWorkers: Worker[] = [];
  private deckWorkers: Worker[][] = [];
  private pokes = new Map<string, number>();
  private readonly animated: {
    racks: Map<number, Tile[]>;
    holos: Map<number, Tile[]>;
    jukes: Tile[];
    windows: Map<number, Array<{ x: number; gx: number; gy: number; gw: number; gh: number }>>;
    lights: Array<{ t: Tile; color: string; r: number }>;
  };
  /** Optional fixed hour for testing lighting (?hour=22). */
  private readonly hourOverride: number | null;
  private lastCallouts: Callout[] = [];
  private lastSessions: SessionState[] = [];
  private evening = false;
  private eveningCheckAt = 0;
  private holiday: Holiday = null;
  private readonly decor: HolidayDecor;
  /** Sinterklaas: when to pick the next stroll, and who he's walking up to. */
  /** Holiday visitors (Sinterklaas + pieten): when each picks its next stroll, and who it's walking up to. */
  private npcs = new Map<string, { nextAt: number; greeting: string | null }>();
  /** Handfuls of pepernoten in flight: thrown from (x, y) in map pixels at time t0. */
  private throws: Array<{ x: number; y: number; t0: number; seed: number }> = [];

  // ----- camera (center in screen art units, zoom relative to "whole office fits") -----
  private baseScale = 1;
  private zoom = 1;
  private targetZoom = 1;
  private cx = 0;
  private cy = 0;
  private tcx = 0;
  private tcy = 0;
  private followId: string | null = null;
  /** Derived each frame from the camera. */
  private scale = 1;
  private ox = 0;
  private oy = 0;
  onCameraChange?: (c: CameraState) => void;
  /** Called when you press E next to a session's worker (helpers included): open the prompt dialog. */
  onTalk?: (workerId: string) => void;
  /** Called when you press E next to the Manager: open his desk (reports, new sessions). */
  onManager?: () => void;
  /** Reports on the Manager's desk you haven't read yet (shown on his name tag). */
  private unreadReports = 0;
  /** Claude's questions waiting at the Manager's desk (shown on his name tag). */
  private openQuestions = 0;
  private openApprovals = 0;
  /** Called when you walk out through the airlock (true) or come back in (false). */
  onPlayerAway?: (away: boolean) => void;
  /** You left the office through the airlock; remembered per browser. */
  private playerAway = readAway();
  private keys = new Set<string>();
  /** Names you gave people (worker id -> name). */
  private nicknames: Record<string, string> = {};
  /** Who you're close enough to talk to. */
  private nearbyId: string | null = null;

  /**
   * `canvas`: the Canvas 2D layer on top (name tags, labels, highlights, snow; it also takes the pointer).
   * `webgl`: draw the ship and everyone on it with PixiJS (WebGL) on a canvas of its own, put right under
   * `canvas` (and removed again by stop()). Without it, or if WebGL can't start, everything is drawn on
   * `canvas` with Canvas 2D.
   */
  constructor(
    private readonly canvas: HTMLCanvasElement,
    layout?: LayoutId,
    webgl = false,
  ) {
    let worldCanvas: HTMLCanvasElement | undefined;
    if (webgl && canvas.parentElement) {
      // its own canvas: a WebGL context is tied to its canvas, and a remount must not share (and lose) it
      worldCanvas = document.createElement('canvas');
      worldCanvas.className = 'world';
      worldCanvas.setAttribute('aria-hidden', 'true');
      canvas.parentElement.insertBefore(worldCanvas, canvas);
    }
    this.map = loadMap(layout);
    this.fullView = this.map.decks.length > 1;
    this.deckAlpha = this.map.decks.map(() => 1);
    this.deckSlide = this.map.decks.map(() => 0);
    this.deckReveal = this.map.decks.map(() => 1);
    this.deckBoxes = this.map.decks.map((d) => {
      let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
      for (let y = 0; y < this.map.h; y++)
        for (let x = d.x0; x <= d.x1; x++)
          if (this.map.at(x, y) !== ' ') [x0, y0, x1, y1] = [Math.min(x0, x), Math.min(y0, y), Math.max(x1, x), Math.max(y1, y)];
      return x0 > x1 ? { x0: d.x0, y0: 0, x1: d.x1, y1: this.map.h - 1 } : { x0, y0, x1, y1 };
    });
    this.layoutStack();
    this.towers = this.findTowers();
    // one set of baked layers per deck, cropped to its hull
    // (project decks are baked when a project gets one: see syncProjectDecks)
    this.layers = this.deckBoxes.map((b, i) => (this.map.decks[i].project ? (undefined as unknown as MapLayers) : renderLayers(this.map, b)));
    // With a WebGL world under it, this layer is transparent; on its own it is opaque (every frame starts
    // with a solid fill, so the page compositor needn't blend it).
    this.overlay = canvas.getContext('2d', { alpha: !!worldCanvas })!;
    this.ctx = this.overlay;
    if (worldCanvas) void this.initGL(worldCanvas);
    this.animated = this.findAnimatedTiles();
    for (let y = 0; y < this.map.h; y++)
      for (let x = 0; x < this.map.w; x++) {
        const c = this.map.at(x, y);
        if (c === 'D' || c === 'E') this.doors.set(y, [...(this.doors.get(y) ?? []), { x, y, open: 0 }]);
      }
    const h = new URLSearchParams(location.search).get('hour');
    this.hourOverride = h !== null && !Number.isNaN(Number(h)) ? Number(h) : null;
    [this.cx, this.cy] = this.homeCenter();
    [this.tcx, this.tcy] = [this.cx, this.cy];
    this.evening = this.isEvening();
    this.bossSeat = this.findBossSeat();
    this.bossDir = this.bossFace;
    this.guardPost = this.findGuardPost();
    this.decor = new HolidayDecor(this.map, this.bossTiles());
    this.applyHoliday();
  }

  /** Pick up the season (and today's gift count); decorations block the tiles they stand on. */
  private applyHoliday() {
    const h = currentHoliday();
    this.decor.giftCount = giftsUnderTree(currentDate());
    if (h === this.holiday && this.synced) return;
    this.holiday = h;
    this.map.setBlocked([...this.decor.blockedTiles(h), ...this.bossTiles()]);
    // anyone standing where a decoration now is gets a new spot
    for (const w of this.workers.values()) {
      if (w.leaving || isNpc(w.id) || this.map.isWalkable(w.spot[0], w.spot[1])) continue;
      this.releaseSpot(w);
      w.spot = this.claimSpot(w.id, w.room);
      this.walkTo(w, w.spot);
    }
  }

  // ---------- time of day ----------

  /** Local hour as a fraction (17.5 = 17:30), or the ?hour= override. */
  private hour(): number {
    const d = new Date();
    return this.hourOverride ?? d.getHours() + d.getMinutes() / 60;
  }

  isEvening(): boolean {
    const h = this.hour();
    return h >= CANTINA_FROM && h < CANTINA_UNTIL;
  }

  /** Where a worker should be shown: after hours, anyone not working goes to the cantina. */
  private displayRoom(room: RoomId, status: WorkerStatus): RoomId {
    if (room === SLEEP_ROOM) return room; // sleepers don't go partying
    return this.evening && (status === 'resting' || status === 'idle') ? CANTINA : room;
  }

  /** In the cantina with nothing to do: dance, drink, enjoy the music. */
  private partying(w: Worker): boolean {
    return (
      this.evening && w.room === CANTINA && !w.path.length && !w.leaving && !isNpc(w.id) && (w.status === 'resting' || w.status === 'idle')
    );
  }

  start() {
    const loop = (t: number) => {
      this.raf = requestAnimationFrame(loop);
      // Frame pacing: at most FRAME_CAP_FPS. On a 120 Hz screen the GPU otherwise has 8.3 ms per frame,
      // misses it, and frames drop unevenly (judder) though requestAnimationFrame keeps firing; a steady
      // 60 gives it 16.7 ms and every frame lands. (The small slack keeps 60 Hz screens at every frame.)
      // (With WebGL a frame costs ~5 ms, so it runs at the screen's own rate; the cap is for Canvas 2D.)
      if (!this.gl && this.last && t - this.last < 1000 / FRAME_CAP_FPS - 2) return;
      const dt = this.last ? Math.min((t - this.last) / 1000, 0.1) : 0;
      this.last = t;
      this.update(dt);
      this.updateCamera(dt);
      this.draw(t);
    };
    this.raf = requestAnimationFrame(loop);
  }

  stop() {
    cancelAnimationFrame(this.raf);
    this.stopped = true;
    if (this.gl) {
      this.gl.app.destroy({ removeView: true }, { children: true });
      this.gl = null;
    }
    this.worldCanvas?.remove();
  }

  // ---------- WebGL (PixiJS) ----------

  /** The Canvas 2D overlay's context; `ctx` points here or at the WebGL adapter while drawing the world. */
  private readonly overlay: CanvasRenderingContext2D;
  /** PixiJS drawing the world, once started (null: Canvas 2D does everything). */
  private gl: { app: Application; ctx: PixiCtx; canvas: HTMLCanvasElement } | null = null;
  private stopped = false;

  /** Is the world drawn with WebGL (true once PixiJS has started)? */
  get webgl() {
    return !!this.gl;
  }

  private worldCanvas?: HTMLCanvasElement;

  private async initGL(worldCanvas: HTMLCanvasElement) {
    this.worldCanvas = worldCanvas;
    try {
      const app = new Application();
      await app.init({
        canvas: worldCanvas,
        width: Math.max(1, this.canvas.width),
        height: Math.max(1, this.canvas.height),
        background: '#0b1026',
        antialias: true,
        resolution: 1, // the canvases are sized in device pixels already (see resize)
        autoDensity: false,
        preference: 'webgl',
        powerPreference: 'high-performance',
        autoStart: false,
        sharedTicker: false,
      });
      if (this.stopped) {
        app.destroy({ removeView: true }, { children: true });
        return;
      }
      this.gl = { app, ctx: new PixiCtx(), canvas: worldCanvas };
      app.renderer.resize(Math.max(1, this.canvas.width), Math.max(1, this.canvas.height));
    } catch (err) {
      console.warn('[office] WebGL (PixiJS) could not start; drawing with Canvas 2D instead.', err);
    }
  }

  /** Fit the canvas to its CSS box. */
  resize(cssW: number, cssH: number) {
    this.dpr = window.devicePixelRatio || 1;
    this.canvas.width = Math.round(cssW * this.dpr);
    this.canvas.height = Math.round(cssH * this.dpr);
    this.gl?.app.renderer.resize(Math.max(1, this.canvas.width), Math.max(1, this.canvas.height));
    // zoom 1 fits the biggest deck, so every deck is drawn at the same size
    this.baseScale = Math.min(
      ...this.map.decks.map((_, i) => {
        const b = this.mapBounds(i);
        return Math.min(this.canvas.width / (b.x1 - b.x0), this.canvas.height / (b.y1 - b.y0));
      }),
    );
    this.emitCamera(); // the deck buttons learn the starting view
    // frame the outside view for the new size
    if (this.fullView && !this.followId && !this.deckTrans) {
      this.targetZoom = this.deckZoom();
      [this.tcx, this.tcy] = this.homeCenter();
      if (!this.sized) [this.zoom, this.cx, this.cy] = [this.targetZoom, this.tcx, this.tcy];
    }
    this.sized = true;
    // Allocate the fade canvas now (it's canvas-sized): creating it on the first deck change would cost a
    // long frame right as the animation starts.
    if (this.map.decks.length > 1) {
      const fade = (this.fadeCanvas ??= document.createElement('canvas'));
      if (fade.width !== this.canvas.width || fade.height !== this.canvas.height) {
        [fade.width, fade.height] = [this.canvas.width, this.canvas.height];
        this.fadeCtx = fade.getContext('2d');
      }
    }
    this.applyCamera();
  }

  setSelection(sel: Selection) {
    this.sel = sel;
    // a room picked on the canvas: keep the exact one (a project deck's), not just its kind
    const k = this.pickedRoomKey;
    this.selRoomKey = sel.roomId && k && k.split('@')[0] === sel.roomId ? k : null;
  }
  /** The room key of the last room picked on the canvas, and of the selected room (null: not picked there). */
  private pickedRoomKey: RoomKey | null = null;
  private selRoomKey: RoomKey | null = null;

  // ---------- camera ----------

  /**
   * Screen-space bounding box (art units) of a plan rectangle's floor, raised by `rise` art units on top
   * (heights point straight up the screen, scaled by ISO_ZSCALE).
   */
  private screenBounds(u0: number, v0: number, u1: number, v1: number, rise: number) {
    const pts = [iso(u0, v0), iso(u1, v0), iso(u0, v1), iso(u1, v1)];
    const xs = pts.map((p) => p[0]);
    const ys = pts.map((p) => p[1]);
    return { x0: Math.min(...xs), x1: Math.max(...xs), y0: Math.min(...ys) - rise * ISO_ZSCALE, y1: Math.max(...ys) };
  }

  /** A deck's screen-space bounding box (art units): its floor plus whatever stands on it. */
  private mapBounds(deck = this.viewDeck) {
    const T = this.map.tileSize;
    const d = this.map.decks[deck];
    const [y0, y1] = this.deckRows(deck);
    return this.screenBounds(d.x0 * T, y0 * T, (d.x1 + 1) * T, (y1 + 1) * T, MAX_RISE);
  }

  /** The first and last rows with anything on board on a deck. */
  private deckRows(deck: number): [number, number] {
    const b = this.deckBoxes[deck];
    return [b.y0, b.y1];
  }

  private homeCenter(): [number, number] {
    const b = this.viewBounds();
    return [(b.x0 + b.x1) / 2, (b.y0 + b.y1) / 2];
  }

  /** Screen-space point (art units) the camera centres on to look at a worker. */
  private workerCenter(w: Worker): [number, number] {
    const T = this.map.tileSize;
    const [ox, oy] = this.deckOffset(this.deckOf(w), false);
    // about the middle of the figure
    const [x, y] = isoOf([(w.x + FOOT_X) * T, (w.y + FOOT_Y) * T, 6 * CHAR_SCALE]);
    return [x + ox, y + oy];
  }

  private emitCamera() {
    const c: CameraState = { zoom: this.targetZoom, following: this.followId, deck: this.viewDeck, full: this.fullView };
    const l = this.lastCamera;
    // only real changes: every event re-renders the React UI around the canvas
    if (!this.onCameraChange || (l && l.zoom === c.zoom && l.following === c.following && l.deck === c.deck && l.full === c.full)) return;
    this.lastCamera = c;
    this.onCameraChange(c);
  }
  private lastCamera: CameraState | null = null;

  // ---------- decks ----------
  //
  // The decks sit side by side in the tile grid, but are drawn as one 3D model of the ship: each deck is
  // moved (and raised) to its `stack` place. Inside the ship you see one deck (the others fade away and
  // slide off up or down); in the outside view (fullView) you see them all, upper decks on their towers.

  /** The ship's decks, left to right (one for a single-deck layout). */
  get decks(): ReadonlyArray<{ id: string; label: string; index: number }> {
    // the decks in use, top (highest) first, as the buttons list them
    return this.map.decks
      .map((d, index) => ({ id: d.id, label: d.label, index }))
      .filter((d) => this.deckActive(d.index))
      .sort((a, b) => this.deckZ(b.index) - this.deckZ(a.index) || a.index - b.index);
  }

  /** Decks that exist right now: the ship's own, and project decks a project has been given. */
  private deckActive(i: number) {
    const d = this.map.decks[i];
    if (!d?.project) return !!d;
    for (const k of this.projectDeck.values()) if (k === i) return true;
    return false;
  }

  /** Decks to draw this frame, bottom first: those in use, plus a freed one while it fades away. */
  private decksToDraw() {
    return this.map.decks
      .map((_, i) => i)
      .filter((i) => this.layers[i] && (this.deckActive(i) || this.deckAlpha[i] > 0.01))
      .sort((a, b) => this.deckZ(a) - this.deckZ(b) || a - b);
  }

  /** Decks in use, bottom first (the drawing order: upper decks cover what's below them). */
  private activeDecksBottomUp() {
    return this.map.decks
      .map((_, i) => i)
      .filter((i) => this.deckActive(i))
      .sort((a, b) => this.deckZ(a) - this.deckZ(b) || a - b);
  }

  /**
   * Give projects with sessions aboard a project deck (first come, first served, while there are free
   * ones) and free the decks of projects that have nobody aboard any more. A new deck is baked and, in
   * the outside view, builds in with the scan; its label becomes the project's name.
   */
  private syncProjectDecks(sessions: SessionState[]) {
    const slots = this.map.decks.map((d, i) => (d.project ? i : -1)).filter((i) => i >= 0);
    if (!slots.length) return;
    const live = new Set(sessions.map((s) => s.project));
    let changed = false;
    let freedView = false;
    // free decks nobody uses: no live session of the project, and its workers have all left
    for (const [project, deck] of this.projectDeck) {
      if (live.has(project)) continue;
      const busy = [...this.workers.values()].some((w) => this.deckOf(w) === deck);
      if (busy) continue;
      this.changeView(() => {
        this.projectDeck.delete(project);
        if (!this.fullView && this.viewDeck === deck) {
          this.viewDeck = 0;
          freedView = true;
        }
      });
      this.map.decks[deck].label = `Project deck ${slots.indexOf(deck) + 1}`;
      changed = true;
    }
    for (const s of sessions) {
      if (this.projectDeck.has(s.project)) continue;
      const used = new Set(this.projectDeck.values());
      const free = slots.find((i) => !used.has(i));
      if (free === undefined) break; // all taken: this project works on the Main Deck
      this.layers[free] ??= renderLayers(this.map, this.deckBoxes[free]);
      this.map.decks[free].label = shorten(s.project, 22);
      this.changeView(() => this.projectDeck.set(s.project, free));
      changed = true;
    }
    if (changed) {
      this.layoutStack(); // re-hang the levels (before the towers: they follow the stack)
      this.towers = this.findTowers();
      // the turbolift's deck choice may be out of date (a deck freed or renamed): ask again on the next step
      this.closeLiftChoice();
      // frame the view again: the whole ship grew or shrank, or the deck on view was freed
      if (!this.followId && (this.fullView || freedView)) {
        this.targetZoom = this.deckZoom();
        [this.tcx, this.tcy] = this.homeCenter();
      }
      this.lastCamera = null; // the deck buttons change
      this.emitCamera();
    }
  }
  /** A worker left a project deck: see whether it can be freed (in the next update). */
  private deckSyncDue = false;

  /**
   * Where a worker of session `sid` does its work in `room`: its project deck's room when the project
   * has a deck and the deck has that room, else the Main Deck room.
   */
  private placeKey(room: RoomId, sid: string): RoomKey {
    const project = this.sessionProject.get(sid);
    const deck = project === undefined ? undefined : this.projectDeck.get(project);
    if (deck === undefined) return room;
    const key = deckRoomKey(room, deck);
    return this.map.spots[key] ? key : room;
  }

  get isFullView() {
    return this.fullView;
  }

  private deckOf(w: Worker) {
    return this.map.deckAt(Math.floor(w.x + FOOT_X));
  }

  /**
   * Screen offset (art units) of a deck in the ship model. `slide` adds the fade-away drift of a deck
   * that is being hidden or shown (the camera ignores it, so it doesn't chase the drift).
   */
  private deckOffset(i: number, slide = true): [number, number] {
    const d = this.map.decks[i];
    const [dx, dy, z0] = d.stack ?? [0, 0, 0];
    // rising / sinking away in a transition, and lifted off a level you point at (drawing only)
    const drift = slide ? (this.deckSlide[i] ?? 0) + (this.peek[i] ?? 0) : 0;
    const T = this.map.tileSize;
    // the deck's place in the stacked model of the ship
    return iso(dx * T + leanU(z0 + drift), dy * T + leanV(z0 + drift));
  }

  // ---------- the outside view: the ship as a cutaway ----------
  //
  // From outside you see the whole ship as one model: the bridge on its tower on top, the Main Deck, and
  // the project decks hanging below it as lower levels, centred under the hull and joined to it by a glass
  // hull with lit struts. Upper decks are drawn see-through (X-ray) so the levels below and their crew show;
  // point at a deck to see it solid (the others dim), click it to go inside. Each deck has a name plate.

  /** Name plates drawn this frame (device px), for clicks. */
  private deckPlates: Array<{ deck: number; x: number; y: number; w: number; h: number }> = [];
  /** How visible the name plates are (they belong to the outside view), eased. */
  private plateFade = 0;
  /**
   * How closed each deck is (eased, 0..1): from outside every deck shows its roof and hull, a clean ship;
   * the deck you point at opens up (cutaway) to show its rooms and crew. Inside, all are open.
   */
  private roofA: number[] = [];
  /** Each deck's hull shell (roof and outer sides), baked once in plan space. */
  private shells = new Map<number, { img: HTMLCanvasElement; x: number; y: number; w: number; h: number }>();

  /** Ease the roofs: closed from outside, open on the deck you point at and inside. */
  private updateRoofs(dt: number) {
    const k = Math.min(1, dt * 7);
    this.map.decks.forEach((_, i) => {
      const target = this.fullView && this.map.decks.length > 1 && this.hoverDeck !== i ? 1 : 0;
      const a = this.roofA[i] ?? target;
      const n = a + (target - a) * k;
      this.roofA[i] = Math.abs(n - target) < 0.01 ? target : n;
    });
  }

  /** Is deck i shown closed (its roof on) right now? */
  private roofed(i: number) {
    return (this.roofA[i] ?? 0) > 0.5;
  }

  /**
   * A deck's hull from outside, in plan space: the outer sides (south and east faces, with a row of lit
   * ports) and the roof plating on top at wall height, over the deck's outline with its holes closed (each
   * row filled from its first to its last tile on board). Baked once per deck.
   */
  private shell(i: number) {
    const hit = this.shells.get(i);
    if (hit) return hit;
    const { map } = this;
    const T = map.tileSize;
    const b = this.deckBoxes[i];
    const H = WALL_RISE;
    const lu = leanU(H);
    const lv = leanV(H);
    const pad = 2;
    const ox = b.x0 * T + Math.min(0, lu) - pad;
    const oy = b.y0 * T + Math.min(0, lv) - pad;
    const w = (b.x1 - b.x0 + 1) * T + Math.abs(lu) + 2 * pad;
    const h = (b.y1 - b.y0 + 1) * T + Math.abs(lv) + 2 * pad;
    const R = 2;
    const img = document.createElement('canvas');
    img.width = Math.ceil(w * R);
    img.height = Math.ceil(h * R);
    const c = img.getContext('2d')!;
    c.scale(R, R);
    c.translate(-ox, -oy);
    const spans: Array<[number, number] | null> = [];
    for (let y = b.y0; y <= b.y1; y++) {
      let a = Infinity;
      let z = -Infinity;
      for (let x = b.x0; x <= b.x1; x++) if (map.at(x, y) !== ' ') [a, z] = [Math.min(a, x), Math.max(z, x)];
      spans.push(a <= z ? [a, z] : null);
    }
    const inside = (x: number, y: number) => {
      const s = y >= b.y0 && y <= b.y1 ? spans[y - b.y0] : null;
      return !!s && x >= s[0] && x <= s[1];
    };
    const imperial = map.theme === 'imperial';
    const roof = imperial ? '#6b7079' : '#8d8475';
    const south = imperial ? '#4c5159' : '#6e665a';
    const east = imperial ? '#3a3e45' : '#575046';
    const quad = (pts: Array<[number, number]>, fill: string) => {
      c.beginPath();
      pts.forEach(([px, py], j) => (j ? c.lineTo(px, py) : c.moveTo(px, py)));
      c.closePath();
      c.fillStyle = fill;
      c.fill();
    };
    // the outer sides first (the roof covers their tops)
    for (let y = b.y0; y <= b.y1; y++)
      for (let x = b.x0; x <= b.x1; x++) {
        if (!inside(x, y)) continue;
        const X0 = x * T;
        const X1 = (x + 1) * T;
        const Y0 = y * T;
        const Y1 = (y + 1) * T;
        if (!inside(x + 1, y)) quad([[X1, Y0], [X1, Y1], [X1 + lu, Y1 + lv], [X1 + lu, Y0 + lv]], east);
        if (!inside(x, y + 1)) {
          quad([[X0, Y1], [X1, Y1], [X1 + lu, Y1 + lv], [X0 + lu, Y1 + lv]], south);
          // a row of lit ports halfway up
          if ((x + y) % 2 === 0) {
            const f = 0.5;
            quad([[X0 + 5 + lu * f, Y1 + lv * f], [X0 + 11 + lu * f, Y1 + lv * f], [X0 + 11 + lu * (f + 0.12), Y1 + lv * (f + 0.12)], [X0 + 5 + lu * (f + 0.12), Y1 + lv * (f + 0.12)]], imperial ? '#bfe0ff' : '#ffd9a0');
          }
        }
      }
    // the roof: plating in 2 x 2-tile panels, seams, a lit edge where the roof ends
    for (let y = b.y0; y <= b.y1; y++)
      for (let x = b.x0; x <= b.x1; x++) {
        if (!inside(x, y)) continue;
        const k = hash('roof', i, x >> 1, y >> 1);
        c.fillStyle = shade(roof, ((k % 5) - 2) * 0.012);
        c.fillRect(x * T + lu - 0.05, y * T + lv - 0.05, T + 0.1, T + 0.1);
      }
    // faint seams every 4 tiles and the odd vent: plating, not a chessboard
    c.fillStyle = shade(roof, -0.12);
    for (let y = b.y0; y <= b.y1; y++)
      for (let x = b.x0; x <= b.x1; x++) {
        if (!inside(x, y)) continue;
        if (x % 4 === 0 && inside(x - 1, y)) c.fillRect(x * T + lu - 0.2, y * T + lv, 0.4, T);
        if (y % 4 === 0 && inside(x, y - 1)) c.fillRect(x * T + lu, y * T + lv - 0.2, T, 0.4);
        const g = hash('roofg', i, x, y) % 29;
        if (g === 0) c.fillRect(x * T + lu + 4, y * T + lv + 5, 8, 4); // a vent
      }
    c.fillStyle = shade(roof, 0.25);
    for (let y = b.y0; y <= b.y1; y++)
      for (let x = b.x0; x <= b.x1; x++) {
        if (!inside(x, y)) continue;
        if (!inside(x, y - 1)) c.fillRect(x * T + lu, y * T + lv, T, 0.7);
        if (!inside(x - 1, y)) c.fillRect(x * T + lu, y * T + lv, 0.7, T);
      }
    const out = { img, x: ox, y: oy, w, h };
    this.shells.set(i, out);
    return out;
  }

  /** Draw deck i's hull shell (in the deck's camera offset) at `alpha`. */
  private drawShell(i: number, alpha: number) {
    const sh = this.shell(i);
    const s = this.scale;
    this.planMode();
    const { ctx } = this;
    ctx.globalAlpha = alpha;
    ctx.drawImage(sh.img, sh.x * s, sh.y * s, sh.w * s, sh.h * s);
    ctx.globalAlpha = 1;
  }
  /** Height (art units) between one level and the next one down: just above the walls of the one below. */
  private static readonly LEVEL_GAP = 30;
  /** How far the decks above a level you point at lift, to let you look into it (art units of height). */
  private static readonly PEEK_LIFT = 150;
  /** Each deck's current lift for the peek (eased), drawn only (the camera ignores it). */
  private peek: number[] = [];

  /** Ease the peek: in the outside view the decks above the one you point at lift off it. */
  private updatePeek(dt: number) {
    const k = Math.min(1, dt * 9);
    const hz = this.hoverDeck !== null && this.fullView ? this.deckZ(this.hoverDeck) : null;
    this.map.decks.forEach((_, i) => {
      const target = hz !== null && this.deckZ(i) > hz ? OfficeRenderer.PEEK_LIFT : 0;
      const p = this.peek[i] ?? 0;
      const n = p + (target - p) * k;
      this.peek[i] = Math.abs(n - target) < 0.2 ? target : n;
    });
  }

  /**
   * Hang the project decks in use under the Main Deck: centred on the hull (slightly forward, so each level
   * shows a little more of itself), one LEVEL_GAP lower per level, closest first. Sets their `stack`.
   */
  private layoutStack() {
    const T = this.map.tileSize;
    const main = this.deckBoxes[0];
    const [mcx, mcy] = [(main.x0 + main.x1 + 1) / 2, (main.y0 + main.y1 + 1) / 2];
    void T;
    // Collapsed, like the real ship: each level sits right under the one above (a deck's height apart),
    // centred under the hull. Pointing at a level opens the stack above it a little (see peek); clicking
    // opens it all the way and goes inside.
    let level = 0;
    this.map.decks.forEach((d, i) => {
      if (!d.project || !this.deckActive(i)) return;
      level++;
      const b = this.deckBoxes[i];
      const [cx, cy] = [(b.x0 + b.x1 + 1) / 2, (b.y0 + b.y1 + 1) / 2];
      d.stack = [Math.round(mcx - cx), Math.round(mcy - cy), -level * OfficeRenderer.LEVEL_GAP];
    });
  }

  /**
   * The X-ray in the outside view: how opaque each deck is drawn (1 inside). Decks with others below are
   * see-through; pointing at a deck shows it solid and dims the rest.
   */
  private xray(i: number) {
    if (!this.fullView || this.map.decks.length < 2) return 1;
    // the levels hang clear of each other, so nothing needs to be see-through; the one you point at stands
    // out while the rest dims
    return this.hoverDeck !== null && this.hoverDeck !== i ? 0.5 : 1;
  }

  /**
   * The glass hull between a project deck and the level above it: see-through side panels and lit
   * corner struts, from the deck's floor up to the level above (drawn in the deck's own pass).
   */
  private drawGlassHull(deck: number) {
    const d = this.map.decks[deck];
    if (!d.project) return;
    const z = this.deckZ(deck) + (this.deckSlide[deck] ?? 0) + (this.peek[deck] ?? 0);
    const above = this.activeDecksBottomUp().filter((j) => this.deckZ(j) > this.deckZ(deck)).sort((a, b) => this.deckZ(a) - this.deckZ(b))[0];
    if (above === undefined) return;
    const rise = this.deckZ(above) + (this.deckSlide[above] ?? 0) + (this.peek[above] ?? 0) - z;
    if (rise <= 0) return;
    const a = Math.min(this.deckAlpha[deck], this.deckAlpha[above]) * (this.fullView ? 1 : 0.35);
    if (a <= 0.02) return;
    const { ctx } = this;
    const { edges, struts } = this.outline(deck);
    const dx = leanU(rise * this.scale);
    const dy = leanV(rise * this.scale);
    this.planMode();
    ctx.save();
    ctx.globalAlpha = a;
    // the visible panels (the hull's front and right sides, following its outline) as faint glass
    ctx.fillStyle = 'rgba(79,170,255,0.07)';
    ctx.beginPath();
    for (const [x0, y0, x1, y1] of edges) {
      const [ax, ay, bx, by] = [this.px(x0), this.py(y0), this.px(x1), this.py(y1)];
      ctx.moveTo(ax, ay);
      ctx.lineTo(bx, by);
      ctx.lineTo(bx + dx, by + dy);
      ctx.lineTo(ax + dx, ay + dy);
      ctx.closePath();
    }
    ctx.fill();
    // struts at the hull's corners and the rim along the top, lit
    ctx.globalCompositeOperation = 'lighter';
    ctx.strokeStyle = 'rgba(79,240,255,0.55)';
    ctx.lineWidth = Math.max(1, 0.35 * this.scale);
    ctx.beginPath();
    for (const [tx, ty] of struts) {
      ctx.moveTo(this.px(tx), this.py(ty));
      ctx.lineTo(this.px(tx) + dx, this.py(ty) + dy);
    }
    for (const [x0, y0, x1, y1] of edges) {
      ctx.moveTo(this.px(x0) + dx, this.py(y0) + dy);
      ctx.lineTo(this.px(x1) + dx, this.py(y1) + dy);
    }
    ctx.stroke();
    ctx.restore();
  }

  /**
   * A deck's outline as the shell sees it (each row filled from its first to its last tile): the edges
   * that face the viewer (south and east sides, merged into runs, in tiles) and the corners for struts
   * (stern and bow ends of the first and last rows, and the bow). Cached.
   */
  private outline(i: number) {
    const hit = this.outlines.get(i);
    if (hit) return hit;
    const b = this.deckBoxes[i];
    const spans: Array<[number, number] | null> = [];
    for (let y = b.y0; y <= b.y1; y++) {
      let [a, z] = [Infinity, -Infinity];
      for (let x = b.x0; x <= b.x1; x++) if (this.map.at(x, y) !== ' ') [a, z] = [Math.min(a, x), Math.max(z, x)];
      spans.push(a <= z ? [a, z] : null);
    }
    const inside = (x: number, y: number) => {
      const s = y >= b.y0 && y <= b.y1 ? spans[y - b.y0] : null;
      return !!s && x >= s[0] && x <= s[1];
    };
    const edges: Array<[number, number, number, number]> = [];
    for (let y = b.y0; y <= b.y1; y++) {
      // south sides, merged along the row
      for (let x = b.x0; x <= b.x1; x++) {
        if (!inside(x, y) || inside(x, y + 1)) continue;
        const x0 = x;
        while (x + 1 <= b.x1 && inside(x + 1, y) && !inside(x + 1, y + 1)) x++;
        edges.push([x0, y + 1, x + 1, y + 1]);
      }
      // the east side of the row
      const s = spans[y - b.y0];
      if (s) edges.push([s[1] + 1, y, s[1] + 1, y + 1]);
    }
    const first = spans.find(Boolean);
    const last = [...spans].reverse().find(Boolean);
    const firstY = b.y0 + spans.indexOf(first ?? null);
    const lastY = b.y0 + spans.lastIndexOf(last ?? null);
    const struts: Array<[number, number]> = [];
    if (first && last) struts.push([first[0], firstY], [first[1] + 1, firstY], [last[0], lastY + 1], [last[1] + 1, lastY + 1]);
    struts.push(this.plateAnchor(i));
    const out = { edges, struts };
    this.outlines.set(i, out);
    return out;
  }
  private outlines = new Map<number, { edges: Array<[number, number, number, number]>; struts: Array<[number, number]> }>();

  /**
   * Where a deck's plate leader ends: the corner of its hull that is rightmost on screen (the bow; a tile
   * on board, not the corner of its bounding box, which is open space on a round hull like the Falcon's).
   * The plates stand in the open space right of the ship, clear of the engines and the tower. Cached.
   */
  private plateAnchor(i: number): [number, number] {
    const hit = this.plateAnchors.get(i);
    if (hit) return hit;
    const b = this.deckBoxes[i];
    let best: [number, number] = [b.x1 + 1, b.y0];
    let bx = -Infinity;
    for (let y = b.y0; y <= b.y1; y++)
      for (let x = b.x0; x <= b.x1; x++) {
        if (this.map.at(x, y) === ' ') continue;
        // the tile's top-right corner on screen
        const [sx] = iso((x + 1) * 16, y * 16);
        if (sx > bx) [bx, best] = [sx, [x + 1, y]];
      }
    this.plateAnchors.set(i, best);
    return best;
  }
  private plateAnchors = new Map<number, [number, number]>();

  /** Name plates over the decks in the outside view: the deck's name and how many are aboard. */
  private drawDeckPlates() {
    this.deckPlates = [];
    const a = this.plateFade;
    if (a < 0.05 || this.map.decks.length < 2) return;
    const { ctx } = this;
    const fs = this.textSize(4.6, 11, 16);
    const crew = new Map<number, number>();
    for (const w of this.workers.values()) if (!isNpc(w.id) && !w.leaving) crew.set(this.deckOf(w), (crew.get(this.deckOf(w)) ?? 0) + 1);
    // One tidy column of plates down the right edge, top deck first, each level's plate level with its
    // deck's bow corner (pushed down only to keep them from overlapping), a thin leader to the corner.
    const h = fs * 1.9;
    const gap = 6 * this.dpr;
    const xr = this.canvas.width - 14 * this.dpr;
    // (laid out from the collapsed ship, without the peek lift, so a plate doesn't move away from the
    // pointer while its deck opens)
    const peek = this.peek;
    this.peek = [];
    const items = this.decksToDraw().map((i) => {
      const [ax, ay] = this.plateAnchor(i);
      let corner: [number, number] = [0, 0];
      this.withDeck(i, () => (corner = this.worldScreen(ax, ay, 0)));
      return { i, corner };
    });
    this.peek = peek;
    // top deck first (the bridge, the main deck, then the levels below in order)
    items.sort((p, q) => this.deckZ(q.i) - this.deckZ(p.i) || p.i - q.i);
    let nextY = 6 * this.dpr;
    this.screenMode();
    for (const { i, corner } of items) {
      const n = crew.get(i) ?? 0;
      const d = this.map.decks[i];
      const text = `${d.project ? '🛰 ' : ''}${d.label}`;
      const sub = n ? ` · ${n} aboard` : '';
      ctx.font = this.font(fs, 700);
      const tw = textWidth(ctx, text);
      ctx.font = this.font(fs * 0.85, 500);
      const sw = sub ? textWidth(ctx, sub) : 0;
      const w = tw + sw + fs * 1.4;
      const px = xr - w;
      const py = Math.min(this.canvas.height - h - 6 * this.dpr, Math.max(nextY, corner[1] - h / 2));
      nextY = py + h + gap;
      // the leader: out from the plate, then to the deck's corner
      ctx.globalAlpha = this.deckAlpha[i] * a * 0.55;
      ctx.strokeStyle = 'rgba(79,240,255,0.8)';
      ctx.lineWidth = Math.max(1, this.dpr);
      ctx.beginPath();
      const ly = py + h / 2;
      const elbow = Math.min(px - 8 * this.dpr, corner[0] + 18 * this.dpr);
      ctx.moveTo(px, ly);
      ctx.lineTo(elbow, ly);
      ctx.lineTo(corner[0], corner[1]);
      ctx.stroke();
      ctx.fillStyle = 'rgba(79,240,255,0.9)';
      ctx.beginPath();
      ctx.arc(corner[0], corner[1], 2 * this.dpr, 0, Math.PI * 2);
      ctx.fill();
      const hover = this.hoverDeck === i;
      ctx.globalAlpha = this.deckAlpha[i] * a;
      pillShadow(ctx, px, py + 1.5 * this.dpr, w, h, 6 * this.dpr, 0.35);
      ctx.fillStyle = hover ? 'rgba(18,58,80,0.95)' : 'rgba(14,18,32,0.85)';
      ctx.beginPath();
      ctx.roundRect(px, py, w, h, h / 2);
      ctx.fill();
      ctx.strokeStyle = hover ? '#4ff0ff' : 'rgba(79,240,255,0.35)';
      ctx.lineWidth = Math.max(1, this.dpr);
      ctx.stroke();
      ctx.textBaseline = 'middle';
      ctx.textAlign = 'left';
      ctx.fillStyle = '#eef2fb';
      ctx.font = this.font(fs, 700);
      ctx.fillText(text, px + fs * 0.7, py + h / 2 + 0.5);
      if (sub) {
        ctx.fillStyle = '#8f9bc4';
        ctx.font = this.font(fs * 0.85, 500);
        ctx.fillText(sub, px + fs * 0.7 + tw, py + h / 2 + 0.5);
      }
      ctx.globalAlpha = 1;
      this.deckPlates.push({ deck: i, x: px, y: py, w, h });
    }
  }

  /** In the outside view, the deck under the pointer (its plate, or anywhere on it), else null. */
  pickDeck(clientX: number, clientY: number): number | null {
    if (!this.fullView || this.map.decks.length < 2) return null;
    const [x, y] = this.toCanvas(clientX, clientY);
    for (const p of this.deckPlates) if (x >= p.x && x <= p.x + p.w && y >= p.y && y <= p.y + p.h) return p.deck;
    const T = this.map.tileSize;
    for (const i of [...this.decksToDraw()].reverse()) {
      const [dx, dy] = this.deckOffset(i);
      const [u, v] = unIso((x - this.ox) / this.scale - dx, (y - this.oy) / this.scale - dy);
      const [tx, ty] = [Math.floor(u / T), Math.floor(v / T)];
      const b = this.deckBoxes[i];
      if (tx >= b.x0 && tx <= b.x1 && ty >= b.y0 && ty <= b.y1 && this.map.at(tx, ty) !== ' ') return i;
    }
    return null;
  }

  /** Has the canvas been sized once (the first fit is immediate, later ones glide)? */
  private sized = false;

  /** The deck under the pointer in the outside view (its plate lights up). */
  private hoverDeck: number | null = null;

  /** Hover in the outside view: which deck's plate to light up. */
  setHoverDeck(deck: number | null) {
    this.hoverDeck = deck;
  }

  /** Each raised deck stands on a tower: its hull's footprint (inset a tile), in bottom-deck tiles. */
  /**
   * The hull between stacked decks: every deck in use stands on the nearest deck in use below it, on a
   * block filling the overlap of their hulls (inset a tile), in the lower deck's tiles. (The bridge's tower
   * on the Main Deck; the Main Deck on the project decks hanging below it.)
   */
  private findTowers() {
    const out: typeof this.towers = [];
    const stackOf = (i: number) => this.map.decks[i].stack ?? [0, 0, 0];
    // (project decks hang in a glass hull instead: see drawGlassHull)
    const active = this.map.decks.map((_, i) => i).filter((i) => this.deckActive(i) && !this.map.decks[i].project);
    for (const up of active) {
      const [ux, uy, uz] = stackOf(up);
      const ft = this.map.decks[up].tower;
      // an explicit tower footprint is the column itself (no inset); the stepped tiers spread out below it
      const ub = ft ? { x0: ft[0] - 1, y0: ft[1] - 1, x1: ft[2] + 1, y1: ft[3] + 1 } : this.deckBoxes[up];
      // in the ship model's tiles (the Main Deck's grid)
      const U = { x0: ub.x0 + ux, y0: ub.y0 + uy, x1: ub.x1 + ux, y1: ub.y1 + uy };
      let best: { low: number; z: number } | null = null;
      for (const low of active) {
        const [lx, ly, lz] = stackOf(low);
        if (lz >= uz || (best && lz <= best.z)) continue;
        const lb = this.deckBoxes[low];
        const overlaps = lb.x0 + lx <= U.x1 && lb.x1 + lx >= U.x0 && lb.y0 + ly <= U.y1 && lb.y1 + ly >= U.y0;
        if (overlaps) best = { low, z: lz };
      }
      if (!best) continue;
      const [lx, ly] = stackOf(best.low);
      const lb = this.deckBoxes[best.low];
      const t = {
        x0: Math.max(U.x0, lb.x0 + lx) - lx + 1, y0: Math.max(U.y0, lb.y0 + ly) - ly + 1,
        x1: Math.min(U.x1, lb.x1 + lx) - lx - 1, y1: Math.min(U.y1, lb.y1 + ly) - ly - 1,
      };
      if (t.x0 > t.x1 || t.y0 > t.y1) continue;
      // A tower with its own footprint stands on a stepped superstructure (the Star Destroyer's ziggurat):
      // each tier down reaches further forward and out to the sides, clamped to the lower deck's hull.
      const tiers: Array<{ x0: number; y0: number; x1: number; y1: number }> = [];
      const TIERS = ft ? 3 : 1;
      for (let k = 0; k < TIERS; k++) {
        const e = TIERS - 1 - k;
        tiers.push({
          x0: Math.max(lb.x0 + 1, t.x0 - Math.ceil(e / 2)), y0: Math.max(lb.y0 + 1, t.y0 - e),
          x1: Math.min(lb.x1 - 1, t.x1 + 2 * e), y1: Math.min(lb.y1 - 1, t.y1 + e),
        });
      }
      // (drawn in the row of the bottom tier's front edge, so the rows in front of it still cover it)
      out.push({ upper: up, lower: best.low, ...tiers[0], tiers });
    }
    return out;
  }

  /** The hull block between two stacked decks, drawn on the lower one up to the underside of the upper. */
  private drawTower(tw: (typeof this.towers)[number]) {
    // (the blocks only belong to the stacked model: they fade as the decks fly apart going outside)
    const a = Math.min(this.deckAlpha[tw.upper], this.deckAlpha[tw.lower]);
    if (a <= 0.01) return;
    const { ctx } = this;
    const z = (i: number) => (this.map.decks[i].stack?.[2] ?? 0) + (this.deckSlide[i] ?? 0) + (this.peek[i] ?? 0);
    // the block grows and shrinks with the decks' drift, so the upper deck stays on top of it
    const rise = Math.max(0, z(tw.upper) - z(tw.lower) - 1);
    this.planMode();
    ctx.save();
    ctx.globalAlpha = a;
    // Heights lean up and to the left in plan, so you see the front (south) and right (east) faces; the
    // left one is behind the deck. Back face first, then the seams.
    const face = (pts: Array<[number, number]>, fill: string) => {
      ctx.beginPath();
      pts.forEach(([px, py], j) => (j ? ctx.lineTo(px, py) : ctx.moveTo(px, py)));
      ctx.closePath();
      ctx.fillStyle = fill;
      ctx.fill();
    };
    const T = this.map.tileSize * this.scale;
    const n = tw.tiers.length;
    tw.tiers.forEach((tier, k) => {
      const x = this.px(tier.x0);
      const y = this.py(tier.y0);
      const w = this.px(tier.x1 + 1) - x;
      const h = this.py(tier.y1 + 1) - y;
      // this tier runs from height zA to zB (the top tier up to the deck above)
      const ax = leanU(((rise * k) / n) * this.scale);
      const ay = leanV(((rise * k) / n) * this.scale);
      const bx = leanU(((rise * (k + 1)) / n) * this.scale);
      const by = leanV(((rise * (k + 1)) / n) * this.scale);
      face([[x + ax, y + ay], [x + ax, y + h + ay], [x + bx, y + h + by], [x + bx, y + by]], '#2c3039');
      face([[x + ax, y + h + ay], [x + w + ax, y + h + ay], [x + w + bx, y + h + by], [x + bx, y + h + by]], '#4a505c');
      face([[x + w + ax, y + ay], [x + w + ax, y + h + ay], [x + w + bx, y + h + by], [x + w + bx, y + by]], '#363b45');
      // a terrace: the tier's roof, where the next tier up steps back
      if (k < n - 1) face([[x + bx, y + by], [x + w + bx, y + by], [x + w + bx, y + h + by], [x + bx, y + h + by]], '#575e6b');
      // hull plating seams and a row of lit ports along the front
      ctx.strokeStyle = 'rgba(0,0,0,0.35)';
      ctx.lineWidth = 0.6 * this.scale;
      const seams = n > 1 ? 2 : 4;
      for (let s = 1; s < seams; s++) {
        const f = s / seams;
        const sx = ax + (bx - ax) * f;
        const sy = ay + (by - ay) * f;
        ctx.beginPath();
        ctx.moveTo(x + sx, y + h + sy);
        ctx.lineTo(x + w + sx, y + h + sy);
        ctx.lineTo(x + w + sx, y + sy);
        ctx.stroke();
      }
      ctx.fillStyle = 'rgba(150,230,255,0.75)';
      const f = 0.62;
      const px = ax + (bx - ax) * f;
      const py = ay + (by - ay) * f;
      for (let tx = 0.6; tx < tier.x1 - tier.x0 + 1; tx += 1.4) ctx.fillRect(x + tx * T + px, y + h + py - 0.6 * this.scale, 0.7 * T, 1.2 * this.scale);
    });
    ctx.restore();
  }

  /**
   * The outside of the ship, seen from outside only: the shield-generator domes on the bridge tower's
   * roof and the thrusters glowing at the stern (a deck's `domes` and `engines`).
   */
  private drawExterior(deck: number, t: number) {
    const d = this.map.decks[deck];
    if (!d.domes && !d.engines) return;
    const a = this.plateFade * this.deckAlpha[deck] * this.xray(deck);
    if (a < 0.02) return;
    const { ctx } = this;
    const s = this.scale;
    const T = this.map.tileSize;
    this.screenMode();
    ctx.save();
    ctx.globalAlpha = a;
    for (const [x, y, r] of d.domes ?? []) {
      // on a short mast above the roof (the walls' height), a sphere
      const rad = r * T * s;
      const [bx, by] = this.worldScreen(x, y, WALL_RISE);
      const [cx, cy] = this.worldScreen(x, y, WALL_RISE + 4 + r * T);
      ctx.fillStyle = '#3a3f49';
      ctx.fillRect(bx - 1.2 * s, cy, 2.4 * s, by - cy);
      ctx.beginPath();
      ctx.ellipse(bx, by, rad * 0.55, rad * 0.28, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = '#7b818d';
      ctx.beginPath();
      ctx.arc(cx, cy, rad, 0, Math.PI * 2);
      ctx.fill();
      // shading: the lit upper left, the shadowed lower right, a band round the middle
      ctx.fillStyle = '#a9afba';
      ctx.beginPath();
      ctx.arc(cx - rad * 0.22, cy - rad * 0.22, rad * 0.72, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = '#c9ced8';
      ctx.beginPath();
      ctx.arc(cx - rad * 0.38, cy - rad * 0.4, rad * 0.3, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = 'rgba(30,34,42,0.55)';
      ctx.lineWidth = Math.max(1, 0.6 * s);
      ctx.beginPath();
      ctx.ellipse(cx, cy, rad, rad * 0.22, 0, 0, Math.PI * 2);
      ctx.stroke();
    }
    if (d.engines?.length) {
      const b = this.deckBoxes[deck];
      ctx.globalCompositeOperation = 'lighter';
      d.engines.forEach(([y, r], i) => {
        // just aft of the stern plating, halfway up the hull
        const flick = 0.85 + 0.15 * Math.sin(t / 90 + i * 1.7);
        const [cx, cy] = this.worldScreen(b.x0 - 0.15, y, 6);
        const rad = r * T * s;
        for (const [k, rgb, al] of [[1.45, '60,140,255', 0.08], [1.1, '90,180,255', 0.2], [0.8, '170,220,255', 0.5], [0.45, '235,248,255', 0.9]] as const) {
          ctx.fillStyle = `rgba(${rgb},${al * flick})`;
          ctx.beginPath();
          ctx.ellipse(cx - rad * (k - 0.55) * 0.5, cy + rad * (k - 0.55) * 0.12, rad * k * 0.62, rad * k, -0.45, 0, Math.PI * 2);
          ctx.fill();
        }
      });
    }
    ctx.restore();
  }

  /** Run `fn` with the camera offset moved onto deck i's place in the ship model. */
  private withDeck(i: number, fn: () => void) {
    const [ox, oy] = [this.ox, this.oy];
    const [dx, dy] = this.deckOffset(i);
    this.ox += dx * this.scale;
    this.oy += dy * this.scale;
    try {
      fn();
    } finally {
      [this.ox, this.oy] = [ox, oy];
    }
  }

  /** A deck's box in the ship model (screen art units). */
  private deckBounds(i: number) {
    const b = this.mapBounds(i);
    const [ox, oy] = this.deckOffset(i, false);
    return { x0: b.x0 + ox, x1: b.x1 + ox, y0: b.y0 + oy, y1: b.y1 + oy };
  }

  /** What the camera may look at: the deck on view, or the whole ship from outside. */
  private viewBounds() {
    if (!this.fullView) return this.deckBounds(this.viewDeck);
    const all = this.activeDecksBottomUp().map((i) => this.deckBounds(i));
    return {
      x0: Math.min(...all.map((b) => b.x0)), x1: Math.max(...all.map((b) => b.x1)),
      y0: Math.min(...all.map((b) => b.y0)), y1: Math.max(...all.map((b) => b.y1)),
    };
  }

  /** Look at one deck from inside (stops following; frames the deck). */
  setDeck(i: number) {
    if (!this.deckActive(i)) return;
    this.follow(null);
    this.switchDeck(i);
    this.targetZoom = this.deckZoom();
    [this.tcx, this.tcy] = this.homeCenter();
    this.emitCamera();
  }

  /**
   * Move the view one deck up (+1) or down (-1), by height in the ship. From outside, up goes to the top
   * deck and down to the bottom one; up from the top deck goes back outside.
   */
  stepDeck(dir: 1 | -1) {
    const order = this.activeDecksBottomUp(); // bottom to top
    const n = order.length;
    if (n < 2) return;
    if (this.fullView) return this.setDeck(order[dir > 0 ? n - 1 : 0]);
    const at = order.indexOf(this.viewDeck) + dir;
    if (at >= n) return this.setFullView();
    if (at >= 0) this.setDeck(order[at]);
  }

  /** The outside view: the whole ship, every deck in place. */
  setFullView() {
    this.follow(null);
    this.changeView(() => {
      this.fullView = true;
      this.hover = null;
    });
    this.targetZoom = this.deckZoom();
    [this.tcx, this.tcy] = this.homeCenter();
    this.emitCamera();
  }

  /** The zoom that frames the current view (1 for the biggest deck; smaller decks are shown closer). */
  private deckZoom() {
    const b = this.viewBounds();
    const z = Math.min(this.canvas.width / ((b.x1 - b.x0) * this.baseScale), this.canvas.height / ((b.y1 - b.y0) * this.baseScale));
    if (this.fullView) return Math.max(MIN_ZOOM_OUTSIDE, Math.min(1, z * 0.94));
    return Math.max(1, Math.min(MAX_ZOOM, z > 1.05 ? z * 0.8 : 1));
  }

  /** Go inside, onto deck i (no camera move: callers set the target, and the camera glides there). */
  private switchDeck(i: number) {
    if (i === this.viewDeck && !this.fullView) return;
    this.changeView(() => {
      this.fullView = false;
      this.viewDeck = i;
      this.hover = null;
    });
    this.emitCamera();
  }

  // ---------- the deck transition ----------
  //
  // Changing decks plays a short timeline: the camera dollies out and back in on an eased path, the deck
  // you leave drops away (decks below sink, decks above fly up), the one you go to swoops into place with
  // a little overshoot while a holographic scan line builds it up row by row, and speed streaks of the
  // lift rush through space.

  /** Is deck i shown in the current view? */
  private deckVisible(i: number) {
    return (this.fullView && this.deckActive(i)) || (!this.fullView && i === this.viewDeck) ? 1 : 0;
  }

  private deckZ(i: number) {
    return this.map.decks[i].stack?.[2] ?? 0;
  }

  /** Height the camera looks at: the deck on view, or above the whole ship from outside. */
  private focusZ() {
    return this.fullView ? Math.max(...this.activeDecksBottomUp().map((i) => this.deckZ(i))) + 60 : this.deckZ(this.viewDeck);
  }

  /** Apply a view change (`fn`) and start the transition if what's shown changes. */
  private changeView(fn: () => void) {
    if (this.map.decks.length < 2) return fn();
    const from = this.map.decks.map((_, i) => (this.deckAlpha[i] > 0.5 ? 1 : 0));
    const oldFocus = this.viewDeck;
    const oldZ = this.focusZ();
    const oldFull = this.fullView;
    fn();
    if (this.map.decks.every((_, i) => this.deckVisible(i) === from[i])) return;
    this.deckTrans = {
      t0: performance.now(),
      from,
      oldFocus: oldFull ? -1 : oldFocus,
      dir: this.focusZ() >= oldZ ? 1 : -1,
      cam: [this.cx, this.cy, this.zoom],
    };
  }

  /** Per-frame state of the transition: each deck's opacity, drift and build-up. */
  private updateDeckTransition(now: number) {
    const tr = this.deckTrans;
    const n = this.map.decks.length;
    const p = tr ? Math.min(1, (now - tr.t0) / DECK_TRANS_MS) : 1;
    if (!tr || p >= 1) {
      this.deckTrans = null;
      // in place: this runs every idle frame
      for (let i = 0; i < n; i++) [this.deckAlpha[i], this.deckSlide[i], this.deckReveal[i]] = [this.deckVisible(i), 0, 1];
      return;
    }
    const sign = (v: number, tie: number) => (v > 0 ? 1 : v < 0 ? -1 : tie);
    for (let i = 0; i < n; i++) {
      const [v0, v1] = [tr.from[i], this.deckVisible(i)];
      if (v0 === v1) {
        [this.deckAlpha[i], this.deckSlide[i], this.deckReveal[i]] = [v1, 0, 1];
      } else if (v1) {
        // arriving: after a beat, swoop in from its side (above or below where you were) and build up
        const q = clamp01((p - 0.28) / 0.72);
        const side = tr.oldFocus < 0 ? 1 : sign(this.deckZ(i) - this.deckZ(tr.oldFocus), i > tr.oldFocus ? 1 : -1);
        this.deckAlpha[i] = easeOutCubic(clamp01(q * 1.8));
        this.deckSlide[i] = (1 - easeOutBack(q)) * side * DECK_DROP;
        this.deckReveal[i] = easeInOutCubic(q);
      } else {
        // leaving: fall away from the deck you're going to
        const q = clamp01(p / 0.6);
        const side = sign(this.deckZ(i) - this.deckZ(this.viewDeck), i > this.viewDeck ? 1 : -1);
        this.deckAlpha[i] = 1 - easeInCubic(q);
        this.deckSlide[i] = easeInCubic(q) * side * DECK_DROP;
        this.deckReveal[i] = 1;
      }
    }
  }

  /** The camera during a transition: an eased path to the target, dollying out in the middle. */
  private transitionCamera(now: number): boolean {
    const tr = this.deckTrans;
    if (!tr?.cam) return false;
    const p = Math.min(1, (now - tr.t0) / DECK_TRANS_MS);
    const e = easeInOutCubic(p);
    const [cx, cy, z] = tr.cam;
    this.cx = cx + (this.tcx - cx) * e;
    this.cy = cy + (this.tcy - cy) * e;
    this.zoom = (z + (this.targetZoom - z) * e) * (1 - DECK_DOLLY * Math.sin(Math.PI * p));
    return true;
  }

  /** Light streaks rushing past while the lift moves (screen space, behind the ship). */
  private drawLiftStreaks(now: number) {
    const tr = this.deckTrans;
    if (!tr) return;
    const p = Math.min(1, (now - tr.t0) / DECK_TRANS_MS);
    const k = Math.sin(Math.PI * p) ** 2;
    if (k < 0.01) return;
    const { ctx } = this;
    const [W, H] = [this.canvas.width, this.canvas.height];
    this.screenMode();
    ctx.save();
    ctx.globalCompositeOperation = 'lighter';
    ctx.lineCap = 'round';
    for (let i = 0; i < 70; i++) {
      const h = hash('streak', i);
      const x = (h % 10000) / 10000 * W;
      const speed = 0.6 + ((h >> 8) % 100) / 60;
      const len = (40 + ((h >> 4) % 140)) * this.dpr * k;
      // going up, the ship drops past you: streaks run down the screen (and up when going down)
      const travel = (((now - tr.t0) * speed * 1.4 * this.dpr + (h % 997) * 3) % (H + len)) - len;
      const y = tr.dir > 0 ? travel : H - travel;
      // one colour per streak, faded with globalAlpha (no colour string built per streak per frame)
      ctx.strokeStyle = i % 3 ? '#96e1ff' : '#e6f5ff';
      ctx.globalAlpha = (0.18 + ((h >> 12) % 30) / 100) * k;
      ctx.lineWidth = (1 + (h % 3) * 0.6) * this.dpr;
      ctx.beginPath();
      ctx.moveTo(x, y);
      ctx.lineTo(x, y + (tr.dir > 0 ? -len : len));
      ctx.stroke();
    }
    ctx.restore();
  }

  /** The holographic scan line that builds up an arriving deck: a bright line with a curtain of light. */
  private drawDeckScan(deck: number, reveal: number) {
    if (reveal >= 1 || reveal <= 0) return;
    const { ctx } = this;
    const box = this.deckBoxes[deck];
    const row = this.scanRow(deck, reveal);
    const x0 = this.px(box.x0);
    const x1 = this.px(box.x1 + 1);
    const y = this.py(row);
    const rise = (MAX_RISE + 14) * this.scale;
    const [dx, dy] = [leanU(rise), leanV(rise)];
    const fade = Math.sin(Math.PI * reveal);
    this.planMode();
    ctx.save();
    ctx.globalCompositeOperation = 'lighter';
    // the curtain: a vertical fade stretched over the parallelogram from the line (bright) up to its top
    // edge (clear), through a transform from the fade image's unit square
    ctx.save();
    ctx.transform(x1 - x0, 0, -dx, -dy, x0 + dx, y + dy);
    ctx.globalAlpha = 0.45 * fade;
    ctx.drawImage(vFade('79,240,255'), 0, 0, 1, 1);
    ctx.restore();
    ctx.globalAlpha = 1;
    // the glow: wide faint strokes under a bright core, added up ('lighter'), instead of shadowBlur (a
    // blur pass over the whole deck-wide line every frame)
    ctx.beginPath();
    ctx.moveTo(x0, y);
    ctx.lineTo(x1, y);
    for (const [w, a] of [[9, 0.12], [5, 0.22], [2.6, 0.4]] as const) {
      ctx.strokeStyle = `rgba(79,240,255,${a * fade})`;
      ctx.lineWidth = w * this.scale;
      ctx.stroke();
    }
    ctx.strokeStyle = `rgba(190,252,255,${0.95 * fade})`;
    ctx.lineWidth = 1.4 * this.scale;
    ctx.stroke();
    ctx.restore();
  }

  /** The row the build-up scan has reached (fractional), sweeping from the back of the deck to the front. */
  private scanRow(deck: number, reveal: number) {
    const b = this.deckBoxes[deck];
    return b.y0 - 1 + (b.y1 - b.y0 + 3) * reveal;
  }

  private clampCenter(x: number, y: number, zoom: number): [number, number] {
    const b = this.viewBounds();
    const s = this.baseScale * zoom;
    const halfW = this.canvas.width / 2 / s;
    const halfH = this.canvas.height / 2 / s;
    const minX = b.x0 + halfW;
    const maxX = b.x1 - halfW;
    const minY = b.y0 + halfH;
    const maxY = b.y1 - halfH;
    const [hx, hy] = this.homeCenter();
    return [minX > maxX ? hx : Math.max(minX, Math.min(maxX, x)), minY > maxY ? hy : Math.max(minY, Math.min(maxY, y))];
  }

  private applyCamera() {
    this.scale = this.baseScale * this.zoom;
    this.ox = this.canvas.width / 2 - this.cx * this.scale;
    this.oy = this.canvas.height / 2 - this.cy * this.scale;
  }

  private updateCamera(dt: number) {
    if (this.followId) {
      const w = this.workers.get(this.followId);
      if (w && !w.leaving) {
        // the camera rides the lift with them: it glides to their deck while the other decks fade
        this.switchDeck(this.deckOf(w));
        const [fx, fy] = this.workerCenter(w);
        [this.tcx, this.tcy] = this.clampCenter(fx, fy, this.targetZoom);
      } else this.follow(null);
    }
    const now = performance.now();
    this.updateDeckTransition(now);
    this.plateFade += ((this.fullView ? 1 : 0) - this.plateFade) * Math.min(1, dt * 5);
    this.updatePeek(dt);
    this.updateRoofs(dt);
    if (!this.transitionCamera(now)) {
      const k = Math.min(1, dt * 10);
      this.zoom += (this.targetZoom - this.zoom) * k;
      this.cx += (this.tcx - this.cx) * k;
      this.cy += (this.tcy - this.cy) * k;
      // settle exactly: an endless tail of tiny changes would keep scale-keyed caches rebuilding
      if (Math.abs(this.targetZoom - this.zoom) < 1e-4 * this.targetZoom) this.zoom = this.targetZoom;
      if (Math.abs(this.tcx - this.cx) < 0.01) this.cx = this.tcx;
      if (Math.abs(this.tcy - this.cy) < 0.01) this.cy = this.tcy;
    }
    this.applyCamera();
  }

  private toCanvas(clientX: number, clientY: number): [number, number] {
    const r = this.canvas.getBoundingClientRect();
    return [(clientX - r.left) * (this.canvas.width / r.width), (clientY - r.top) * (this.canvas.height / r.height)];
  }

  /** Zoom by `factor`, keeping the point under the cursor fixed (or the view center). */
  zoomBy(factor: number, clientX?: number, clientY?: number) {
    const nz = Math.max(this.fullView ? MIN_ZOOM_OUTSIDE : MIN_ZOOM, Math.min(MAX_ZOOM, this.targetZoom * factor));
    let [ax, ay] = [this.canvas.width / 2, this.canvas.height / 2];
    if (clientX !== undefined && clientY !== undefined && !this.followId) [ax, ay] = this.toCanvas(clientX, clientY);
    // map point under the anchor, using the camera we're heading to
    const curScale = this.baseScale * this.targetZoom;
    const mx = this.tcx + (ax - this.canvas.width / 2) / curScale;
    const my = this.tcy + (ay - this.canvas.height / 2) / curScale;
    const ns = this.baseScale * nz;
    this.targetZoom = nz;
    [this.tcx, this.tcy] = this.clampCenter(mx - (ax - this.canvas.width / 2) / ns, my - (ay - this.canvas.height / 2) / ns, nz);
    this.emitCamera();
  }

  /** Pan by a drag delta in client pixels. Cancels follow. */
  panBy(dxClient: number, dyClient: number) {
    if (this.followId) this.follow(null);
    if (this.deckTrans) this.deckTrans.cam = null; // you took the camera: the decks still finish their move
    const r = this.canvas.getBoundingClientRect();
    const s = this.baseScale * this.targetZoom * (r.width / this.canvas.width);
    [this.tcx, this.tcy] = this.clampCenter(this.tcx - dxClient / s, this.tcy - dyClient / s, this.targetZoom);
    // dragging should feel attached to the pointer: skip smoothing for position
    [this.cx, this.cy] = [this.tcx, this.tcy];
  }

  resetView() {
    if (this.map.decks.length > 1) return this.setFullView();
    this.follow(null);
    this.targetZoom = this.deckZoom();
    [this.tcx, this.tcy] = this.homeCenter();
    this.emitCamera();
  }

  focusRoom(id: RoomId) {
    this.follow(null);
    const key = this.roomToShow(id);
    const deck = this.map.deckOfRoom(key);
    this.switchDeck(deck);
    const T = this.map.tileSize;
    const [x0, y0, x1, y1] = this.map.rooms[key].rect;
    // the room's floor on screen, plus its back walls rising above it (in its deck's place in the ship)
    const [ox, oy] = this.deckOffset(deck, false);
    const r = this.screenBounds(x0 * T, y0 * T, (x1 + 1) * T, (y1 + 1) * T, WALL_RISE);
    const [left, right, top, bottom] = [r.x0 + ox, r.x1 + ox, r.y0 + oy, r.y1 + oy];
    const z = Math.min(this.canvas.width / ((right - left) * this.baseScale), this.canvas.height / ((bottom - top) * this.baseScale)) * 0.9;
    this.targetZoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, z));
    [this.tcx, this.tcy] = this.clampCenter((left + right) / 2, (top + bottom) / 2, this.targetZoom);
    this.emitCamera();
  }

  /**
   * Which room to show for a RoomId: the main deck's own, or, when only the project decks have that room,
   * the one on the project deck with the most people in it (the first deck in use when it's empty everywhere).
   */
  private roomToShow(id: RoomId): RoomKey {
    if (this.selRoomKey && this.selRoomKey.split('@')[0] === id) return this.selRoomKey; // the one you clicked
    if (this.pickedRoomKey && this.pickedRoomKey.split('@')[0] === id) return this.pickedRoomKey; // or just picked
    if (!this.map.isAlias(id)) return id;
    let best: RoomKey | null = null;
    let most = -1;
    for (const deck of this.activeDecksBottomUp().reverse()) {
      const key = deckRoomKey(id, deck);
      if (!this.map.rooms[key] || this.map.isAlias(key)) continue;
      let n = 0;
      for (const w of this.workers.values()) if (this.map.roomKeyAt(Math.floor(w.x + FOOT_X), Math.floor(w.y + FOOT_Y)) === key) n++;
      if (n > most) [best, most] = [key, n];
    }
    return best ?? id;
  }

  focusWorker(id: string) {
    const w = this.workers.get(id);
    if (!w) return;
    this.targetZoom = Math.max(this.targetZoom, 3.2);
    this.switchDeck(this.deckOf(w));
    const [fx, fy] = this.workerCenter(w);
    [this.tcx, this.tcy] = this.clampCenter(fx, fy, this.targetZoom);
    this.emitCamera();
  }

  /** Keep the camera on a worker as it walks (null to stop). */
  follow(id: string | null) {
    this.followId = id && this.workers.has(id) ? id : null;
    if (this.followId) this.focusWorker(this.followId);
    this.emitCamera();
  }

  /** Little hop when you click someone. */
  poke(workerId: string) {
    this.pokes.set(workerId, performance.now());
  }

  // ---------- nicknames ----------

  setNicknames(n: Record<string, string>) {
    this.nicknames = n;
    for (const w of this.workers.values()) this.applyName(w);
  }

  private applyName(w: Worker) {
    w.baseName ??= w.name;
    const nick = this.nicknames[w.id];
    w.name = nick ? shorten(nick, 22) : w.baseName;
  }

  // ---------- you (keyboard-controlled) ----------

  /** Returns true if the key is a movement key (so the caller can preventDefault). */
  keyDown(key: string): boolean {
    if (!MOVE_KEYS[key]) return false;
    this.keys.add(key);
    return true;
  }

  keyUp(key: string) {
    this.keys.delete(key);
  }

  clearKeys() {
    this.keys.clear();
  }

  /** E / Enter: talk to whoever is next to you. */
  interact() {
    const target = this.nearbyId ? this.workers.get(this.nearbyId) : undefined;
    const me = this.workers.get(PLAYER_ID);
    if (!target && me && this.nearTerminal) {
      me.action = 'Opening the archives…';
      me.actionAt = performance.now();
      this.onArchive?.();
      return;
    }
    if (!target && me && this.nearBilliards) {
      me.action = 'Chalking the cue…';
      me.actionAt = performance.now();
      this.onBilliards?.();
      return;
    }
    if (!target && me && this.nearConsole) {
      me.action = 'Bringing up the command screens…';
      me.actionAt = performance.now();
      this.onConsole?.();
      return;
    }
    if (!target || !me) return;
    const now = performance.now();
    this.poke(target.id); // they hop and turn to you
    if (target.id === BOSS_ID) {
      if (this.openApprovals) {
        me.action = 'Who wants my permission?';
        target.action = this.openApprovals > 1 ? `${this.openApprovals} requests wait. Decide them.` : 'One request waits. Decide it.';
      } else if (this.openQuestions) {
        me.action = 'Someone has a question?';
        target.action = this.openQuestions > 1 ? `${this.openQuestions} questions. Answer them.` : 'One question. Answer it.';
      } else if (this.unreadReports) {
        me.action = 'Any reports for me?';
        target.action = `${this.unreadReports} on my desk. Read them.`;
      } else {
        me.action = 'I have a new assignment.';
        target.action = 'Name the project. I will assign the work.';
      }
      this.onManager?.();
    } else if (target.id === SINT_ID) {
      me.action = 'Dag Sinterklaas!';
      target.action = 'Dag kapitein! Ben je wel lief geweest? 🎁';
    } else if (target.id.startsWith('npc:piet')) {
      me.action = 'Hoi Piet!';
      target.action = 'Hier, een pepernoot voor jou! 🍪';
      this.throwPepernoten(target, now);
    } else if (target.id === GUARD_ID) {
      me.action = 'Evening, officer.';
      target.action = this.guardTarget ? 'Busy. Manager’s orders.' : 'Need someone woken? Ask the Manager.';
    } else {
      me.action = `Hey ${target.name}, I have a task for you.`;
      me.actionAt = now;
      this.onTalk?.(target.id);
      return;
    }
    me.actionAt = now;
    target.actionAt = now;
  }

  get talkTarget(): string | null {
    return this.nearbyId;
  }

  get isPlayerAway() {
    return this.playerAway;
  }

  /** The "Enter the office" button: come back in through the airlock. */
  enterOffice() {
    if (!this.playerAway) return;
    this.setAway(false);
    const now = performance.now();
    const [ex, ey] = this.map.entrance;
    this.spawnPlayer(now, [ex, ey]);
    const me = this.workers.get(PLAYER_ID)!;
    me.dir = 'right';
    me.action = "I'm back!";
    this.follow(PLAYER_ID);
  }

  private setAway(away: boolean) {
    this.playerAway = away;
    writeAway(away);
    this.onPlayerAway?.(away);
  }

  // ----- turbolift (you) -----

  /** Called with the decks you can ride to from the hub pad you stepped on (null: the choice is gone). */
  onLiftChoice?: (options: Array<{ deck: number; label: string }> | null) => void;
  private liftChoice: Array<{ deck: number; label: string; tile: Tile }> | null = null;

  /** Where a pad's lift goes: the linked pads on decks that are in use. */
  private liftDestinations(x: number, y: number) {
    return (this.map.linkAt(x, y) ?? [])
      .map((tile) => ({ tile, deck: this.map.deckAt(tile[0]) }))
      .filter((d) => this.deckActive(d.deck))
      .map((d) => ({ ...d, label: this.map.decks[d.deck].label }));
  }

  /** Ride the turbolift you're standing on to `deck` (from the choice the hub pad offered). */
  rideLift(deck: number) {
    const me = this.workers.get(PLAYER_ID);
    const dest = this.liftChoice?.find((d) => d.deck === deck);
    this.closeLiftChoice();
    if (me && dest && this.deckActive(dest.deck)) this.ride(me, dest.tile); // (not a deck freed meanwhile)
  }

  closeLiftChoice() {
    if (!this.liftChoice) return;
    this.liftChoice = null;
    this.onLiftChoice?.(null);
  }

  private ride(me: Worker, to: Tile) {
    [me.x, me.y] = to;
    me.liftLock = to;
    me.liftAt = performance.now();
    if (this.followId !== PLAYER_ID) this.follow(PLAYER_ID);
  }

  /** Standing in the airlock doorway? */
  private onAirlock(me: Worker) {
    return this.map.at(Math.floor(me.x + FOOT_X), Math.floor(me.y + FOOT_Y)) === 'E';
  }

  private spawnPlayer(now: number, at?: Tile) {
    const spot = at ?? this.map.spots.reception.find(([x, y]) => this.map.isWalkable(x, y)) ?? this.map.entrance;
    const me: Worker = {
      id: PLAYER_ID, sessionId: PLAYER_ID, isSub: false, name: 'You',
      look: { archetype: 'captain', color: '#f4f6fa', skin: '#f1c27d' },
      room: 'reception', spot, x: spot[0], y: spot[1], path: [], dir: 'down', walked: 0,
      status: 'resting', action: 'Arrow keys / WASD to walk, E to talk', actionAt: now, leaving: false,
    };
    this.workers.set(PLAYER_ID, me);
    this.applyName(me);
  }

  /** Can your feet be at (x, y)? Checks a small box around the feet against walkable tiles. */
  private playerFits(x: number, y: number) {
    const fx = x + FOOT_X;
    const fy = y + FOOT_Y;
    const rx = 0.24;
    const ry = 0.24;
    for (const [px, py] of [[fx - rx, fy - ry], [fx + rx, fy - ry], [fx - rx, fy + ry], [fx + rx, fy + ry]])
      if (!this.map.isWalkable(Math.floor(px), Math.floor(py))) return false;
    return true;
  }

  private updatePlayer(dt: number) {
    const me = this.workers.get(PLAYER_ID);
    if (!me) return;
    let dx = 0;
    let dy = 0;
    for (const k of this.keys) {
      dx += MOVE_KEYS[k][0];
      dy += MOVE_KEYS[k][1];
    }
    dx = Math.sign(dx);
    dy = Math.sign(dy);
    me.moving = dx !== 0 || dy !== 0;
    if (me.moving) {
      const len = Math.hypot(dx, dy);
      const step = (PLAYER_SPEED * dt) / len;
      // slide along walls: try each axis on its own
      const nx = me.x + dx * step;
      if (this.playerFits(nx, me.y)) me.x = nx;
      const ny = me.y + dy * step;
      if (this.playerFits(me.x, ny)) me.y = ny;
      me.walked += PLAYER_SPEED * dt;
      me.dir = Math.abs(dx) >= Math.abs(dy) && dx !== 0 ? (dx > 0 ? 'right' : 'left') : dy > 0 ? 'down' : 'up';
      // Stepping onto a turbolift pad takes you to the linked pad, or, on a hub pad with several decks,
      // asks where to; step off the pad before riding again.
      const [fx, fy] = [Math.floor(me.x + FOOT_X), Math.floor(me.y + FOOT_Y)];
      if (me.liftLock && (me.liftLock[0] !== fx || me.liftLock[1] !== fy)) {
        me.liftLock = undefined;
        if (this.liftChoice) this.closeLiftChoice();
      }
      const dests = this.liftDestinations(fx, fy);
      if (dests.length && !me.liftLock && this.liftIn(me) >= 1) {
        if (dests.length === 1) this.ride(me, dests[0].tile);
        else {
          me.liftLock = [fx, fy];
          this.liftChoice = dests;
          this.onLiftChoice?.(dests.map(({ deck, label }) => ({ deck, label })));
        }
      }
      me.room = this.map.roomAt(Math.floor(me.x + FOOT_X), Math.floor(me.y + FOOT_Y)) ?? me.room;
      if (this.followId !== PLAYER_ID) this.follow(PLAYER_ID);
      // Walking out through the airlock (pushing against the outer edge) leaves the office.
      const edge = this.map.entrance[0] === 0 ? dx < 0 && me.x <= 0.05 : dx > 0 && me.x >= this.map.w - 1.05;
      if (this.onAirlock(me) && edge) {
        this.workers.delete(PLAYER_ID);
        this.nearbyId = null;
        this.follow(null);
        this.keys.clear();
        this.setAway(true);
        return;
      }
    }
    // who's close enough to talk to?
    let best: string | null = null;
    let bestD = Infinity;
    for (const w of this.workers.values()) {
      if (w.id === PLAYER_ID || w.leaving) continue;
      const d = Math.hypot(w.x - me.x, (w.y - me.y) * 1.2);
      // the Manager sits behind his desk: you can talk to him from the other side of it
      const range = w.id === BOSS_ID ? 3.2 : TALK_RANGE;
      if (d < range && d < bestD) {
        bestD = d;
        best = w.id;
      }
    }
    this.nearbyId = best;
    // ...or to the Archive terminal or the billiards table (people first)
    this.nearTerminal = !best && this.nearTile(me, 'G');
    this.nearBilliards = !best && !this.nearTerminal && this.nearTile(me, 'L');
    // a console on the bridge (the Manager's room): the command screens
    this.nearConsole =
      !best && !this.nearTerminal && !this.nearBilliards && this.map.roomKeyAt(Math.floor(me.x + FOOT_X), Math.floor(me.y + FOOT_Y)) === BOSS_ROOM && this.nearTile(me, 'd');
  }
  /** Is a tile of kind `c` within reach of your feet? */
  private nearTile(me: Worker, c: string) {
    const fx = me.x + FOOT_X;
    const fy = me.y + FOOT_Y;
    for (let ty = Math.floor(fy) - 2; ty <= Math.floor(fy) + 2; ty++)
      for (let tx = Math.floor(fx) - 2; tx <= Math.floor(fx) + 2; tx++)
        if (this.map.at(tx, ty) === c && Math.hypot(tx + 0.5 - fx, (ty + 0.5 - fy) * 1.2) < 1.9) return true;
    return false;
  }
  /** You stand at a console on the bridge (press E for the command screens). */
  private nearConsole = false;
  /** Pressing E at a bridge console. */
  onConsole?: () => void;
  /** You stand at the billiards table in the lounge (press E to play). */
  private nearBilliards = false;
  /** Pressing E at the billiards table. */
  onBilliards?: () => void;
  /** You stand at the Archive terminal (press E for Claude's settings). */
  private nearTerminal = false;
  /** Pressing E at the Archive terminal. */
  onArchive?: () => void;

  // ---------- picking ----------

  pick(clientX: number, clientY: number): Pick {
    const [x, y] = this.toCanvas(clientX, clientY);
    const t = performance.now();
    const pad = 1.5 * this.scale;
    // the decks you can see, top deck first (it's drawn over the ones below)
    const decks = this.map.decks.length < 2 ? [0] : this.activeDecksBottomUp().filter((i) => this.deckAlpha[i] > 0.5).reverse();
    // sprites (the figure inside the sprite box), front-most first
    for (const deck of decks) {
      const visible = [...this.workers.values()].filter((w) => !w.leaving && (this.map.decks.length < 2 || this.deckOf(w) === deck));
      let hit: Pick = null;
      this.withDeck(deck, () => {
        for (const w of visible.sort((a, b) => depthOf(b.x, b.y) - depthOf(a.x, a.y))) {
          const b = this.spriteBox(w, t);
          const half = 4.5 * CHAR_SCALE * b.u; // about the figure's half width
          const [l, r] = [b.hx - half, b.hx + half];
          const top = b.hy - 5 * CHAR_SCALE * ISO_ZSCALE * b.u - half * 0.3;
          const bot = b.y + (SPRITE_FEET[1] + 1.5) * b.u;
          if (x >= l - pad && x <= r + pad && y >= top - pad && y <= bot + pad) {
            hit = { kind: 'worker', sessionId: w.sessionId, workerId: w.id };
            return;
          }
        }
      });
      if (hit) return hit;
    }
    // name tags / bubbles, top-most first
    for (const c of [...this.lastCallouts].reverse()) {
      const b = c.box;
      if (!c.w.leaving && x >= b.x && x <= b.x + b.w && y >= b.y && y <= b.y + b.h)
        return { kind: 'worker', sessionId: c.w.sessionId, workerId: c.w.id };
    }
    // room under the pointer: the floor tile there (furniture inside a room picks that room's floor too)
    const T = this.map.tileSize;
    for (const deck of decks) {
      const [dx, dy] = this.deckOffset(deck);
      const [u, v] = unIso((x - this.ox) / this.scale - dx, (y - this.oy) / this.scale - dy);
      // the room key there (`workshop@3` on a project deck); the pick carries the plain RoomId, and the exact
      // room is remembered for the highlight and zoom (see setSelection / roomToShow)
      const key = this.map.roomKeyAt(Math.floor(u / T), Math.floor(v / T));
      if (key && this.map.deckOfRoom(key) === deck) {
        this.pickedRoomKey = key;
        return { kind: 'room', roomId: key.split('@')[0] as RoomId };
      }
    }
    return null;
  }

  setHover(p: Pick) {
    this.hover = p;
  }

  // ---------- server sync ----------

  setSessions(sessions: SessionState[]) {
    this.lastSessions = sessions;
    for (const s of sessions) this.sessionProject.set(s.id, s.project);
    this.syncProjectDecks(sessions);
    const live = new Set<string>();
    const now = performance.now();
    for (const s of sessions) {
      const look: Look = {
        archetype: ARCHETYPES[hash(s.id, 'arch') % ARCHETYPES.length],
        color: SESSION_COLORS[s.color % SESSION_COLORS.length],
        skin: SKINS[hash(s.id, 'skin') % SKINS.length],
      };
      live.add(s.id);
      const main = this.upsert(s.id, s.id, false, shorten(displayName(s), 22), look, this.displayRoom(s.room, s.status), s.status, s.action, now);
      main.mail = s.mailbox ?? 0;
      main.waking = !!s.waking;
      for (const a of s.subagents) {
        const id = `${s.id}:${a.id}`;
        live.add(id);
        this.upsert(id, s.id, true, a.agentType, { ...look, archetype: 'astromech' }, this.displayRoom(a.room, a.status), a.status, a.action, now);
      }
    }
    for (const w of this.workers.values()) if (!live.has(w.id) && !w.leaving && !isNpc(w.id)) this.sendOff(w);
    this.synced = true;
  }

  private upsert(
    id: string,
    sessionId: string,
    isSub: boolean,
    name: string,
    look: Look,
    room: RoomId,
    status: WorkerStatus,
    action: string,
    now: number,
  ): Worker {
    let w = this.workers.get(id);
    if (!w || w.leaving) {
      if (w) this.workers.delete(id);
      const spot = this.claimSpot(id, room);
      // On first load put everyone straight at their spot. Afterwards sessions walk in through the
      // airlock and subagents walk out of the meeting room.
      let from: Tile = spot;
      if (this.synced) {
        const meeting = this.map.spots[this.placeKey('meeting', sessionId)];
        from = isSub && meeting.length ? meeting[hash(id) % meeting.length] : this.map.entrance;
      }
      w = {
        id, sessionId, isSub, name, look, room, spot,
        x: from[0], y: from[1], path: [], dir: 'down', walked: 0,
        status, action, actionAt: now, leaving: false,
      };
      this.workers.set(id, w);
      this.walkTo(w, spot);
      if (room === BOSS_ROOM && !isSub && this.synced && status === 'working' && action !== REPORT_ACTION) {
        w.errand = {};
        this.bossAssigns(name);
      }
    } else if (w.errand && room !== BOSS_ROOM) {
      // still on the way to (or at) the Manager's desk: go there next, once briefed
      w.errand.pendingRoom = room;
    } else if (w.room !== room || (w.errand && w.errand.pendingRoom)) {
      if (w.errand) w.errand.pendingRoom = undefined;
      if (w.room !== room) {
        this.moveTo(w, room);
        if (room === BOSS_ROOM && !isSub) {
          if (action === REPORT_ACTION) this.bossReceives(name);
          else if (status === 'waiting') this.bossSays(`${name} has a question for you. Come to my desk.`);
          else {
            w.errand = {};
            this.bossAssigns(name);
          }
        }
      }
    }
    if (w.action !== action || w.status !== status) w.actionAt = now;
    Object.assign(w, { look, status, action });
    w.baseName = name;
    this.applyName(w);
    return w;
  }

  /** Walk a worker to a free spot in another room. */
  private moveTo(w: Worker, room: RoomId) {
    this.releaseSpot(w);
    w.room = room;
    w.spot = this.claimSpot(w.id, room);
    this.walkTo(w, w.spot);
  }

  /** Errands: once at the Manager's desk, wait BRIEFING_MS, then head for the session's current room. */
  private tickErrand(w: Worker, now: number) {
    const e = w.errand;
    if (!e || w.leaving) return;
    if (w.path.length) return;
    if (e.briefedAt === undefined) {
      e.briefedAt = now;
      return;
    }
    if (now - e.briefedAt < BRIEFING_MS) return;
    w.errand = undefined;
    if (e.pendingRoom && e.pendingRoom !== w.room) this.moveTo(w, e.pendingRoom);
  }

  /** Worker is gone from the server: walk to the exit (subagents: back to the meeting room) and vanish. */
  private sendOff(w: Worker) {
    w.errand = undefined;
    this.releaseSpot(w);
    w.leaving = true;
    w.status = 'resting';
    w.action = w.isSub ? 'Done!' : 'Heading home';
    w.actionAt = performance.now();
    const target = w.isSub ? (this.map.spots[this.placeKey('meeting', w.sessionId)].at(-1) ?? this.map.entrance) : this.map.entrance;
    if (!this.walkTo(w, target)) this.workers.delete(w.id);
  }

  private tileOf(w: Worker): Tile {
    return w.path.length ? w.path[0] : [Math.round(w.x), Math.round(w.y)];
  }

  /** Plan a path from where the worker is (or the tile it's stepping onto) to `goal`. */
  private walkTo(w: Worker, goal: Tile): boolean {
    const path = findPath(this.map, this.tileOf(w), goal);
    if (path.length === 0) {
      // Unreachable (map edit?) -> teleport rather than get stuck.
      [w.x, w.y] = goal;
      w.path = [];
      return false;
    }
    w.path = path;
    return true;
  }

  private claimSpot(id: string, roomId: RoomId): Tile {
    // on the worker's project deck when it has one (ids: session id, or `${session}:${agent}` for helpers)
    const room = isNpc(id) ? roomId : this.placeKey(roomId, id.split(':')[0]);
    const spots = this.map.spots[room];
    if (spots.length === 0) return this.map.spots[ENTRANCE_ROOM][0] ?? this.map.entrance;
    const start = hash(id, room) % spots.length;
    const free = (list: Tile[], from: number) => {
      for (let i = 0; i < list.length; i++) {
        const s = list[(from + i) % list.length];
        if (!this.occupied.has(`${s[0]},${s[1]}`) && this.map.isWalkable(s[0], s[1])) return s;
      }
      return undefined;
    };
    const seats = this.map.seats[room];
    // in the Manager's office you come to stand in front of his desk, nearest him first
    const front = roomId === BOSS_ROOM ? this.deskFront() : [];
    const spot =
      (front.length ? free(front, 0) : undefined) ??
      (seats.length ? free(seats, hash(id, room, 'seat') % seats.length) : undefined) ??
      free(spots, start) ??
      free(this.map.overflow[room], start) ??
      spots[start]; // full: share
    this.occupied.set(`${spot[0]},${spot[1]}`, id);
    return spot;
  }

  /**
   * Floor tiles right in front of the Manager's desk (below it; west of a north-south desk, facing him),
   * nearest his seat first.
   */
  private deskFront(): Tile[] {
    if (this.deskFrontCache) return this.deskFrontCache;
    const [x0, y0, x1, y1] = this.map.rooms[BOSS_ROOM].rect;
    const across = this.bossFace === 'left';
    const bx = this.bossSeat?.[0] ?? (x0 + x1) / 2;
    const by = this.bossSeat?.[1] ?? (y0 + y1) / 2;
    const out: Tile[] = [];
    for (let y = y0 + 1; y < y1; y++)
      for (let x = x0 + 1; x < x1; x++)
        if (this.map.at(x, y) === '.' && this.map.at(across ? x + 1 : x, across ? y : y - 1) === 'R') out.push([x, y]);
    if (across) out.sort((a, b) => Math.abs(a[1] - by) - Math.abs(b[1] - by) || a[1] - b[1]);
    else out.sort((a, b) => Math.abs(a[0] - bx) - Math.abs(b[0] - bx) || a[0] - b[0]);
    this.deskFrontCache = out;
    return out;
  }
  private deskFrontCache: Tile[] | null = null;

  private releaseSpot(w: Worker) {
    const k = `${w.spot[0]},${w.spot[1]}`;
    if (this.occupied.get(k) === w.id) this.occupied.delete(k);
  }

  // ---------- simulation ----------

  private update(dt: number) {
    for (const w of [...this.workers.values()]) {
      if (w.id === PLAYER_ID) continue; // moved by the keyboard in updatePlayer
      // the guard strolls on his rounds, but hurries when the Manager sends him for a sleeper
      const pace = w.id.startsWith('npc:piet') ? PIET_SPEED : w.id === GUARD_ID && !this.guardTarget ? GUARD_PATROL_SPEED : 1;
      let budget = WALK_SPEED * dt * pace;
      // just out of a turbolift: wait on the pad while the beam fades
      if (this.liftIn(w) < 1) budget = 0;
      while (budget > 0 && w.path.length) {
        const [tx, ty] = w.path[0];
        const dx = tx - w.x;
        const dy = ty - w.y;
        const dist = Math.abs(dx) + Math.abs(dy);
        if (dist < 1e-6) {
          w.path.shift();
          continue;
        }
        if (dist > 1.5) {
          // the next step is the linked pad on another deck: ride the turbolift
          [w.x, w.y] = [tx, ty];
          w.path.shift();
          w.liftAt = performance.now();
          break;
        }
        if (Math.abs(dx) > Math.abs(dy)) w.dir = dx > 0 ? 'right' : 'left';
        else w.dir = dy > 0 ? 'down' : 'up';
        const step = Math.min(budget, dist);
        // Move along one axis at a time (paths are 4-directional).
        if (Math.abs(dx) > 1e-6) w.x += Math.sign(dx) * Math.min(step, Math.abs(dx));
        else w.y += Math.sign(dy) * Math.min(step, Math.abs(dy));
        w.walked += step;
        budget -= step;
      }
      if (!w.path.length) {
        if (w.leaving) {
          this.workers.delete(w.id);
          // the last one off a project deck may free it (checked below, not only on the next server update)
          if (this.map.decks[this.deckOf(w)]?.project) this.deckSyncDue = true;
          continue;
        }
        // Turn to face you while being poked, otherwise face your furniture (the manager faces his visitors).
        w.dir = this.pokes.has(w.id) ? 'down' : w.id === BOSS_ID ? this.bossDir : this.restingDir(w);
      }
      this.tickErrand(w, performance.now());
    }
    const now = performance.now();
    if (this.deckSyncDue) {
      this.deckSyncDue = false;
      this.syncProjectDecks(this.lastSessions);
    }
    for (const [id, t0] of this.pokes) if (now - t0 > POKE_MS * 2) this.pokes.delete(id);
    // When the clock crosses 16:30 or midnight, send people to (or back from) the cantina.
    if (now > this.eveningCheckAt) {
      this.eveningCheckAt = now + 5000;
      const ev = this.isEvening();
      if (ev !== this.evening) {
        this.evening = ev;
        if (this.synced) this.setSessions(this.lastSessions);
      }
      this.applyHoliday();
    }
    this.tickSint(now);
    this.tickBoss(now);
    this.tickGuard(now);
    if (this.synced && !this.playerAway && !this.workers.has(PLAYER_ID)) this.spawnPlayer(now);
    this.updatePlayer(dt);
  }

  /**
   * Behind the manager's desk. A desk running north-south (the Star Destroyer's station across the head
   * of the walkway) puts him on its east side, facing west down the walkway, beside its middle; a desk
   * running east-west puts him on the floor tile north of it, away from doors, rightmost first.
   */
  private findBossSeat(): Tile | null {
    const [x0, y0, x1, y1] = this.map.rooms[BOSS_ROOM].rect;
    const nearDoor = (x: number, y: number) =>
      [-1, 0, 1].some((dx) => [-1, 0, 1].some((dy) => 'DE'.includes(this.map.at(x + dx, y + dy))));
    const R = (x: number, y: number) => this.map.at(x, y) === 'R';
    const east: Tile[] = [];
    for (let x = x0 + 1; x < x1; x++)
      for (let y = y0 + 1; y < y1; y++)
        if (this.map.at(x, y) === '.' && R(x - 1, y) && (R(x - 1, y - 1) || R(x - 1, y + 1)) && !nearDoor(x, y)) east.push([x, y]);
    if (east.length) {
      this.bossFace = 'left';
      const mid = east.reduce((s, t) => s + t[1], 0) / east.length;
      return east.sort((a, b) => Math.abs(a[1] - mid) - Math.abs(b[1] - mid) || a[1] - b[1])[0];
    }
    this.bossFace = 'down';
    for (let x = x1 - 1; x > x0; x--)
      for (let y = y0 + 1; y < y1; y++)
        if (this.map.at(x, y) === '.' && this.map.at(x, y + 1) === 'R' && !nearDoor(x, y)) return [x, y];
    return null;
  }

  /** The guard's post: the Sleeping Quarters floor tile closest to its door (but not in the doorway). */
  private findGuardPost(): Tile | null {
    const room = this.map.rooms[SLEEP_ROOM];
    if (!room) return null;
    const [x0, y0, x1, y1] = room.rect;
    const doors: Tile[] = [];
    for (let y = y0; y <= y1; y++)
      for (let x = x0; x <= x1; x++) if (this.map.at(x, y) === 'D') doors.push([x, y]);
    const near = (x: number, y: number) => doors.some(([dx, dy]) => Math.abs(dx - x) <= 1 && Math.abs(dy - y) <= 1);
    let best: Tile | null = null;
    let bestD = Infinity;
    for (let y = y0 + 1; y < y1; y++)
      for (let x = x0 + 1; x < x1; x++) {
        if (this.map.at(x, y) !== '.' || near(x, y)) continue;
        const d = Math.min(...doors.map(([dx, dy]) => Math.abs(dx - x) + Math.abs(dy - y)), 99);
        if (d < bestD) [best, bestD] = [[x, y], d];
      }
    return best;
  }

  /** The guard stands watch; when someone is being woken he walks over, shakes them awake, and goes back. */
  private tickGuard(now: number) {
    if (!this.guardPost || !this.synced) return;
    const post = this.guardPost;
    let guard = this.workers.get(GUARD_ID);
    if (!guard) {
      const [x, y] = post;
      guard = {
        id: GUARD_ID, sessionId: GUARD_ID, isSub: false, name: NPC_INFO[GUARD_ID].name,
        look: { archetype: 'clone', color: '#2f6fd6', skin: '#c68642' }, // Captain Rex: 501st blue
        room: SLEEP_ROOM, spot: [x, y], x, y, path: [], dir: 'down', walked: 0,
        status: 'resting', action: 'All quiet.', actionAt: now, leaving: false,
      };
      this.occupied.set(`${x},${y}`, GUARD_ID); // nobody sleeps on his post
      this.workers.set(GUARD_ID, guard);
      this.applyName(guard);
    }
    const target = [...this.workers.values()].find((w) => w.waking && !w.leaving);
    if (target && this.guardTarget !== target.id) {
      // Off to fetch them: stand on a free floor tile next to where they sleep.
      this.guardTarget = target.id;
      this.guardArrived = false;
      const [tx, ty] = target.spot;
      const next = ([[0, 1], [-1, 0], [1, 0], [0, -1]] as const)
        .map(([dx, dy]): Tile => [tx + dx, ty + dy])
        .find(([x, y]) => this.map.isWalkable(x, y) && !this.occupied.has(`${x},${y}`));
      this.walkTo(guard, next ?? post);
      guard.action = `On my way, ${target.name}.`;
      guard.actionAt = now;
    } else if (target && !this.guardArrived && !guard.path.length) {
      this.guardArrived = true;
      guard.action = `Up, ${target.name}! The Manager wants you.`;
      guard.actionAt = now;
      guard.dir = target.x < guard.x ? 'left' : target.x > guard.x ? 'right' : target.y < guard.y ? 'up' : 'down';
      this.poke(target.id); // they jolt awake
    } else if (!target && this.guardTarget) {
      this.guardTarget = null;
      this.guardArrived = false;
      this.guardStopsLeft = 0;
      this.guardPatrolAt = now + this.guardRest();
      this.walkTo(guard, post);
      guard.action = 'Back to my post.';
      guard.actionAt = now;
    } else if (!target && !guard.path.length) {
      // patrol rounds: a few stops around the ship, then back to the post for a rest
      if (!this.guardPatrolAt) this.guardPatrolAt = now + this.guardRest();
      const atPost = guard.x === post[0] && guard.y === post[1];
      if (this.guardStopsLeft > 0) {
        this.guardStopsLeft--;
        const stop = this.guardStopsLeft > 0 ? this.patrolStop(guard) : null;
        if (stop) {
          this.walkTo(guard, stop.tile);
          guard.action = GUARD_PATROL[Math.floor(Math.random() * GUARD_PATROL.length)](stop.where);
        } else {
          this.guardStopsLeft = 0;
          this.guardPatrolAt = now + this.guardRest();
          this.walkTo(guard, post);
          guard.action = 'Rounds done. Back to my post.';
        }
        guard.actionAt = now;
      } else if (atPost && now > this.guardPatrolAt) {
        const [lo, hi] = GUARD_STOPS;
        this.guardStopsLeft = lo + Math.floor(Math.random() * (hi - lo + 1)) + 1; // +1: the walk home
      } else if (atPost && now - guard.actionAt > 30000) {
        guard.action = GUARD_IDLE[Math.floor(Math.random() * GUARD_IDLE.length)];
        guard.actionAt = now;
      }
    }
  }

  private guardRest() {
    const [lo, hi] = GUARD_REST_MS;
    return lo + Math.random() * (hi - lo);
  }

  /**
   * A random place for the guard to check: a free floor tile anywhere on board (a room, a corridor or the
   * cockpit), a fair walk from where he stands, and never the Manager's chair or someone's spot.
   */
  private patrolStop(guard: Worker): { tile: Tile; where: string } | null {
    if (!this.patrolTiles) {
      this.patrolTiles = [];
      for (let y = 0; y < this.map.h; y++)
        for (let x = 0; x < this.map.w; x++) if (this.map.at(x, y) === '.') this.patrolTiles.push([x, y]);
    }
    for (let i = 0; i < 30; i++) {
      const t = this.patrolTiles[Math.floor(Math.random() * this.patrolTiles.length)];
      if (!t || Math.abs(t[0] - guard.x) + Math.abs(t[1] - guard.y) < 6) continue;
      if (!this.deckActive(this.map.deckAt(t[0]))) continue; // no rounds on project decks nobody has
      if (!this.map.isWalkable(t[0], t[1]) || this.occupied.has(`${t[0]},${t[1]}`)) continue;
      const key = this.map.roomKeyAt(t[0], t[1]);
      const deck = this.map.decks[this.map.deckAt(t[0])];
      // a named area (Mess Hall, Med Bay, Hangar Bay...) when it's in one
      const area = this.map.areas.find((a) => a.deck === undefined && t[0] > a.rect[0] && t[0] < a.rect[2] && t[1] > a.rect[1] && t[1] < a.rect[3]);
      const where = key ? `${this.map.rooms[key].label}${deck.project ? ` on ${deck.label}` : ''}` : area ? area.label : this.map.at(t[0] + 1, t[1]) === 'V' || this.map.at(t[0], t[1] + 1) === 'V' ? 'cockpit' : 'corridors';
      return { tile: t, where };
    }
    return null;
  }
  private patrolTiles: Tile[] | null = null;

  private bossTiles(): Tile[] {
    return this.bossSeat ? [this.bossSeat] : [];
  }

  /** The manager sits at his desk; he greets anyone who comes in with a new task. */
  private tickBoss(now: number) {
    if (!this.bossSeat || !this.synced) return;
    let boss = this.workers.get(BOSS_ID);
    if (!boss) {
      const [x, y] = this.bossSeat;
      boss = {
        id: BOSS_ID, sessionId: BOSS_ID, isSub: false, name: 'The Manager',
        look: { archetype: 'boss', color: '#16171c', skin: '#f1c27d' },
        room: BOSS_ROOM, spot: [x, y], x, y, path: [], dir: 'down', walked: 0,
        status: 'resting', action: 'Status report.', actionAt: now, leaving: false,
      };
      this.workers.set(BOSS_ID, boss);
      this.applyName(boss);
      this.bossNextLine = now + 15000;
    }
    if (now > this.bossNextLine) {
      boss.action = BOSS_IDLE[Math.floor(Math.random() * BOSS_IDLE.length)];
      boss.actionAt = now;
      this.bossNextLine = now + 20000 + Math.random() * 20000;
    }
    if (now > this.bossTurnAt) {
      // mostly facing his visitors, with the odd glance to either side
      const face = this.bossFace;
      const glance: Dir[] = face === 'left' ? ['up', 'down'] : ['left', 'right'];
      const next: Dir = this.bossDir !== face ? face : glance[Math.random() < 0.5 ? 0 : 1];
      this.bossDir = next;
      this.bossSwayUntil = now + 700;
      this.bossTurnAt = now + (next === face ? 5000 + Math.random() * 6000 : 1500 + Math.random() * 1500);
    }
  }

  /** How many reports you haven't read yet; shown as 📄 on the Manager's name tag. */
  setUnreadReports(n: number) {
    this.unreadReports = n;
  }

  /** How many of Claude's questions wait at the Manager's desk; shown as ❓ on his name tag. */
  setOpenQuestions(n: number) {
    this.openQuestions = n;
  }

  /** How many permission requests wait at the Manager's desk; shown as 🔐 on his name tag. */
  setOpenApprovals(n: number) {
    this.openApprovals = n;
  }

  /** Someone just came to the manager's office for a new task. */
  private bossAssigns(name: string) {
    this.bossSays(BOSS_ASSIGN[Math.floor(Math.random() * BOSS_ASSIGN.length)](name));
  }

  /** Someone walked their finished turn's report over. */
  private bossReceives(name: string) {
    this.bossSays(BOSS_RECEIVE[Math.floor(Math.random() * BOSS_RECEIVE.length)](name));
  }

  private bossSays(line: string) {
    const boss = this.workers.get(BOSS_ID);
    if (!boss) return;
    boss.action = line;
    boss.actionAt = performance.now();
    this.bossNextLine = boss.actionAt + 15000;
    if (this.bossDir !== this.bossFace) this.bossSwayUntil = boss.actionAt + 700;
    this.bossDir = this.bossFace;
    this.bossTurnAt = boss.actionAt + 6000;
  }

  /** Sinterklaas and his pieten stroll around during his season and stop by workers to say hello. */
  private tickSint(now: number) {
    const visitors = [
      { id: SINT_ID, name: 'Sinterklaas', look: { archetype: 'sint', color: '#c8102e', skin: '#f1c27d' } as Look, delay: 0 },
      ...PIETEN.map((p, i) => ({ id: p.id, name: p.name, look: { archetype: 'piet', color: p.color, skin: p.skin } as Look, delay: 2500 + i * 2200 })),
    ];
    if (this.holiday !== 'sinterklaas' || !this.visitorsOn) {
      // season over (or switched off): everyone heads home through the airlock
      for (const v of visitors) {
        const w = this.workers.get(v.id);
        if (w && !w.leaving) {
          w.leaving = true;
          if (!this.walkTo(w, this.map.entrance)) this.workers.delete(v.id);
        }
      }
      this.npcs.clear();
      return;
    }
    if (!this.synced) return;
    if (!this.npcStart) this.npcStart = now;
    for (const v of visitors) {
      let w = this.workers.get(v.id);
      if (!w) {
        if (now - this.npcStart < v.delay) continue; // pieten follow the Sint in one by one
        const [ex, ey] = this.map.entrance;
        const isPiet = v.look.archetype === 'piet';
        w = {
          id: v.id, sessionId: v.id, isSub: false, name: v.name, look: v.look,
          room: 'reception', spot: [ex, ey], x: ex, y: ey, path: [], dir: 'right', walked: 0,
          status: 'resting', action: isPiet ? '' : 'Dag allemaal! 🎁', actionAt: now, leaving: false,
        };
        this.workers.set(v.id, w);
        this.applyName(w);
        this.npcs.set(v.id, { nextAt: now, greeting: null });
      }
      this.tickVisitor(w, now);
    }
    this.throws = this.throws.filter((th) => now - th.t0 < 1400);
  }

  private npcStart = 0;
  /** Last time a visitor said hello to each worker. */
  private greeted = new Map<string, number>();
  /** Holiday visitors on/off (the header toggle); remembered per browser. */
  private visitorsOn = readFlag(VISITORS_KEY, true);
  /** Where the manager sits (behind the desk) and when he next says something. */
  private bossSeat: Tile | null = null;
  /** Where the guard stands in the Sleeping Quarters when nobody needs waking. */
  private guardPost: Tile | null = null;
  /** Worker the guard is fetching. */
  private guardTarget: string | null = null;
  private guardArrived = false;
  /** Patrol rounds: when the next round starts, and how many stops are left on the current one. */
  private guardPatrolAt = 0;
  private guardStopsLeft = 0;
  private bossNextLine = 0;
  /** He looks around the room now and then; the cape sways while he turns. */
  private bossDir: Dir = 'down';
  /** Which way the Manager faces at his desk: toward the room ('down'), or down the walkway ('left'). */
  private bossFace: Dir = 'down';
  private bossTurnAt = 0;
  private bossSwayUntil = 0;

  private tickVisitor(w: Worker, now: number) {
    const st = this.npcs.get(w.id);
    if (!st || w.path.length || w.leaving) return;
    const isPiet = w.look.archetype === 'piet';
    if (st.greeting) {
      // arrived next to someone: a short hello
      w.action = isPiet ? `Hoi ${st.greeting}! 🍪` : `Dag ${st.greeting}! 🎁`;
      w.actionAt = now;
      if (isPiet && Math.random() < 0.3) this.throwPepernoten(w, now);
      st.greeting = null;
      st.nextAt = now + 12_000 + Math.random() * 10_000;
      return;
    }
    if (now < st.nextAt) return;
    // Only visit people who aren't busy (and not twice in a row): never someone working or
    // waiting for your permission.
    const people = [...this.workers.values()].filter(
      (p) =>
        !isNpc(p.id) &&
        !p.leaving &&
        !p.path.length &&
        (p.status === 'resting' || p.status === 'idle') &&
        now - (this.greeted.get(p.id) ?? -Infinity) > GREET_COOLDOWN_MS,
    );
    const target = people.length && Math.random() < 0.35 ? people[Math.floor(Math.random() * people.length)] : null;
    if (target) {
      const [tx, ty] = [Math.round(target.x), Math.round(target.y)];
      const next = ([[0, 1], [-1, 0], [1, 0], [0, -1]] as const)
        .map(([dx, dy]) => [tx + dx, ty + dy] as Tile)
        .find(([x, y]) => this.map.at(x, y) === '.' && this.map.isWalkable(x, y));
      if (next && this.walkTo(w, next)) {
        w.room = target.room;
        st.greeting = target.name;
        this.greeted.set(target.id, now);
        return;
      }
    }
    // wander somewhere, mostly quietly
    // any room on a deck in use (project decks' rooms are keyed `room@deck`)
    const rooms = Object.keys(this.map.spots).filter((k) => this.deckActive(this.map.deckOfRoom(k)));
    const key = rooms[Math.floor(Math.random() * rooms.length)];
    const spots = this.map.spots[key].filter(([x, y]) => this.map.isWalkable(x, y));
    if (spots.length && this.walkTo(w, spots[Math.floor(Math.random() * spots.length)])) {
      w.room = key.split('@')[0] as RoomId;
      if (Math.random() < 0.2) {
        const lines = isPiet ? PIET_LINES : SINT_LINES;
        w.action = lines[Math.floor(Math.random() * lines.length)];
        w.actionAt = now;
      }
    }
    st.nextAt = now + (isPiet ? 15_000 : 25_000) + Math.random() * 15_000;
  }

  /** Header toggle: holiday visitors on or off. */
  setVisitors(on: boolean) {
    this.visitorsOn = on;
    writeFlag(VISITORS_KEY, on);
    if (on) this.npcStart = 0; // walk in again, one by one
  }

  get visitorsEnabled() {
    return this.visitorsOn;
  }

  private throwPepernoten(w: Worker, now: number) {
    const T = this.map.tileSize;
    this.throws.push({ x: (w.x + FOOT_X) * T, y: (w.y + FOOT_Y) * T, t0: now, seed: Math.floor(Math.random() * 1e6) });
  }

  /** Pepernoten flying out in little arcs and bouncing on the floor. */
  /** How far (0..1) someone is through stepping out of a turbolift; 1 when not riding. */
  private liftIn(w: Worker, now = performance.now()) {
    return w.liftAt === undefined ? 1 : Math.min(1, (now - w.liftAt) / LIFT_MS);
  }

  /** A column of light on the pad while someone steps out of a turbolift. */
  private drawLiftBeams(sorted: Worker[], t: number) {
    const { ctx } = this;
    const now = performance.now();
    this.screenMode();
    ctx.save();
    ctx.globalCompositeOperation = 'lighter';
    for (const w of sorted) {
      const p = this.liftIn(w, now);
      if (p >= 1) continue;
      const [fx, fy] = [Math.round(w.x) + 0.5, Math.round(w.y) + 0.5];
      const [bx, by] = this.worldScreen(fx, fy, 0);
      const [, ty] = this.worldScreen(fx, fy, 30);
      const half = 5.5 * this.scale * (1 - p * 0.4);
      const a = Math.sin(p * Math.PI) * 0.75;
      // the column: clear at the top, `a` at the pad (a stretched fade image, no gradient object per frame)
      ctx.globalAlpha = a;
      ctx.drawImage(vFade('120,245,255'), bx - half, ty, half * 2, by - ty);
      ctx.globalAlpha = 1;
      // rising sparkles
      for (let i = 0; i < 6; i++) {
        const k = hash(w.id, i);
        const sx = bx + (((k % 100) / 100) * 2 - 1) * half;
        const sy = by - ((p + (k % 37) / 37 + t / 900) % 1) * (by - ty);
        ctx.fillStyle = `rgba(200,252,255,${a})`;
        ctx.fillRect(sx - this.scale * 0.4, sy - this.scale * 0.4, this.scale * 0.8, this.scale * 0.8);
      }
    }
    ctx.restore();
  }

  /** Pepernoten flying, for the throws made on `deck` (in that deck's pass). */
  private drawThrows(now: number, deck = -1) {
    const { ctx, scale: s } = this;
    this.screenMode();
    for (const th of this.throws) {
      if (deck >= 0 && this.map.decks.length > 1 && this.map.deckAt(Math.floor(th.x / this.map.tileSize)) !== deck) continue;
      // launched from about hand height above the thrower's feet
      const [bx, by] = this.toScreen(th.x * s, th.y * s);
      const p = (now - th.t0) / 1100;
      if (p > 1.25) continue;
      for (let i = 0; i < 9; i++) {
        const k = hash(th.seed, i);
        const angle = Math.PI * (0.1 + 0.8 * ((k % 100) / 100)) + Math.PI; // upward fan
        const speed = 18 + (k >> 7) % 22;
        const q = Math.min(p, 1);
        const dx = Math.cos(angle) * speed * q;
        const arc = Math.sin(Math.min(q, 1) * Math.PI) * (10 + (k % 8)); // up then down to the floor
        const x = bx + dx * s;
        const y = by + (-8 + 6 * q - arc) * s;
        ctx.globalAlpha = p > 1 ? Math.max(0, 1 - (p - 1) * 4) : 1;
        // a little round cookie: body plus a lit top-left facet
        const base = i % 2 ? '#8a5a30' : '#a06a3a';
        ctx.fillStyle = base;
        ctx.beginPath();
        ctx.ellipse(x + 0.8 * s, y + 0.7 * s, 0.8 * s, 0.7 * s, 0, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = shade(base, 0.25);
        ctx.beginPath();
        ctx.ellipse(x + 0.6 * s, y + 0.5 * s, 0.4 * s, 0.32 * s, 0, 0, Math.PI * 2);
        ctx.fill();
      }
    }
    ctx.globalAlpha = 1;
  }

  /** Face the furniture next to your spot (desk above you -> face up, etc.). */
  private restingDir(w: Worker): Dir {
    const [x, y] = [Math.round(w.x), Math.round(w.y)];
    const furniture = (c: string) => !'.DEU#V '.includes(c);
    if (furniture(this.map.at(x, y - 1))) return 'up';
    if (furniture(this.map.at(x - 1, y))) return 'left';
    if (furniture(this.map.at(x + 1, y))) return 'right';
    return 'down';
  }

  // ---------- drawing ----------

  private draw(t: number) {
    const { map } = this;
    // The world (ship, crew, effects) goes to PixiJS through the Canvas 2D-style adapter when WebGL is up;
    // the overlay (name tags, labels, highlights, snow) is always Canvas 2D, on top.
    const gl = this.gl;
    if (gl) {
      gl.ctx.begin();
      gl.ctx.canvas = this.canvas;
      this.ctx = gl.ctx as unknown as CanvasRenderingContext2D;
    } else this.ctx = this.overlay;
    const ctx = this.ctx;
    // Baked art is high-res low-poly now: smooth scaling, not the old pixel grid.
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = this.smoothing();
    this.screenMode();
    if (!gl) {
      ctx.fillStyle = '#0b1026';
      ctx.fillRect(0, 0, this.canvas.width, this.canvas.height); // (WebGL clears to this colour itself)
    }
    this.drawLiftStreaks(performance.now());

    // back to front: by row, then along the row (reused arrays: this runs every frame)
    const all = this.sortedWorkers;
    all.length = 0;
    for (const w of this.workers.values()) all.push(w);
    all.sort(byDepth);
    this.updateDoors(t, all);
    const multi = map.decks.length > 1;
    const perDeck = this.deckWorkers;
    map.decks.forEach((_, i) => ((perDeck[i] ??= []).length = 0));
    if (multi) for (const w of all) perDeck[this.deckOf(w)].push(w);
    // Bottom deck first: upper decks (on their towers) cover what's behind them.
    const passes: Array<{ deck: number; alpha: number; workers: Worker[] }> = [];
    // bottom deck first (by height): upper decks cover what's below them
    (multi ? this.decksToDraw() : [0]).forEach((i) => {
      const shownAlpha = multi ? this.deckAlpha[i] : 1;
      if (shownAlpha <= 0.01 || !this.layers[i]) return;
      const workers = multi ? perDeck[i] : all;
      passes.push({ deck: i, alpha: shownAlpha, workers });
      // outside, decks with levels below are see-through (X-ray), and the one you point at is solid
      const alpha = shownAlpha * this.xray(i);
      this.withDeck(i, () => {
        if (gl) {
          // a fading deck is faded as one group (an alpha filter), so its overlapping parts don't show through
          gl.ctx.beginGroup(alpha);
          this.drawDeck(i, workers, t);
          gl.ctx.endGroup();
          return;
        }
        if (alpha >= 0.99) return this.drawDeck(i, workers, t);
        // fading in or out: draw the deck on its own, then blend it in (only its box on screen)
        const fade = (this.fadeCanvas ??= document.createElement('canvas'));
        if (fade.width !== this.canvas.width || fade.height !== this.canvas.height) {
          [fade.width, fade.height] = [this.canvas.width, this.canvas.height];
          this.fadeCtx = null; // resizing resets the context state
        }
        const fctx = (this.fadeCtx ??= fade.getContext('2d')!);
        fctx.imageSmoothingEnabled = true;
        fctx.imageSmoothingQuality = this.smoothing();
        const box = this.deckScreenBox(i);
        if (!box) return;
        fctx.setTransform(1, 0, 0, 1, 0, 0);
        fctx.clearRect(box.x, box.y, box.w, box.h);
        this.ctx = fctx;
        try {
          this.drawDeck(i, workers, t);
        } finally {
          this.ctx = ctx;
        }
        this.screenMode();
        ctx.globalAlpha = alpha;
        ctx.drawImage(fade, box.x, box.y, box.w, box.h, box.x, box.y, box.w, box.h);
        ctx.globalAlpha = 1;
      });
    });

    // WebGL: render the world, then switch to the (cleared) Canvas 2D overlay for the rest
    if (gl) {
      gl.app.renderer.render(gl.ctx.root);
      gl.ctx.end();
      this.ctx = this.overlay;
      this.overlay.setTransform(1, 0, 0, 1, 0, 0);
      this.overlay.clearRect(0, 0, this.canvas.width, this.canvas.height);
      this.overlay.imageSmoothingEnabled = true;
      this.overlay.imageSmoothingQuality = 'high';
    }

    this.screenMode();
    this.decor.drawOverlay(this.holiday, this.decorView(), t);
    // (room labels and highlights only where you can see in: not on a deck with its roof on)
    const solid = passes.filter((p) => p.alpha > 0.5 && !this.roofed(p.deck));
    const withCrew = passes.filter((p) => p.alpha > 0.5);
    const shown = (id: RoomKey | null | undefined): id is RoomKey => !!id && solid.some((p) => p.deck === map.deckOfRoom(id));
    // (a room only the project decks have: the one with people in it, see roomToShow)
    const sel = this.sel.roomId ? this.roomToShow(this.sel.roomId) : null;
    const hover = this.hover?.kind === 'room' ? this.roomToShow(this.hover.roomId) : null;
    if (shown(sel)) this.withDeck(map.deckOfRoom(sel), () => this.drawRoomHighlight(t, sel, 'selected'));
    if (shown(hover) && hover !== sel) this.withDeck(map.deckOfRoom(hover), () => this.drawRoomHighlight(t, hover, 'hover'));
    for (const p of solid) this.withDeck(p.deck, () => this.drawRoomLabels(p.deck));

    this.screenMode();
    this.lastCallouts = [];
    for (const p of withCrew)
      this.withDeck(p.deck, () => {
        const callouts = this.layoutCallouts(p.workers, t);
        this.lastCallouts.push(...callouts);
        for (const c of callouts) this.drawCallout(c, t);
      });
    // outside: each deck's name plate, on top of everything
    this.drawDeckPlates();
  }

  /**
   * Smoothing for the baked art. Shrinking it (zoom up to about 1) needs 'high' to stay crisp; enlarging
   * it (zoomed in) looks the same with 'medium', and 'high' there costs a lot of GPU per frame (measured:
   * 39 fps vs 120 at 4x zoom).
   */
  private smoothing(): ImageSmoothingQuality {
    // mid deck change the zoom sweeps through every level and everything is moving: 'medium' looks the
    // same in motion and spares the costly high-quality shrinking of the big layers on those frames
    return this.scale > ART_RES || this.deckTrans ? 'medium' : 'high';
  }

  /**
   * Device-pixel box (clamped to the canvas) of a deck and everything on it, in the current camera offset:
   * what a fading deck has to clear and blend. Padded for name tags and bubbles above the crew.
   */
  private deckScreenBox(deck: number) {
    const b = this.mapBounds(deck);
    const pad = 40 * this.scale;
    const x0 = Math.max(0, Math.floor(this.ox + b.x0 * this.scale - pad));
    const y0 = Math.max(0, Math.floor(this.oy + b.y0 * this.scale - pad * 2));
    const x1 = Math.min(this.canvas.width, Math.ceil(this.ox + b.x1 * this.scale + pad));
    const y1 = Math.min(this.canvas.height, Math.ceil(this.oy + b.y1 * this.scale + pad));
    return x1 > x0 && y1 > y0 ? { x: x0, y: y0, w: x1 - x0, h: y1 - y0 } : null;
  }

  private decorView(): DecorView {
    return {
      ctx: this.ctx, s: this.scale, dpr: this.dpr, width: this.canvas.width, height: this.canvas.height,
      px: (tx) => this.px(tx), py: (ty) => this.py(ty),
    };
  }

  /**
   * The tiles of a deck that can show on screen, [col0, row0, col1, row1] inclusive, in the current camera
   * offset: the canvas corners mapped back onto the floor, padded for things rising up from the rows just
   * below the screen and leaning in from the side, and clamped to the deck's box.
   */
  private visibleTiles(deck: number): [number, number, number, number] {
    const T = this.map.tileSize;
    const s = this.scale;
    let [u0, v0, u1, v1] = [Infinity, Infinity, -Infinity, -Infinity];
    for (const [x, y] of [[0, 0], [this.canvas.width, 0], [0, this.canvas.height], [this.canvas.width, this.canvas.height]]) {
      const [u, v] = unIso((x - this.ox) / s, (y - this.oy) / s);
      [u0, v0, u1, v1] = [Math.min(u0, u), Math.min(v0, v), Math.max(u1, u), Math.max(v1, v)];
    }
    const b = this.deckBoxes[deck];
    // heights lean up (north) and left in plan: rows just south and columns just right of the window can
    // still reach into it
    const lean = Math.ceil(Math.abs(leanU(MAX_RISE + 40)) / T) + 1;
    const rise = Math.ceil((MAX_RISE + 40) / T) + 1;
    return [
      Math.max(b.x0, Math.floor(u0 / T) - 1),
      Math.max(b.y0, Math.floor(v0 / T) - 1),
      Math.min(b.x1, Math.floor(u1 / T) + lean),
      Math.min(b.y1, Math.floor(v1 / T) + rise),
    ];
  }

  /** One deck and everything on it, in the current camera offset (see withDeck). */
  private drawDeck(deck: number, sorted: Worker[], t: number) {
    const { ctx, map, scale: s } = this;
    const T = map.tileSize;
    // WebGL at night: darken the deck's own pixels (lights stay bright, see PixiCtx.tint) instead of a
    // tinted rectangle over its box, which also darkened the open space around the hull
    if (this.gl) this.gl.ctx.tint = this.nightTint();
    const roof = map.decks.length > 1 ? (this.roofA[deck] ?? 0) : 0;
    if (roof >= 0.99) {
      // closed (seen from outside): just the hull, the superstructure on it and what's mounted outside;
      // nothing inside needs drawing
      this.drawShell(deck, 1);
      this.drawCrewPips(deck, sorted, t);
      for (const tw of this.towers) if (tw.lower === deck) this.drawTower(tw);
      this.drawGlassHull(deck);
      this.drawExterior(deck, t);
      if (this.gl) this.gl.ctx.tint = null;
      return;
    }
    this.planMode();
    // Clip the world (the floor and everything standing on it) to this deck's columns. With WebGL that is
    // left out (everything drawn below is this deck's own already, and a mask costs a stencil pass); only
    // the build-up scan of an arriving deck clips there.
    ctx.save();
    if (map.decks.length > 1) {
      const d = map.decks[deck];
      // tall enough for the crew's name tags and for the hull blocks up to the deck above (also while
      // the decks drift apart in a transition)
      const rise = MAX_RISE + 40 + this.towers.reduce((m, tw) => (tw.lower === deck ? Math.max(m, this.deckZ(tw.upper) - this.deckZ(tw.lower) + DECK_DROP) : m), 0);
      if (!this.gl) {
        ctx.beginPath();
        this.hullPath(this.px(d.x0), 0, this.px(d.x1 + 1) - this.px(d.x0), this.py(map.h), rise);
        ctx.clip();
      }
      // arriving deck: only the rows the build-up scan has passed
      const reveal = this.deckReveal[deck] ?? 1;
      if (reveal < 1) {
        ctx.beginPath();
        this.hullPath(this.px(d.x0), 0, this.px(d.x1 + 1) - this.px(d.x0), this.py(this.scanRow(deck, reveal)), rise);
        ctx.clip();
      }
    }
    // Only what's on screen of this deck: the visible tile window, clamped to the deck's box, cut out of
    // the deck's own baked layers (far less to rasterise than the whole deck, most of all zoomed in).
    const L = this.layers[deck];
    const [c0, r0, c1, r1] = this.visibleTiles(deck);
    const AR = ART_RES;
    if (this.gl) {
      // WebGL: the whole layer (geometry off screen costs nothing, and a fixed texture never re-uploads)
      ctx.drawImage(L.floor, this.px(L.x0), this.py(L.y0), (L.x1 - L.x0 + 1) * T * s, (L.y1 - L.y0 + 1) * T * s);
    } else if (c0 <= c1 && r0 <= r1) {
      const cw = c1 - c0 + 1;
      const rh = r1 - r0 + 1;
      ctx.drawImage(L.floor, (c0 - L.x0) * T * AR, (r0 - L.y0) * T * AR, cw * T * AR, rh * T * AR, this.px(c0), this.py(r0), cw * T * s, rh * T * s);
    }
    this.drawFloorLabels(deck);

    // workers off screen are skipped (callouts are laid out for everyone, so their places don't change)
    const onScreen = sorted.filter((w) => {
      const [fx, fy] = [Math.floor(w.x + FOOT_X), Math.floor(w.y + FOOT_Y)];
      return fx >= c0 - 1 && fx <= c1 + 1 && fy >= r0 && fy <= r1;
    });
    for (const w of onScreen) this.drawContactShadow(w, t);
    // things tied to one place are drawn in that place's deck pass only (WebGL has no per-deck clip to
    // hide them in the other decks' passes, where they would land in the wrong spot)
    const boss = this.workers.get(BOSS_ID);
    const bossHere = !!boss && (map.decks.length < 2 || this.deckOf(boss) === deck);
    if (bossHere) this.drawBossAura(t);
    for (const w of onScreen) this.drawFloorMarker(w, t);
    const view = this.decorView();
    const towers = this.towers.some((tw) => tw.lower === deck) ? this.towers.filter((tw) => tw.lower === deck) : NO_TOWERS;

    // Depth: draw standing objects row by row, each row's workers right after it. A worker whose feet
    // are in row y is in front of everything based in rows <= y and behind rows > y.
    const byRow = this.rowBuckets;
    for (let y = 0; y < map.h; y++) (byRow[y] ??= []).length = 0;
    for (const w of onScreen) byRow[Math.max(0, Math.min(map.h - 1, Math.floor(w.y + FOOT_Y + 1e-6)))].push(w);
    // the strip window: the deck's columns plus room on the left for things leaning up out of them
    const sx = (c0 - L.x0) * T * AR;
    const sw = ((c1 - c0 + 1) * T + STRIP_PAD) * AR;
    const dw = ((c1 - c0 + 1) * T + STRIP_PAD) * s;
    const fullW = ((L.x1 - L.x0 + 1) * T + STRIP_PAD) * s;
    for (let y = r0; y <= r1; y++) {
      this.planMode();
      const strip = L.strips[y - L.y0];
      if (this.gl) ctx.drawImage(strip, (L.x0 * T - STRIP_PAD) * s, this.py(y) - MAX_RISE * s, fullW, (T + MAX_RISE) * s);
      else ctx.drawImage(strip, sx, 0, sw, (T + MAX_RISE) * AR, (c0 * T - STRIP_PAD) * s, this.py(y) - MAX_RISE * s, dw, (T + MAX_RISE) * s);
      // only this deck's columns on screen (the grid holds every deck side by side)
      this.drawDoorsRow(y, c0 - 1, c1 + 1);
      this.drawAnimatedRow(y, t, c0 - 1, c1 + 1);
      this.planMode();
      this.decor.drawRow(this.holiday, y, view, t, c0 - 1, c1 + 1);
      for (const w of byRow[y]) {
        if (w.id === BOSS_ID) this.drawBossChair(w, t);
        const typing = this.isTyping(w);
        if (typing) this.drawCodeScreen(w, t);
        this.drawWorker(w, t, typing);
        if (typing) {
          this.drawChair(w, t);
          this.drawKeystrokes(w, t);
        }
      }
      // a raised deck's tower stands here: in front of the rows behind it, behind the rows in front
      for (const tw of towers) if (tw.y1 === y || (y === r1 && tw.y1 > r1)) this.drawTower(tw);
    }

    this.drawLighting(t, c0, r0, c1, r1);
    this.drawGlassHull(deck); // a project deck's glass hull up to the level above
    if (this.evening && (map.decks.length < 2 || map.deckOfRoom(CANTINA) === deck)) this.drawParty(t);
    if (bossHere) this.drawBossPresence(t);
    this.drawThrows(performance.now(), deck);
    this.drawLiftBeams(sorted, t);
    ctx.restore();
    if (roof > 0.01) {
      // the roof closing over it (or opening): the superstructure stands on top of it
      this.drawShell(deck, roof);
      this.drawCrewPips(deck, sorted, t);
      for (const tw of this.towers) if (tw.lower === deck) this.drawTower(tw);
    }
    this.drawExterior(deck, t);
    if (map.decks.length > 1) this.drawDeckScan(deck, this.deckReveal[deck] ?? 1);
    if (this.gl) this.gl.ctx.tint = null;
  }

  /** Plan x of a tile column, in plan-mode units (plan art units * scale). */
  private px(tx: number) {
    return tx * this.map.tileSize * this.scale;
  }
  /** Plan y of a tile row, in plan-mode units. */
  private py(ty: number) {
    return ty * this.map.tileSize * this.scale;
  }

  /** Draw in plan space: (px, py)-style coordinates map onto the isometric floor. */
  private planMode() {
    // px()/py() already include the zoom scale, so the camera's plan → screen matrix applies as is
    const [a, b, c, d] = ISO_MATRIX;
    this.ctx.setTransform(a, b, c, d, this.ox, this.oy);
  }

  /** Draw in device pixels (billboards, text). */
  private screenMode() {
    this.ctx.setTransform(1, 0, 0, 1, 0, 0);
  }

  /** Device point of a plan-mode point (plan art units * scale). */
  private toScreen(pu: number, pv: number): [number, number] {
    const [sx, sy] = iso(pu, pv);
    return [this.ox + sx, this.oy + sy];
  }

  /** Device point of a world point: tile coordinates on the floor, plus a height z in art units. */
  private worldScreen(tx: number, ty: number, z = 0): [number, number] {
    const zs = z * this.scale;
    return this.toScreen(this.px(tx) + leanU(zs), this.py(ty) + leanV(zs));
  }

  /**
   * Plan-mode path around a plan rectangle (plan-mode units) and everything standing in it up to `rise`
   * art units tall: height leans things by (leanU, leanV) in plan (both ≤ 0), so the hull is the rect
   * swept along that lean, a hexagon.
   */
  private hullPath(x: number, y: number, w: number, h: number, rise: number) {
    const { ctx } = this;
    const dx = leanU(rise * this.scale);
    const dy = leanV(rise * this.scale);
    ctx.moveTo(x + dx, y + dy);
    ctx.lineTo(x + w + dx, y + dy);
    ctx.lineTo(x + w, y);
    ctx.lineTo(x + w, y + h);
    ctx.lineTo(x, y + h);
    ctx.lineTo(x + dx, y + h + dy);
    ctx.closePath();
  }

  /** A room's floor inside its walls, as a plan-mode rect. `pad` (art units) widens it under the walls. */
  private roomPlanRect(id: RoomKey, pad = 0): Rect {
    const [x0, y0, x1, y1] = this.map.rooms[id].rect;
    const p = pad * this.scale;
    const x = this.px(x0 + 1) - p;
    const y = this.py(y0 + 1) - p;
    return { x, y, w: this.px(x1) - x, h: this.py(y1) - y };
  }

  private font(px: number, weight = 600) {
    return `${weight} ${px}px ${UI_FONT}`;
  }

  /** Text size in device px: grows with zoom but stays within [min, max] CSS px. */
  private textSize(perScale: number, min: number, max: number) {
    const css = (perScale * this.scale) / this.dpr;
    return Math.round(Math.max(min, Math.min(max, css)) * this.dpr);
  }

  /**
   * Selected room: dim everything else and outline its floor. Hovered room: soft outline.
   * Paths are built in plan mode (so they follow the iso floor) and stroked in screen mode (even lines).
   */
  private drawRoomHighlight(t: number, room: RoomKey, kind: 'selected' | 'hover') {
    const { ctx } = this;
    const lw = Math.max(1.5, this.scale * 0.6);
    const sel = kind === 'selected' ? room : null;
    const hovered = kind === 'hover' ? room : null;
    const outline = (id: RoomKey) => {
      const r = this.roomPlanRect(id);
      this.planMode();
      ctx.beginPath();
      ctx.roundRect(r.x, r.y, r.w, r.h, 4 * this.scale);
      this.screenMode();
    };
    if (sel) {
      // the hole keeps the room's floor and its own back walls bright
      const r = this.roomPlanRect(sel, WALL_IN);
      this.screenMode();
      ctx.fillStyle = 'rgba(5,8,20,0.5)';
      ctx.beginPath();
      ctx.rect(0, 0, this.canvas.width, this.canvas.height);
      this.planMode();
      this.hullPath(r.x, r.y, r.w, r.h, WALL_RISE);
      this.screenMode();
      ctx.fill('evenodd');
      ctx.strokeStyle = '#4ff0ff';
      ctx.lineWidth = lw;
      ctx.setLineDash([6 * this.dpr, 4 * this.dpr]);
      ctx.lineDashOffset = -t / 40;
      outline(sel);
      ctx.stroke();
      ctx.setLineDash([]);
    }
    if (hovered) {
      ctx.strokeStyle = 'rgba(79,240,255,0.45)';
      ctx.lineWidth = lw;
      outline(hovered);
      ctx.stroke();
    }
  }

  /**
   * Room names stencilled on the floor, like deck markings: faint paint along each room's back wall, under
   * the furniture and the crew. (The bright sign only shows on the room you hover or select.)
   */
  private floorLabelList: Array<readonly [string, { label: string; rect: [number, number, number, number] }]> | null = null;

  private drawFloorLabels(deck: number) {
    const { ctx, map, scale: s } = this;
    const T = map.tileSize;
    this.planMode();
    ctx.textBaseline = 'top';
    const labels = (this.floorLabelList ??= [
      ...Object.entries(map.rooms).filter(([id]) => !map.isAlias(id)), // not aliases (rooms standing in for another)
      ...map.areas.map((a) => [`area:${a.label}`, a] as const),
    ]);
    for (const [, room] of labels) {
      const [x0, y0, x1] = room.rect;
      if (map.decks.length > 1 && map.deckAt(x0 + 1) !== deck) continue; // on another deck
      // a project deck's lobby shows the project's name
      const own = (room as AreaDef).deck;
      const text = (own !== undefined ? map.decks[own].label : room.label).toUpperCase();
      const roomW = (x1 - x0 - 1) * T - 9; // plan units
      // text width scales with the font size: measure once at a reference size instead of every frame
      ctx.font = this.font(100, 800);
      const w = (textWidth(ctx, text) / 100) * 5.2; // plan units at the default size
      const size = w > roomW ? 5.2 * (roomW / w) : 5.2;
      ctx.font = this.font(size * s, 800);
      ctx.fillStyle = 'rgba(225,235,255,0.18)';
      // a little way in from the back wall, so the wall doesn't hide it
      ctx.fillText(text, this.px(x0 + 1) + 7 * s, this.py(y0 + 1) + 6 * s);
    }
  }

  /** The hovered or selected room's sign, and the cantina's neon sign at night. */
  private drawRoomLabels(deck: number) {
    const { ctx, map } = this;
    this.screenMode();
    const size = this.textSize(4.2, 9, 15);
    ctx.font = this.font(size, 700);
    ctx.textBaseline = 'top';
    for (const [id, room] of Object.entries(map.rooms)) {
      if (map.rooms[id as RoomId] !== room) continue; // alias for a missing room
      if (map.deckOfRoom(id as RoomId) !== deck) continue; // drawn with its own deck
      const [x0, y0] = room.rect;
      const cantina = this.evening && id === CANTINA;
      const active = this.sel.roomId === id || (this.hover?.kind === 'room' && this.hover.roomId === id);
      if (!active && !cantina) continue; // the rest are painted on the floor (drawFloorLabels)
      const text = cantina ? '🍺 CANTINA' : room.label.toUpperCase();
      const w = ctx.measureText(text).width;
      // A sign hanging just inside the room's back corner (the top of its floor diamond), level with the
      // wall caps there.
      const [ax, ay] = this.worldScreen(x0 + 1, y0 + 1, WALL_RISE);
      const x = ax - w / 2;
      const y = ay + 6 * this.scale;
      const ph = size + 6 * this.dpr;
      ctx.save();
      ctx.shadowColor = 'rgba(0,0,0,0.3)';
      ctx.shadowBlur = 6 * this.dpr;
      ctx.shadowOffsetY = 1.5 * this.dpr;
      ctx.fillStyle = cantina ? 'rgba(44,10,48,0.86)' : active ? 'rgba(18,58,80,0.88)' : 'rgba(12,16,30,0.62)';
      ctx.beginPath();
      ctx.roundRect(x - ph * 0.45, y - 3 * this.dpr, w + ph * 0.9, ph, ph / 2);
      ctx.fill();
      ctx.restore();
      ctx.strokeStyle = active ? 'rgba(120,240,255,0.55)' : 'rgba(255,255,255,0.08)';
      ctx.lineWidth = Math.max(1, this.dpr * 0.8);
      ctx.stroke();
      if (cantina) {
        // flickering neon
        const on = Math.floor(performance.now() / 90) % 37 !== 0;
        ctx.shadowColor = '#ff4fd8';
        ctx.shadowBlur = on ? 10 * this.dpr : 0;
        ctx.fillStyle = on ? '#ff8ae6' : '#7a3b6e';
      } else ctx.fillStyle = active ? '#9ff7ff' : 'rgba(220,235,255,0.85)';
      ctx.fillText(text, x, y);
      ctx.shadowBlur = 0;
    }
  }

  /** Device point of a worker's feet on the floor. */
  private feetOf(w: Worker): [number, number] {
    return this.toScreen(this.px(w.x + FOOT_X), this.py(w.y + FOOT_Y));
  }

  /**
   * The sprite box in device px: top-left (x, y), side `size` (= SPRITE_UNITS drawn), `u` = device px per
   * sprite unit; feet (fx, fy) on the floor; head (hx, hy) where tags and bubbles anchor; `foot` = the
   * size of the old 16-unit sprite, for floor rings and shadows.
   */
  private spriteBox(w: Worker, t: number) {
    const s = this.scale;
    const k = w.isSub ? SUB_SCALE : 1;
    const size = SPRITE_UNITS * s * k;
    const u = size / SPRITE_UNITS;
    // standing still means standing still: no idle bob (pokes and dancing still hop, below)
    const p0 = this.pokes.get(w.id);
    const p = p0 === undefined ? 1 : (performance.now() - p0) / POKE_MS;
    let hop = p < 1 ? Math.sin(p * Math.PI) * 6 : 0;
    if (p >= 1 && this.partying(w)) hop = Math.abs(Math.sin(((t + (hash(w.id) % 4) * 120) / BEAT_MS) * Math.PI)) * 1.5;
    const [fx, fy] = this.feetOf(w);
    const x = fx - SPRITE_FEET[0] * u;
    const y = fy - SPRITE_FEET[1] * u - hop * s;
    return { x, y, size, u, fx, fy, hx: x + SPRITE_HEAD[0] * u, hy: y + SPRITE_HEAD[1] * u, foot: 16 * s * k, hop, lift: hop };
  }

  /**
   * A frame for 2D overlays drawn in the old 16-unit sprite coordinates (head at (8, 4.4)), scaled like the
   * characters: returns the device position of that box's origin and its unit.
   */
  private legacyBox(b: { hx: number; hy: number; u: number }) {
    // the old box had its feet at (8, 15), so match the head-to-feet span of the current sprites
    const u = (b.u * (SPRITE_FEET[1] - SPRITE_HEAD[1])) / (15 - 4.4);
    return { x: b.hx - 8 * u, y: b.hy - 4.4 * u, u };
  }

  /** Soft contact shadow on the floor under the feet; shrinks and fades as they hop. */
  private drawContactShadow(w: Worker, t: number) {
    const { ctx } = this;
    this.screenMode();
    const { fx: cx, fy: cy, foot: size, lift } = this.spriteBox(w, t);
    const k = 1 - Math.min(0.45, lift / 10);
    // a circle on the floor (see FLOOR_RY)
    const rx = size * 0.36 * k;
    const ry = rx * FLOOR_RY;
    const idle = w.status === 'idle' && !w.path.length && !this.partying(w);
    ctx.globalAlpha = 0.42 * k * (idle ? 0.6 : 1) * this.liftIn(w);
    ctx.drawImage(contactShadow(), cx - rx, cy - ry, rx * 2, ry * 2);
    ctx.globalAlpha = 1;
  }

  /** A soft glowing floor ring: wide faint halo plus a crisp core line. */
  private glowRing(cx: number, cy: number, rx: number, ry: number, color: string, alpha: number, lw: number, dash?: number[], dashOffset = 0) {
    const { ctx } = this;
    ctx.save();
    ctx.strokeStyle = color;
    ctx.lineCap = 'round';
    ctx.globalAlpha = alpha * 0.22;
    ctx.lineWidth = lw * 3.2;
    ctx.beginPath();
    ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
    ctx.stroke();
    ctx.globalAlpha = alpha;
    ctx.lineWidth = lw;
    if (dash) {
      ctx.setLineDash(dash);
      ctx.lineDashOffset = dashOffset;
    }
    ctx.beginPath();
    ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();
  }

  /** Selection/hover ring and pulsing red "waiting" ring under the worker's feet. */
  private drawFloorMarker(w: Worker, t: number) {
    const { ctx, scale: s } = this;
    this.screenMode();
    // floor rings are circles on the floor: ellipses around the feet (see FLOOR_RY)
    const { fx: cx, fy: cy, foot: size } = this.spriteBox(w, t);
    if (w.status === 'waiting') {
      const p = (t % 1200) / 1200;
      const rx = size * (0.35 + p * 0.5);
      const ry = rx * FLOOR_RY;
      // a soft red pool under the feet plus an expanding ripple
      ctx.globalCompositeOperation = 'lighter';
      ctx.globalAlpha = 0.35 * (1 - p * 0.5);
      ctx.drawImage(glowSprite('232,60,60'), cx - size * 0.5, cy - size * 0.5 * FLOOR_RY, size, size * FLOOR_RY);
      ctx.globalCompositeOperation = 'source-over';
      ctx.globalAlpha = 1;
      this.glowRing(cx, cy, rx, ry, '#ff4a4a', 0.9 * (1 - p), Math.max(1, s * 0.7));
    }
    if (this.nearbyId === w.id) {
      const p = 0.5 + 0.5 * Math.sin(t / 220);
      const rx = size * (0.55 + 0.05 * p);
      this.glowRing(cx, cy, rx, rx * FLOOR_RY, '#ffd84d', 0.55 + 0.4 * p, Math.max(1.5, s * 0.7));
    }
    const exact = this.sel.workerId === w.id;
    const family = !exact && this.sel.sessionId === w.sessionId;
    const hovered = this.hover?.kind === 'worker' && this.hover.workerId === w.id;
    if (exact || family || hovered) {
      const alpha = exact ? 1 : family ? 0.45 : 0.7;
      const lw = Math.max(1, s * (exact ? 0.7 : 0.45));
      if (exact) {
        // a faint filled disc in the session color under the selected worker
        ctx.globalAlpha = 0.16;
        ctx.fillStyle = w.look.color;
        ctx.beginPath();
        ctx.ellipse(cx, cy, size * 0.5, size * 0.5 * FLOOR_RY, 0, 0, Math.PI * 2);
        ctx.fill();
        ctx.globalAlpha = 1;
      }
      this.glowRing(cx, cy, size * 0.5, size * 0.5 * FLOOR_RY, w.look.color, alpha, lw, exact ? [2.2 * s, 1.6 * s] : undefined, -t / 60);
    }
  }

  private drawWorker(w: Worker, t: number, typing = false) {
    const { ctx } = this;
    this.screenMode();
    const { x, y, size } = this.spriteBox(w, t);
    let frame: Frame = w.path.length || w.moving ? STEP_FRAMES[Math.floor(w.walked * 4) % 4] : 0;
    // Typing rhythm: hands alternate at a slightly uneven, per-worker pace.
    if (typing) frame = (Math.floor(t / (95 + (hash(w.id) % 40))) + (hash(w.id) % 2)) % 2 ? 3 : 4;
    let dir = typing ? 'up' : w.dir;
    if (w.id === BOSS_ID && performance.now() < this.bossSwayUntil) frame = Math.floor(t / 110) % 2 ? 1 : 2;
    const party = this.partying(w);
    if (party && !this.pokes.has(w.id)) {
      // dance: step on the beat, turn every two beats
      const beat = Math.floor(t / BEAT_MS) + (hash(w.id) % 4);
      frame = beat % 2 ? 1 : 2;
      dir = (['down', 'left', 'down', 'right'] as const)[Math.floor(beat / 2) % 4];
    }
    ctx.globalAlpha = (w.status === 'idle' && !w.path.length && !party ? 0.6 : 1) * this.liftIn(w);
    // no pixel snapping: the baked sprite is high-res and smoothly scaled
    ctx.drawImage(getSprite(w.look, dir, frame), x, y, size, size);
    ctx.globalAlpha = 1;
    if (this.holiday === 'christmas' && !isNpc(w.id)) santaHat(ctx, x, y, size, dir === 'left');
    if (party) this.drawBeer(w, t, dir);
  }

  /** A beer mug in hand; every few seconds a sip. */
  private drawBeer(w: Worker, t: number, dir: Dir) {
    const { ctx } = this;
    this.screenMode();
    const { x, y, u } = this.legacyBox(this.spriteBox(w, t));
    const sipping = (t + (hash(w.id) % 4000)) % 4000 < 700;
    const flip = dir === 'left';
    // hand position (sprite pixels): by the side, or up at the mouth while sipping
    let hx = dir === 'right' ? 9 : 12;
    let hy = sipping ? 5 : 9;
    if (dir === 'up') hx = 12;
    if (sipping && dir !== 'up') hx = 10; // mug up at the mouth
    if (flip) hx = 16 - hx - 3;
    const mx = x + hx * u;
    const my = y + hy * u;
    const P = (pts: Array<[number, number]>) => unitPts(mx, my, u, pts);
    // handle: a rounded loop on the outer side
    ctx.strokeStyle = '#d8dde6';
    ctx.lineWidth = 0.55 * u;
    ctx.lineCap = 'round';
    ctx.beginPath();
    const hxc = flip ? mx : mx + 3 * u;
    ctx.ellipse(hxc, my + 2.3 * u, 0.85 * u, 0.9 * u, 0, flip ? Math.PI / 2 : -Math.PI / 2, flip ? (Math.PI * 3) / 2 : Math.PI / 2);
    ctx.stroke();
    // glass body: slightly tapered, lit on the left, shaded on the right
    poly(ctx, P([[0, 0.9], [3, 0.9], [2.85, 4], [0.15, 4]]), '#f2b13d');
    poly(ctx, P([[2.1, 0.9], [3, 0.9], [2.85, 4], [2.05, 4]]), shade('#f2b13d', -0.22));
    poly(ctx, P([[0, 0.9], [0.7, 0.9], [0.75, 4], [0.15, 4]]), shade('#f2b13d', 0.2));
    poly(ctx, P([[0.15, 3.6], [2.85, 3.6], [2.85, 4], [0.15, 4]]), shade('#f2b13d', -0.35)); // thick base
    // foam: a few faceted puffs
    ctx.fillStyle = '#fffbe8';
    ctx.beginPath();
    ctx.ellipse(mx + 1.5 * u, my + 0.75 * u, 1.65 * u, 0.7 * u, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.beginPath();
    ctx.arc(mx + 0.9 * u, my + 0.35 * u, 0.6 * u, 0, Math.PI * 2);
    ctx.moveTo(mx + 2.55 * u, my + 0.3 * u);
    ctx.arc(mx + 2.0 * u, my + 0.3 * u, 0.55 * u, 0, Math.PI * 2);
    ctx.fill();
    poly(ctx, P([[1.6, 0.8], [3.1, 0.7], [2.7, 1.3], [1.4, 1.35]]), '#e9e0c4'); // foam underside in shade
    poly(ctx, P([[0.45, 1.4], [0.95, 1.4], [0.85, 3.4], [0.45, 3.4]]), 'rgba(255,255,255,0.45)'); // glint
  }

  /** Seated at a desk in the dev room, working, not walking, not being poked. */
  private isTyping(w: Worker): boolean {
    if (w.path.length || w.status !== 'working' || !TYPING_ROOMS.has(w.room) || this.pokes.has(w.id)) return false;
    const [x, y] = [Math.round(w.x), Math.round(w.y)];
    return this.map.at(x, y - 1) === 'd';
  }

  /** The monitor in front of a typing worker shows code scrolling by. */
  private drawCodeScreen(w: Worker, t: number) {
    const { ctx } = this;
    const [dx, dy] = [Math.round(w.x), Math.round(w.y) - 1];
    // The desk monitor's glass (furniture.ts 'd') is the plane y = 11.02 of the desk tile, x 3.8..12.2,
    // z 8.8..14.2. Draw on that plane (x along it, -z down it), then work in an 8 x 6 box over the glass.
    this.planMode();
    ctx.save();
    ctx.translate(this.px(dx), this.py(dy));
    ctx.scale(this.scale, this.scale);
    ctx.transform(1, 0, -SKEW, 1, 0, 11.05); // face plane: x along it, -z down it (like furniture.ts onPlane)
    ctx.translate(3.8, -14.2);
    ctx.scale(8.4 / 8, 5.4 / 6);
    const s = 1;
    const sx = 0;
    const sy = 0;
    ctx.fillStyle = '#0d1626';
    ctx.beginPath();
    ctx.roundRect(sx, sy, 8 * s, 6 * s, 0.6 * s);
    ctx.fill();
    // a faint diagonal sheen across the glass
    poly(ctx, [[sx + 0.6 * s, sy], [sx + 3.2 * s, sy], [sx + 1.2 * s, sy + 6 * s], [sx, sy + 6 * s], [sx, sy + 0.6 * s]], 'rgba(130,170,255,0.06)');
    const palette = ['#c792ea', '#82aaff', '#c3e88d', '#f78c6c', '#89ddff', '#ffcb6b'];
    const line = Math.floor(t / 260); // a new line every ~quarter second
    const lh = 0.8 * s;
    for (let i = 0; i < 3; i++) {
      const n = line + i;
      const indent = hash(w.id, n, 'i') % 3;
      const len = 2 + (hash(w.id, n, 'l') % (6 - indent));
      // the newest (bottom) line grows as it's being typed
      const shown = i === 2 ? Math.min(len, 1 + Math.floor(((t % 260) / 260) * len)) : len;
      ctx.fillStyle = palette[hash(w.id, n, 'c') % palette.length];
      ctx.beginPath();
      ctx.roundRect(sx + (indent + 0.5) * s, sy + (1.1 + i * 2) * s, (shown - 0.2) * s, lh, lh / 2);
      ctx.fill();
    }
    // blinking cursor
    if (Math.floor(t / 300) % 2) {
      ctx.fillStyle = '#e8eefc';
      ctx.beginPath();
      ctx.roundRect(sx + 7 * s, sy + 4.9 * s, s * 0.5, s * 0.9, s * 0.2);
      ctx.fill();
    }
    // soft screen glow spilling onto the desk and the worker
    ctx.globalCompositeOperation = 'lighter';
    ctx.globalAlpha = 0.16;
    ctx.drawImage(glowSprite('120,200,255'), sx - 4 * s, sy - 3 * s, 16 * s, 13 * s);
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = 'source-over';
    ctx.restore();
  }

  /** A low red aura pulsing on the floor around the manager's desk. */
  private drawBossAura(t: number) {
    const boss = this.workers.get(BOSS_ID);
    if (!boss) return;
    const { ctx, scale: s } = this;
    const T = this.map.tileSize;
    // a disc on the floor around him and his desk (plan mode: it lies flat on the iso floor)
    this.planMode();
    const cx = this.px(boss.x + FOOT_X);
    const cy = this.py(boss.y + 1);
    const pulse = 0.75 + 0.25 * Math.sin(t / 900);
    const rad = T * s * 2.4 * (0.92 + 0.08 * pulse);
    // the gradient disc baked once at full strength, faded with globalAlpha
    const disc = radialDisc('bossAura', [[0, '200,10,30', 1], [0.6, '140,0,20', 0.14 / 0.32], [1, '120,0,20', 0]]);
    ctx.globalAlpha = 0.32 * pulse;
    ctx.drawImage(disc, cx - rad, cy - rad, rad * 2, rad * 2);
    ctx.globalAlpha = 1;
  }

  /** When he speaks the office lights dim and only his visor glows. */
  private drawBossPresence(t: number) {
    const boss = this.workers.get(BOSS_ID);
    if (!boss) return;
    const { ctx } = this;
    const since = performance.now() - boss.actionAt;
    const k = since < 300 ? since / 300 : since < BOSS_SPEAK_MS ? 1 : Math.max(0, 1 - (since - BOSS_SPEAK_MS) / 800);
    if (k > 0) {
      // his office's floor and everything standing in it
      const r = this.roomPlanRect(BOSS_ROOM, WALL_IN);
      this.planMode();
      ctx.fillStyle = `rgba(4,2,10,${0.42 * k})`;
      ctx.beginPath();
      this.hullPath(r.x, r.y, r.w, r.h, WALL_RISE);
      ctx.fill();
    }
    // visor glow (always a little, brighter while speaking)
    this.screenMode();
    const b = this.spriteBox(boss, t);
    const u = b.u * CHAR_SCALE;
    const vx = b.hx;
    const vy = b.hy;
    const glow = 0.25 + 0.55 * k + 0.1 * Math.sin(t / 500);
    // the linear-falloff glow sprite is exactly that gradient (full strength, faded with globalAlpha)
    ctx.globalCompositeOperation = 'lighter';
    ctx.globalAlpha = Math.max(0, Math.min(1, glow));
    ctx.drawImage(glowSprite('255,40,60'), vx - 7 * u, vy - 7 * u, 14 * u, 14 * u);
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = 'source-over';
  }

  /** The manager's high-backed leather chair, behind him. */
  private drawBossChair(w: Worker, t: number) {
    this.screenMode();
    const b = this.spriteBox(w, t);
    // on the floor: the chair doesn't bob or hop with him
    this.ctx.drawImage(bossChair(), b.x, b.y + b.lift * this.scale, b.size, b.size);
  }

  /** Office chair back, drawn over the seated worker (we see them from behind). */
  private drawChair(w: Worker, t: number) {
    this.screenMode();
    const b = this.spriteBox(w, t);
    this.ctx.drawImage(officeChair(w.look.color), b.x, b.y + b.lift * this.scale, b.size, b.size);
  }

  /** Little code symbols float up from the keyboard while typing. */
  private drawKeystrokes(w: Worker, t: number) {
    const { ctx, scale: s } = this;
    this.screenMode();
    const period = 900;
    // keyboard on the desk top (furniture.ts 'd': around x 7, y 13, z 5.6 of the desk tile)
    const [baseX, baseY] = this.worldScreen(Math.round(w.x) + 7.2 / 16, Math.round(w.y) - 1 + 13 / 16, 5.6);
    const fs = Math.max(6, Math.round(3.6 * s));
    ctx.font = this.font(fs, 700);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    for (let i = 0; i < 3; i++) {
      const phase = (t / period + i / 3 + (hash(w.id) % 100) / 100) % 1;
      const n = Math.floor(t / period + i / 3 + (hash(w.id) % 100) / 100);
      const ch = CODE_CHARS[hash(w.id, n, i) % CODE_CHARS.length];
      const drift = ((hash(w.id, n, i, 'x') % 9) - 4) * s;
      ctx.globalAlpha = Math.max(0, 1 - phase) * 0.9;
      ctx.fillStyle = w.look.color;
      ctx.fillText(ch, baseX + drift + phase * drift, baseY - phase * 14 * s);
    }
    ctx.globalAlpha = 1;
    ctx.textAlign = 'start';
  }

  // ----- callouts (name tag + speech bubble) with overlap avoidance -----

  private layoutCallouts(sorted: Worker[], t: number): Callout[] {
    const { ctx, scale: s } = this;
    const now = performance.now();
    const out: Callout[] = [];
    const roomSel = this.sel.roomId;
    for (const w of sorted) {
      const b = this.spriteBox(w, t);
      // just above the top of the head (head centre is SPRITE_HEAD; the head is ~5 units tall above it)
      // (a Santa hat adds a good bit on top)
      const hat = this.holiday === 'christmas' && !isNpc(w.id) ? 5 * CHAR_SCALE : 0;
      let head = { x: b.hx, y: b.hy - (5 * CHAR_SCALE * ISO_ZSCALE + hat) * b.u };
      const isSel = this.sel.workerId === w.id || this.sel.sessionId === w.sessionId;
      if (this.roofed(this.deckOf(w))) {
        // under a roof (outside view): only who matters gets a tag, pinned over their spot on the roof
        // (the rest show as crew pips, see drawCrewPips)
        if (!(w.status === 'waiting' || isSel || w.id === BOSS_ID)) continue;
        const [rx, ry] = this.worldScreen(w.x + FOOT_X, w.y + FOOT_Y, WALL_RISE + 2);
        head = { x: rx, y: ry - 4 * this.dpr };
      }
      const inSelRoom = roomSel !== null && w.room === roomSel;

      const tfs = this.textSize(w.isSub ? 3.4 : 4.2, w.isSub ? 9 : 10, w.isSub ? 12 : 14);
      ctx.font = this.font(tfs);
      const party = this.partying(w);
      const mail =
        (w.mail ? ` 📨${w.mail}` : '') +
        (w.id === BOSS_ID && this.openApprovals ? ` 🔐${this.openApprovals}` : '') +
        (w.id === BOSS_ID && this.openQuestions ? ` ❓${this.openQuestions}` : '') +
        (w.id === BOSS_ID && this.unreadReports ? ` 📄${this.unreadReports}` : '');
      const tagText = (w.status === 'idle' && !party ? `${w.name} · zZ` : w.name) + mail;
      // pill: color dot + text, with room for the rounded ends
      const tag = { text: tagText, fs: tfs, w: textWidth(ctx, tagText) + tfs * 1.85, h: tfs * 1.6 };

      let bubble: Callout['bubble'];
      const waiting = w.status === 'waiting';
      const npcVisitor = w.id === SINT_ID || w.id.startsWith('npc:piet');
      const fresh = now - w.actionAt < (npcVisitor ? NPC_BUBBLE_MS : FRESH_BUBBLE_MS);
      const cheers = party && (t + (hash(w.id) % 9000)) % 9000 < 1800;
      const atDoor = w.id === PLAYER_ID && this.nearbyId === null && this.onAirlock(w);
      const hint = w.id === PLAYER_ID && (this.nearbyId !== null || atDoor || this.nearTerminal || this.nearBilliards || this.nearConsole);
      // The outside view shows the whole ship: only name tags there, plus the bubbles that matter (someone
      // waiting for you, or the one you selected); inside a deck, the usual speech bubbles.
      const outside = this.fullView && this.map.decks.length > 1;
      const show = outside
        ? waiting || isSel
        : hint
        ? true
        : party
        ? cheers || isSel || inSelRoom
        : w.action && w.status !== 'idle' && (w.status !== 'resting' || fresh || w.leaving || isSel || inSelRoom);
      if (show) {
        const bfs = this.textSize(w.isSub ? 3.6 : 4.4, w.isSub ? 10 : 11, w.isSub ? 13 : 15);
        ctx.font = this.font(bfs, 500);
        // More room for text when zoomed in or selected.
        const maxChars = isSel || this.zoom > 2.5 ? 40 : 22;
        const lines = this.holiday ? HOLIDAY_INFO[this.holiday].cheers : ['Cheers! 🍺'];
        const toast = lines[Math.floor((t + (hash(w.id) % 9000)) / 9000) % lines.length];
        let label = party ? (cheers ? toast : 'Having a beer') : waiting ? `! ${w.action}` : w.action;
        if (w.id === PLAYER_ID && this.nearbyId && !fresh) {
          const who = this.workers.get(this.nearbyId);
          if (who) label = `[E] Talk to ${who.name}`;
        }
        if (atDoor && !fresh) label = '← Keep walking to leave the office';
        if (w.id === PLAYER_ID && !this.nearbyId && this.nearTerminal && !fresh) label = '[E] Open the archives (Claude settings)';
        if (w.id === PLAYER_ID && !this.nearbyId && this.nearBilliards && !fresh) label = '[E] Play billiards';
        if (w.id === PLAYER_ID && !this.nearbyId && this.nearConsole && !fresh) label = '[E] Command screens';
        const text = truncate(ctx, label, bfs * maxChars * 0.62);
        bubble = {
          text,
          fs: bfs,
          w: Math.max(textWidth(ctx, text) + bfs * 1.5, bfs * 3),
          h: bfs * 1.8,
          waiting,
          alpha: waiting || fresh || isSel || inSelRoom ? 1 : 0.65,
        };
      }
      const gap = 2 * s;
      const tail = bubble ? bubble.fs * 0.45 : 0;
      const bw = Math.max(tag.w, bubble?.w ?? 0);
      const bh = tag.h + (bubble ? gap + tail + bubble.h : 0);
      out.push({ w, head, tag, bubble, box: { x: head.x - bw / 2, y: head.y - bh, w: bw, h: bh } });
    }

    // Priority: waiting > selected > in selected room > front-most. Higher keep their spot; others move up.
    const prio = (c: Callout) =>
      (c.w.id === SINT_ID || c.w.id.startsWith('npc:piet') ? -1e7 : 0) +
      (c.w.status === 'waiting' ? 4e6 : 0) +
      (this.sel.workerId === c.w.id ? 2e6 : this.sel.sessionId === c.w.sessionId ? 1e6 : 0) +
      (roomSel && c.w.room === roomSel ? 5e5 : 0) +
      depthOf(c.w.x, c.w.y) * 100 + // front-most (screen depth)
      (c.w.isSub ? 0 : 1);
    const order = [...out].sort((a, b) => prio(b) - prio(a));
    const placed: Rect[] = [];
    const margin = 2 * this.dpr;
    for (const c of order) {
      c.box.x = Math.max(4, Math.min(this.canvas.width - c.box.w - 4, c.box.x));
      for (let i = 0; i < 12; i++) {
        const hit = placed.find((p) => overlaps(p, c.box, margin));
        if (!hit) break;
        c.box.y = hit.y - c.box.h - margin;
      }
      placed.push(c.box);
    }
    return order.reverse(); // low priority first so important ones draw on top
  }

  /**
   * The crew on a deck with its roof on (outside view): a small glowing dot in their colour over their
   * spot on the roof, pulsing for someone waiting for you. Drawn in the deck's own pass, so the decks
   * above hide the dots under them. Visitors and the guard aren't shown; the Manager has his tag.
   */
  private drawCrewPips(deck: number, workers: Worker[], t: number) {
    const a = this.roofA[deck] ?? 0;
    if (a <= 0.5 || this.map.decks.length < 2) return;
    const { ctx } = this;
    const r = 3.2 * this.dpr;
    this.screenMode();
    ctx.save();
    ctx.globalAlpha = Math.min(1, (a - 0.5) * 2);
    for (const w of workers) {
      if (isNpc(w.id) || w.leaving || this.deckOf(w) !== deck) continue;
      const [x, y] = this.worldScreen(w.x + FOOT_X, w.y + FOOT_Y, WALL_RISE + 1);
      const pulse = w.status === 'waiting' ? 1 + 0.35 * Math.sin(t / 180) : 1;
      ctx.fillStyle = 'rgba(0,0,0,0.45)';
      ctx.beginPath();
      ctx.arc(x, y + 1.2 * this.dpr, r * 1.25, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = w.look.color;
      ctx.beginPath();
      ctx.arc(x, y, r * pulse, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = w.status === 'working' ? 'rgba(255,255,255,0.9)' : 'rgba(255,255,255,0.45)';
      ctx.lineWidth = Math.max(1, 0.9 * this.dpr);
      ctx.stroke();
    }
    ctx.restore();
  }

  private drawCallout(c: Callout, t: number) {
    const { ctx, scale: s } = this;
    const { w, box, tag, bubble, head } = c;
    const cx = box.x + box.w / 2;
    const tagTop = box.y + box.h - tag.h;
    const visitor = w.id === SINT_ID || w.id.startsWith('npc:piet');
    const dimmed =
      (visitor && this.nearbyId !== w.id) ||
      (this.sel.roomId !== null && w.room !== this.sel.roomId && this.sel.workerId !== w.id);
    ctx.globalAlpha = dimmed ? 0.35 : 1;

    // Leader line when the callout had to move away from the head.
    const baseAlpha = dimmed ? 0.35 : 1;
    if (tagTop + tag.h < head.y - 1) {
      ctx.strokeStyle = w.look.color;
      ctx.lineWidth = Math.max(1, this.dpr);
      ctx.lineCap = 'round';
      ctx.globalAlpha = baseAlpha * 0.7;
      ctx.beginPath();
      ctx.moveTo(cx, tagTop + tag.h);
      ctx.lineTo(head.x, head.y);
      ctx.stroke();
      ctx.fillStyle = w.look.color;
      ctx.beginPath();
      ctx.arc(head.x, head.y, Math.max(1.5, this.dpr * 1.6), 0, Math.PI * 2);
      ctx.fill();
      ctx.globalAlpha = baseAlpha;
    }

    // name tag: a translucent dark pill with a soft drop shadow and a session-color dot
    const selected = this.sel.workerId === w.id;
    const tl = cx - tag.w / 2;
    pillShadow(ctx, tl, tagTop + 1.5 * this.dpr, tag.w, tag.h, 6 * this.dpr, 0.35);
    ctx.fillStyle = selected ? 'rgba(30,42,74,0.92)' : 'rgba(14,18,32,0.76)';
    ctx.beginPath();
    ctx.roundRect(tl, tagTop, tag.w, tag.h, tag.h / 2);
    ctx.fill();
    ctx.strokeStyle = selected ? w.look.color : 'rgba(255,255,255,0.12)';
    ctx.lineWidth = Math.max(1, this.dpr * (selected ? 1.2 : 0.8));
    ctx.stroke();
    ctx.fillStyle = w.look.color;
    ctx.beginPath();
    ctx.arc(tl + tag.fs * 0.78, tagTop + tag.h / 2, tag.fs * 0.26, 0, Math.PI * 2);
    ctx.fill();
    ctx.font = this.font(tag.fs);
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';
    ctx.fillStyle = '#eef2fb';
    ctx.fillText(tag.text, tl + tag.fs * 1.25, tagTop + tag.h / 2 + 0.5);
    ctx.textAlign = 'start';

    if (!bubble) {
      ctx.globalAlpha = 1;
      return;
    }
    const tail = bubble.fs * 0.45;
    const top = box.y;
    const left = cx - bubble.w / 2;
    const bottom = top + bubble.h;
    const pulse = bubble.waiting ? 0.5 + 0.5 * Math.sin(t / 160) : 0;
    ctx.globalAlpha = baseAlpha * bubble.alpha;
    // one outline: rounded bubble with the tail pointing down at the name tag (no seams)
    const bw = bubble.w;
    const r = Math.max(0, Math.min(bubble.h * 0.42, bw / 2 - tail));
    const right = left + bw;
    ctx.beginPath();
    ctx.moveTo(left + r, top);
    ctx.arcTo(right, top, right, bottom, r);
    ctx.arcTo(right, bottom, left, bottom, r);
    ctx.lineTo(cx + tail, bottom);
    ctx.lineTo(cx, bottom + tail);
    ctx.lineTo(cx - tail, bottom);
    ctx.arcTo(left, bottom, left, top, r);
    ctx.arcTo(left, top, right, top, r);
    ctx.closePath();
    if (bubble.waiting) {
      // the few waiting bubbles keep their live, pulsing red glow
      ctx.save();
      ctx.shadowColor = 'rgba(120,0,10,0.45)';
      ctx.shadowBlur = (10 + 6 * pulse) * this.dpr;
      ctx.shadowOffsetY = 2 * this.dpr;
      ctx.fillStyle = `rgba(${200 + 40 * pulse},${40 + 20 * pulse},52,0.95)`;
      ctx.fill();
      ctx.restore();
    } else {
      // the rest: a pre-blurred shadow (the bubble is a rounded box; its little tail barely casts one)
      const shadowR = r * 2 < bubble.h ? r : bubble.h / 2;
      pillShadow(ctx, left, top + 2 * this.dpr, bw, bubble.h, 8 * this.dpr, 0.38, shadowR);
      ctx.fillStyle = 'rgba(20,25,42,0.84)';
      ctx.fill();
    }
    ctx.strokeStyle = bubble.waiting ? 'rgba(255,190,190,0.45)' : 'rgba(255,255,255,0.14)';
    ctx.lineWidth = Math.max(1, this.dpr * 0.8);
    ctx.lineJoin = 'round';
    ctx.stroke();
    ctx.fillStyle = bubble.waiting ? '#ffffff' : '#f2f5fc';
    ctx.font = this.font(bubble.fs, 500);
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'center';
    ctx.fillText(bubble.text, cx, top + bubble.h / 2 + 0.5);
    ctx.textAlign = 'start';

    // Big pulsing "!" above waiting workers.
    if (bubble.waiting) {
      const fs = bubble.fs * (1.5 + 0.25 * pulse);
      ctx.globalAlpha = 1;
      ctx.font = this.font(fs, 800);
      ctx.textAlign = 'center';
      ctx.textBaseline = 'bottom';
      ctx.lineWidth = Math.max(2, this.dpr * 2.4);
      ctx.lineJoin = 'round';
      ctx.strokeStyle = '#3a0508';
      ctx.save();
      ctx.shadowColor = `rgba(255,60,60,${0.5 + 0.4 * pulse})`;
      ctx.shadowBlur = (6 + 6 * pulse) * this.dpr;
      ctx.strokeText('!', cx, top - 1 * s);
      ctx.restore();
      ctx.fillStyle = '#ff4d4d';
      ctx.fillText('!', cx, top - 1 * s);
      ctx.textAlign = 'start';
    }
    ctx.globalAlpha = 1;
  }

  // ----- ambience -----

  private findAnimatedTiles() {
    const racks = new Map<number, Tile[]>();
    const holos = new Map<number, Tile[]>();
    const jukes: Tile[] = [];
    /** viewport glass rects per row (map px, relative to the tile), for the star-streak jump */
    const windows = new Map<number, Array<{ x: number; gx: number; gy: number; gw: number; gh: number }>>();
    const add = (m: Map<number, Tile[]>, x: number, y: number) => m.set(y, [...(m.get(y) ?? []), [x, y]]);
    const lights: Array<{ t: Tile; color: string; r: number }> = [];
    for (let y = 0; y < this.map.h; y++)
      for (let x = 0; x < this.map.w; x++) {
        const c = this.map.at(x, y);
        if (c === 'S') add(racks, x, y);
        if (c === 'H') add(holos, x, y);
        if (c === 'V') {
          windows.set(y, [...(windows.get(y) ?? []), { x, ...windowGlass(this.map, x, y) }]);
        }
        // Light sources sit where the glowing part is: a world point in the tile (art units, z up), stored
        // as its plan position in tiles.
        const at = (lx: number, ly: number, z: number): Tile => [x + (lx + leanU(z)) / 16, y + (ly + leanV(z)) / 16];
        if (c === 'J') {
          jukes.push([x, y]);
          lights.push({ t: at(8, 15, 12), color: '255,80,200', r: 1.8 });
        }
        if (c === 'd') lights.push({ t: at(8, 11, 11.5), color: '120,200,255', r: 1.3 });
        if (c === 'H') lights.push({ t: at(8, 11.4, 8), color: '79,240,255', r: 2 });
        if (c === 'S') lights.push({ t: at(8, 12, 10), color: '90,230,140', r: 0.9 });
        if (c === 'K') lights.push({ t: at(8, 11, 7), color: '255,170,90', r: 1.6 });
        if (c === 'R') lights.push({ t: at(8, 10, 5), color: '120,190,255', r: 1.2 });
      }
    return { racks, holos, jukes, windows, lights };
  }

  /**
   * Draw `draw` on a vertical face that looks toward +y (the lower left on screen), with the origin at
   * plan-mode point (x, y): local x runs along the face, local y down it (like furniture.ts onPlane).
   */
  private onFrontFace(x: number, y: number, draw: () => void) {
    const { ctx } = this;
    ctx.save();
    ctx.translate(x, y);
    ctx.transform(1, 0, -SKEW, 1, 0, 0); // going down the face (−z) moves by (−SKEW, 1) in plan
    draw();
    ctx.restore();
  }

  /** Blinking rack LEDs and hologram shimmer for objects based in row `row` (plan mode). */
  /** Doors slide open when someone comes close (within DOOR_REACH tiles) and close again behind them. */
  private updateDoors(t: number, workers: Worker[]) {
    const dt = this.doorClock ? Math.min(0.1, Math.max(0, (t - this.doorClock) / 1000)) : 0;
    this.doorClock = t;
    const DOOR_REACH = 1.6;
    for (const row of this.doors.values())
      for (const d of row) {
        const near = workers.some((w) => Math.hypot(w.x - d.x, w.y - d.y) < DOOR_REACH);
        // opens quickly (0.25 s), closes a little slower (0.45 s)
        d.open = near ? Math.min(1, d.open + dt * 4) : Math.max(0, d.open - dt * 2.2);
      }
    // the two tiles of a wide doorway are one door: they open and close together
    const at = (x: number, y: number) => this.doors.get(y)?.find((d) => d.x === x);
    for (const row of this.doors.values())
      for (const d of row)
        for (const n of [at(d.x + 1, d.y), at(d.x, d.y + 1)]) {
          if (!n) continue;
          const o = Math.max(d.open, n.open);
          d.open = o;
          n.open = o;
        }
  }

  /** A row's doors in columns x0..x1 (the part of the deck being drawn that's on screen). */
  private drawDoorsRow(row: number, x0 = -Infinity, x1 = Infinity) {
    const doors = this.doors.get(row);
    if (!doors) return;
    const { ctx, scale: s } = this;
    this.planMode();
    for (const d of doors) {
      if (d.x < x0 || d.x > x1) continue;
      const img = doorImage(this.map, d.x, d.y, Math.round(d.open * DOOR_STEPS));
      ctx.drawImage(img, this.px(d.x) + DOOR_BOX.x * s, this.py(d.y) + DOOR_BOX.y * s, DOOR_BOX.w * s, DOOR_BOX.h * s);
    }
  }

  /** A row's animated tiles in columns x0..x1 (the part of the deck being drawn that's on screen). */
  private drawAnimatedRow(row: number, t: number, x0 = -Infinity, x1 = Infinity) {
    const { ctx, scale: s } = this;
    this.planMode();
    const colors = RACK_COLORS;
    // Rack LEDs: the glows of the lit ones in one additive pass, then each LED as a baked sprite (they used
    // to be a save/restore, a glow and two arc fills each, every frame).
    const racks = this.animated.racks.get(row);
    if (racks) {
      const leds = this.ledScratch;
      leds.length = 0;
      for (const [x, y] of racks) {
        if (x < x0 || x > x1) continue;
        RACK_LEDS.forEach(([lx, ly], i) => {
          const h = hash(x, y, i);
          // LED centred in its 1x1 anchor cell, on the rack's front face
          leds.push({ cx: this.px(x) + (lx + 0.5) * s, cy: this.py(y) + (ly + 0.5) * s, c: colors[h % 4], on: Math.floor(t / (180 + (h % 500)) + (h % 7)) % 3 !== 0 });
        });
      }
      ctx.globalCompositeOperation = 'lighter';
      ctx.globalAlpha = 0.5;
      for (const l of leds) if (l.on) ctx.drawImage(glowSprite(l.c, 'hot'), l.cx - 2.2 * s, l.cy - 2.2 * s, 4.4 * s, 4.4 * s);
      ctx.globalAlpha = 1;
      ctx.globalCompositeOperation = 'source-over';
      for (const l of leds) ctx.drawImage(ledSprite(l.on ? l.c : null), l.cx - s, l.cy - s, 2 * s, 2 * s);
    }
    if (this.evening)
      for (const [x, y] of this.animated.jukes) {
        if (y !== row || x < x0 || x > x1) continue;
        const beat = Math.floor(t / BEAT_MS);
        const pulse = 1 - (t % BEAT_MS) / BEAT_MS;
        // bands and record are on the jukebox's front face
        JUKE_BANDS.forEach(([jx, jy, jw, jh], i) => {
          const c = DISCO[(beat + i) % DISCO.length];
          this.onFrontFace(this.px(x) + jx * s, this.py(y) + jy * s, () => {
            ctx.globalCompositeOperation = 'lighter';
            ctx.globalAlpha = 0.35 + 0.25 * pulse;
            ctx.drawImage(glowSprite(c), -1.5 * s, -1.2 * s, (jw + 3) * s, (jh + 2.4) * s);
            ctx.globalAlpha = 1;
            ctx.globalCompositeOperation = 'source-over';
            ctx.fillStyle = `rgb(${c})`;
            ctx.beginPath();
            ctx.roundRect(0, 0, jw * s, jh * s, (jh / 2) * s);
            ctx.fill();
          });
        });
        // spinning record label: a disc with a sweeping highlight wedge
        ctx.save();
        ctx.translate(this.px(x) + JUKE_RECORD[0] * s, this.py(y) + JUKE_RECORD[1] * s);
        ctx.transform(1, 0, -SKEW, 1, 0, 0); // front face
        const rcx = 0;
        const rcy = 0;
        const rr = JUKE_RECORD[2] * s;
        ctx.fillStyle = beat % 2 ? '#e8534a' : '#f2d13d';
        ctx.beginPath();
        ctx.arc(rcx, rcy, rr, 0, Math.PI * 2);
        ctx.fill();
        const spin = t / 180;
        ctx.fillStyle = 'rgba(255,255,255,0.4)';
        ctx.beginPath();
        ctx.moveTo(rcx, rcy);
        ctx.arc(rcx, rcy, rr, spin, spin + 0.9);
        ctx.closePath();
        ctx.fill();
        ctx.fillStyle = '#1a1420';
        ctx.beginPath();
        ctx.arc(rcx, rcy, rr * 0.28, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
      }
    // Every couple of minutes the station makes a jump: stars stretch into streaks in every viewport.
    const JUMP_EVERY = 150_000;
    const JUMP_MS = 2600;
    const since = t % JUMP_EVERY;
    if (since < JUMP_MS) {
      const p = since / JUMP_MS;
      const intensity = Math.sin(p * Math.PI); // build up, then settle
      for (const wdw of this.animated.windows.get(row) ?? []) {
        if (wdw.x < x0 || wdw.x > x1) continue;
        // windowGlass() gives the glass's plan bounding box, and the glass is a parallelogram in it. Height
        // h leans by (|SKEW|·h, h) in plan, so on a front wall (facing +y) the box is (x extent + |SKEW|·h)
        // by h, and on a side wall (facing +x) it is |SKEW|·h by (y extent + h): the wider box is a front
        // window. Work in the glass's own plane from here: local x along the window, local y down it, the
        // glass is (0, 0) .. (lw, lh), and going down the glass moves by (−SKEW, 1) in plan.
        const k = -SKEW;
        const front = wdw.gw >= wdw.gh;
        const lh = front ? wdw.gh : wdw.gw / k; // glass height
        const lw = front ? wdw.gw - k * lh : wdw.gh - lh; // along the window
        ctx.save();
        ctx.translate(this.px(wdw.x) + wdw.gx * s, this.py(row) + wdw.gy * s);
        if (front) ctx.transform(1, 0, k, 1, 0, 0);
        else ctx.transform(0, 1, k, 1, 0, 0);
        const gw = lw;
        const gh = lh;
        const ox = 0;
        const oy = 0;
        ctx.beginPath();
        ctx.rect(ox, oy, gw * s, gh * s);
        ctx.clip();
        ctx.fillStyle = `rgba(40,60,120,${0.35 * intensity})`;
        ctx.fillRect(ox, oy, gw * s, gh * s);
        ctx.globalCompositeOperation = 'lighter';
        // a soft blue-white flash in the glass at the peak of the jump
        ctx.globalAlpha = 0.35 * intensity;
        ctx.drawImage(glowSprite('150,190,255'), ox - gw * 0.25 * s, oy - gh * 0.25 * s, gw * 1.5 * s, gh * 1.5 * s);
        ctx.globalAlpha = 1;
        for (let i = 0; i < 6; i++) {
          const k = hash(wdw.x, row, i);
          const ly = oy + ((k % 100) / 100) * gh * s;
          const len = (4 + (k % 10)) * s * (0.4 + 2.6 * intensity);
          const lx = ox + (((k >> 7) % 100) / 100) * gw * s - len / 2 + p * 6 * s;
          const th = Math.max(0.5, s * 0.32);
          // tapered streak: thin tail on the left, bright rounded head on the right
          ctx.fillStyle = i % 3 === 0 ? `rgba(190,220,255,${0.9 * intensity})` : `rgba(255,255,255,${0.75 * intensity})`;
          ctx.beginPath();
          ctx.moveTo(lx, ly);
          ctx.lineTo(lx + len - th, ly - th);
          ctx.arc(lx + len - th, ly, th, -Math.PI / 2, Math.PI / 2);
          ctx.closePath();
          ctx.fill();
        }
        ctx.globalCompositeOperation = 'source-over';
        ctx.restore();
      }
    }
    for (const [x, y] of this.animated.holos.get(row) ?? []) {
      if (x < x0 || x > x1) continue;
      const a = 0.25 + 0.2 * Math.sin(t / 300 + x);
      // A scan ring gliding down the light cone (same speed as before). The cone (furniture.ts 'H') stands
      // on (8, 11.4) from z 2.6 to 16.6, widening from r 2.6 to 4.6; a level ring at height z is a circle
      // in plan, shifted by the height lean.
      const scan = ((t / 120 + x) % 7) / 7;
      const z = 16.6 - scan * 14;
      const r = (2.6 + (2 * (z - 2.6)) / 14) * s;
      const cx = this.px(x) + (8 + leanU(z)) * s;
      const cy = this.py(y) + (11.4 + leanV(z)) * s;
      ctx.globalCompositeOperation = 'lighter';
      ctx.globalAlpha = a;
      ctx.drawImage(glowSprite('160,255,255'), cx - r * 1.5, cy - r * 1.5, r * 3, r * 3);
      ctx.globalAlpha = Math.min(1, a * 1.6);
      ctx.strokeStyle = 'rgba(200,255,255,0.8)';
      ctx.lineWidth = 0.4 * s;
      ctx.beginPath();
      ctx.arc(cx, cy, r, 0, Math.PI * 2);
      ctx.stroke();
      ctx.globalAlpha = 1;
      ctx.globalCompositeOperation = 'source-over';
    }
  }

  /** Cantina after hours: disco lights on the floor and music notes from the jukebox. */
  private drawParty(t: number) {
    const { ctx, map, scale: s } = this;
    const T = map.tileSize;
    const { x: rx, y: ry, w: rw, h: rh } = this.roomPlanRect(CANTINA, WALL_IN);
    this.planMode();
    ctx.save();
    ctx.beginPath();
    this.hullPath(rx, ry, rw, rh, WALL_RISE);
    ctx.clip();
    // dim the room a little so the lights pop
    ctx.fillStyle = 'rgba(20,0,40,0.18)';
    ctx.fillRect(rx, ry, rw, rh);
    // sweeping disco spots
    ctx.globalCompositeOperation = 'lighter';
    const beat = (t % BEAT_MS) / BEAT_MS;
    DISCO.forEach((color, i) => {
      const a = t / (1400 + i * 300) + i * 1.7;
      const cx = rx + rw * (0.5 + 0.38 * Math.cos(a));
      const cy = ry + rh * (0.5 + 0.35 * Math.sin(a * 1.3));
      const rad = T * s * (1.6 + 0.25 * (1 - beat));
      ctx.globalAlpha = 0.32;
      // round spots on the floor (plan mode lays them flat)
      ctx.drawImage(glowSprite(color), cx - rad, cy - rad, rad * 2, rad * 2);
    });
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = 'source-over';
    ctx.restore();

    // music notes rising from each jukebox
    this.screenMode();
    const fs = this.textSize(5, 10, 22);
    ctx.font = this.font(fs, 700);
    ctx.shadowColor = 'rgba(255,120,220,0.6)';
    ctx.shadowBlur = 6 * this.dpr;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    for (const [jx, jy] of this.animated.jukes) {
      const [bx, by] = this.worldScreen(jx + 0.5, jy + 0.6, 17); // just above the jukebox's top
      for (let i = 0; i < 5; i++) {
        const period = 2600;
        const phase = (t / period + i / 5) % 1;
        const n = Math.floor(t / period + i / 5);
        const wobble = Math.sin(phase * Math.PI * 3 + i) * 6 * s;
        const drift = phase * (16 + (hash(n, i) % 24)) * s;
        ctx.globalAlpha = Math.min(1, (1 - phase) * 1.4) * Math.min(1, phase * 6);
        ctx.fillStyle = `rgb(${DISCO[(n + i) % DISCO.length]})`;
        ctx.fillText(NOTE_CHARS[hash(n, i, 'n') % NOTE_CHARS.length], bx + wobble + drift, by - phase * 34 * s);
      }
    }
    ctx.shadowBlur = 0;
    ctx.shadowColor = 'transparent';
    ctx.globalAlpha = 1;
    ctx.textAlign = 'start';
  }

  /** 0 = full day, 1 = deep night, from local time (or ?hour= override). */
  darkness(): number {
    const d = new Date();
    const h = this.hourOverride ?? d.getHours() + d.getMinutes() / 60;
    if (h >= 8 && h < 18) return 0;
    if (h >= 21 || h < 5) return 1;
    if (h >= 18) return (h - 18) / 3; // dusk
    return 1 - (h - 5) / 3; // dawn
  }

  /**
   * The night as a colour to multiply the deck by (WebGL), or null in daylight: the same as the Canvas 2D
   * path's rgba(8,12,40, 0.5 * darkness) laid over it, as near as a multiply gets (a little bluer).
   */
  private nightTint(): number | null {
    const dark = this.darkness();
    if (dark <= 0) return null;
    const a = 0.5 * dark;
    const ch = (base: number) => Math.round(Math.min(255, (1 - a) * 255 + base * a * 4));
    return (ch(8) << 16) | (ch(12) << 8) | ch(40);
  }

  /** The night tint and light pools over the tiles c0..c1 x r0..r1 (the part of a deck on screen). */
  private drawLighting(t: number, c0 = 0, r0 = 0, c1 = this.map.w - 1, r1 = this.map.h - 1) {
    const dark = this.darkness();
    if (dark <= 0) return;
    const { ctx, map, scale: s } = this;
    const T = map.tileSize;
    // that window and everything standing in it (with WebGL the deck is tinted instead: see nightTint)
    this.planMode();
    if (!this.gl) {
      ctx.fillStyle = `rgba(8,12,40,${0.5 * dark})`;
      ctx.beginPath();
      this.hullPath(this.px(c0), this.py(r0), this.px(c1 + 1) - this.px(c0), this.py(r1 + 1) - this.py(r0), MAX_RISE);
      ctx.fill();
    }
    // Screens, holograms and the coffee machine glow at night (round pools in plan, around the source).
    ctx.globalCompositeOperation = 'lighter';
    for (const { t: [x, y], color, r } of this.animated.lights) {
      if (x < c0 - 2 || x > c1 + 3 || y < r0 - 2 || y > r1 + 3) continue; // pools reach ~2 tiles
      const cx = this.px(x);
      const cy = this.py(y);
      const rad = r * T * s * (0.95 + 0.05 * Math.sin(t / 500 + x * 3));
      // cached sprite instead of a gradient per light per frame (same linear falloff)
      ctx.globalAlpha = 0.22 * dark;
      ctx.drawImage(glowSprite(color), cx - rad, cy - rad, rad * 2, rad * 2);
    }
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = 'source-over';
  }
}

function overlaps(a: Rect, b: Rect, m: number) {
  return a.x < b.x + b.w + m && b.x < a.x + a.w + m && a.y < b.y + b.h + m && b.y < a.y + a.h + m;
}

function truncate(ctx: CanvasRenderingContext2D, text: string, maxW: number): string {
  const key = `${ctx.font}\0${maxW}\0${text}`;
  const hit = truncCache.get(key);
  if (hit !== undefined) return hit;
  let out = text;
  if (textWidth(ctx, text) > maxW) {
    let lo = 0;
    let hi = text.length;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (textWidth(ctx, text.slice(0, mid) + '…') <= maxW) lo = mid;
      else hi = mid - 1;
    }
    out = text.slice(0, lo) + '…';
  }
  if (truncCache.size > 2000) truncCache.clear();
  truncCache.set(key, out);
  return out;
}
const truncCache = new Map<string, string>();

/**
 * measureText, cached by font and text: name tags and bubbles are laid out every frame, but their text
 * and font size rarely change. (Bounded: cleared when it grows large, e.g. after zooming through sizes.)
 */
const widthCache = new Map<string, number>();
function textWidth(ctx: CanvasRenderingContext2D, text: string): number {
  const key = `${ctx.font}\0${text}`;
  let w = widthCache.get(key);
  if (w === undefined) {
    w = ctx.measureText(text).width;
    if (widthCache.size > 4000) widthCache.clear();
    widthCache.set(key, w);
  }
  return w;
}

const AWAY_KEY = 'claude-office.playerAway';

function readAway(): boolean {
  try {
    return localStorage.getItem(AWAY_KEY) === '1';
  } catch {
    return false;
  }
}

function writeAway(away: boolean) {
  try {
    if (away) localStorage.setItem(AWAY_KEY, '1');
    else localStorage.removeItem(AWAY_KEY);
  } catch {
    /* storage unavailable: just don't remember */
  }
}

function readFlag(key: string, fallback: boolean): boolean {
  try {
    const v = localStorage.getItem(key);
    return v === null ? fallback : v === '1';
  } catch {
    return fallback;
  }
}

function writeFlag(key: string, on: boolean) {
  try {
    localStorage.setItem(key, on ? '1' : '0');
  } catch {
    /* storage unavailable */
  }
}
