'use client';
import { useEffect, useRef, useState } from 'react';

// Decorative background: a warm amber-to-green sky, a grey haze arc, the
// iridescent limb of a planet in the lower left, and dense star dust drifting
// slowly downward.
// The sky is painted once; the dust is animated. Both share a 16:9 frame at
// reduced opacity over black. Hidden from assistive tech.

// The sky is painted once at this size; the colour field is smooth anyway,
// and the arcs stay crisp at typical screen sizes.
const SKY_W = 1280;
const SKY_H = 720;
const LIMB = { cx: 0.52, cy: 0, rx: 0.7, ry: 0.88 };

// Coarse 16x9 colour mesh of the sky (amber crown, olive middle, green right,
// grey haze arc, teal limb at the bottom), smoothly upscaled.
const MESH = [
  '#936129 #9b6626 #a26c22 #a36e1e #ab711a #ac7218 #b67a18 #b47e19 #b38218 #a77f19 #a37d19 #81711d #6f6e25 #616220 #505a27 #43532b',
  '#825d36 #875d2e #8a632c #8c6822 #956f21 #97711d #98731a #9c781d #92771c #847320 #736d22 #656825 #566029 #4e5b2f #475732 #354e31',
  '#695341 #71593c #725832 #775d2e #77612b #796528 #7b6b27 #766a25 #716c26 #686728 #57612c #4e5b30 #445733 #3e5133 #364d33 #354d3a',
  '#635f5c #60584e #655944 #62533a #635435 #645832 #645d30 #615f2e #5b5d2b #575c2d #4c5a33 #4a5835 #3c5136 #374e36 #324a35 #2c4435',
  '#5d5434 #5b5955 #64635c #58544a #575346 #585241 #55513d #595436 #565735 #535634 #4a5431 #475330 #415230 #394d34 #354a31 #304630',
  '#595730 #52512e #565547 #5a5a58 #56564e #54564f #4f5046 #5c513b #685a43 #504f39 #505033 #535528 #49512f #444e2c #404a2d #4a5e38',
  '#36483d #49502d #414935 #505239 #505349 #525552 #525552 #56574e #585141 #4d4c3c #4a4a35 #4c4a2b #4a4c2a #444b29 #2b4135 #193732',
  '#635436 #434634 #2d443f #51512e #404432 #3e4433 #3f4234 #454739 #404433 #46442b #555135 #424a2a #243f36 #273c35 #3c3724 #554525',
  '#694e21 #634a26 #56442a #47412f #394435 #2d433c #29413b #27413a #263e3a #2a3f39 #373f32 #453e29 #514023 #57421f #50441c #252e29',
];

function paintSky(ctx: CanvasRenderingContext2D) {
  const w = SKY_W;
  const h = SKY_H;
  const mw = 16;
  const mh = MESH.length;
  const small = document.createElement('canvas');
  small.width = mw;
  small.height = mh;
  const sctx = small.getContext('2d');
  if (!sctx) return;
  const img = sctx.createImageData(mw, mh);
  MESH.forEach((row, j) => {
    row.split(' ').forEach((hex, i) => {
      const k = (j * mw + i) * 4;
      // The mesh already carries some dust brightness; the dust layer adds it back.
      img.data[k] = parseInt(hex.slice(1, 3), 16) * 0.94;
      img.data[k + 1] = parseInt(hex.slice(3, 5), 16) * 0.94;
      img.data[k + 2] = parseInt(hex.slice(5, 7), 16) * 0.94;
      img.data[k + 3] = 255;
    });
  });
  sctx.putImageData(img, 0, 0);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  // Half-cell inset so mesh points land on cell centres; the blur only smooths
  // the bilinear seams of the coarse mesh, overscanned so edges stay bright.
  ctx.filter = `blur(${Math.round(w * 0.02)}px)`;
  const ox = w * 0.05;
  const oy = h * 0.05;
  ctx.drawImage(small, 0.5, 0.5, mw - 1, mh - 1, -ox, -oy, w + 2 * ox, h + 2 * oy);
  // Arcs get just enough softening to look photographic, not drawn.
  ctx.filter = `blur(${Math.round(w * 0.012)}px)`;

  // Sharpen the two arcs the coarse mesh can only hint at.
  ctx.save();
  const fade = ctx.createLinearGradient(0, 0, w * 0.8, 0);
  fade.addColorStop(0, 'rgba(126, 130, 146, 0.5)');
  fade.addColorStop(0.55, 'rgba(126, 130, 146, 0.32)');
  fade.addColorStop(1, 'rgba(126, 130, 146, 0)');
  ctx.strokeStyle = fade;
  ctx.globalAlpha = 0.4;
  for (const width of [0.24, 0.13]) {
    ctx.lineWidth = h * width;
    ctx.beginPath();
    ctx.ellipse(w * 0.62, -h * 0.02, w * 0.7, h * 0.72, 0, Math.PI * 0.42, Math.PI * 1.0);
    ctx.stroke();
  }
  ctx.restore();

  // Planet limb: a wide bowl across the bottom (left edge ~60%, lowest
  // ~88% just right of centre, right edge ~64%), teal with green and orange rims.
  const limb = (offset: number, width: number, color: string) => {
    ctx.strokeStyle = color;
    ctx.lineWidth = width;
    ctx.beginPath();
    ctx.ellipse(w * LIMB.cx, h * LIMB.cy, w * LIMB.rx + offset, h * LIMB.ry + offset, 0, Math.PI * 0.02, Math.PI * 1.0);
    ctx.stroke();
  };
  limb(h * 0.1, h * 0.12, 'rgba(120, 86, 34, 0.5)');
  limb(h * 0.04, h * 0.05, 'rgba(190, 120, 40, 0.45)');
  limb(h * 0.005, h * 0.045, 'rgba(80, 116, 54, 0.4)');
  limb(-h * 0.04, h * 0.075, 'rgba(18, 64, 80, 0.8)');
  ctx.filter = 'none';
}

type Mote = { x: number; y: number; r: number; vx: number; vy: number; phase: number; speed: number; color: string; base: number };

// The whole sky lives in one 16:9 frame that covers the viewport (like a
// video with object-fit: cover), so the arcs stay put at any aspect ratio.
// Dust positions live in FRAME_W x FRAME_H units; the dust canvas itself is
// sized to the frame's real pixels so every speck is drawn sharp.
const FRAME_W = 640;
const FRAME_H = 360;

// Mostly warm-white specks with a share of gold, as on the reference.
const WARM = ['255, 244, 214', '250, 236, 196', '255, 228, 176', '242, 234, 222'];
const GOLD = ['255, 198, 98', '250, 178, 72', '255, 212, 126'];
const pick = (list: string[]) => list[Math.floor(Math.random() * list.length)]!;

// Approximately normal, mean 0, sd 1.
function gauss(): number {
  return (Math.random() + Math.random() + Math.random() + Math.random() - 2) * 1.7;
}

// A point on an ellipse arc (frame pixels) with a normal spread across it.
function onEllipse(cx: number, cy: number, rx: number, ry: number, t: number, spread: number): [number, number] {
  const d = gauss() * spread;
  return [cx + Math.cos(t) * (rx + d), cy + Math.sin(t) * (ry + d)];
}

type Kind = 'field' | 'haze' | 'rim' | 'ring';

function place(kind: Kind): [number, number] {
  const w = FRAME_W;
  const h = FRAME_H;
  const L = { cx: LIMB.cx * w, cy: LIMB.cy * h, rx: LIMB.rx * w, ry: LIMB.ry * h };
  switch (kind) {
    case 'haze':
      return onEllipse(0.62 * w, -0.02 * h, 0.7 * w, 0.72 * h, Math.PI * (0.42 + Math.random() * 0.56), h * 0.08);
    case 'rim':
      // Inside the teal band, along the whole bowl.
      return onEllipse(L.cx, L.cy, L.rx - 0.09 * h, L.ry - 0.09 * h, Math.PI * (0.02 + Math.random() * 0.98), h * 0.04);
    case 'ring': {
      // The tight golden band on the outer rim, strongest on the left.
      const t = Math.random() < 0.8 ? 0.62 + Math.random() * 0.38 : 0.05 + Math.random() * 0.6;
      return onEllipse(L.cx, L.cy, L.rx + 0.035 * h, L.ry + 0.035 * h, Math.PI * t, h * 0.016);
    }
    default:
      return [Math.random() * w, Math.random() * h];
  }
}

function makeMotes(density = 1): Mote[] {
  const plan: [Kind, number][] = [
    ['field', 9500],
    ['haze', 2200],
    ['rim', 1300],
    ['ring', 2300],
  ];
  const motes: Mote[] = [];
  for (const [kind, full] of plan) {
    const count = Math.round(full * density);
    let made = 0;
    while (made < count) {
      const [x, y] = place(kind);
      // Open field dust thins out from left to right.
      if (kind === 'field' && Math.random() > 1 - 0.8 * Math.min(1, Math.max(0, x / FRAME_W))) continue;
      made++;
      // Many faint specks, few bright ones.
      const base = 0.38 + 0.62 * Math.random() ** 1.6;
      const gold = kind === 'ring' ? Math.random() < 0.85 : Math.random() < 0.28;
      motes.push({
        x,
        y,
        r: 0.24 + 0.24 * Math.random() ** 2 + (base > 0.8 ? 0.16 : 0),
        // ~1 frame px per second downward, a touch to the left.
        vx: -0.004 + Math.random() * 0.003,
        vy: 0.008 + Math.random() * 0.022,
        phase: Math.random() * Math.PI * 2,
        speed: 1 + Math.random() * 4,
        color: gold ? pick(GOLD) : pick(WARM),
        base,
      });
    }
  }
  return motes;
}

// Specks at or above this brightness drift and twinkle; the rest are static.
const TWINKLE_FROM = 0.72;
// A sprite covers this many speck radii: a crisp core plus a faint bloom.
const SPRITE_SPAN = 2.8;

// One pre-rendered speck per colour, sized for the current pixel scale.
function makeSprites(scale: number): Map<string, HTMLCanvasElement> {
  const px = Math.max(8, Math.ceil(0.5 * SPRITE_SPAN * 2 * scale) * 2);
  const out = new Map<string, HTMLCanvasElement>();
  for (const color of [...WARM, ...GOLD]) {
    const c = document.createElement('canvas');
    c.width = px;
    c.height = px;
    const x = c.getContext('2d');
    if (!x) continue;
    const r = px / 2;
    const g = x.createRadialGradient(r, r, 0, r, r, r);
    const core = 1 / SPRITE_SPAN;
    g.addColorStop(0, `rgba(${color}, 1)`);
    g.addColorStop(core * 0.75, `rgba(${color}, 1)`);
    g.addColorStop(core * 1.1, `rgba(${color}, 0.22)`);
    g.addColorStop(core * 1.8, `rgba(${color}, 0.07)`);
    g.addColorStop(1, `rgba(${color}, 0)`);
    x.fillStyle = g;
    x.fillRect(0, 0, px, px);
    out.set(color, c);
  }
  return out;
}

// Paint the sky once into its canvas, plus a faint grain like a video.
function renderSky(target: HTMLCanvasElement, grain = true) {
  const ctx = target.getContext('2d', { willReadFrequently: true });
  if (!ctx) return;
  paintSky(ctx);
  if (!grain) return;
  const img = ctx.getImageData(0, 0, SKY_W, SKY_H);
  const d = img.data;
  for (let k = 0; k < d.length; k += 4) {
    const n = (Math.random() - 0.5) * 7;
    d[k] = d[k]! + n;
    d[k + 1] = d[k + 1]! + n;
    d[k + 2] = d[k + 2]! + n;
  }
  ctx.putImageData(img, 0, 0);
}

// Optional video background: a clip you have the rights to at
// apps/web/public/sky.mp4 replaces the drawn sky (same 16:9 cover frame and
// opacity). The layout checks for the file on the server and passes `video`.
/** No animation: the visitor asked for less motion, or this is a small / touch screen where a full-screen canvas loop costs battery. */
export function calmScreen(w: Pick<Window, 'matchMedia'> = window): boolean {
  return w.matchMedia('(prefers-reduced-motion: reduce)').matches || w.matchMedia('(max-width: 768px), (pointer: coarse)').matches;
}

/** Share of the dust to draw: fewer specks on phones and on devices that report little CPU or memory. */
export function dustDensity(w: Pick<Window, 'matchMedia'> = window, nav: { hardwareConcurrency?: number; deviceMemory?: number } = navigator): number {
  if (calmScreen(w)) return 0.3;
  if ((nav.hardwareConcurrency ?? 8) <= 4 || (nav.deviceMemory ?? 8) <= 4) return 0.5;
  return 1;
}

export function Starfield({ video }: { video?: string | null }) {
  const skyRef = useRef<HTMLCanvasElement>(null);
  const stillRef = useRef<HTMLCanvasElement>(null);
  const dustRef = useRef<HTMLCanvasElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const [useVideo, setUseVideo] = useState(Boolean(video));

  useEffect(() => {
    if (useVideo && calmScreen()) videoRef.current?.pause();
  }, [useVideo]);

  useEffect(() => {
    if (useVideo) return;
    const skyCanvas = skyRef.current;
    const still = stillRef.current;
    const canvas = dustRef.current;
    const sctx = still?.getContext('2d');
    const ctx = canvas?.getContext('2d');
    if (!skyCanvas || !still || !canvas || !sctx || !ctx) return;

    // Calm screens get the painted sky and the still dust, with no animation loop at all.
    const reduce = calmScreen();
    const density = dustDensity();
    const motes = makeMotes(density);
    // Faint specks are drawn once; only the bright ones move and twinkle.
    const live = reduce ? [] : motes.filter((m) => m.base >= TWINKLE_FROM);
    // Moving specks drift faster the larger (nearer) they look: a little parallax.
    for (const m of live) {
      const near = 0.6 + m.r * 1.6;
      m.vx *= 2.2 * near;
      m.vy *= 3 * near;
    }
    const fixed = reduce ? motes : motes.filter((m) => m.base < TWINKLE_FROM);
    let sprites = new Map<string, HTMLCanvasElement>();
    let frame = 0;
    let last = 0;

    const stamp = (c: CanvasRenderingContext2D, m: Mote, alpha: number) => {
      const sprite = sprites.get(m.color);
      if (!sprite) return;
      // The sprite spans SPRITE_SPAN radii; scale it to this speck's radius.
      const size = m.r * SPRITE_SPAN * 2;
      c.globalAlpha = alpha;
      c.drawImage(sprite, m.x - size / 2, m.y - size / 2, size, size);
    };

    // Match both dust canvases to the frame's device pixels (capped for 4K+).
    const fit = () => {
      const rect = canvas.getBoundingClientRect();
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const pxW = Math.min(3840, Math.max(FRAME_W, Math.round(rect.width * dpr)));
      const pxH = Math.round((pxW * FRAME_H) / FRAME_W);
      const k = pxW / FRAME_W;
      sprites = makeSprites(k);
      for (const [c, x] of [[still, sctx], [canvas, ctx]] as const) {
        c.width = pxW;
        c.height = pxH;
        x.setTransform(k, 0, 0, k, 0, 0);
      }
      sctx.clearRect(0, 0, FRAME_W, FRAME_H);
      for (const m of fixed) stamp(sctx, m, m.base);
      sctx.globalAlpha = 1;
    };

    const draw = (t: number) => {
      frame = requestAnimationFrame(draw);
      // ~30 fps is plenty for drifting dust.
      if (t - last < 33) return;
      const dt = last ? Math.min(4, (t - last) / 16.7) : 1;
      last = t;
      ctx.clearRect(0, 0, FRAME_W, FRAME_H);
      const time = t / 1000;
      for (const m of live) {
        // Drift plus a slow sideways sway.
        m.x += (m.vx + Math.sin(time * 0.35 + m.phase) * 0.03) * dt;
        m.y += m.vy * dt;
        if (m.x < -2) m.x = FRAME_W + 2;
        if (m.y > FRAME_H + 2) m.y = -2;
        stamp(ctx, m, m.base * (0.55 + 0.45 * Math.sin(time * m.speed + m.phase)));
      }
      ctx.globalAlpha = 1;
    };

    // The painted sky is the heaviest step; on weaker devices it skips the grain pass.
    renderSky(skyCanvas, density === 1);
    fit();
    // Resizing rebuilds the sprites: once per burst, not per event.
    let resizeTimer: ReturnType<typeof setTimeout> | undefined;
    const onResize = () => {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(fit, 150);
    };
    // A hidden tab does not need drifting dust.
    const onVisibility = () => {
      cancelAnimationFrame(frame);
      if (!reduce && document.visibilityState === 'visible') {
        last = 0;
        frame = requestAnimationFrame(draw);
      }
    };
    window.addEventListener('resize', onResize);
    document.addEventListener('visibilitychange', onVisibility);
    if (!reduce) frame = requestAnimationFrame(draw);
    return () => {
      cancelAnimationFrame(frame);
      clearTimeout(resizeTimer);
      window.removeEventListener('resize', onResize);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [useVideo]);

  return (
    <div className="sky" aria-hidden="true">
      <div className="sky-frame">
        {useVideo ? (
          <video ref={videoRef} className="sky-video" src={video ?? undefined} autoPlay muted loop playsInline onError={() => setUseVideo(false)} />
        ) : (
          <>
            <canvas ref={skyRef} className="sky-paint" width={SKY_W} height={SKY_H} />
            <canvas ref={stillRef} className="sky-still" width={FRAME_W} height={FRAME_H} />
            <canvas ref={dustRef} width={FRAME_W} height={FRAME_H} />
          </>
        )}
      </div>
    </div>
  );
}
