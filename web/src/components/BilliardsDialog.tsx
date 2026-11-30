import { useCallback, useEffect, useRef, useState } from 'react';

// Carom billiards in the lounge: a table without pockets and three balls (white, yellow, red).
// Each player has their own cue ball (player 1 white, player 2 yellow); the other two are object balls.
// Score a point by making your cue ball touch both object balls in one shot. In three-cushion, it must
// also touch at least three cushions before it reaches the second object ball. Score and you shoot again.
//
// Table units: the playing surface is 2 x 1 (a match table is 2.84 m x 1.42 m).
//
// Physics: every ball has a velocity and a full 3D spin. World axes are x right, y down the screen and
// z down into the cloth (right-handed), so the cloth contact point is at +R·z. A ball whose contact
// point slips over the cloth is *sliding*: friction pulls the slip to zero (at 7/2 μ g), bending the path
// and trading speed for spin, until it *rolls* naturally and only rolling resistance slows it. That gives
// stun, follow and draw shots for free. Side spin (around z) decays on its own and grabs the cushions,
// changing the rebound angle. The cue strikes the ball off-centre to put spin on it.

type Mode = 'straight' | 'three';
type BallId = 'white' | 'yellow' | 'red';
type V3 = [number, number, number];
/** w is the spin (rad/s); marks are two points on the ball's surface, rotated with it so you see it roll. */
type Ball = { id: BallId; x: number; y: number; vx: number; vy: number; w: V3; marks: V3[] };
/** Where the cue tip hits the ball, in ball radii: a = right(+)/left(−), b = top(+)/bottom(−). */
export type Spin = { a: number; b: number };

const TW = 2;
const TH = 1;
const R = 0.0217; // 61.5 mm on a 1.42 m wide table
const I = 0.4 * R * R; // moment of inertia per unit mass (solid sphere)
const FRAME = 0.11; // wooden rail + cushion width around the felt, in table units
const GRAV = 9.81 / 1.42; // g in table units / s²
const MU_SLIDE = 0.2; // ball sliding on cloth
const MU_ROLL = 0.019; // rolling resistance of the cloth
const MU_SPIN = 0.025; // side spin "boring" into the cloth: a harder-hit ball carries its spin further
const MU_CUSHION = 0.32; // grip of the cushion rubber: how hard spin grabs the rail
/**
 * The cushion nose touches the ball above its centre (carom: 37 mm nose on a 61.5 mm ball, so 0.2 R up).
 * That contact pinches the ball: friction there turns roll into the rail into roll away from it, and the
 * downward part of the push presses the ball into the cloth, which grips it too.
 */
const CUSHION_LIFT = 0.2;
const BALL_E = 0.94;
const MAX_SPEED = 4.6; // ball speed (table units / s) at full power with a centre hit (~6.5 m/s)
/** Ball mass / cue mass: an off-centre hit sends part of the stroke into spin, so the ball goes slower. */
const BALL_CUE_MASS = 0.42;
/** Squirt: side spin pushes the cue ball off the aim line, away from the side struck (radians at a = 0.5). */
const SQUIRT = 0.035;
const MAX_TIP = 0.5; // furthest from centre the tip can strike before it miscues (in radii)
const STOP = 0.004;
const CHARGE_MS = 1100; // one sweep of the power meter
const TARGET: Record<Mode, number> = { straight: 10, three: 5 };

const COLORS: Record<BallId, [string, string]> = {
  white: ['#ffffff', '#c9c6bb'],
  yellow: ['#ffe680', '#d2a312'],
  red: ['#ff6a5e', '#a5170f'],
};

function rack(): Ball[] {
  // red on the foot spot, yellow on the head spot, white beside it (break position)
  const ball = (id: BallId, x: number, y: number, k: number): Ball => {
    const m: V3 = norm([Math.cos(k), Math.sin(k), -0.6]);
    return { id, x, y, vx: 0, vy: 0, w: [0, 0, 0], marks: [m, [-m[0], -m[1], -m[2]]] };
  };
  return [ball('red', 1.5, 0.5, 0.4), ball('yellow', 0.5, 0.5, 2.1), ball('white', 0.5, 0.5 + 0.107, 4.2)];
}

// ---- tiny vector helpers ----
const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const add = (a: V3, b: V3, k = 1): V3 => [a[0] + b[0] * k, a[1] + b[1] * k, a[2] + b[2] * k];
const norm = (a: V3): V3 => {
  const l = Math.hypot(a[0], a[1], a[2]) || 1;
  return [a[0] / l, a[1] / l, a[2] / l];
};
/** Rotate v by angle |θ| around θ (Rodrigues). */
function rotate(v: V3, th: V3): V3 {
  const ang = Math.hypot(th[0], th[1], th[2]);
  if (ang < 1e-9) return v;
  const k: V3 = [th[0] / ang, th[1] / ang, th[2] / ang];
  const c = Math.cos(ang);
  const s = Math.sin(ang);
  const kv = cross(k, v);
  const kd = dot(k, v) * (1 - c);
  return [v[0] * c + kv[0] * s + k[0] * kd, v[1] * c + kv[1] * s + k[1] * kd, v[2] * c + kv[2] * s + k[2] * kd];
}

/** Velocity of the ball's surface point at offset r from its centre. */
const surface = (b: Ball, r: V3): V3 => add([b.vx, b.vy, 0], cross(b.w, r));

/**
 * Friction at a contact point r (offset from the centre; N is the contact normal, pointing into the ball):
 * an impulse against the surface's slip over the contact, big enough to stop the slip but no more than
 * `limit` (Coulomb). For a sphere every unit of tangential impulse cuts the slip by 7/2 (1 from the push,
 * 5/2 from the spin it adds). The ball can't leave the cloth, so a vertical push only changes its spin.
 */
function grip(b: Ball, r: V3, N: V3, limit: number) {
  const u = surface(b, r);
  const un = dot(u, N);
  const ut: V3 = [u[0] - un * N[0], u[1] - un * N[1], u[2] - un * N[2]];
  const s = Math.hypot(ut[0], ut[1], ut[2]);
  if (s < 1e-9 || limit <= 0) return;
  const j = Math.min(limit, s / 3.5);
  const J: V3 = [(-ut[0] / s) * j, (-ut[1] / s) * j, (-ut[2] / s) * j];
  b.vx += J[0];
  b.vy += J[1];
  b.w = add(b.w, cross(r, J), 1 / I);
}

const CLOTH: V3 = [0, 0, R]; // contact point with the cloth, from the centre

/** One time step of a ball on the cloth: sliding friction, rolling resistance, spin decay, motion. */
function onCloth(b: Ball, h: number) {
  const u = surface(b, CLOTH);
  const slip = Math.hypot(u[0], u[1]);
  let rest = h;
  if (slip > 1e-6) {
    // sliding: friction μ g against the slip; slip shrinks at 7/2 μ g until the ball rolls
    const t: V3 = [u[0] / slip, u[1] / slip, 0];
    const tSlide = slip / (3.5 * MU_SLIDE * GRAV);
    const dt = Math.min(h, tSlide);
    b.vx -= t[0] * MU_SLIDE * GRAV * dt;
    b.vy -= t[1] * MU_SLIDE * GRAV * dt;
    b.w = add(b.w, cross(CLOTH, t), (-MU_SLIDE * GRAV * dt) / I);
    rest = h - dt;
  }
  if (rest > 0) {
    // rolling: slow down along the path, spin locked to the speed
    const v = Math.hypot(b.vx, b.vy);
    if (v > 0) {
      const nv = Math.max(0, v - MU_ROLL * GRAV * rest);
      const f = nv < STOP ? 0 : nv / v;
      b.vx *= f;
      b.vy *= f;
    }
    b.w[0] = b.vy / R;
    b.w[1] = -b.vx / R;
  }
  // side spin bores into the cloth and dies out
  const dz = ((2.5 * MU_SPIN * GRAV) / R) * h;
  b.w[2] = Math.abs(b.w[2]) <= dz ? 0 : b.w[2] - Math.sign(b.w[2]) * dz;
  b.x += b.vx * h;
  b.y += b.vy * h;
  b.marks = b.marks.map((m) => rotate(m, [b.w[0] * h, b.w[1] * h, b.w[2] * h]));
}

const still = (b: Ball) => b.vx === 0 && b.vy === 0 && b.w[0] === 0 && b.w[1] === 0;

/**
 * Bounce off a cushion whose inward normal is n. The rubber touches the ball above its centre; the push
 * (along the contact normal) reverses the ball's speed into the rail with a restitution that drops a little
 * for hard hits. Friction at the rubber, and at the cloth the ball is pressed into, grabs the ball's spin:
 * side spin bends the rebound and is used up doing it, and roll into the rail gets turned around.
 */
function cushion(b: Ball, n: V3) {
  const vn = b.vx * n[0] + b.vy * n[1];
  if (vn >= 0) return false;
  const mps = -vn * 1.42;
  const e = Math.max(0.78, Math.min(0.94, 0.95 - 0.035 * mps));
  const cosT = Math.sqrt(1 - CUSHION_LIFT * CUSHION_LIFT);
  const r: V3 = [-n[0] * R * cosT, -n[1] * R * cosT, -R * CUSHION_LIFT]; // toward the rail, and up (−z)
  const N: V3 = [-r[0] / R, -r[1] / R, -r[2] / R]; // into the ball: away from the rail, and down
  const jn = ((1 + e) * -vn) / cosT; // so its horizontal part gives the rebound
  grip(b, r, N, MU_CUSHION * jn);
  grip(b, CLOTH, [0, 0, -1], MU_SLIDE * jn * CUSHION_LIFT); // pressed into the cloth during the hit
  b.vx += jn * N[0];
  b.vy += jn * N[1];
  return true;
}

/**
 * Put the cue ball in motion. `speed` is what a centre hit would give; striking off-centre turns part of the
 * stroke into spin (so the ball goes slower), the spin grows with the stroke, and side spin squirts the
 * ball a little off the aim line, away from the side you hit.
 */
function strike(b: Ball, dx: number, dy: number, speed: number, spin: Spin) {
  const d: V3 = [dx, dy, 0];
  const side: V3 = [-dy, dx, 0]; // the shooter's right
  const up: V3 = [0, 0, -1];
  const off2 = spin.a * spin.a + spin.b * spin.b;
  const v = (speed * (1 + BALL_CUE_MASS)) / (1 + BALL_CUE_MASS + 2.5 * off2);
  const c = Math.sqrt(Math.max(0, 1 - off2));
  const p: V3 = add(add([-d[0] * c * R, -d[1] * c * R, 0], side, spin.a * R), up, spin.b * R);
  b.w = add(b.w, cross(p, [dx * v, dy * v, 0]), 1 / I);
  const sq = -SQUIRT * (spin.a / 0.5);
  const [cs, sn] = [Math.cos(sq), Math.sin(sq)];
  b.vx = (dx * cs + side[0] * sn) * v;
  b.vy = (dy * cs + side[1] * sn) * v;
}

/** What happened to the cue ball during one shot. */
type ShotLog = { cue: BallId; hits: BallId[]; cushions: number; cushionsAtSecond: number | null };

type Game = {
  balls: Ball[];
  mode: Mode;
  players: 1 | 2;
  turn: 0 | 1;
  score: [number, number];
  shots: number;
  rolling: boolean;
  log: ShotLog | null;
  message: string;
  winner: 0 | 1 | null;
};

function newGame(mode: Mode, players: 1 | 2): Game {
  return {
    balls: rack(),
    mode,
    players,
    turn: 0,
    score: [0, 0],
    shots: 0,
    rolling: false,
    log: null,
    message: mode === 'three' ? 'Three-cushion: 3 rails before the second ball.' : 'Hit both other balls with your cue ball.',
    winner: null,
  };
}

const cueOf = (g: Game): BallId => (g.turn === 0 ? 'white' : 'yellow');

/** Advance the physics by dt seconds (sub-stepped so fast balls can't tunnel). */
function step(g: Game, dt: number) {
  const fastest = Math.max(...g.balls.map((b) => Math.hypot(b.vx, b.vy)));
  // small steps: no tunnelling, and spin/slip integrate smoothly
  const n = Math.max(Math.ceil(dt * 480), Math.ceil((fastest * dt) / (R * 0.4)));
  const h = dt / n;
  const log = g.log;
  for (let s = 0; s < n; s++) {
    for (const b of g.balls) {
      if (still(b)) {
        b.w[2] = 0;
        continue;
      }
      onCloth(b, h);
      let hit = false;
      if (b.x < R) [b.x, hit] = [R, cushion(b, [1, 0, 0]) || hit];
      else if (b.x > TW - R) [b.x, hit] = [TW - R, cushion(b, [-1, 0, 0]) || hit];
      if (b.y < R) [b.y, hit] = [R, cushion(b, [0, 1, 0]) || hit];
      else if (b.y > TH - R) [b.y, hit] = [TH - R, cushion(b, [0, -1, 0]) || hit];
      if (hit && log && b.id === log.cue) log.cushions++;
    }
    for (let i = 0; i < g.balls.length; i++)
      for (let j = i + 1; j < g.balls.length; j++) {
        const a = g.balls[i];
        const b = g.balls[j];
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const d = Math.hypot(dx, dy);
        if (d >= 2 * R || d === 0) continue;
        const nx = dx / d;
        const ny = dy / d;
        // push apart, then exchange the normal components (equal masses)
        const push = (2 * R - d) / 2;
        a.x -= nx * push;
        a.y -= ny * push;
        b.x += nx * push;
        b.y += ny * push;
        const rel = (a.vx - b.vx) * nx + (a.vy - b.vy) * ny;
        if (rel <= 0) continue;
        const k = (rel * (1 + BALL_E)) / 2;
        a.vx -= k * nx;
        a.vy -= k * ny;
        b.vx += k * nx;
        b.vy += k * ny;
        // a little friction between the balls: cut and side spin "throw" the object ball
        const t: V3 = [-ny, nx, 0];
        const ra: V3 = [nx * R, ny * R, 0];
        const rb: V3 = [-nx * R, -ny * R, 0];
        const slip = dot(surface(a, ra), t) - dot(surface(b, rb), t);
        // ball-ball friction is grabbier at low slip speeds (Alciatore's fit to measured throw)
        const mu = 0.00995 + 0.108 * Math.exp(-1.088 * Math.abs(slip) * 1.42);
        const f = Math.max(-mu * k, Math.min(mu * k, -slip / 7));
        a.vx += f * t[0];
        a.vy += f * t[1];
        a.w = add(a.w, cross(ra, t), f / I);
        b.vx -= f * t[0];
        b.vy -= f * t[1];
        b.w = add(b.w, cross(rb, t), -f / I);
        if (log && (a.id === log.cue || b.id === log.cue)) {
          const other = a.id === log.cue ? b.id : a.id;
          if (!log.hits.includes(other)) {
            log.hits.push(other);
            if (log.hits.length === 2) log.cushionsAtSecond = log.cushions;
          }
        }
      }
  }
}

/** The shot is over: score it and pass the turn if it missed. */
function settle(g: Game) {
  const log = g.log;
  g.rolling = false;
  g.log = null;
  if (!log) return;
  const both = log.hits.length === 2;
  const threeOk = g.mode !== 'three' || (log.cushionsAtSecond ?? 0) >= 3;
  const who = g.players === 2 ? (g.turn === 0 ? 'White' : 'Yellow') : 'You';
  if (both && threeOk) {
    g.score[g.turn]++;
    if (g.score[g.turn] >= TARGET[g.mode]) {
      g.winner = g.turn;
      g.message = g.players === 2 ? `${who} wins ${g.score[0]}–${g.score[1]}! 🏆` : `${TARGET[g.mode]} points in ${g.shots} shots! 🏆`;
    } else {
      const again = g.players === 2 ? `${who} shoots again.` : 'Shoot again.';
      g.message = g.mode === 'three' ? `Three-cushion carom! ${again}` : `Carom! ${again}`;
    }
    return;
  }
  if (!log.hits.length) g.message = 'Missed both balls.';
  else if (!both) g.message = `Only touched the ${log.hits[0]}.`;
  else g.message = `Both balls, but only ${log.cushionsAtSecond} cushion${log.cushionsAtSecond === 1 ? '' : 's'} first.`;
  if (g.players === 2) {
    g.turn = g.turn === 0 ? 1 : 0;
    g.message += ` ${g.turn === 0 ? 'White' : 'Yellow'} to play.`;
  }
}

/** Where a shot from the cue ball in direction (dx, dy) first touches something. */
function aimRay(g: Game, cue: Ball, dx: number, dy: number) {
  let t = Infinity;
  let hit: Ball | null = null;
  for (const b of g.balls) {
    if (b === cue) continue;
    // |cue + t·d − b| = 2R
    const ox = cue.x - b.x;
    const oy = cue.y - b.y;
    const bq = ox * dx + oy * dy;
    const c = ox * ox + oy * oy - 4 * R * R;
    const disc = bq * bq - c;
    if (disc < 0) continue;
    const tt = -bq - Math.sqrt(disc);
    if (tt > 0 && tt < t) [t, hit] = [tt, b];
  }
  const wall = Math.min(
    dx > 0 ? (TW - R - cue.x) / dx : dx < 0 ? (R - cue.x) / dx : Infinity,
    dy > 0 ? (TH - R - cue.y) / dy : dy < 0 ? (R - cue.y) / dy : Infinity,
  );
  if (wall < t) return { t: wall, hit: null };
  return { t, hit };
}

export function BilliardsDialog({ onClose }: { onClose: () => void }) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const game = useRef<Game>(newGame('straight', 1));
  const aim = useRef({ x: 1.5, y: 0.5, charging: 0, over: false }); // pointer in table units; charge start time
  const [, setTick] = useState(0); // re-render the scoreboard when the game state changes
  const bump = useCallback(() => setTick((n) => n + 1), []);
  const [mode, setMode] = useState<Mode>('straight');
  const [players, setPlayers] = useState<1 | 2>(1);
  const [spin, setSpinState] = useState<Spin>({ a: 0, b: 0 });
  const spinRef = useRef(spin);
  const setSpin = (s: Spin) => {
    spinRef.current = s;
    setSpinState(s);
  };

  const restart = (m = mode, p = players) => {
    game.current = newGame(m, p);
    aim.current.charging = 0;
    bump();
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (aim.current.charging) aim.current.charging = 0;
      else onClose();
      e.stopPropagation();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  // drawing + physics loop
  useEffect(() => {
    const canvas = canvasRef.current!;
    const wrap = wrapRef.current!;
    if (import.meta.env.DEV) (window as unknown as { __billiards: typeof game }).__billiards = game; // debugging aid
    const ctx = canvas.getContext('2d')!;
    let scale = 1;
    const resize = () => {
      const w = wrap.clientWidth;
      scale = w / (TW + 2 * FRAME);
      const h = scale * (TH + 2 * FRAME);
      const dpr = window.devicePixelRatio || 1;
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
      canvas.style.height = `${h}px`;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    };
    const ro = new ResizeObserver(resize);
    ro.observe(wrap);
    resize();

    const toTable = (e: PointerEvent): [number, number] => {
      const r = canvas.getBoundingClientRect();
      return [(e.clientX - r.left) / scale - FRAME, (e.clientY - r.top) / scale - FRAME];
    };
    const power = (now: number) => {
      const c = aim.current.charging;
      if (!c) return 0;
      const p = ((now - c) / CHARGE_MS) % 2; // sweeps up, then back down
      return 0.04 + 0.96 * (p < 1 ? p : 2 - p);
    };
    const canShoot = () => !game.current.rolling && game.current.winner === null;

    const move = (e: PointerEvent) => {
      if (aim.current.charging) return; // aim is locked while charging
      [aim.current.x, aim.current.y] = toTable(e);
      aim.current.over = true;
    };
    const down = (e: PointerEvent) => {
      if (e.button !== 0 || !canShoot()) return;
      [aim.current.x, aim.current.y] = toTable(e);
      aim.current.charging = performance.now();
      canvas.setPointerCapture(e.pointerId);
    };
    const up = (e: PointerEvent) => {
      if (!aim.current.charging) return;
      const g = game.current;
      const p = power(performance.now());
      aim.current.charging = 0;
      if (canvas.hasPointerCapture(e.pointerId)) canvas.releasePointerCapture(e.pointerId);
      const cue = g.balls.find((b) => b.id === cueOf(g))!;
      const dx = aim.current.x - cue.x;
      const dy = aim.current.y - cue.y;
      const d = Math.hypot(dx, dy);
      if (!canShoot() || d < 1e-4) return;
      const speed = MAX_SPEED * p; // half the meter is a solid, medium shot
      strike(cue, dx / d, dy / d, speed, spinRef.current);
      g.rolling = true;
      g.shots++;
      g.log = { cue: cue.id, hits: [], cushions: 0, cushionsAtSecond: null };
      g.message = 'Rolling…';
      bump();
    };
    const leave = () => {
      aim.current.over = false;
    };
    canvas.addEventListener('pointermove', move);
    canvas.addEventListener('pointerdown', down);
    canvas.addEventListener('pointerup', up);
    canvas.addEventListener('pointercancel', up);
    canvas.addEventListener('pointerleave', leave);

    const ball = (b: Ball) => {
      const x = (b.x + FRAME) * scale;
      const y = (b.y + FRAME) * scale;
      const r = R * scale;
      ctx.fillStyle = 'rgba(0,0,0,0.35)';
      ctx.beginPath();
      ctx.ellipse(x + r * 0.35, y + r * 0.45, r * 1.05, r * 0.9, 0, 0, Math.PI * 2);
      ctx.fill();
      const [hi, lo] = COLORS[b.id];
      const grad = ctx.createRadialGradient(x - r * 0.35, y - r * 0.4, r * 0.1, x, y, r);
      grad.addColorStop(0, hi);
      grad.addColorStop(1, lo);
      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.arc(x, y, r, 0, Math.PI * 2);
      ctx.fill();
      // two marks on the surface, turning with the ball, so you can see it roll and spin
      for (const m of b.marks) {
        if (m[2] > 0.05) continue; // on the underside
        const facing = -m[2]; // 1 = facing straight up
        ctx.save();
        ctx.translate(x + m[0] * r, y + m[1] * r);
        ctx.rotate(Math.atan2(m[1], m[0]));
        ctx.fillStyle = `rgba(0,0,0,${0.12 + 0.18 * facing})`;
        ctx.beginPath();
        ctx.ellipse(0, 0, r * 0.3 * Math.max(0.15, facing), r * 0.3, 0, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
      }
      ctx.fillStyle = 'rgba(255,255,255,0.75)';
      ctx.beginPath();
      ctx.arc(x - r * 0.38, y - r * 0.42, r * 0.22, 0, Math.PI * 2);
      ctx.fill();
    };

    const drawTable = () => {
      const W = (TW + 2 * FRAME) * scale;
      const H = (TH + 2 * FRAME) * scale;
      const f = FRAME * scale;
      const cush = 0.035 * scale;
      // wooden frame
      const wood = ctx.createLinearGradient(0, 0, 0, H);
      wood.addColorStop(0, '#7d4a2c');
      wood.addColorStop(0.5, '#5c321d');
      wood.addColorStop(1, '#4a2716');
      ctx.fillStyle = wood;
      ctx.beginPath();
      ctx.roundRect(0, 0, W, H, f * 0.45);
      ctx.fill();
      // cushions
      ctx.fillStyle = '#226b40';
      ctx.fillRect(f - cush, f - cush, TW * scale + 2 * cush, TH * scale + 2 * cush);
      // felt
      const felt = ctx.createRadialGradient(W / 2, H / 2, 0, W / 2, H / 2, W * 0.6);
      felt.addColorStop(0, '#36a066');
      felt.addColorStop(1, '#25824d');
      ctx.fillStyle = felt;
      ctx.fillRect(f, f, TW * scale, TH * scale);
      // diamonds: 7 on each long rail, 3 on each short one
      ctx.fillStyle = '#f1ead8';
      const dia = (x: number, y: number) => {
        const s = f * 0.12;
        ctx.beginPath();
        ctx.moveTo(x, y - s);
        ctx.lineTo(x + s, y);
        ctx.lineTo(x, y + s);
        ctx.lineTo(x - s, y);
        ctx.fill();
      };
      for (let i = 1; i < 8; i++) {
        const x = f + (i / 8) * TW * scale;
        dia(x, f * 0.42);
        dia(x, H - f * 0.42);
      }
      for (let i = 1; i < 4; i++) {
        const y = f + (i / 4) * TH * scale;
        dia(f * 0.42, y);
        dia(W - f * 0.42, y);
      }
      // spots
      ctx.fillStyle = 'rgba(255,255,255,0.35)';
      for (const [sx, sy] of [[0.5, 0.5], [1, 0.5], [1.5, 0.5]]) {
        ctx.beginPath();
        ctx.arc((sx + FRAME) * scale, (sy + FRAME) * scale, scale * 0.005, 0, Math.PI * 2);
        ctx.fill();
      }
    };

    const drawAim = (now: number) => {
      const g = game.current;
      if (!canShoot() || (!aim.current.over && !aim.current.charging)) return;
      const cue = g.balls.find((b) => b.id === cueOf(g))!;
      let dx = aim.current.x - cue.x;
      let dy = aim.current.y - cue.y;
      const d = Math.hypot(dx, dy);
      if (d < 1e-4) return;
      dx /= d;
      dy /= d;
      const px = (v: number) => (v + FRAME) * scale;
      const { t, hit } = aimRay(g, cue, dx, dy);
      const ex = cue.x + dx * t;
      const ey = cue.y + dy * t;
      // guide line + ghost ball
      ctx.save();
      ctx.setLineDash([scale * 0.012, scale * 0.012]);
      ctx.strokeStyle = 'rgba(255,255,255,0.55)';
      ctx.lineWidth = Math.max(1, scale * 0.003);
      ctx.beginPath();
      ctx.moveTo(px(cue.x), px(cue.y));
      ctx.lineTo(px(ex), px(ey));
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.beginPath();
      ctx.arc(px(ex), px(ey), R * scale, 0, Math.PI * 2);
      ctx.stroke();
      if (hit) {
        // where the object ball will go
        const nx = (hit.x - ex) / (2 * R);
        const ny = (hit.y - ey) / (2 * R);
        ctx.strokeStyle = 'rgba(255,255,255,0.35)';
        ctx.beginPath();
        ctx.moveTo(px(hit.x), px(hit.y));
        ctx.lineTo(px(hit.x + nx * 0.18), px(hit.y + ny * 0.18));
        ctx.stroke();
      }
      ctx.restore();
      // the cue stick, pulled back by the power
      const p = power(now);
      const gap = R * 1.6 + p * 0.12;
      const len = 0.9;
      // side spin: the stick lines up left or right of the ball's centre
      const off = spinRef.current.a * R;
      const ox = -dy * off;
      const oy = dx * off;
      const sx = cue.x + ox - dx * gap;
      const sy = cue.y + oy - dy * gap;
      const ex2 = cue.x + ox - dx * (gap + len);
      const ey2 = cue.y + oy - dy * (gap + len);
      ctx.save();
      ctx.lineCap = 'round';
      ctx.strokeStyle = 'rgba(0,0,0,0.3)';
      ctx.lineWidth = scale * 0.016;
      ctx.beginPath();
      ctx.moveTo(px(sx) + 4, px(sy) + 6);
      ctx.lineTo(px(ex2) + 4, px(ey2) + 6);
      ctx.stroke();
      const stick = ctx.createLinearGradient(px(sx), px(sy), px(ex2), px(ey2));
      stick.addColorStop(0, '#5fd4e0');
      stick.addColorStop(0.03, '#f2e6c8');
      stick.addColorStop(0.65, '#d9b27a');
      stick.addColorStop(0.7, '#2b1a10');
      stick.addColorStop(1, '#1a0f08');
      ctx.strokeStyle = stick;
      ctx.lineWidth = scale * 0.013;
      ctx.beginPath();
      ctx.moveTo(px(sx), px(sy));
      ctx.lineTo(px(ex2), px(ey2));
      ctx.stroke();
      ctx.restore();
      // power meter along the bottom rail
      if (aim.current.charging) {
        const W = (TW + 2 * FRAME) * scale;
        const H = (TH + 2 * FRAME) * scale;
        const bw = W * 0.3;
        const bh = FRAME * scale * 0.28;
        const bx = (W - bw) / 2;
        const by = H - FRAME * scale * 0.64;
        ctx.fillStyle = 'rgba(0,0,0,0.55)';
        ctx.fillRect(bx - 2, by - 2, bw + 4, bh + 4);
        const pg = ctx.createLinearGradient(bx, 0, bx + bw, 0);
        pg.addColorStop(0, '#9be870');
        pg.addColorStop(0.6, '#ffb35a');
        pg.addColorStop(1, '#e8734a');
        ctx.fillStyle = pg;
        ctx.fillRect(bx, by, bw * p, bh);
      }
    };

    let raf = 0;
    let last = performance.now();
    const frame = (now: number) => {
      const dt = Math.min(0.05, (now - last) / 1000);
      last = now;
      const g = game.current;
      if (g.rolling) {
        step(g, dt);
        if (g.balls.every(still)) {
          for (const b of g.balls) b.w = [0, 0, 0];
          settle(g);
          bump();
        }
      }
      const W = (TW + 2 * FRAME) * scale;
      const H = (TH + 2 * FRAME) * scale;
      ctx.clearRect(0, 0, W, H);
      drawTable();
      for (const b of g.balls) ball(b);
      drawAim(now);
      raf = requestAnimationFrame(frame);
    };
    raf = requestAnimationFrame(frame);
    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
      canvas.removeEventListener('pointermove', move);
      canvas.removeEventListener('pointerdown', down);
      canvas.removeEventListener('pointerup', up);
      canvas.removeEventListener('pointercancel', up);
      canvas.removeEventListener('pointerleave', leave);
    };
  }, [bump]);

  const g = game.current;
  const target = TARGET[g.mode];
  return (
    <div className="talk billiards" role="dialog" aria-label="Billiards">
      <div className="talk-head">
        <div>
          <div className="talk-name">🎱 Carom billiards</div>
          <div className="talk-doing">Aim with the mouse, hold to charge, release to shoot. Set spin on the ball at the right. First to {target}.</div>
        </div>
        <button className="close" onClick={onClose} aria-label="Close">
          ×
        </button>
      </div>

      <div className="billiards-bar">
        <div className="settings-tabs" role="group" aria-label="Game">
          <button
            className={mode === 'straight' ? 'on' : ''}
            aria-pressed={mode === 'straight'}
            onClick={() => {
              setMode('straight');
              restart('straight');
            }}
            title="Score by hitting both other balls"
          >
            Straight rail
          </button>
          <button
            className={mode === 'three' ? 'on' : ''}
            aria-pressed={mode === 'three'}
            onClick={() => {
              setMode('three');
              restart('three');
            }}
            title="Your ball must touch three cushions before the second ball"
          >
            Three-cushion
          </button>
        </div>
        <div className="settings-tabs" role="group" aria-label="Players">
          <button
            className={players === 1 ? 'on' : ''}
            aria-pressed={players === 1}
            onClick={() => {
              setPlayers(1);
              restart(mode, 1);
            }}
          >
            Solo
          </button>
          <button
            className={players === 2 ? 'on' : ''}
            aria-pressed={players === 2}
            onClick={() => {
              setPlayers(2);
              restart(mode, 2);
            }}
            title="Two players, one mouse: white against yellow"
          >
            2 players
          </button>
        </div>
        <button className="billiards-new" onClick={() => restart()}>
          New game
        </button>
      </div>

      <div className="billiards-score" aria-live="polite">
        {g.players === 2 ? (
          <>
            <span className={`billiards-player${g.turn === 0 ? ' on' : ''}`}>
              <i className="ball white" /> White <b>{g.score[0]}</b>
            </span>
            <span className={`billiards-player${g.turn === 1 ? ' on' : ''}`}>
              <i className="ball yellow" /> Yellow <b>{g.score[1]}</b>
            </span>
          </>
        ) : (
          <span className="billiards-player on">
            <i className="ball white" /> Points <b>{g.score[0]}</b> · shots {g.shots}
          </span>
        )}
        <span className="billiards-msg">{g.message}</span>
      </div>

      <div className="billiards-play">
        <div ref={wrapRef} className="billiards-table">
          <canvas ref={canvasRef} />
        </div>
        <SpinPicker spin={spin} onChange={setSpin} />
      </div>
    </div>
  );
}

function spinName({ a, b }: Spin) {
  if (Math.hypot(a, b) < 0.06) return 'Centre ball';
  const v = b > 0.06 ? 'Top' : b < -0.06 ? 'Draw' : '';
  const s = a > 0.06 ? 'right' : a < -0.06 ? 'left' : '';
  return v && s ? `${v}, ${s}` : v || (s === 'right' ? 'Right english' : 'Left english');
}

/** The cue ball seen from behind: click or drag where the tip should strike it. Double-click centres. */
function SpinPicker({ spin, onChange }: { spin: Spin; onChange: (s: Spin) => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const set = (e: React.PointerEvent) => {
    const r = ref.current!.getBoundingClientRect();
    let a = ((e.clientX - r.left) / r.width - 0.5) * 2;
    let b = -((e.clientY - r.top) / r.height - 0.5) * 2;
    const l = Math.hypot(a, b);
    if (l > MAX_TIP) [a, b] = [(a / l) * MAX_TIP, (b / l) * MAX_TIP];
    onChange({ a: Math.round(a * 100) / 100, b: Math.round(b * 100) / 100 });
  };
  return (
    <div className="billiards-spin">
      <div
        ref={ref}
        className="spin-ball"
        role="slider"
        aria-label="Where the cue strikes the ball (spin)"
        aria-valuetext={spinName(spin)}
        onPointerDown={(e) => {
          set(e);
          try {
            e.currentTarget.setPointerCapture(e.pointerId);
          } catch {
            // no capture (e.g. the pointer is already gone): a plain click still sets the spin
          }
        }}
        onPointerMove={(e) => e.currentTarget.hasPointerCapture(e.pointerId) && set(e)}
        onDoubleClick={() => onChange({ a: 0, b: 0 })}
        title="Click where the cue should hit: above centre = follow, below = draw, sides = english. Double-click to centre."
      >
        <i className="spin-limit" />
        <i className="spin-tip" style={{ left: `${50 + spin.a * 50}%`, top: `${50 - spin.b * 50}%` }} />
      </div>
      <div className="spin-name">{spinName(spin)}</div>
    </div>
  );
}
