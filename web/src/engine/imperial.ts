// The Star Destroyer's furniture: the Imperial look, after the films and shows (A New Hope, Empire, Rogue
// One, Andor). Black and gunmetal bodies, grey frames, glossy black tops; small, regular grids of red,
// amber, green and white lights; cool-white light strips; cyan-blue screens and holograms.
//
// Same conventions as furniture.ts (art units: a tile is 16 x 16, x right, y toward the viewer, z up; a
// point at depth y and height z lands at screen y - z, which must stay above -16). Pieces the renderer
// animates keep their anchors: the console's screen glass (drawCodeScreen), the rack's LED column
// (RACK_LEDS), the holo cone (HOLO_SCAN) and the commander's station shape the Manager stands at.
import { hash, type OfficeMap } from './map';
import { mix, shade, softShadow } from './lowpoly';
import { Mesh, type FaceOpts } from './mesh';
import { bandShadow, bar, halo, onPlane, poly, rod, sofaFacesUp, span } from './furniture';

type Ctx = CanvasRenderingContext2D;

const BLACK = '#15171a';
const GLOSS = '#111317';
const GUN = '#3a3e44';
const GREY = '#6e737a';
const LIGHT = '#8d939b';
const RED = '#e0302a';
const AMBER = '#ffb02e';
const GREEN = '#3fd46a';
const WHITE = '#dfe8ff';
const CYAN = '#5ac8ff';
const LAMPS = [RED, WHITE, AMBER, GREEN, RED, WHITE];

/** A prism along x from x0 to x1 with the profile `prof` ([y, z] points, convex, in order). */
function prismX(m: Mesh, x0: number, x1: number, prof: Array<[number, number]>, col: string, o: FaceOpts = {}) {
  const a = prof.map(([py, pz]) => [x0, py, pz] as [number, number, number]);
  const b = prof.map(([py, pz]) => [x1, py, pz] as [number, number, number]);
  const polys = [a, [...b].reverse()];
  for (let i = 0; i < prof.length; i++) {
    const j = (i + 1) % prof.length;
    polys.push([a[i], a[j], b[j], b[i]]);
  }
  m.solid(polys, col, o);
}

/** A prism along y from y0 to y1 with the profile `prof` ([x, z] points, convex, in order). */
function prismY(m: Mesh, y0: number, y1: number, prof: Array<[number, number]>, col: string, o: FaceOpts = {}) {
  const a = prof.map(([px, pz]) => [px, y0, pz] as [number, number, number]);
  const b = prof.map(([px, pz]) => [px, y1, pz] as [number, number, number]);
  const polys = [a, [...b].reverse()];
  for (let i = 0; i < prof.length; i++) {
    const j = (i + 1) % prof.length;
    polys.push([a[i], a[j], b[j], b[i]]);
  }
  m.solid(polys, col, o);
}

/** A lit rectangle facing the viewer on the plane y (a lamp, a readout). */
function lamp(m: Mesh, x0: number, x1: number, y: number, z0: number, z1: number, col: string, layer = 3, alpha?: number) {
  m.face([[x0, y, z0], [x1, y, z0], [x1, y, z1], [x0, y, z1]], col, { emissive: true, layer, jitter: 0, alpha });
}

/** A point on a raked deck: u along x, v from the front edge (0) up to the back edge (1). */
type Slope = { yf: number; zf: number; yb: number; zb: number };
const onSlope = (s: Slope, xx: number, v: number, lift = 0.04): [number, number, number] => [xx, s.yf + (s.yb - s.yf) * v, s.zf + (s.zb - s.zf) * v + lift];

/** A grid of tiny buttons on a raked deck between x0 and x1. */
function buttons(m: Mesh, s: Slope, x0: number, x1: number, rows: number, seed: number) {
  const cols = Math.max(2, Math.floor((x1 - x0) / 1.25));
  const bw = (x1 - x0) / cols;
  for (let r = 0; r < rows; r++)
    for (let c = 0; c < cols; c++) {
      const k = hash(seed, r, c);
      if (k % 5 === 0) continue; // a dark key
      const v0 = 0.18 + r * (0.62 / rows);
      const v1 = v0 + 0.62 / rows - 0.08;
      const bx = x0 + c * bw + 0.18;
      m.face([onSlope(s, bx, v0), onSlope(s, bx + bw - 0.36, v0), onSlope(s, bx + bw - 0.36, v1), onSlope(s, bx, v1)], LAMPS[k % LAMPS.length], { emissive: true, layer: 3, jitter: 0 });
    }
}

/** Imperial furniture for tile character c; false when the piece has no Imperial version. */
export function drawImperialFurniture(ctx: Ctx, c: string, x: number, y: number, map?: OfficeMap): boolean {
  const rnd = hash('imp', x, y);
  const m = new Mesh(rnd % 997);
  switch (c) {
    case 'd': {
      // crew-pit station: a black cabinet with a raked control deck of button grids sloping down to the
      // operator, a lit strip along its front edge, and an upright black screen behind
      const deck: Slope = { yf: 14.6, zf: 4.6, yb: 9.6, zb: 6.9 };
      span(ctx, map, 'd', x, y, (x0, w, l, r) => {
        bandShadow(ctx, l, r, 14.4, 16.4, 0.38);
        const bx0 = l ? x0 : x0 + 0.35;
        const bx1 = r ? x0 + w : x0 + w - 0.35;
        const s = new Mesh(21);
        s.box(bx0 + 0.3, 9.2, 0, bx1 - bx0 - 0.6, 5.6, 0.7, '#0b0c0e');
        prismX(s, bx0, bx1, [[8.8, 0.6], [14.8, 0.6], [14.8, 4.4], [deck.yf, deck.zf], [deck.yb, deck.zb], [8.8, 7.2]], GUN, { jitter: 0.01 });
        // the deck face: black, a hair above the cabinet top
        s.face([onSlope(deck, bx0 + 0.4, 0.06), onSlope(deck, bx1 - 0.4, 0.06), onSlope(deck, bx1 - 0.4, 0.96), onSlope(deck, bx0 + 0.4, 0.96)], BLACK, { layer: 1, jitter: 0 });
        // the lit strip along the front edge
        s.box(bx0 + 0.5, 14.82, 3.5, bx1 - bx0 - 1, 0.08, 0.45, WHITE, { emissive: true, layer: 2, jitter: 0 });
        s.draw(ctx);
      });
      buttons(m, deck, 1.6, 7.4, 3, rnd);
      buttons(m, deck, 8.6, 14.4, 3, rnd + 1);
      // the screen: housing, then the glass the renderer draws live code on (plane y = 11.02)
      m.box(3.2, 9.4, 7.2, 9.6, 1.6, 7.6, BLACK, { chamfer: 0.3, bevel: 0.25, layer: 2 });
      m.box(7.2, 9.0, 6.4, 1.6, 1.0, 1.2, GUN, { layer: 1 });
      const blue = rnd % 3 === 0;
      m.face([[3.8, 11.02, 8.8], [12.2, 11.02, 8.8], [12.2, 11.02, 14.2], [3.8, 11.02, 14.2]], blue ? '#03121c' : '#031a0c', { emissive: true, layer: 3 });
      m.draw(ctx);
      const ink = blue ? CYAN : GREEN;
      onPlane(ctx, 11.04, () => {
        // a vector readout: a frame, a sweep line and a target box
        ctx.strokeStyle = ink;
        ctx.lineWidth = 0.35;
        ctx.globalAlpha = 0.75;
        ctx.strokeRect(4.4, -13.7, 7.2, 4.4);
        ctx.beginPath();
        ctx.moveTo(4.6, -10 - (rnd % 3) * 0.6);
        ctx.lineTo(7, -12 + (rnd % 2));
        ctx.lineTo(9, -11);
        ctx.lineTo(11.4, -13.2);
        ctx.stroke();
        ctx.globalAlpha = 1;
        bar(ctx, 4.6, -9.4, 2.6, 0.5, ink);
        poly(ctx, [[3.8, -14.2], [6, -14.2], [4.2, -8.8], [3.8, -8.8]], 'rgba(255,255,255,0.05)');
      });
      halo(ctx, [8, 11, 11.5], 5, blue ? '90,200,255' : '63,212,106', 0.14);
      return true;
    }
    case 'S': {
      // computer bank: a full-height black slab in a gunmetal frame, bands of small lamps in perfect rows,
      // and a column of status lights (the renderer blinks them: RACK_LEDS at x 11.9)
      softShadow(ctx, 8, 15.2, 8.6, 1.6, 0.42);
      m.box(0.8, 8.8, 0, 14.4, 6.5, 22, GUN, { chamfer: 0.35, bevel: 0.4 });
      m.box(1.7, 15.3, 1.4, 12.6, 0.06, 19.8, BLACK, { jitter: 0, layer: 1 });
      m.box(11.1, 15.36, 2.6, 1.6, 0.04, 18.8, '#07080a', { jitter: 0, layer: 2 });
      for (const [bz, rows] of [[4, 2], [10.6, 1], [15.4, 2]] as const)
        for (let r = 0; r < rows; r++)
          for (let i = 0; i < 6; i++) {
            const k = hash(rnd, bz, r, i);
            const lx = 2.3 + i * 1.42;
            const lz = bz + r * 1.3;
            lamp(m, lx, lx + 1.0, 15.4, lz, lz + 0.7, k % 4 === 0 ? '#2a2c30' : LAMPS[k % LAMPS.length]);
          }
      // a grey label plate and the vent on top
      m.box(2.3, 15.34, 7.2, 7.8, 0.05, 1.6, GREY, { jitter: 0, layer: 2 });
      m.box(2.6, 10.2, 22, 10.8, 3.4, 0.3, '#24272c', { jitter: 0 });
      m.draw(ctx);
      halo(ctx, [7, 15.4, 10], 6, '224,48,42', 0.05);
      return true;
    }
    case 'B': {
      // data vault tower: a black rack of tape slots, each with a dim red status light, a cool-white
      // light along the top, the odd cartridge half pulled out
      softShadow(ctx, 8, 15.2, 8.6, 1.6, 0.42);
      m.box(1, 8.8, 0, 14, 6.4, 21.4, '#2a2d31', { chamfer: 0.35, bevel: 0.4 });
      for (let row = 0; row < 6; row++)
        for (let col = 0; col < 4; col++) {
          const sx = 2.0 + col * 3.05;
          const sz = 1.6 + row * 3.1;
          m.box(sx, 15.15, sz, 2.6, 0.08, 2.4, '#0c0d10', { jitter: 0, layer: 1 });
          const k = hash(rnd, row, col);
          lamp(m, sx + 1.0, sx + 1.6, 15.26, sz + 1.6, sz + 2.1, k % 9 === 0 ? AMBER : '#b0201c', 2);
          if (k % 13 === 0) m.box(sx + 0.35, 15.2, sz + 0.25, 1.9, 2.4, 1.2, '#5a5f66', { bevel: 0.2, layer: 3 });
        }
      m.box(1.6, 15.22, 20.3, 12.8, 0.08, 0.55, WHITE, { emissive: true, layer: 2, jitter: 0 });
      m.draw(ctx);
      halo(ctx, [8, 15.3, 10], 7, '176,32,28', 0.07);
      return true;
    }
    case 'T': {
      // conference / mess table: a glossy black top with rounded ends on a dark pedestal, a dim lit
      // strip down the middle
      span(ctx, map, 'T', x, y, (x0, w, l, r) => {
        bandShadow(ctx, l, r, 13.6, 16, 0.34);
        const bx0 = l ? x0 : x0 + 1.4;
        const bx1 = r ? x0 + w : x0 + w - 1.4;
        const s = new Mesh(17);
        s.box(bx0 + 0.6, 9.2, 0, bx1 - bx0 - 1.2, 3.6, 4.2, GUN, { chamfer: 0.5 });
        s.box(bx0 + 0.2, 8.8, 0, bx1 - bx0 - 0.4, 4.4, 0.5, '#202328', { chamfer: 0.4 });
        const tx0 = l ? x0 : x0 + 0.3;
        const tx1 = r ? x0 + w : x0 + w - 0.3;
        s.box(tx0, 6.9, 4.2, tx1 - tx0, 7.4, 0.9, GLOSS, { chamfer: 1.8, bevel: 0.35, bevelH: 0.3 });
        // the reflection on the glossy top and the lit centre strip
        s.face([[tx0 + 1.5, 7.6, 5.12], [tx0 + 4, 7.6, 5.12], [tx0 + 2.6, 13.6, 5.12], [tx0 + 0.1, 13.6, 5.12]], '#2c323b', { layer: 1, jitter: 0, alpha: 0.6 });
        s.box(l ? x0 : x0 + 2.2, 10.4, 5.1, (r ? x0 + w : x0 + w - 2.2) - (l ? x0 : x0 + 2.2), 0.4, 0.05, CYAN, { emissive: true, alpha: 0.55, layer: 2, jitter: 0 });
        s.draw(ctx);
      });
      if (rnd % 4 === 0) {
        // a datapad left on the table
        const p = new Mesh(rnd);
        p.translate(5.6, 9.2, 5.15).rotateZ(-0.18);
        p.box(-1.6, -1.1, 0, 3.2, 2.2, 0.25, GUN, { bevel: 0.1 });
        p.face([[-1.2, -0.8, 0.27], [1.2, -0.8, 0.27], [1.2, 0.8, 0.27], [-1.2, 0.8, 0.27]], '#7fd4ff', { emissive: true });
        p.draw(ctx);
      }
      return true;
    }
    case 'H': {
      // holotable: a round gunmetal dais with a glowing emitter ring and a blue hologram above it, a
      // Star Destroyer or a planet (the renderer sweeps a scan ring down the cone: HOLO_SCAN)
      softShadow(ctx, 8, 15, 6.6, 1.5, 0.45);
      m.cylinder(8, 11.4, 0, 5.4, 5.0, 2.4, 10, GUN, { rot: 0 });
      m.cylinder(8, 11.4, 2.4, 5.0, 4.6, 0.6, 10, '#2a2d33', { rot: 0 });
      m.cylinder(8, 11.4, 3.0, 4.3, 4.3, 0.08, 10, '#7fd4ff', { rot: 0, emissive: true });
      m.cylinder(8, 11.4, 3.06, 3.5, 3.5, 0.08, 10, '#0b1a24', { rot: 0 });
      for (const a of [0.6, 2.2, 3.8, 5.4]) m.box(8 + Math.cos(a) * 4.8 - 0.4, 11.4 + Math.sin(a) * 4.4 - 0.3, 0.8, 0.8, 0.6, 0.8, RED, { emissive: true, layer: 2, jitter: 0 });
      m.draw(ctx);
      halo(ctx, [8, 11.4, 3.2], 4.6, '127,212,255', 0.35);
      const h = new Mesh(rnd + 9);
      const holo = { emissive: true, alpha: 0.55, layer: 3 } as const;
      if (rnd % 2) {
        // a Star Destroyer: the dagger hull with its ridge and the tower at the stern
        const tip: [number, number, number] = [12, 11.4, 9.6];
        const sl: [number, number, number] = [4.4, 8.6, 9.2];
        const sr: [number, number, number] = [4.4, 14.2, 9.2];
        const ridge: [number, number, number] = [5.4, 11.4, 11];
        const keel: [number, number, number] = [5.4, 11.4, 8.4];
        h.face([sl, tip, ridge], '#9fe6ff', holo);
        h.face([ridge, tip, sr], '#7fd6ff', holo);
        h.face([sl, ridge, sr], '#5fc6f0', holo);
        h.face([sl, keel, tip], '#5fb6e0', { ...holo, alpha: 0.35 });
        h.box(4.8, 10.6, 10.8, 1.6, 1.6, 1.8, '#bff2ff', holo);
      } else {
        h.ball(8, 11.4, 10.6, 2.6, 2.6, 2.6, '#6fd0ff', { alpha: 0.5, emissive: true });
        h.cylinder(8, 11.4, 10.5, 3.4, 3.4, 0.15, 12, '#bff2ff', { emissive: true, alpha: 0.6 });
      }
      h.draw(ctx);
      const cone = new Mesh(rnd + 12);
      cone.cylinder(8, 11.4, 3.1, 3.4, 4.8, 12, 10, '#6fe6ff', { rot: 0, emissive: true, alpha: 0.08 });
      cone.draw(ctx);
      return true;
    }
    case 'R': {
      const vu = map?.at(x, y - 1) === 'R';
      const vd = map?.at(x, y + 1) === 'R';
      if (vu || vd) {
        // Running north-south, across the head of the walkway: the deck slopes down to the east, where
        // the Manager stands with the viewports at his back, screens along its west edge facing him.
        // One tile at a time, each segment meeting the next (a run's ends are capped).
        const ya = vu ? 0 : 1.2;
        const yb = vd ? 16 : 14.8;
        if (!vd) softShadow(ctx, 9, 15.2, 5.6, 1.4, 0.38);
        const sl = (v: number, yy: number, lift = 0.04): [number, number, number] => [11.4 - 6.2 * v, yy, 6.0 + 2.4 * v + lift];
        m.box(5, ya + 0.3, 0, 6.4, yb - ya - 0.6, 0.8, '#0b0c0e');
        prismY(m, ya, yb, [[4.6, 0.7], [11.6, 0.7], [11.6, 5.8], [11.4, 6.0], [5.2, 8.4], [4.6, 8.6]], GREY, { jitter: 0.01 });
        m.face([sl(0.06, ya + 0.5), sl(0.94, ya + 0.5), sl(0.94, yb - 0.5), sl(0.06, yb - 0.5)], BLACK, { layer: 1, jitter: 0 });
        // keys in red and white pairs
        for (let i = 0; i < 4; i++) {
          const yy = ya + 1.2 + i * ((yb - ya - 2.4) / 4);
          m.face([sl(0.3, yy), sl(0.55, yy), sl(0.55, yy + 1.4), sl(0.3, yy + 1.4)], i % 2 ? WHITE : RED, { emissive: true, layer: 2, jitter: 0 });
        }
        // the lit strip and the kick panel along the east face (the Manager's side)
        m.box(11.62, ya + 0.6, 4.6, 0.08, yb - ya - 1.2, 0.5, WHITE, { emissive: true, layer: 2, jitter: 0 });
        m.box(11.6, ya + 0.8, 1.4, 0.1, yb - ya - 1.6, 2.4, shade(GREY, -0.25), { layer: 2, jitter: 0 });
        if (vu && vd) {
          // an upright screen on the west edge, its green readout facing east
          m.box(4.3, 2.6, 8.4, 1.2, 10.8, 5.6, BLACK, { chamfer: 0.3, layer: 3 });
          m.face([[5.52, 3.2, 9], [5.52, 12.8, 9], [5.52, 12.8, 13.4], [5.52, 3.2, 13.4]], '#032412', { emissive: true, layer: 4, jitter: 0 });
          for (let i = 0; i < 3; i++) {
            const zz = 12.4 - i * 1.3;
            m.face([[5.56, 4, zz], [5.56, 4 + 3 + ((rnd >> i) % 4), zz], [5.56, 4 + 3 + ((rnd >> i) % 4), zz + 0.5], [5.56, 4, zz + 0.5]], GREEN, { emissive: true, layer: 5, jitter: 0 });
          }
        }
        m.draw(ctx);
        halo(ctx, [11.6, 8, 5], 5, '223,232,255', 0.1);
        return true;
      }
      // the commander's station at the head of the walkway: a waist-high grey console with a raked deck
      // of red and white keys, a lit front strip and small upright screens (the right end stays low:
      // the Manager stands there)
      const deck: Slope = { yf: 14.8, zf: 6.0, yb: 8.4, zb: 8.4 };
      span(ctx, map, 'R', x, y, (x0, w, l, r) => {
        bandShadow(ctx, l, r, 14.6, 16.4, 0.38);
        const bx0 = l ? x0 : x0 + 0.6;
        const bx1 = r ? x0 + w : x0 + w - 0.6;
        const s = new Mesh(31);
        s.box(bx0 + 0.3, 8.2, 0, bx1 - bx0 - 0.6, 6.4, 0.8, '#0b0c0e');
        prismX(s, bx0, bx1, [[7.8, 0.7], [15, 0.7], [15, 5.8], [deck.yf, deck.zf], [deck.yb, deck.zb], [7.8, 8.6]], GREY, { jitter: 0.01 });
        s.face([onSlope(deck, bx0 + 0.5, 0.08), onSlope(deck, bx1 - 0.5, 0.08), onSlope(deck, bx1 - 0.5, 0.94), onSlope(deck, bx0 + 0.5, 0.94)], BLACK, { layer: 1, jitter: 0 });
        s.box(bx0 + 0.6, 15.02, 4.6, bx1 - bx0 - 1.2, 0.08, 0.5, WHITE, { emissive: true, layer: 2, jitter: 0 });
        // a recessed kick panel along the front
        s.box(bx0 + 0.8, 15.0, 1.4, bx1 - bx0 - 1.6, 0.1, 2.4, shade(GREY, -0.25), { layer: 2, jitter: 0 });
        s.draw(ctx);
      });
      const rightEnd = map ? map.at(x + 1, y) !== 'R' : false;
      const leftEnd = map ? map.at(x - 1, y) !== 'R' : false;
      for (let i = 0; i < 5; i++) {
        const xx = 2 + i * 2.6;
        const col = i % 2 ? WHITE : RED;
        m.face([onSlope(deck, xx, 0.3), onSlope(deck, xx + 1.4, 0.3), onSlope(deck, xx + 1.4, 0.55), onSlope(deck, xx, 0.55)], col, { emissive: true, layer: 3, jitter: 0 });
      }
      if (!rightEnd) {
        // an upright screen with a green readout
        m.box(4, 7.6, 8.2, 8, 1.2, 5.6, BLACK, { chamfer: 0.3, layer: 2 });
        m.face([[4.5, 8.82, 8.8], [11.5, 8.82, 8.8], [11.5, 8.82, 13.2], [4.5, 8.82, 13.2]], '#032412', { emissive: true, layer: 3 });
      }
      if (leftEnd) {
        // a railing stub where the walkway meets the station
        m.box(0.2, 12.8, 0, 1.2, 1.2, 9.6, GUN, { chamfer: 0.3 });
        m.box(0.3, 12.9, 9.6, 1, 1, 0.4, RED, { emissive: true, layer: 1 });
      }
      m.draw(ctx);
      if (!rightEnd)
        onPlane(ctx, 8.84, () => {
          bar(ctx, 5.2, -12.6, 3.4, 0.6, GREEN);
          bar(ctx, 5.2, -11.2, 5, 0.5, 'rgba(63,212,106,0.6)');
          bar(ctx, 5.2, -9.9, 2.4, 0.5, 'rgba(63,212,106,0.6)');
        });
      halo(ctx, [8, 15, 5], 6, '223,232,255', 0.12);
      return true;
    }
    case 'b': {
      // barracks bunk, two tiles wide: a grey wall unit of two stacked cubbies, grey mattresses, a
      // blanket roll at the foot, a reading-light strip in each cubby and a status light at the end
      const left = map?.at(x + 1, y) === 'b';
      const mattress = '#5a5f66';
      span(ctx, map, 'b', x, y, (x0, w, l, r) => {
        bandShadow(ctx, l, r, 14.4, 16.4, 0.38);
        const bx0 = l ? x0 : x0 + 0.3;
        const bx1 = r ? x0 + w : x0 + w - 0.3;
        const s = new Mesh(41);
        s.box(bx0, 5.4, 0, bx1 - bx0, 1.2, 16.8, GUN); // back panel
        s.box(bx0, 6.6, 0, bx1 - bx0, 8.6, 1.2, BLACK); // plinth
        s.box(bx0 + 0.4, 6.8, 1.2, bx1 - bx0 - 0.8, 8.2, 2.0, mattress, { bevel: 0.6, bevelH: 0.5 });
        s.box(bx0, 6.6, 7.6, bx1 - bx0, 8.8, 0.8, GREY, { bevel: 0.2 }); // the upper berth's base
        s.box(bx0 + 0.4, 6.8, 8.4, bx1 - bx0 - 0.8, 8.2, 2.0, mattress, { bevel: 0.6, bevelH: 0.5, layer: 1 });
        s.box(bx0, 6.6, 15.4, bx1 - bx0, 8.8, 1.0, GREY, { bevel: 0.25, layer: 2 }); // roof
        // reading-light strips under the upper berth and the roof
        s.box(bx0 + 1, 7.2, 7.45, bx1 - bx0 - 2, 2, 0.12, WHITE, { emissive: true, layer: 2, jitter: 0 });
        s.box(bx0 + 1, 7.2, 15.25, bx1 - bx0 - 2, 2, 0.12, WHITE, { emissive: true, layer: 3, jitter: 0 });
        s.draw(ctx);
      });
      if (left) {
        // the head end: pillows, and the unit's end wall
        m.ball(3.8, 10.6, 3.9, 2.2, 3, 0.8, '#c8ccd3', { detail: 1, rough: 0.04 });
        m.ball(3.8, 10.6, 11.1, 2.2, 3, 0.8, '#c8ccd3', { detail: 1, rough: 0.04, layer: 2 });
        m.box(0, 5.4, 0, 1.1, 10, 16.8, GREY, { chamfer: 0.25, layer: 3 });
      } else {
        // the foot end: rolled blankets, the end wall with its status light
        rod(m, [11.6, 7.4, 4.3], [11.6, 14.8, 4.3], 1.2, '#3e434a', {}, 7);
        rod(m, [11.6, 7.4, 11.5], [11.6, 14.8, 11.5], 1.2, '#3e434a', { layer: 2 }, 7);
        m.box(14.9, 5.4, 0, 1.1, 10, 16.8, GREY, { chamfer: 0.25, layer: 3 });
        m.box(15.0, 15.42, 12.4, 0.8, 0.06, 0.7, hash('bunk', x, y) % 3 ? RED : AMBER, { emissive: true, layer: 4, jitter: 0 });
      }
      m.draw(ctx);
      return true;
    }
    case 'M': {
      // Imperial cargo: a ribbed grey crate with a hazard band and a stencil, two banded cylinders
      softShadow(ctx, 8.5, 14.8, 8.6, 1.8, 0.42);
      const k = hash(rnd, 'cargo');
      const crate = k % 2 ? '#9aa0a6' : '#878d94';
      m.box(0.6, 6.4, 0, 8.4, 8.6, 8.6, crate, { chamfer: 0.5, bevel: 0.5 });
      for (const rz of [1.6, 6.2]) m.box(0.5, 14.9, rz, 8.6, 0.3, 0.9, shade(crate, -0.3), { layer: 1 });
      m.box(1.4, 14.95, 3.2, 6.8, 0.15, 1.6, '#d9a53a', { layer: 1, jitter: 0 });
      for (const cx of [11, 14]) {
        const h = cx === 11 ? 10 : 7.2;
        const col = k % 3 ? '#7f858c' : '#a7adb3';
        m.cylinder(cx, 10.4 + (cx === 14 ? 2.2 : 0), 0, 2.3, 2.3, h, 9, col, { topColor: shade(col, 0.12), layer: 2 });
        for (const bz of [1.2, h - 2]) m.cylinder(cx, 10.4 + (cx === 14 ? 2.2 : 0), bz, 2.42, 2.42, 0.8, 9, shade(col, -0.35), { layer: 3 });
      }
      m.box(11.6, 12.6, 6.4, 0.6, 0.1, 0.6, GREEN, { emissive: true, layer: 4, jitter: 0 });
      m.draw(ctx);
      onPlane(ctx, 15.02, () => {
        // the stencil: a little Imperial wheel mark and a code
        ctx.strokeStyle = 'rgba(30,32,36,0.8)';
        ctx.lineWidth = 0.35;
        ctx.beginPath();
        ctx.arc(3.4, -6.4, 0.9, 0, Math.PI * 2);
        ctx.stroke();
        bar(ctx, 5, -6.8, 3, 0.5, 'rgba(30,32,36,0.8)');
      });
      return true;
    }
    case 'W': {
      // tactical display: a wide black screen in a gunmetal frame on a wall stand, vector graphics in
      // orange and green (a planet, the target grid, the fleet's wedge)
      const l = map?.at(x - 1, y) === 'W';
      const r = map?.at(x + 1, y) === 'W';
      const BOARD = 12.16;
      if (!l) m.box(0.8, 9.6, 0, 3, 4.4, 5, GUN, { chamfer: 0.4 });
      if (!r) m.box(12.2, 9.6, 0, 3, 4.4, 5, GUN, { chamfer: 0.4 });
      m.draw(ctx);
      span(ctx, map, 'W', x, y, (x0, w, jl, jr) => {
        const s = new Mesh(9);
        s.box(x0, 11, 4.6, w, 1.1, 15, GUN, { bevel: 0.35, bevelH: 0.35 });
        const sx0 = jl ? x0 : x0 + 0.8;
        const sx1 = jr ? x0 + w : x0 + w - 0.8;
        s.box(sx0, 12.1, 5.4, sx1 - sx0, 0.06, 13.4, '#04080c', { emissive: true, jitter: 0, layer: 1 });
        s.box(x0 + 0.4, 12.1, 4.7, w - 0.8, 0.2, 0.4, WHITE, { emissive: true, layer: 2, jitter: 0 });
        s.draw(ctx);
      });
      onPlane(ctx, BOARD + 0.02, () => {
        ctx.save();
        ctx.beginPath();
        ctx.rect(l ? 0 : 0.8, -18.8, (r ? 16 : 15.2) - (l ? 0 : 0.8), 13.4);
        ctx.clip();
        ctx.lineWidth = 0.3;
        // the grid
        ctx.strokeStyle = 'rgba(63,212,106,0.35)';
        ctx.beginPath();
        for (let gx = 2; gx < 16; gx += 3) (ctx.moveTo(gx, -18.6), ctx.lineTo(gx, -5.6));
        for (let gz = -17; gz < -5; gz += 3) (ctx.moveTo(0, gz), ctx.lineTo(16, gz));
        ctx.stroke();
        const kind = rnd % 3;
        ctx.strokeStyle = '#ff8a2a';
        ctx.lineWidth = 0.45;
        ctx.beginPath();
        if (kind === 0) {
          ctx.arc(8, -12, 4.2, 0, Math.PI * 2); // a planet and its orbit
          ctx.moveTo(14.4, -12);
          ctx.ellipse(8, -12, 6.4, 2, 0, 0, Math.PI * 2);
        } else if (kind === 1) {
          ctx.moveTo(3, -9); // the fleet's wedge
          ctx.lineTo(13, -12);
          ctx.lineTo(3, -15);
          ctx.closePath();
          ctx.moveTo(4.2, -12);
          ctx.lineTo(13, -12);
        } else {
          ctx.rect(5, -15, 6, 6); // a target lock
          ctx.moveTo(8, -17);
          ctx.lineTo(8, -7);
          ctx.moveTo(3, -12);
          ctx.lineTo(13, -12);
        }
        ctx.stroke();
        bar(ctx, 1.6, -7.4, 4, 0.6, '#ff8a2a');
        ctx.restore();
      });
      return true;
    }
    case 'K': {
      // drinks dispenser: a slim tall grey unit, an inset nozzle bay with a cup, an amber ready light and
      // a white strip
      softShadow(ctx, 8.4, 15.2, 6.4, 1.4, 0.42);
      m.box(3.4, 9, 0, 9.2, 6.2, 19.6, GREY, { chamfer: 0.6, bevel: 0.5 });
      m.box(4.6, 15.15, 2.4, 6.8, 0.1, 7.6, '#0e1013', { jitter: 0, layer: 1 }); // the bay
      m.box(7.2, 14.2, 8.6, 1.6, 1.2, 1.0, LIGHT, { layer: 2 }); // nozzle
      m.box(5, 13.8, 2.2, 6, 1.6, 0.5, GUN, { layer: 2 }); // drip grate
      lamp(m, 5, 6.2, 15.3, 12.4, 13.2, AMBER);
      lamp(m, 4.4, 11.6, 15.3, 17.2, 17.6, WHITE);
      m.draw(ctx);
      const cup = new Mesh(rnd + 5);
      if (rnd % 3) cup.cylinder(8, 14.4, 2.7, 1.0, 1.1, 2.6, 8, '#c8ccd3', { topColor: '#2a1a10' });
      cup.draw(ctx);
      halo(ctx, [8, 15, 6], 4, '255,176,46', 0.22);
      return true;
    }
    case 'F': {
      // ration storage: a squat grey cabinet with panelled doors and a red/green status pair
      softShadow(ctx, 8.4, 15.2, 7.4, 1.4, 0.4);
      m.box(1.6, 9, 0, 12.8, 6.3, 13.6, GREY, { chamfer: 0.5, bevel: 0.5 });
      for (const dx of [2.4, 8.3]) {
        m.box(dx, 15.25, 1.4, 5.3, 0.1, 10.4, shade(GREY, -0.12), { layer: 1, jitter: 0 });
        for (const rz of [3.4, 6.4, 9.4]) m.box(dx + 0.5, 15.32, rz, 4.3, 0.06, 0.4, shade(GREY, -0.3), { layer: 2, jitter: 0 });
      }
      lamp(m, 12.2, 12.8, 15.4, 12.3, 12.9, RED);
      lamp(m, 13.0, 13.6, 15.4, 12.3, 12.9, GREEN);
      m.draw(ctx);
      return true;
    }
    case 'Q': {
      // the mess counter: grey, a black top, a white light strip under its lip, a dispenser of cups
      span(ctx, map, 'Q', x, y, (x0, w, l, r) => {
        bandShadow(ctx, l, r, 14.4, 16.4, 0.36);
        const s = new Mesh(13);
        const bx0 = l ? x0 : x0 + 0.3;
        const bx1 = r ? x0 + w : x0 + w - 0.3;
        s.box(bx0 + 0.3, 8.6, 0, bx1 - bx0 - 0.6, 6, 0.8, '#0b0c0e');
        s.box(bx0, 8, 0.8, bx1 - bx0, 6.6, 7.4, GREY, { chamfer: l || r ? 0 : 0.4 });
        s.box(x0, 7.6, 8.2, w, 7.6, 0.8, GLOSS, { bevel: 0.3, bevelH: 0.25 });
        s.box(bx0 + 0.5, 15.0, 7.6, bx1 - bx0 - 1, 0.1, 0.35, WHITE, { emissive: true, layer: 2, jitter: 0 });
        s.draw(ctx);
      });
      // a ration tray and a stack of cups
      m.box(2, 9.6, 9, 6, 4, 0.5, LIGHT, { bevel: 0.2 });
      for (const [tx, ty, col] of [[3.4, 10.8, '#a8763a'], [5.6, 11.6, '#6a8a4a']] as const) m.box(tx, ty, 9.5, 1.6, 1.4, 0.4, col, { layer: 1 });
      for (let i = 0; i < 3; i++) m.cylinder(11.6, 11.2, 9 + i * 1.1, 1.1, 1.2, 1.0, 8, '#c8ccd3', { layer: 1 + i });
      m.draw(ctx);
      return true;
    }
    case 's': {
      // a waiting bench: low, squared, dark grey padding on a black frame, a thin light strip beneath
      const l = map?.at(x - 1, y) === 's';
      const r = map?.at(x + 1, y) === 's';
      const up = sofaFacesUp(map, x, y);
      const orient = (mm: Mesh) => {
        if (up) mm.translate(0, 20.4, 0).scale(1, -1, 1);
      };
      span(ctx, map, 's', x, y, (x0, w, jl, jr) => {
        bandShadow(ctx, jl, jr, 14.4, 16.4, 0.34);
        const s = new Mesh(3);
        orient(s);
        s.box(x0, 6.2, 0, w, 8.8, 1.2, BLACK);
        s.box(x0, 14.6, 0.3, w, 0.1, 0.4, WHITE, { emissive: true, layer: 1, jitter: 0 });
        s.box(x0, 6.4, 1.2, w, 8.4, 2.8, '#33363c', { bevel: 0.4, bevelH: 0.35 });
        s.box(x0, 4.6, 1.2, w, 2.2, 8.6, '#2a2d32', { bevel: 0.4 });
        s.draw(ctx);
      });
      const cu = new Mesh(rnd);
      orient(cu);
      // one squared seat pad per tile, seams between them
      cu.box(l ? 0.15 : 0.9, 6.8, 4, (r ? 15.85 : 15.1) - (l ? 0.15 : 0.9), 7.6, 0.9, '#3d4047', { bevel: 0.35, bevelH: 0.3 });
      if (!l) cu.box(0, 4.4, 0, 1, 11, 6.4, GUN, { chamfer: 0.3, layer: 1 });
      if (!r) cu.box(15, 4.4, 0, 1, 11, 6.4, GUN, { chamfer: 0.3, layer: 1 });
      cu.draw(ctx);
      return true;
    }
    case 'G': {
      // data terminal: a grey pedestal with a sloped green screen, a few keys and the round scomp-link
      // socket a droid plugs into (press E: Claude settings)
      softShadow(ctx, 8.6, 14, 7.2, 2.2, 0.42);
      m.box(5, 9.6, 0, 6, 4.4, 1, '#202328', { chamfer: 0.5 });
      m.box(5.8, 10.2, 1, 4.4, 3.2, 7, GREY, { chamfer: 0.4 });
      prismX(m, 3.6, 12.4, [[8.8, 7.6], [14.2, 7.6], [14.2, 9.2], [8.8, 14.6]], GREY, { layer: 1 });
      const scr: Slope = { yf: 14.2, zf: 9.2, yb: 8.8, zb: 14.6 };
      m.face([onSlope(scr, 4.4, 0.35), onSlope(scr, 11.6, 0.35), onSlope(scr, 11.6, 0.92), onSlope(scr, 4.4, 0.92)], '#063a1a', { emissive: true, layer: 2, jitter: 0 });
      for (let i = 0; i < 4; i++) m.face([onSlope(scr, 4.6 + i * 1.8, 0.1), onSlope(scr, 5.8 + i * 1.8, 0.1), onSlope(scr, 5.8 + i * 1.8, 0.24), onSlope(scr, 4.6 + i * 1.8, 0.24)], LAMPS[(rnd + i) % LAMPS.length], { emissive: true, layer: 2, jitter: 0 });
      // the screen's settings rows
      for (let i = 0; i < 3; i++) {
        const v = 0.48 + i * 0.14;
        m.face([onSlope(scr, 5, v, 0.08), onSlope(scr, 9 + ((rnd >> i) % 3), v, 0.08), onSlope(scr, 9 + ((rnd >> i) % 3), v + 0.06, 0.08), onSlope(scr, 5, v + 0.06, 0.08)], GREEN, { emissive: true, layer: 3, jitter: 0 });
      }
      // the scomp-link socket on the pedestal
      rod(m, [8, 13.4, 4.8], [8, 13.7, 4.8], 1.1, '#0c0d10', { layer: 2 }, 8);
      rod(m, [8, 13.68, 4.8], [8, 13.74, 4.8], 0.45, CYAN, { layer: 3, emissive: true }, 6);
      m.draw(ctx);
      halo(ctx, [8, 12, 12], 7, '63,212,106', 0.2);
      return true;
    }
    case 'A': {
      // sensor dish: a gunmetal pedestal, a tilted grey dish, a red beacon on the feed
      softShadow(ctx, 8, 15, 5.4, 1.2, 0.42);
      m.box(4, 10.6, 0, 8, 4.6, 1.8, GUN, { chamfer: 0.6, bevel: 0.5 });
      m.cylinder(8, 12.9, 1.8, 1.1, 0.9, 8.8, 6, GREY);
      m.draw(ctx);
      const d = new Mesh(rnd + 13);
      d.translate(8, 12.6, 14.4).rotateY(-0.6).rotateX(0.2);
      const n = 10;
      const R = 5.6;
      const rim = Array.from({ length: n }, (_, i) => [Math.cos((i / n) * Math.PI * 2) * R, Math.sin((i / n) * Math.PI * 2) * R, 1.4] as [number, number, number]);
      const mid = rim.map(([px, py]) => [px * 0.55, py * 0.55, 0.45] as [number, number, number]);
      for (let i = 0; i < n; i++) {
        const j = (i + 1) % n;
        d.face([mid[i], mid[j], rim[j], rim[i]], LIGHT);
        d.face([[0, 0, 0], mid[j], mid[i]], GREY);
      }
      rod(d, [-4.2, 2.8, 1.2], [0, 0, 5], 0.22, GUN, {}, 4);
      rod(d, [4.2, 2.8, 1.2], [0, 0, 5], 0.22, GUN, {}, 4);
      d.ball(0, 0, 6.2, 0.7, 0.7, 0.7, RED, { emissive: true, layer: 1 });
      d.draw(ctx);
      halo(ctx, [4.3, 11.3, 20], 2.6, '224,48,42', 0.45);
      return true;
    }
  }
  void mix;
  return false;
}
