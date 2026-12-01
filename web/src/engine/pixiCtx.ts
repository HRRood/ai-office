// A CanvasRenderingContext2D look-alike that draws with PixiJS (WebGL).
//
// The office renderer is immediate-mode: every frame it issues Canvas 2D calls (drawImage, paths, fills,
// text) in back-to-front order. Canvas 2D turned out to be the bottleneck: drawing the big pre-baked floor
// and furniture images through the skewed isometric camera cost 6-10 ms of GPU time per frame, where WebGL
// draws the same in about 0.5 ms. This adapter takes the same calls and builds a Pixi display list from
// them each frame (pooled Sprites, Graphics and Texts, in call order), which Pixi then renders in one go.
// So the drawing code stays as it is; only where it draws changes.
//
// Supported: transforms (setTransform / transform / translate / scale), save / restore, globalAlpha,
// globalCompositeOperation ('lighter' = additive, anything else = normal), fillStyle / strokeStyle as CSS
// colours, lineWidth / lineCap / lineJoin, paths (moveTo, lineTo, quadraticCurveTo, arc, arcTo, ellipse,
// rect, roundRect, closePath), fill, stroke, fillRect, clip (as a mask), drawImage (3, 5 and 9 arguments),
// fillText / strokeText and measureText. Gradients fill with their average colour, and shadows, line dashes
// and smoothing settings are accepted and ignored: the renderer only uses those on its Canvas 2D overlay.
import { AlphaFilter, CanvasSource, Container, Graphics, Matrix, Rectangle, Sprite, Text, Texture } from 'pixi.js';

type M6 = [number, number, number, number, number, number];

interface State {
  m: M6;
  alpha: number;
  comp: string;
  fill: string | FakeGradient;
  stroke: string | FakeGradient;
  lineWidth: number;
  lineCap: CanvasLineCap;
  lineJoin: CanvasLineJoin;
  font: string;
  textAlign: CanvasTextAlign;
  textBaseline: CanvasTextBaseline;
  group: Container;
}

/** A gradient stand-in: the colour stops are kept and the fill uses their average. */
class FakeGradient {
  stops: Array<[number, string]> = [];
  addColorStop(offset: number, color: string) {
    this.stops.push([offset, color]);
  }
}

const IDENTITY: M6 = [1, 0, 0, 1, 0, 0];
const mul = (p: M6, q: M6): M6 => [
  p[0] * q[0] + p[2] * q[1],
  p[1] * q[0] + p[3] * q[1],
  p[0] * q[2] + p[2] * q[3],
  p[1] * q[2] + p[3] * q[3],
  p[0] * q[4] + p[2] * q[5] + p[4],
  p[1] * q[4] + p[3] * q[5] + p[5],
];

// ---------- CSS colours -> Pixi colour + alpha (cached) ----------

const colorCache = new Map<string, [number, number]>();
const probe = typeof document !== 'undefined' ? document.createElement('canvas').getContext('2d') : null;
function parseColor(css: string): [number, number] {
  let c = colorCache.get(css);
  if (c) return c;
  let s = css.trim();
  let m = s.match(/^#([0-9a-f]{3,8})$/i);
  if (!m && probe) {
    // named colours and anything else: let the browser normalise it
    probe.fillStyle = '#000';
    probe.fillStyle = s;
    s = String(probe.fillStyle);
    m = s.match(/^#([0-9a-f]{3,8})$/i);
  }
  if (m) {
    let h = m[1];
    if (h.length === 3 || h.length === 4) h = [...h].map((x) => x + x).join('');
    const n = parseInt(h.slice(0, 6), 16);
    c = [n, h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1];
  } else {
    const r = s.match(/rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)(?:[\s,/]+([\d.]+%?))?\s*\)/i);
    if (r) {
      const a = r[4] === undefined ? 1 : r[4].endsWith('%') ? parseFloat(r[4]) / 100 : parseFloat(r[4]);
      c = [((+r[1] & 255) << 16) | ((+r[2] & 255) << 8) | (+r[3] & 255), a];
    } else c = [0, 1];
  }
  if (colorCache.size > 4000) colorCache.clear();
  colorCache.set(css, c);
  return c;
}

function styleColor(style: string | FakeGradient): [number, number] {
  if (typeof style === 'string') return parseColor(style);
  if (!style.stops.length) return [0, 0];
  // average of the stops: good enough for the rare gradient left in the world pass
  let r = 0, g = 0, b = 0, a = 0;
  for (const [, col] of style.stops) {
    const [n, al] = parseColor(col);
    r += (n >> 16) & 255;
    g += (n >> 8) & 255;
    b += n & 255;
    a += al;
  }
  const k = style.stops.length;
  return [((Math.round(r / k) & 255) << 16) | ((Math.round(g / k) & 255) << 8) | (Math.round(b / k) & 255), a / k];
}

// ---------- textures for canvases (cached per source canvas) ----------

const textures = new WeakMap<object, Texture>();
function textureFor(img: CanvasImageSource): Texture {
  let t = textures.get(img);
  if (!t) {
    const w = (img as HTMLCanvasElement).width;
    const h = (img as HTMLCanvasElement).height;
    // big baked layers are shown smaller than baked at most zooms: mipmaps keep them crisp and cheap
    const big = w * h > 512 * 512;
    t = new Texture({ source: new CanvasSource({ resource: img as HTMLCanvasElement, autoGenerateMipmaps: big, scaleMode: 'linear' }) });
    textures.set(img, t);
  }
  return t;
}

const subTextures = new Map<string, Texture>();
const sourceIds = new WeakMap<object, number>();
let nextSourceId = 1;
function subTexture(img: CanvasImageSource, sx: number, sy: number, sw: number, sh: number): Texture {
  const base = textureFor(img);
  if (sx === 0 && sy === 0 && sw === base.width && sh === base.height) return base;
  let id = sourceIds.get(img);
  if (!id) sourceIds.set(img, (id = nextSourceId++));
  const key = `${id}|${sx}|${sy}|${sw}|${sh}`;
  let t = subTextures.get(key);
  if (!t) {
    const fx = Math.max(0, sx);
    const fy = Math.max(0, sy);
    t = new Texture({
      source: base.source,
      frame: new Rectangle(fx, fy, Math.max(1, Math.min(sw, base.width - fx)), Math.max(1, Math.min(sh, base.height - fy))),
    });
    if (subTextures.size > 2048) {
      for (const old of subTextures.values()) old.destroy(false);
      subTextures.clear();
    }
    subTextures.set(key, t);
  }
  return t;
}

// ---------- text: one Pixi Text per (font, colour, text), drawn at a reference size and scaled ----------

const TEXT_REF = 64;
interface FontParts {
  weight: string;
  size: number;
  family: string;
}
const fontCache = new Map<string, FontParts>();
function parseFont(font: string): FontParts {
  let f = fontCache.get(font);
  if (!f) {
    const m = font.match(/^\s*(?:(italic|normal)\s+)?(\d{3}|bold|normal)?\s*([\d.]+)px\s+(.+)$/i);
    f = m ? { weight: m[2] ?? '400', size: parseFloat(m[3]), family: m[4] } : { weight: '400', size: 10, family: 'sans-serif' };
    fontCache.set(font, f);
  }
  return f;
}

export class PixiCtx {
  /** The display list built this frame: render it with the Pixi renderer. */
  readonly root = new Container();
  /** Stand-in for ctx.canvas (only its size is ever read). */
  canvas: { width: number; height: number } = { width: 0, height: 0 };

  private st: State = this.freshState();
  private stack: State[] = [];
  private groupStack: Container[] = [];
  /** The current path: subpaths of device-space points [x0, y0, x1, y1, ...]. */
  private subpaths: Array<{ pts: number[]; closed: boolean }> = [];
  private cur: { pts: number[]; closed: boolean } | null = null;

  private sprites: Sprite[] = [];
  private graphics: Graphics[] = [];
  private groups: Container[] = [];
  private filters: AlphaFilter[] = [];
  private nSprite = 0;
  private nGraphics = 0;
  private nGroup = 0;
  private nFilter = 0;
  private texts = new Map<string, { text: Text; frame: number }>();
  /** How often each label was drawn this frame. */
  private textUse = new Map<string, number>();
  private frame = 0;
  private tmp = new Matrix();
  private measure = typeof document !== 'undefined' ? document.createElement('canvas').getContext('2d')! : null;

  private freshState(): State {
    return {
      m: [...IDENTITY] as M6, alpha: 1, comp: 'source-over', fill: '#000', stroke: '#000', lineWidth: 1,
      lineCap: 'butt', lineJoin: 'miter', font: '10px sans-serif', textAlign: 'start', textBaseline: 'alphabetic',
      group: this.root,
    };
  }

  /** Start a frame: everything drawn after this replaces last frame's display list. */
  begin() {
    this.frame++;
    for (const c of this.root.children) c.removeChildren();
    this.root.removeChildren();
    for (let i = 0; i < this.nGroup; i++) {
      const g = this.groups[i];
      g.removeChildren();
      g.mask = null;
      g.filters = null;
      g.alpha = 1;
    }
    this.nSprite = this.nGraphics = this.nGroup = this.nFilter = 0;
    this.stack.length = 0;
    this.groupStack.length = 0;
    this.st = this.freshState();
    this.subpaths = [];
    this.cur = null;
    this.textUse.clear();
    this.tint = null;
  }

  /** End a frame: drop texts that weren't used for a while. */
  end() {
    if (this.frame % 120 !== 0) return;
    for (const [k, v] of this.texts)
      if (this.frame - v.frame > 240) {
        v.text.destroy();
        this.texts.delete(k);
      }
  }

  /** Draw what follows as one group, faded as a whole (no see-through overlaps) when alpha < 1. */
  beginGroup(alpha = 1) {
    const g = this.nextGroup();
    if (alpha < 0.999) {
      const f = (this.filters[this.nFilter] ??= new AlphaFilter());
      this.nFilter++;
      f.alpha = alpha;
      g.filters = [f];
    }
    this.st.group.addChild(g);
    this.groupStack.push(this.st.group);
    this.st.group = g;
  }

  endGroup() {
    this.st.group = this.groupStack.pop() ?? this.root;
  }

  // ---------- state ----------

  get globalAlpha() { return this.st.alpha; }
  set globalAlpha(v: number) { this.st.alpha = v; }
  get globalCompositeOperation() { return this.st.comp; }
  set globalCompositeOperation(v: string) { this.st.comp = v; }
  get fillStyle(): string | FakeGradient { return this.st.fill; }
  set fillStyle(v: string | FakeGradient) { this.st.fill = v; }
  get strokeStyle(): string | FakeGradient { return this.st.stroke; }
  set strokeStyle(v: string | FakeGradient) { this.st.stroke = v; }
  get lineWidth() { return this.st.lineWidth; }
  set lineWidth(v: number) { this.st.lineWidth = v; }
  get lineCap() { return this.st.lineCap; }
  set lineCap(v: CanvasLineCap) { this.st.lineCap = v; }
  get lineJoin() { return this.st.lineJoin; }
  set lineJoin(v: CanvasLineJoin) { this.st.lineJoin = v; }
  get font() { return this.st.font; }
  set font(v: string) { this.st.font = v; }
  get textAlign() { return this.st.textAlign; }
  set textAlign(v: CanvasTextAlign) { this.st.textAlign = v; }
  get textBaseline() { return this.st.textBaseline; }
  set textBaseline(v: CanvasTextBaseline) { this.st.textBaseline = v; }

  // accepted and ignored (see the header)
  shadowBlur = 0;
  shadowColor = 'transparent';
  shadowOffsetX = 0;
  shadowOffsetY = 0;
  imageSmoothingEnabled = true;
  imageSmoothingQuality: ImageSmoothingQuality = 'high';
  lineDashOffset = 0;
  miterLimit = 10;
  setLineDash(_d: number[]) {}
  getLineDash(): number[] { return []; }

  save() {
    this.stack.push({ ...this.st, m: [...this.st.m] as M6 });
  }

  restore() {
    const s = this.stack.pop();
    if (s) this.st = s;
  }

  setTransform(a: number | DOMMatrix2DInit = 1, b = 0, c = 0, d = 1, e = 0, f = 0) {
    if (typeof a === 'object') this.st.m = [a.a ?? 1, a.b ?? 0, a.c ?? 0, a.d ?? 1, a.e ?? 0, a.f ?? 0];
    else this.st.m = [a, b, c, d, e, f];
  }

  getTransform(): DOMMatrix {
    const [a, b, c, d, e, f] = this.st.m;
    return new DOMMatrix([a, b, c, d, e, f]);
  }

  resetTransform() {
    this.st.m = [...IDENTITY] as M6;
  }

  transform(a: number, b: number, c: number, d: number, e: number, f: number) {
    this.st.m = mul(this.st.m, [a, b, c, d, e, f]);
  }

  translate(x: number, y: number) {
    this.st.m = mul(this.st.m, [1, 0, 0, 1, x, y]);
  }

  scale(x: number, y: number) {
    this.st.m = mul(this.st.m, [x, 0, 0, y, 0, 0]);
  }

  rotate(r: number) {
    const c = Math.cos(r);
    const s = Math.sin(r);
    this.st.m = mul(this.st.m, [c, s, -s, c, 0, 0]);
  }

  createLinearGradient(..._a: number[]) {
    return new FakeGradient();
  }

  createRadialGradient(..._a: number[]) {
    return new FakeGradient();
  }

  measureText(text: string): TextMetrics {
    const m = this.measure!;
    m.font = this.st.font;
    return m.measureText(text);
  }

  // ---------- paths (points are stored in device space, so any transform works) ----------

  private pt(x: number, y: number): [number, number] {
    const [a, b, c, d, e, f] = this.st.m;
    return [a * x + c * y + e, b * x + d * y + f];
  }

  /** The device-space scale of the current transform (for line widths and curve detail). */
  private devScale() {
    const [a, b, c, d] = this.st.m;
    return Math.sqrt(Math.abs(a * d - b * c)) || 1;
  }

  beginPath() {
    this.subpaths = [];
    this.cur = null;
  }

  moveTo(x: number, y: number) {
    this.cur = { pts: [...this.pt(x, y)], closed: false };
    this.subpaths.push(this.cur);
  }

  lineTo(x: number, y: number) {
    if (!this.cur) return this.moveTo(x, y);
    this.cur.pts.push(...this.pt(x, y));
  }

  closePath() {
    if (!this.cur) return;
    this.cur.closed = true;
    const [x, y] = [this.cur.pts[0], this.cur.pts[1]];
    // a new subpath starts at the closed one's start
    this.cur = { pts: [x, y], closed: false };
    this.subpaths.push(this.cur);
  }

  /** The last point of the current subpath, in user space (for curves that continue from it). */
  private lastUser(): [number, number] | null {
    if (!this.cur || this.cur.pts.length < 2) return null;
    const n = this.cur.pts.length;
    const [a, b, c, d, e, f] = this.st.m;
    const det = a * d - b * c || 1;
    const X = this.cur.pts[n - 2] - e;
    const Y = this.cur.pts[n - 1] - f;
    return [(d * X - c * Y) / det, (-b * X + a * Y) / det];
  }

  quadraticCurveTo(cpx: number, cpy: number, x: number, y: number) {
    const p0 = this.lastUser() ?? [cpx, cpy];
    if (!this.cur) this.moveTo(...p0);
    const n = Math.max(4, Math.min(24, Math.ceil((Math.hypot(x - p0[0], y - p0[1]) * this.devScale()) / 6)));
    for (let i = 1; i <= n; i++) {
      const t = i / n;
      const u = 1 - t;
      this.cur!.pts.push(...this.pt(u * u * p0[0] + 2 * u * t * cpx + t * t * x, u * u * p0[1] + 2 * u * t * cpy + t * t * y));
    }
  }

  arc(x: number, y: number, r: number, a0: number, a1: number, ccw = false) {
    this.ellipse(x, y, r, r, 0, a0, a1, ccw);
  }

  ellipse(x: number, y: number, rx: number, ry: number, rot: number, a0: number, a1: number, ccw = false) {
    let sweep = a1 - a0;
    const TAU = Math.PI * 2;
    if (!ccw && sweep < 0) sweep = (sweep % TAU) + TAU;
    if (ccw && sweep > 0) sweep = (sweep % TAU) - TAU;
    if (Math.abs(a1 - a0) >= TAU) sweep = ccw ? -TAU : TAU;
    const rDev = Math.max(rx, ry) * this.devScale();
    const n = Math.max(6, Math.min(64, Math.ceil((Math.abs(sweep) * rDev) / 3)));
    const cr = Math.cos(rot);
    const sr = Math.sin(rot);
    for (let i = 0; i <= n; i++) {
      const a = a0 + (sweep * i) / n;
      const ex = Math.cos(a) * rx;
      const ey = Math.sin(a) * ry;
      const [px, py] = this.pt(x + ex * cr - ey * sr, y + ex * sr + ey * cr);
      if (i === 0 && !this.cur) {
        this.cur = { pts: [px, py], closed: false };
        this.subpaths.push(this.cur);
      } else this.cur!.pts.push(px, py);
    }
  }

  arcTo(x1: number, y1: number, x2: number, y2: number, r: number) {
    const p0 = this.lastUser();
    if (!p0) return this.moveTo(x1, y1);
    const [x0, y0] = p0;
    const v1 = [x0 - x1, y0 - y1];
    const v2 = [x2 - x1, y2 - y1];
    const l1 = Math.hypot(v1[0], v1[1]);
    const l2 = Math.hypot(v2[0], v2[1]);
    if (r <= 0 || l1 < 1e-9 || l2 < 1e-9) return this.lineTo(x1, y1);
    const cos = (v1[0] * v2[0] + v1[1] * v2[1]) / (l1 * l2);
    const ang = Math.acos(Math.max(-1, Math.min(1, cos)));
    if (ang < 1e-6 || Math.abs(ang - Math.PI) < 1e-6) return this.lineTo(x1, y1);
    const t = r / Math.tan(ang / 2);
    const u1 = [v1[0] / l1, v1[1] / l1];
    const u2 = [v2[0] / l2, v2[1] / l2];
    const s1 = [x1 + u1[0] * t, y1 + u1[1] * t];
    const s2 = [x1 + u2[0] * t, y1 + u2[1] * t];
    // centre: along the bisector
    const bis = [u1[0] + u2[0], u1[1] + u2[1]];
    const bl = Math.hypot(bis[0], bis[1]);
    const dc = r / Math.sin(ang / 2);
    const cx = x1 + (bis[0] / bl) * dc;
    const cy = y1 + (bis[1] / bl) * dc;
    const a0 = Math.atan2(s1[1] - cy, s1[0] - cx);
    const a1 = Math.atan2(s2[1] - cy, s2[0] - cx);
    const cross = v1[0] * v2[1] - v1[1] * v2[0];
    this.lineTo(s1[0], s1[1]);
    this.ellipse(cx, cy, r, r, 0, a0, a1, cross > 0);
  }

  rect(x: number, y: number, w: number, h: number) {
    this.moveTo(x, y);
    this.lineTo(x + w, y);
    this.lineTo(x + w, y + h);
    this.lineTo(x, y + h);
    this.closePath();
  }

  roundRect(x: number, y: number, w: number, h: number, radii: number | DOMPointInit | Array<number | DOMPointInit> = 0) {
    const r0 = Array.isArray(radii) ? radii[0] : radii;
    const r = Math.max(0, Math.min(typeof r0 === 'number' ? r0 : (r0?.x ?? 0), Math.abs(w) / 2, Math.abs(h) / 2));
    if (r <= 0) return this.rect(x, y, w, h);
    this.moveTo(x + r, y);
    this.lineTo(x + w - r, y);
    this.ellipse(x + w - r, y + r, r, r, 0, -Math.PI / 2, 0);
    this.lineTo(x + w, y + h - r);
    this.ellipse(x + w - r, y + h - r, r, r, 0, 0, Math.PI / 2);
    this.lineTo(x + r, y + h);
    this.ellipse(x + r, y + h - r, r, r, 0, Math.PI / 2, Math.PI);
    this.lineTo(x, y + r);
    this.ellipse(x + r, y + r, r, r, 0, Math.PI, Math.PI * 1.5);
    this.closePath();
  }

  // ---------- drawing ----------

  /**
   * A colour every normally blended sprite, shape and text is multiplied by (null: none). The renderer
   * uses it for the night: darkening a deck's own pixels instead of laying a tinted rectangle over its box.
   * Additive things ('lighter': lights, glows) aren't tinted, so they stay bright.
   */
  tint: number | null = null;

  private blend() {
    return this.st.comp === 'lighter' ? 'add' : 'normal';
  }

  private tintFor(): number {
    return this.tint !== null && this.st.comp !== 'lighter' ? this.tint : 0xffffff;
  }

  private nextGraphics(): Graphics {
    let g = this.graphics[this.nGraphics];
    if (!g) this.graphics.push((g = new Graphics()));
    this.nGraphics++;
    g.clear();
    g.alpha = 1;
    g.mask = null;
    return g;
  }

  private nextGroup(): Container {
    let g = this.groups[this.nGroup];
    if (!g) this.groups.push((g = new Container()));
    this.nGroup++;
    return g;
  }

  fill(_rule?: CanvasFillRule) {
    const [color, a] = styleColor(this.st.fill);
    const alpha = a * this.st.alpha;
    if (alpha <= 0.001) return;
    const g = this.nextGraphics();
    let any = false;
    for (const sp of this.subpaths)
      if (sp.pts.length >= 6) {
        g.poly(sp.pts, true);
        any = true;
      }
    if (!any) return;
    g.fill({ color, alpha });
    g.blendMode = this.blend();
    g.tint = this.tintFor();
    this.st.group.addChild(g);
  }

  stroke() {
    const [color, a] = styleColor(this.st.stroke);
    const alpha = a * this.st.alpha;
    if (alpha <= 0.001) return;
    const g = this.nextGraphics();
    let any = false;
    for (const sp of this.subpaths)
      if (sp.pts.length >= 4) {
        g.poly(sp.pts, sp.closed);
        any = true;
      }
    if (!any) return;
    g.stroke({ width: Math.max(0.5, this.st.lineWidth * this.devScale()), color, alpha, cap: this.st.lineCap, join: this.st.lineJoin });
    g.blendMode = this.blend();
    g.tint = this.tintFor();
    this.st.group.addChild(g);
  }

  fillRect(x: number, y: number, w: number, h: number) {
    const saved = this.subpaths;
    const savedCur = this.cur;
    this.subpaths = [];
    this.cur = null;
    this.rect(x, y, w, h);
    this.fill();
    this.subpaths = saved;
    this.cur = savedCur;
  }

  strokeRect(x: number, y: number, w: number, h: number) {
    const saved = this.subpaths;
    const savedCur = this.cur;
    this.subpaths = [];
    this.cur = null;
    this.rect(x, y, w, h);
    this.stroke();
    this.subpaths = saved;
    this.cur = savedCur;
  }

  /** clearRect only ever clears the whole frame here, which begin() already does. */
  clearRect(..._a: number[]) {}

  /** Clip to the current path: what follows (until restore) goes into a masked group. */
  clip(_rule?: CanvasFillRule) {
    const mask = this.nextGraphics();
    let any = false;
    for (const sp of this.subpaths)
      if (sp.pts.length >= 6) {
        mask.poly(sp.pts, true);
        any = true;
      }
    if (!any) return;
    mask.fill({ color: 0xffffff, alpha: 1 });
    const g = this.nextGroup();
    this.st.group.addChild(mask);
    g.mask = mask;
    this.st.group.addChild(g);
    this.st.group = g; // restored with the rest of the state
  }

  drawImage(img: CanvasImageSource, ...a: number[]) {
    if (this.st.alpha <= 0.001) return;
    const w = (img as HTMLCanvasElement).width;
    const h = (img as HTMLCanvasElement).height;
    if (!w || !h) return;
    let tex: Texture;
    let dx: number, dy: number, dw: number, dh: number;
    if (a.length >= 8) {
      tex = subTexture(img, a[0], a[1], a[2], a[3]);
      [dx, dy, dw, dh] = [a[4], a[5], a[6], a[7]];
    } else {
      tex = textureFor(img);
      [dx, dy] = [a[0], a[1]];
      [dw, dh] = a.length >= 4 ? [a[2], a[3]] : [w, h];
    }
    let s = this.sprites[this.nSprite];
    if (!s) this.sprites.push((s = new Sprite()));
    this.nSprite++;
    s.texture = tex;
    const m = mul(this.st.m, [dw / tex.width, 0, 0, dh / tex.height, dx, dy]);
    this.tmp.set(m[0], m[1], m[2], m[3], m[4], m[5]);
    s.setFromMatrix(this.tmp);
    s.alpha = this.st.alpha;
    s.blendMode = this.blend();
    s.tint = this.tintFor();
    this.st.group.addChild(s);
  }

  fillText(text: string, x: number, y: number) {
    this.text(text, x, y, false);
  }

  strokeText(text: string, x: number, y: number) {
    this.text(text, x, y, true);
  }

  private text(str: string, x: number, y: number, stroke: boolean) {
    if (!str) return;
    const [color, a] = styleColor(stroke ? this.st.stroke : this.st.fill);
    const alpha = a * this.st.alpha;
    if (alpha <= 0.001) return;
    const f = parseFont(this.st.font);
    const base = `${f.weight}|${f.family}|${color}|${stroke ? `s${this.st.lineWidth}` : 'f'}|${str}`;
    // a Text can only be in the display list once: the n-th use of a label this frame gets its own
    const n = this.textUse.get(base) ?? 0;
    this.textUse.set(base, n + 1);
    const key = `${base}#${n}`;
    let entry = this.texts.get(key);
    if (!entry) {
      const k = TEXT_REF / f.size;
      const t = new Text({
        text: str,
        resolution: 1,
        style: stroke
          ? { fontFamily: f.family, fontWeight: f.weight as never, fontSize: TEXT_REF, fill: 0x000000, stroke: { color, width: this.st.lineWidth * k } }
          : { fontFamily: f.family, fontWeight: f.weight as never, fontSize: TEXT_REF, fill: color },
      });
      entry = { text: t, frame: this.frame };
      this.texts.set(key, entry);
    }
    entry.frame = this.frame;
    const t = entry.text;
    this.placeText(t, f.size, x, y, alpha);
    this.st.group.addChild(t);
  }

  private placeText(t: Text, size: number, x: number, y: number, alpha: number) {
    const ax = this.st.textAlign === 'center' ? 0.5 : this.st.textAlign === 'right' || this.st.textAlign === 'end' ? 1 : 0;
    const b = this.st.textBaseline;
    const ay = b === 'top' || b === 'hanging' ? 0 : b === 'middle' ? 0.5 : b === 'bottom' || b === 'ideographic' ? 1 : 0.8;
    t.anchor.set(ax, ay);
    const k = size / TEXT_REF;
    const m = mul(this.st.m, [k, 0, 0, k, x, y]);
    this.tmp.set(m[0], m[1], m[2], m[3], m[4], m[5]);
    t.setFromMatrix(this.tmp);
    t.alpha = alpha;
    t.blendMode = this.blend();
    t.tint = this.tintFor();
  }
}
