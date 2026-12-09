'use strict';

// KNMI's keyless WMS. Its GetFeatureInfo is exact for observed rain but returns
// wrong values for forecast time series, so forecast amounts are read back from
// the rendered frames: the smooth style is a continuous log colour ramp
// (0.1–40 mm/h) that inverts cleanly.
const WMS = 'https://anonymous.api.dataplatform.knmi.nl/wms/adaguc-server';
// Frames prepared every 5 minutes by job/build.py (GitHub Actions) and deployed
// with the site under data/, one small greyscale PNG each. Used whenever fresh;
// KNMI's WMS is the fallback. (Not raw.githubusercontent.com first: its CDN
// serves a stale index for minutes after each update.) But when Pages itself
// is stale, the data branch via raw.githubusercontent.com is the second
// choice before the WMS: on 2026-11-13 (two days after a GitHub outage)
// Pages accepted deployments without publishing them, while the branch was
// current (and the WMS has no DWD). DATA is the base in use; fetchPlan sets it.
// Local development (localhost) reads the live site's data.
const PAGES_DATA = /^(localhost|127\.0\.0\.1)$/.test(location.hostname)
  ? 'https://mf-rug.github.io/rAIn/data/'
  : new URL('data/', location.href).href;
// The branch is replaced on every run (old frames deleted) and raw's CDN
// caches for minutes, so an index and its frames can come from different
// commits: read one commit, pinned by its id (GitHub API, 60 requests/hour
// without login; only asked while Pages is stale).
async function branchData() {
  const res = await fetch('https://api.github.com/repos/mf-rug/rAIn/commits/data', { headers: { Accept: 'application/vnd.github.sha' }, cache: 'no-store' });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return `https://raw.githubusercontent.com/mf-rug/rAIn/${(await res.text()).trim()}/`;
}
let DATA = PAGES_DATA;
const DATA_STALE = 20 * 60e3;
const STYLE = 'precip-smooth-white-to-purple/bilinear';
const OBS = { dataset: 'radar_reflectivity_composites', layer: 'precipitation' };
const FC = { dataset: 'radar_forecast', layer: 'precipitationfc' };

// Full radar domain in Web Mercator, as advertised by the WMS. A pixel is 1.73
// Mercator km, which at Dutch latitudes is ~1.06 km on the ground: about the
// native 1 km radar grid. Must match job/build.py.
const X0 = 0, Y0 = 6257115.396264, X1 = 1208534.924976, Y1 = 7553162.131589;
const W = 700, H = 751;

const STEP = 5 * 60e3;
const PAST = 12;           // observed frames before "now" (1 hour)
const AHEAD = 24;          // forecast frames (2 hours)
const WET = 0.15;          // mm/h; below this counts as dry
const CONCURRENCY = 4;
// New frames appear ~4–5 minutes after their nominal time (KNMI, or the job), so
// nothing new can exist before (latest frame + 5 min + lag). Until then reloads
// skip the check.
const PUBLISH_LAG = 5 * 60e3;
const POLL_EVERY = 30e3;   // once new data is due, check this often until it lands
const PLAY_MS = 450;       // playback time per 5-minute step
const FALLBACK = { lat: 52.101, lng: 5.177, name: 'De Bilt' };

// Rain palette, in log space: drizzle blue → Delft blue → violet → magenta.
const STOPS = [
  [0.1, [142, 197, 222], 110],
  [0.5, [95, 168, 211], 165],
  [1, [46, 111, 191], 195],
  [2, [27, 63, 139], 215],
  [5, [91, 42, 134], 228],
  [10, [164, 35, 122], 238],
  [30, [224, 17, 95], 248],
];

const $ = (id) => document.getElementById(id);

// ?demo: fake rain and reliability at the point, to preview the forecast display.
//   ?demo          a long dry stretch, then on-off showers, then dry again
//   ?demo=showers  showers on and off the whole time
// Reliability numbers are modelled on real ones (2026-10-12), a bit exaggerated.
const DEMO = (() => {
  const q = new URLSearchParams(location.search);
  if (!q.has('demo')) return null;
  const showers = q.get('demo') === 'showers'
    ? [[-50, 0.8], [-28, 1.6], [-8, 0.6], [12, 1.4], [30, 2.8], [47, 0.9], [66, 3.2], [84, 1.3], [103, 2.2], [120, 0.9]]
    : [[-55, 1.2], [-42, 0.7], [62, 1.6], [80, 3.0], [98, 1.1], [116, 2.2]];
  const mk = (a, d, min = 0) => Array.from({ length: 24 }, (_, k) => Math.max(min, Math.round(a - d * k)));
  const rain = mk(950, 38, 80), dry = mk(1000, 0.3);
  return {
    skill: {
      hours: 6, cell: 4, tile: 10, nx: 18, ny: 19, rain: Array(18 * 19).fill(rain), dry: Array(18 * 19).fill(dry),
      nl: { rain, dry, dry_bins: [1, 3, 7], dry_by_distance: [mk(985, 7, 700), mk(998, 1.6), mk(1000, 0.4), mk(1000, 0)] },
    },
    rain(m) { // minutes from now → mm/h
      return showers.reduce((sum, [c, h]) => sum + h * Math.exp(-(((m - c) / 4) ** 2)), 0);
    },
    // Distance class for frame i from how close in time the nearest fake shower
    // is (showers move past, so near in time ≈ near in space).
    bin(i) {
      const s = pointSeries();
      for (let d = 0; d < s.length; d++) {
        if ((s[i - d] ?? 0) >= 0.3 || (s[i + d] ?? 0) >= 0.3) return d <= 1 ? 0 : d <= 3 ? 1 : d <= 6 ? 2 : 3;
      }
      return 3;
    },
  };
})();

const state = {
  mapSource: 'both',     // radar on the map: 'both' (KNMI and DWD merged), 'knmi' or 'dwd'
  mix: false,            // the timeline is the merged forecast (job/mix.py); false: KNMI's alone
  coverage: { both: null, knmi: null, dwd: null },
  compare: null,        // KNMI vs Buienradar scores, from job/compare.py
  skill: null,          // recent forecast reliability, from job/verify.py
  sun: null,            // stations' measured sunshine, last hour, from job/sky.py
  src: null,            // 'data' (job output) or 'wms'
  point: null,          // {lat, lng, label}
  frames: [],           // ordered by time
  observed: new Map(),  // time → mm/h at the point, from GetFeatureInfo
  nowIdx: PAST,
  pos: PAST,            // continuous position on the timeline, in frames
  t0: null, ref: null,
  nextCheck: 0,
  refreshing: false,
  playing: false,
  userScrubbed: false,
  lut: null,
};

// ---------- rain encoding ----------
// Frames are stored as one byte per pixel: 0 = dry, 1..255 = 0.1..40 mm/h on a
// log scale. Interpolating in this space is interpolating in log intensity.

const LOG_SPAN = Math.log10(400);
const toByte = (v) => (v < 0.1 ? 0 : Math.min(255, 1 + Math.round((Math.log10(v) + 1) / LOG_SPAN * 254)));
const fromByte = (b) => (b === 0 ? 0 : 10 ** (-1 + (b - 1) / 254 * LOG_SPAN));

function rampColor(v) {
  const lv = Math.log10(v);
  let k = 0;
  while (k < STOPS.length - 2 && lv > Math.log10(STOPS[k + 1][0])) k++;
  const [va, ca, aa] = STOPS[k], [vb, cb, ab] = STOPS[k + 1];
  const f = Math.min(1, Math.max(0, (lv - Math.log10(va)) / (Math.log10(vb) - Math.log10(va))));
  return [...ca.map((c, i) => c + (cb[i] - c) * f), aa + (ab - aa) * f];
}

// 256-entry palette indexed by the byte encoding; the lowest bytes fade in so
// rain edges stay soft when frames are blended.
const PALETTE = (() => {
  const out = new Uint8Array(256 * 4);
  for (let b = 1; b < 256; b++) {
    const [r, g, bl, a] = rampColor(fromByte(b));
    out.set([r, g, bl, a * Math.min(1, b / 10)], b * 4);
  }
  return out;
})();

function cssColor(v) {
  const [r, g, b] = rampColor(Math.max(v, 0.1));
  return `rgb(${r | 0} ${g | 0} ${b | 0})`;
}

// ---------- KNMI requests ----------

class RateLimited extends Error {}

async function get(url, opts) {
  const res = await fetch(url, opts);
  if (res.status === 429) throw new RateLimited();
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res;
}

const iso = (t) => new Date(t).toISOString().replace('.000', '');

async function latestTimes(src) {
  const xml = await (await get(`${WMS}?DATASET=${src.dataset}&SERVICE=WMS&REQUEST=GetCapabilities`)).text();
  const dim = (name) => {
    const m = xml.match(new RegExp(`<Dimension name="${name}"[^>]*default="([^"]+)"`));
    return m ? Date.parse(m[1]) : null;
  };
  return { time: dim('time'), ref: dim('reference_time') };
}

// Observed rain at the point for a time range, in one request.
async function observedSeries(pt, from, to) {
  const d = 0.005;
  const url = `${WMS}?DATASET=${OBS.dataset}&SERVICE=WMS&VERSION=1.3.0&REQUEST=GetFeatureInfo` +
    `&LAYERS=${OBS.layer}&QUERY_LAYERS=${OBS.layer}&CRS=EPSG:4326` +
    `&BBOX=${pt.lat - d},${pt.lng - d},${pt.lat + d},${pt.lng + d}&WIDTH=3&HEIGHT=3&I=1&J=1` +
    `&INFO_FORMAT=application/json&TIME=${iso(from)}/${iso(to)}`;
  const [layer] = await (await get(url)).json();
  let data = layer.data;
  const first = Object.values(data)[0];
  if (first && typeof first === 'object') data = first;
  const out = new Map();
  for (const [t, v] of Object.entries(data)) {
    const n = parseFloat(v);
    if (Number.isFinite(n)) out.set(Date.parse(t), n);
  }
  return out;
}

// ---------- persistent cache ----------
// A frame URL names a fixed time (and forecast run), so its image never
// changes: keep it in the Cache API until it drops off the timeline. Browsers'
// HTTP caches (iOS especially) evict far more eagerly than this.

const CACHE = 'rain-frames-v1';
const openCache = () => ('caches' in self ? caches.open(CACHE).catch(() => null) : Promise.resolve(null));

async function cachedBlob(url) {
  const cache = await openCache();
  const hit = cache && await cache.match(url).catch(() => null);
  if (hit) return hit.blob();
  const res = await get(url);
  if (cache) cache.put(url, res.clone()).catch(() => {});
  return res.blob();
}

async function cachedImage(url, opts) {
  return createImageBitmap(await cachedBlob(url), opts);
}

// The job's images hold data bytes (rain, DWD), decoded here rather than
// read back from a canvas: Safari (iOS 26 on, by default) adds noise to canvas
// readback against fingerprinting, which turned DWD's "no data" (255) into
// speckles of heavy rain. 8-bit PNGs without palette; first channel.
// → { w, h, bytes } or null (unsupported: the caller falls back to a canvas).
async function pngBytes(blob) {
  if (typeof DecompressionStream === 'undefined') return null;
  const buf = new Uint8Array(await blob.arrayBuffer());
  const dv = new DataView(buf.buffer);
  if (dv.getUint32(0) !== 0x89504e47) return null;
  let w = 0, h = 0, ch = 0;
  const idat = [];
  for (let o = 8; o + 8 <= buf.length;) {
    const len = dv.getUint32(o), type = String.fromCharCode(...buf.subarray(o + 4, o + 8));
    if (type === 'IHDR') {
      w = dv.getUint32(o + 8); h = dv.getUint32(o + 12);
      const depth = buf[o + 16], color = buf[o + 17], interlace = buf[o + 20];
      ch = { 0: 1, 2: 3, 4: 2, 6: 4 }[color];
      if (depth !== 8 || !ch || interlace) return null;
    } else if (type === 'IDAT') idat.push(buf.subarray(o + 8, o + 8 + len));
    else if (type === 'IEND') break;
    o += 12 + len;
  }
  if (!w || !idat.length) return null;
  const raw = new Uint8Array(await new Response(new Blob(idat).stream().pipeThrough(new DecompressionStream('deflate'))).arrayBuffer());
  const stride = w * ch;
  if (raw.length < h * (stride + 1)) return null;
  const bytes = new Uint8Array(w * h);
  let prev = new Uint8Array(stride), cur = new Uint8Array(stride);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)], row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let i = 0; i < stride; i++) {
      const a = i >= ch ? cur[i - ch] : 0, b = prev[i], c = i >= ch ? prev[i - ch] : 0;
      let v = row[i];
      if (f === 1) v += a;
      else if (f === 2) v += b;
      else if (f === 3) v += (a + b) >> 1;
      else if (f === 4) {
        const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c);
        v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      cur[i] = v;   // Uint8Array wraps mod 256
    }
    for (let x = 0; x < w; x++) bytes[y * w + x] = cur[x * ch];
    [prev, cur] = [cur, prev];
  }
  return { w, h, bytes };
}

async function pruneCache(keep) {
  const cache = await openCache();
  if (!cache) return;
  for (const req of await cache.keys()) {
    if (!keep.has(req.url) && !req.url.includes('GetLegendGraphic')) cache.delete(req);
  }
}

const store = {
  get(k) { try { return JSON.parse(localStorage.getItem(`rain.${k}`)); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(`rain.${k}`, JSON.stringify(v)); } catch { /* private mode */ } },
};
const dueAfter = (t0, ref) => Math.max(t0, ref ?? t0) + STEP + PUBLISH_LAG;

// Legend bar: 0.1 mm/h at y=363, 40 mm/h at y=20, logarithmic.
async function loadLegend() {
  const img = await cachedImage(`${WMS}?DATASET=${FC.dataset}&SERVICE=WMS&VERSION=1.3.0&REQUEST=GetLegendGraphic&LAYER=${FC.layer}&STYLE=${STYLE}&FORMAT=image/png`);
  const ctx = new OffscreenCanvas(img.width, img.height).getContext('2d');
  ctx.drawImage(img, 0, 0);
  const col = ctx.getImageData(10, 0, 1, img.height).data;
  const entries = [];
  for (let y = 20; y <= 363; y++) {
    const v = 10 ** (Math.log10(40) - (y - 20) * LOG_SPAN / 343);
    entries.push([col[y * 4], col[y * 4 + 1], col[y * 4 + 2], toByte(v)]);
  }
  return { entries, cache: new Map() };
}

function invert(lut, r, g, b) {
  const key = (r << 16) | (g << 8) | b;
  let v = lut.cache.get(key);
  if (v === undefined) {
    let best = Infinity;
    for (const [lr, lg, lb, lv] of lut.entries) {
      const d = (lr - r) ** 2 + (lg - g) ** 2 + (lb - b) ** 2;
      if (d < best) { best = d; v = lv; }
    }
    lut.cache.set(key, v);
  }
  return v;
}

function wmsUrl(kind, t, ref) {
  const src = kind === 'obs' ? OBS : FC;
  let u = `${WMS}?DATASET=${src.dataset}&SERVICE=WMS&VERSION=1.3.0&REQUEST=GetMap&LAYERS=${src.layer}&STYLES=${STYLE}` +
    `&CRS=EPSG:3857&BBOX=${X0},${Y0},${X1},${Y1}&WIDTH=${W}&HEIGHT=${H}&FORMAT=image/png&TRANSPARENT=true&TIME=${iso(t)}`;
  if (kind === 'fc') u += `&DIM_REFERENCE_TIME=${iso(ref)}`;
  return u;
}

// Fetch one frame and decode it to the byte encoding. The job's PNGs already
// hold the bytes; WMS frames are read back through the legend colours.
async function loadFrame(f) {
  const data = f.src === 'data';
  const blob = await cachedBlob(f.url);
  const png = data ? await pngBytes(blob).catch(() => null) : null;
  let bytes;
  if (png && png.w === W && png.h === H) bytes = png.bytes;
  else {
    const img = await createImageBitmap(blob, data ? { colorSpaceConversion: 'none', premultiplyAlpha: 'none' } : undefined);
    const ctx = new OffscreenCanvas(W, H).getContext('2d', { willReadFrequently: true });
    ctx.drawImage(img, 0, 0, W, H);
    const d = ctx.getImageData(0, 0, W, H).data;
    bytes = new Uint8Array(W * H);
    for (let i = 0, p = 0; i < bytes.length; i++, p += 4) {
      if (data) bytes[i] = d[p];
      else if (d[p + 3] >= 64) bytes[i] = invert(state.lut, d[p], d[p + 1], d[p + 2]);
    }
  }
  f.bytes = bytes;
  f.tex = gpu.frameTexture(bytes);
  computeFlows();
  requestDraw();
}

function pixelOf(pt) {
  const x = pt.lng * 20037508.34 / 180;
  const y = Math.log(Math.tan((90 + pt.lat) * Math.PI / 360)) * 6378137;
  return [Math.floor((x - X0) / (X1 - X0) * W), Math.floor((Y1 - y) / (Y1 - Y0) * H)];
}

// Rain at a point: mean of the 3×3 pixels around it (~3 km box).
function sample(f, pt) {
  if (!f.bytes || !pt) return null;
  const [cx, cy] = pixelOf(pt);
  let sum = 0, n = 0;
  for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
    const px = cx + dx, py = cy + dy;
    if (px < 0 || py < 0 || px >= W || py >= H) continue;
    sum += fromByte(f.bytes[py * W + px]); n++;
  }
  return n ? sum / n : null;
}

// ---------- motion between frames ----------
// Block matching on a quarter-resolution copy: for a grid of regions, find the
// shift that best maps frame A onto frame B, then smooth the vectors into a
// field. The shader warps both frames along it to draw in-between moments.

const GX = 14, GY = 15;    // flow grid
const BLOCK = 12;          // half block size, quarter pixels (~50 km on the ground)
const SEARCH = 3;          // max shift per 5 min, quarter pixels (~13 km, i.e. ~150 km/h)

// Quarter-resolution copy of a w × h frame (its size kept on the array).
function quarter(bytes, w = W, h = H) {
  const QW = w >> 2, QH = h >> 2;
  const q = new Uint8Array(QW * QH);
  for (let y = 0; y < QH; y++) for (let x = 0; x < QW; x++) {
    let s = 0;
    for (let dy = 0; dy < 4; dy++) {
      const row = (y * 4 + dy) * w + x * 4;
      s += bytes[row] + bytes[row + 1] + bytes[row + 2] + bytes[row + 3];
    }
    q[y * QW + x] = s >> 4;
  }
  return Object.assign(q, { QW, QH });
}

function estimateFlow(qa, qb) {
  const { QW, QH } = qa;
  const n = 2 * SEARCH + 1;
  const vx = new Float32Array(GX * GY), vy = new Float32Array(GX * GY);
  const known = new Uint8Array(GX * GY);
  const sad = new Float64Array(n * n);
  for (let gy = 0; gy < GY; gy++) for (let gx = 0; gx < GX; gx++) {
    const cx = Math.round((gx + 0.5) / GX * QW), cy = Math.round((gy + 0.5) / GY * QH);
    const x0 = Math.max(SEARCH, cx - BLOCK), x1 = Math.min(QW - SEARCH, cx + BLOCK);
    const y0 = Math.max(SEARCH, cy - BLOCK), y1 = Math.min(QH - SEARCH, cy + BLOCK);
    let wet = 0;
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) if (qa[y * QW + x] > 8) wet++;
    if (wet < 40) continue;
    for (let dy = -SEARCH; dy <= SEARCH; dy++) for (let dx = -SEARCH; dx <= SEARCH; dx++) {
      let s = 0;
      for (let y = y0; y < y1; y++) {
        const ra = y * QW, rb = (y + dy) * QW + dx;
        for (let x = x0; x < x1; x++) s += Math.abs(qa[ra + x] - qb[rb + x]);
      }
      sad[(dy + SEARCH) * n + dx + SEARCH] = s;
    }
    let bi = 0;
    for (let i = 1; i < sad.length; i++) if (sad[i] < sad[bi]) bi = i;
    const bx = bi % n, by = (bi / n) | 0;
    // Sub-pixel refinement: fit a parabola through the minimum and its neighbours.
    const refine = (m, c, p) => { const den = m - 2 * c + p; return den > 0 ? (m - p) / (2 * den) : 0; };
    let fx = bx - SEARCH, fy = by - SEARCH;
    if (bx > 0 && bx < n - 1) fx += refine(sad[by * n + bx - 1], sad[bi], sad[by * n + bx + 1]);
    if (by > 0 && by < n - 1) fy += refine(sad[(by - 1) * n + bx], sad[bi], sad[(by + 1) * n + bx]);
    const k = gy * GX + gx;
    vx[k] = fx; vy[k] = fy; known[k] = 1;
  }

  // Regions without rain take the median motion, then the field is smoothed.
  const med = (a) => { const s = a.filter((_, i) => known[i]).sort((p, q) => p - q); return s.length ? s[s.length >> 1] : 0; };
  const mx = med(vx), my = med(vy);
  for (let k = 0; k < GX * GY; k++) if (!known[k]) { vx[k] = mx; vy[k] = my; }
  for (let pass = 0; pass < 2; pass++) {
    const sx = vx.slice(), sy = vy.slice();
    for (let gy = 0; gy < GY; gy++) for (let gx = 0; gx < GX; gx++) {
      let ax = 0, ay = 0, c = 0;
      for (let j = -1; j <= 1; j++) for (let i = -1; i <= 1; i++) {
        const x = gx + i, y = gy + j;
        if (x < 0 || y < 0 || x >= GX || y >= GY) continue;
        ax += sx[y * GX + x]; ay += sy[y * GX + x]; c++;
      }
      vx[gy * GX + gx] = ax / c; vy[gy * GX + gx] = ay / c;
    }
  }

  // Pack as bytes: 128 = no motion, 16 steps per quarter pixel.
  const out = new Uint8Array(GX * GY * 4);
  for (let k = 0; k < GX * GY; k++) {
    out[k * 4] = Math.max(0, Math.min(255, Math.round(128 + vx[k] * 16)));
    out[k * 4 + 1] = Math.max(0, Math.min(255, Math.round(128 + vy[k] * 16)));
    out[k * 4 + 3] = 255;
  }
  return out;
}

function computeFlows(fr = state.frames, r = gpu, w = W, h = H) {
  for (let i = 0; i < fr.length - 1; i++) {
    const a = fr[i], b = fr[i + 1];
    if (a.flowTex || !a.bytes || !b.bytes) continue;
    a.q ??= quarter(a.bytes, w, h);
    b.q ??= quarter(b.bytes, w, h);
    a.flowTex = r.flowTexture(estimateFlow(a.q, b.q));
  }
}

// ---------- WebGL renderer ----------

// One renderer per radar grid (w × h): KNMI's, and DWD's for the map toggle.
function makeRenderer(W, H) {
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  const gl = canvas.getContext('webgl', { premultipliedAlpha: true, alpha: true, antialias: false });
  if (!gl) return { canvas, ok: false, frameTexture() {}, flowTexture() {}, draw() {}, drop() {}, setHole() {} };

  const compile = (type, src) => {
    const s = gl.createShader(type);
    gl.shaderSource(s, src); gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
    return s;
  };
  const prog = gl.createProgram();
  gl.attachShader(prog, compile(gl.VERTEX_SHADER, `
    attribute vec2 p;
    varying vec2 uv;
    void main() { uv = vec2(p.x * 0.5 + 0.5, 0.5 - p.y * 0.5); gl_Position = vec4(p, 0.0, 1.0); }`));
  gl.attachShader(prog, compile(gl.FRAGMENT_SHADER, `
    precision highp float;
    varying vec2 uv;
    uniform sampler2D a, b, flow, pal;
    uniform float t;
    uniform vec2 scale, px;
    uniform vec4 hole;   // u0, v0, u1, v1: an area left transparent (another layer draws it)
    // Small 4-tap blur, so real frames are as soft as blended in-between ones
    // and playback doesn't pulse in sharpness every 5 minutes.
    float soft(sampler2D s, vec2 p) {
      return 0.25 * (texture2D(s, p + vec2(px.x, px.y)).r + texture2D(s, p + vec2(-px.x, px.y)).r
                   + texture2D(s, p + vec2(px.x, -px.y)).r + texture2D(s, p - px).r);
    }
    void main() {
      if (uv.x > hole.x && uv.x < hole.z && uv.y > hole.y && uv.y < hole.w) { gl_FragColor = vec4(0.0); return; }
      // Rain at uv came from uv - f·t in frame A and is headed for uv + f·(1-t) in B.
      vec2 f = (texture2D(flow, uv).rg - 128.0 / 255.0) * scale;
      float va = soft(a, uv - f * t);
      float vb = soft(b, uv + f * (1.0 - t));
      float v = mix(va, vb, t);
      vec4 c = texture2D(pal, vec2(v * 255.0 / 256.0 + 0.5 / 256.0, 0.5));
      gl_FragColor = vec4(c.rgb * c.a, c.a);
    }`));
  gl.linkProgram(prog);
  gl.useProgram(prog);

  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
  const loc = gl.getAttribLocation(prog, 'p');
  gl.enableVertexAttribArray(loc);
  gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);

  const texture = (w, h, format, data, filter = gl.LINEAR) => {
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, format, w, h, 0, format, gl.UNSIGNED_BYTE, data);
    return tex;
  };

  const palTex = texture(256, 1, gl.RGBA, PALETTE);
  const still = texture(1, 1, gl.RGBA, new Uint8Array([128, 128, 0, 255]));
  const u = (n) => gl.getUniformLocation(prog, n);
  gl.uniform1i(u('a'), 0); gl.uniform1i(u('b'), 1); gl.uniform1i(u('flow'), 2); gl.uniform1i(u('pal'), 3);
  // Flow byte → uv offset: (byte-128)/16 quarter pixels × 4 → pixels → uv.
  gl.uniform2f(u('scale'), 255 * 4 / 16 / W, 255 * 4 / 16 / H);
  gl.uniform2f(u('px'), 0.75 / W, 0.75 / H);
  const uT = u('t'), uHole = u('hole');
  gl.uniform4f(uHole, 2, 2, 2, 2);
  gl.viewport(0, 0, W, H);

  return {
    canvas, ok: true,
    frameTexture: (bytes) => texture(W, H, gl.LUMINANCE, bytes),
    flowTexture: (bytes) => texture(GX, GY, gl.RGBA, bytes),
    drop: (tex) => tex && gl.deleteTexture(tex),
    setHole: (h) => gl.uniform4f(uHole, ...(h ?? [2, 2, 2, 2])),
    draw(a, b, flowTex, t) {
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      if (!a) return;
      const bind = (unit, tex) => { gl.activeTexture(gl.TEXTURE0 + unit); gl.bindTexture(gl.TEXTURE_2D, tex); };
      bind(0, a); bind(1, b || a); bind(2, flowTex || still); bind(3, palTex);
      gl.uniform1f(uT, b ? t : 0);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    },
  };
}

const gpu = makeRenderer(W, H);

// Draw the current timeline position, warping between the two nearest frames.
function drawFrames(r, fr) {
  if (!fr.length) return r.draw(null);
  const i = Math.min(Math.floor(state.pos), fr.length - 1);
  const t = state.pos - i;
  const a = fr[i], b = fr[i + 1];
  if (a?.tex && b?.tex && t > 0.001) r.draw(a.tex, b.tex, a.flowTex, t);
  else if (a?.tex && t <= 0.5) r.draw(a.tex);
  else if (b?.tex) r.draw(b.tex);
  else r.draw(a?.tex ?? null);
}

function drawRadar() {
  // The chosen source's own layer when it's loaded (DWD, or KNMI alone next
  // to the merged timeline); otherwise the timeline's frames rather than an
  // empty map. "Both": the merged frames (KNMI's grid) plus DWD's frames
  // around them, so the map covers both areas.
  const src = mapShown();
  const alt = src === 'dwd' ? dwd : src === 'knmi' && state.mix ? knmiAlone : null;
  const ready = (x) => !!(x?.renderer && x.frames.some((f) => f.tex));
  const useAlt = ready(alt);
  const around = src === 'both' && state.mixDwd && ready(dwd);
  gpu.canvas.style.visibility = useAlt ? 'hidden' : 'visible';
  for (const x of [dwd, knmiAlone]) {
    if (x.renderer) x.renderer.canvas.style.visibility = (useAlt && x === alt) || (around && x === dwd) ? 'visible' : 'hidden';
  }
  drawSat();
  drawFrames(useAlt ? alt.renderer : gpu, useAlt ? alt.frames : state.frames);
  if (around) drawFrames(dwd.renderer, dwd.frames);
  // Further-ahead forecasts fade in step with the reliability strip and the
  // clouds (smoothed confidence at the point).
  const n = useAlt || state.pos <= state.nowIdx ? null : confAt(state.pos);
  gpu.canvas.style.opacity = n == null ? 1 : trustOpacity(n, 0.35);
  if (dwd.renderer) dwd.renderer.canvas.style.opacity = around ? gpu.canvas.style.opacity : 1;
}

// The map's corner label: measured (past), now, or forecast, with the time.
function drawMode() {
  const el = $('mode'), fr = state.frames;
  el.hidden = !fr.length;
  if (!fr.length) return;
  const d = state.pos - state.nowIdx;
  const kind = Math.abs(d) < 0.01 ? 'now' : d < 0 ? 'past' : 'ahead';
  el.className = `mode ${kind}`;
  el.innerHTML = `${{ now: 'Now', past: 'Measured', ahead: 'Forecast' }[kind]} <span class="t">${hhmm(fr[0].t + state.pos * STEP)}</span>`;
}

let drawQueued = false;
function requestDraw() {
  if (drawQueued) return;
  drawQueued = true;
  requestAnimationFrame(() => { drawQueued = false; drawRadar(); drawMode(); drawWetDots(); render(); });
}

// ---------- map ----------

const BOUNDS = L.latLngBounds(
  L.CRS.EPSG3857.unproject(L.point(X0, Y0)),
  L.CRS.EPSG3857.unproject(L.point(X1, Y1)),
);

// An image overlay whose "image" is our WebGL canvas.
const CanvasOverlay = L.ImageOverlay.extend({
  _initImage() {
    const el = this._image = this._url;
    L.DomUtil.addClass(el, 'leaflet-image-layer');
    if (this._zoomAnimated) L.DomUtil.addClass(el, 'leaflet-zoom-animated');
    if (this.options.className) L.DomUtil.addClass(el, this.options.className);
    el.onselectstart = L.Util.falseFn;
    el.onmousemove = L.Util.falseFn;
  },
});

// Zoom: continuous (tiles are scaled between whole levels), room to zoom out
// to Western Europe on a phone. Trackpad pinches are handled below.
const map = L.map('map', {
  zoomControl: false, attributionControl: false,
  minZoom: 4, maxZoom: 12,
  zoomSnap: 0, zoomDelta: 0.5, wheelPxPerZoomLevel: 80,
})
  .setView([FALLBACK.lat, FALLBACK.lng], 8);
// Trackpad pinch in desktop browsers: zoom in proportion to the pinch, around
// the cursor, immediately. Chrome/Firefox report pinches as wheel events with
// ctrlKey; Safari as gesture events with a scale. Leaflet's wheel zoom is made
// for mouse-wheel clicks (it batches, caps and rounds), which loses the speed.
{
  const el = map.getContainer();
  el.addEventListener('wheel', (e) => {
    if (!e.ctrlKey) return;   // plain scrolling and mouse wheels: Leaflet
    e.preventDefault();
    e.stopPropagation();
    const step = e.deltaMode === 1 ? 0.05 : 0.012;   // lines vs pixels
    map.setZoomAround(map.mouseEventToContainerPoint(e), map.getZoom() - e.deltaY * step, { animate: false });
  }, { passive: false, capture: true });
  // iPhones fire gesture events too, next to the touch events Leaflet handles:
  // only use them on devices without a touchscreen (Macs).
  if (navigator.maxTouchPoints === 0) {
    let start = null;
    el.addEventListener('gesturestart', (e) => { e.preventDefault(); start = map.getZoom(); });
    el.addEventListener('gesturechange', (e) => {
      if (start == null) return;
      e.preventDefault();
      map.setZoomAround(map.mouseEventToContainerPoint(e), start + Math.log2(e.scale), { animate: false });
    });
    el.addEventListener('gestureend', () => { start = null; });
  }
}

map.createPane('labels');
map.getPane('labels').style.zIndex = 450;
map.getPane('labels').style.pointerEvents = 'none';
new CanvasOverlay(gpu.canvas, BOUNDS, { className: 'radar-frame', interactive: false }).addTo(map);

// Basemap: OpenFreeMap's vector tiles (OpenStreetMap data), drawn by MapLibre
// in our own colours, so the grey clouds don't vanish into a grey map. Land
// and water only, no roads or railways (borders are our own, below). Labels
// are a second, labels-only map in the labels pane, over clouds and radar.
// Without MapLibre (or if it fails), Esri's grey raster tiles as before.
const dark = matchMedia('(prefers-color-scheme: dark)');
const MAP_COLORS = {
  light: {   // sage
    land: '#E5EAE0', water: '#B3C9D6', wood: '#D6E0CF', park: '#D6E0CF', residential: '#DEE3D8',
    label: '#46534C', halo: '#EEF2EA', waterLabel: '#557385',
  },
  dark: {    // warm
    land: '#27231F', water: '#121B24', wood: '#24221C', park: '#24221C', residential: '#2C2823',
    label: '#B9AFA2', halo: '#1A1714', waterLabel: '#6A8296',
  },
};
const MAP_DROP = /^(highway|tunnel|bridge|railway|road|aeroway|airport|boundary|building|landcover_ice|landcover_glacier)/;
const MAP_ROLES = [
  [/^background$/, 'land', 'background-color'], [/^water$/, 'water', 'fill-color'], [/^waterway$/, 'water', 'line-color'],
  [/^landcover_wood$/, 'wood', 'fill-color'], [/^(park|landuse_park)$/, 'park', 'fill-color'],
  [/^landuse_residential$/, 'residential', 'fill-color'],
];
const mapStyles = {};
async function vectorStyles(isDark) {
  const name = isDark ? 'dark' : 'positron';
  mapStyles[name] ??= get(`https://tiles.openfreemap.org/styles/${name}`).then((r) => r.json());
  const s = structuredClone(await mapStyles[name]), c = MAP_COLORS[isDark ? 'dark' : 'light'];
  const layers = s.layers.filter((l) => !MAP_DROP.test(l.id));
  for (const l of layers) {
    for (const [re, role, prop] of MAP_ROLES) if (re.test(l.id)) l.paint = { ...l.paint, [prop]: c[role] };
    if (l.type === 'symbol') {
      l.paint = { ...l.paint, 'text-color': l.id.startsWith('water') ? c.waterLabel : c.label, 'text-halo-color': c.halo };
    }
  }
  return [{ ...s, layers: layers.filter((l) => l.type !== 'symbol') }, { ...s, layers: layers.filter((l) => l.type === 'symbol') }];
}

let baseLayers = [], baseGen = 0;
async function setBasemap() {
  const gen = ++baseGen;
  let next;
  try {
    if (!L.maplibreGL || !self.maplibregl) throw new Error('MapLibre not loaded');
    const [base, labels] = await vectorStyles(dark.matches);
    const gl = (style, pane) => L.maplibreGL({ style, pane, interactive: false, attributionControl: false });
    next = [gl(base, 'tilePane'), gl(labels, 'labels')];
  } catch (e) {
    console.warn('vector basemap unavailable, using Esri tiles', e);
    const canvas = `https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_${dark.matches ? 'Dark' : 'Light'}_Gray`;
    next = [
      L.tileLayer(`${canvas}_Base/MapServer/tile/{z}/{y}/{x}`),
      L.tileLayer(`${canvas}_Reference/MapServer/tile/{z}/{y}/{x}`, { pane: 'labels' }),
    ];
  }
  if (gen !== baseGen) return;
  baseLayers.forEach((l) => l.remove());
  baseLayers = next;
  baseLayers.forEach((l) => l.addTo(map));
}
setBasemap();
dark.addEventListener('change', setBasemap);

// Home country: everything outside the country you're in gets a light veil.
// The veil sits below the radar, so rain stays equally visible everywhere.
map.createPane('veil');
map.getPane('veil').style.zIndex = 350;
map.getPane('veil').style.pointerEvents = 'none';
map.createPane('home');                              // the home outline over clouds: above the borders
map.getPane('home').style.zIndex = 460;
map.getPane('home').style.pointerEvents = 'none';
const countries = fetch('countries.geojson').then((r) => r.json()).catch(() => null);
let homeLayers = [], homeName = null;

function inRing(ring, x, y) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j];
    if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

async function highlightCountry(pt) {
  const fc = await countries;
  if (!fc || state.point !== pt) return;
  const home = fc.features.find((f) => f.geometry.coordinates.some(([outer, ...holes]) =>
    inRing(outer, pt.lng, pt.lat) && !holes.some((h) => inRing(h, pt.lng, pt.lat))));
  if ((home?.properties.name ?? null) === homeName) return;
  homeName = home?.properties.name ?? null;
  homeLayers.forEach((l) => l.remove());
  homeLayers = [];
  if (!home) return;
  const css = getComputedStyle(document.documentElement);
  const flip = (ring) => ring.map(([x, y]) => [y, x]);
  const world = [[30, -40], [30, 50], [75, 50], [75, -40]];
  const outline = home.geometry.coordinates.map(([outer]) => flip(outer));
  // Over clouds the veil hardly shows (and is lighter, so clouds abroad still
  // read): the home outline is cased instead, a wide dark line with a light
  // one inside, over the other borders (which are quieter then).
  const line = (pane, color, weight, opacity) => L.polygon(outline, { pane, fill: false, color, weight, opacity, interactive: false });
  homeLayers = [
    L.polygon([world, ...outline], {
      pane: 'veil', stroke: false, fillColor: css.getPropertyValue('--sky').trim(), fillOpacity: sat.on ? 0.3 : 0.55, interactive: false,
    }),
    ...(sat.on
      ? [line('home', css.getPropertyValue('--ink').trim(), 5, dark.matches ? 0.8 : 0.6), line('home', css.getPropertyValue('--paper').trim(), 1.8, 0.95)]
      : [line('veil', css.getPropertyValue('--muted').trim(), 1.2, 0.6)]),
  ];
  homeLayers.forEach((l) => l.addTo(map));
}
dark.addEventListener('change', () => { homeName = null; if (state.point) highlightCountry(state.point); });

// Country borders and coasts (Natural Earth), drawn over the radar: the dark
// basemap's own borders are barely visible.
let bordersLayer = null;
const borders = fetch('borders.geojson').then((r) => r.json()).catch(() => null);
async function drawBorders() {
  const geo = await borders;
  if (!geo) return;
  bordersLayer?.remove();
  const css = getComputedStyle(document.documentElement);
  const line = (style) => L.geoJSON(geo, { pane: 'labels', interactive: false, style });
  // Over clouds: a faint halo under a darker line (grey borders vanish on grey
  // cloud), kept quieter than the home country's cased outline.
  bordersLayer = sat.on
    ? L.layerGroup([
      line({ color: css.getPropertyValue('--sky').trim(), weight: 2.5, opacity: 0.35 }),
      line({ color: css.getPropertyValue('--ink').trim(), weight: 0.8, opacity: dark.matches ? 0.55 : 0.4 }),
    ]).addTo(map)
    : line({ color: css.getPropertyValue('--muted').trim(), weight: 1, opacity: dark.matches ? 0.85 : 0.6 }).addTo(map);
}
drawBorders();
dark.addEventListener('change', drawBorders);

// Radar coverage: outside the area the radars see there is no data, which must
// not look like "dry". Hatched, under the radar layer like the country veil.
let coverageLayers = [], coverageKey = '';

function showCoverage() {
  const src = mapShown();
  drawCoverage(src === 'dwd' ? state.coverage.dwd : src === 'both' ? state.coverage.both ?? state.coverage.knmi : state.coverage.knmi);
}

// ring: one [lat, lon] ring, or several (exteriors and holes, even-odd).
function drawCoverage(ring) {
  if (!ring?.length) return;
  const rings = typeof ring[0][0] === 'number' ? [ring] : ring;
  const key = `${rings.length}|${rings[0].length}|${rings[0][0]}|${dark.matches}|${sat.on}`;
  if (key === coverageKey) return;
  coverageKey = key;
  coverageLayers.forEach((l) => l.remove());
  const css = getComputedStyle(document.documentElement);
  const world = [[-85, -180], [-85, 180], [85, 180], [85, -180]];
  coverageLayers = [
    L.polygon([world, ...rings], { pane: 'veil', stroke: false, fillColor: 'url(#nodata-hatch)', fillOpacity: 1, interactive: false }),
    // Over clouds the edge needs a light halo under a darker line to stand out.
    ...(sat.on ? [L.polygon(rings, { pane: 'veil', fill: false, color: '#fff', weight: 4, opacity: 0.8, interactive: false })] : []),
    L.polygon(rings, {
      pane: 'veil', fill: false, color: sat.on ? css.getPropertyValue('--ink').trim() : css.getPropertyValue('--muted').trim(),
      weight: sat.on ? 1.6 : 1, opacity: sat.on ? 0.9 : 0.6, dashArray: '4 3', interactive: false,
    }),
  ];
  coverageLayers.forEach((l) => l.addTo(map));
  // The hatch pattern has to live in the same SVG as the polygon.
  const svg = map.getRenderer(coverageLayers[0])._container;
  svg.querySelector('#nodata-hatch')?.parentNode.remove();
  const defs = document.createElementNS('http://www.w3.org/2000/svg', 'defs');
  defs.innerHTML = `<pattern id="nodata-hatch" width="7" height="7" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
    <rect width="7" height="7" fill="${css.getPropertyValue('--sky').trim()}" fill-opacity="${sat.on ? 0 : 0.6}"/>
    <line x1="0" y1="0" x2="0" y2="7" stroke="${css.getPropertyValue('--muted').trim()}" stroke-width="1.5" stroke-opacity="0.35"/></pattern>`;
  svg.insertBefore(defs, svg.firstChild);
}
dark.addEventListener('change', () => showCoverage());

const marker = L.marker([FALLBACK.lat, FALLBACK.lng], {
  icon: L.divIcon({ className: 'here', iconSize: [14, 14] }),
  keyboard: false, interactive: false,
});

map.on('click', (e) => {
  setPoint({ lat: e.latlng.lat, lng: e.latlng.lng, label: `Pinned ${e.latlng.lat.toFixed(2)}, ${e.latlng.lng.toFixed(2)}` }, false);
  $('locate').hidden = false;
});

// ---------- location ----------

function setPoint(pt, recenter) {
  state.point = pt;
  marker.setLatLng([pt.lat, pt.lng]).addTo(map);
  if (recenter) map.setView([pt.lat, pt.lng], 8);
  $('place').textContent = pt.label;
  state.observed = new Map();
  loadObserved();
  loadDwdPoint();
  loadSunForecast();
  loadBuienradar(true);
  highlightCountry(pt);
  render();
}

function locate() {
  if (!navigator.geolocation) return useFallback('This browser has no location access.');
  // The geolocation timeout only starts once permission is granted, so show
  // De Bilt meanwhile if the permission prompt goes unanswered.
  const waiting = setTimeout(() => { if (!state.point) useFallback('Waiting for location access. Showing De Bilt until then.'); }, 6000);
  navigator.geolocation.getCurrentPosition(
    (p) => {
      clearTimeout(waiting);
      showStatus('');
      $('locate').hidden = true;
      setPoint({ lat: p.coords.latitude, lng: p.coords.longitude, label: 'Your location' }, true);
    },
    (err) => {
      clearTimeout(waiting);
      // Browsers give no second prompt once location is denied, so say where to fix it.
      const why = {
        1: 'Location is blocked, so this shows De Bilt. Tap the map to pick a spot, or allow it (iPhone: Settings → Privacy & Security → Location Services → your browser).',
        2: 'Your location isn’t available right now, so this shows De Bilt. Tap the map to pick a spot.',
        3: 'Finding your location took too long, so this shows De Bilt. Try “Use my location” again, or tap the map.',
      }[err.code] ?? 'Location is off, so this shows De Bilt. Tap the map to pick a spot.';
      useFallback(why);
    },
    { enableHighAccuracy: false, timeout: 10000, maximumAge: 10 * 60e3 },
  );
}

function useFallback(msg) {
  setPoint({ ...FALLBACK, label: `${FALLBACK.name} (location off)` }, true);
  $('locate').hidden = false;
  showStatus(msg);
}

$('locate').addEventListener('click', locate);

// Refresh: there's no browser reload in a home-screen app. Re-fetch the app's
// own files past the browser cache (so a new version shows up right away),
// forget the stored data list (so data is checked now), then reload.
$('reload').addEventListener('click', async () => {
  $('reload').classList.add('spinning');
  await Promise.all(['./', 'app.js', 'style.css', 'countries.geojson', 'borders.geojson', 'manifest.webmanifest']
    .map((u) => fetch(u, { cache: 'reload' }).catch(() => {})));
  store.set('plan', null);
  location.reload();
});

// ---------- loading ----------

function showStatus(msg) {
  $('status').textContent = msg;
  $('status').hidden = !msg;
}
$('status').addEventListener('click', () => showStatus(''));   // tap to dismiss

const hhmm = (t) => new Date(t).toLocaleTimeString('nl-NL', { hour: '2-digit', minute: '2-digit' });

async function loadObserved() {
  const pt = state.point;
  // The job's frames carry exact values; only WMS frames need the point query.
  if (!pt || !state.t0 || state.src !== 'wms') return;
  // Same spot (to ~100 m) and same latest frame: the stored series is still exact.
  const key = `${pt.lat.toFixed(3)},${pt.lng.toFixed(3)}|${state.t0}`;
  const kept = store.get('observed');
  if (kept?.key === key) { state.observed = new Map(kept.series); render(); return; }
  try {
    const series = await observedSeries(pt, state.t0 - PAST * STEP, state.t0);
    store.set('observed', { key, series: [...series] });
    if (state.point === pt) { state.observed = series; render(); }
  } catch (e) {
    console.warn('observed series failed', e);
  }
}

// ---------- Buienradar comparison ----------
// Buienradar's own point forecast, drawn as a thin line over the KNMI curve.
// Their feed terms: free use with credit and a link to buienradar.nl (footer).

const BUIENRADAR = 'https://graphdata.buienradar.nl/2.0/forecast/geo/RainHistoryForecast';
const br = { key: null, at: 0, series: new Map() };

async function loadBuienradar(force) {
  const pt = state.point;
  if (!pt) return;
  const key = `${pt.lat.toFixed(2)},${pt.lng.toFixed(2)}`;
  if (!force && br.key === key && Date.now() - br.at < 4 * 60e3) return;
  try {
    const res = await fetch(`${BUIENRADAR}?lat=${pt.lat.toFixed(2)}&lon=${pt.lng.toFixed(2)}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const d = await res.json();
    if (state.point !== pt) return;
    br.key = key;
    br.at = Date.now();
    br.series = new Map(d.forecasts.map((f) => [Date.parse(`${f.utcdatetime}Z`), f.precipitation]));
    render();
  } catch (e) {
    console.warn('Buienradar unavailable', e);
  }
}

// ---------- DWD ----------
// DWD's nowcast (job/dwd.py) for the Netherlands window at ~1 km: the forecast
// (+5 … +120 min) stacked in one image, plus each run's analysis kept as an
// observed frame for the past hour. 255 = no data (DWD covers only the east).
// Feeds the comparison line on the graph and, when switched on, the map.

const dwd = { key: null, meta: null, fc: null, obs: new Map(), frames: [], built: new Map(), renderer: null, overlay: null };

async function greyImage(url) {
  const blob = await cachedBlob(url);
  const png = await pngBytes(blob).catch(() => null);
  if (png) return png.bytes;
  const img = await createImageBitmap(blob, { colorSpaceConversion: 'none', premultiplyAlpha: 'none' });
  const ctx = new OffscreenCanvas(img.width, img.height).getContext('2d', { willReadFrequently: true });
  ctx.drawImage(img, 0, 0);
  const d = ctx.getImageData(0, 0, img.width, img.height).data;
  const bytes = new Uint8Array(img.width * img.height);
  for (let i = 0; i < bytes.length; i++) bytes[i] = d[i * 4];
  return bytes;
}

async function loadDwd(meta) {
  if (!meta?.fc) return;
  const key = [meta.fc, ...meta.obs.map((o) => o.file), ...(meta.map?.fc ?? [])].join();
  if (key === dwd.key) return;
  try {
    const [fc, ...obs] = await Promise.all([meta.fc, ...meta.obs.map((o) => o.file)].map((f) => greyImage(meta.base + f)));
    Object.assign(dwd, { key, meta, fc, obs: new Map(meta.obs.map((o, i) => [Date.parse(o.t), obs[i]])) });
    state.coverage.dwd = meta.map?.coverage ?? null;
    $('src-dwd').hidden = false;
    syncDwdFrames();
    syncSourceButtons();
    if (mapShown() === 'dwd') showCoverage();
    loadDwdPoint();
    render();
  } catch (e) {
    console.warn('DWD unavailable', e);
  }
}

// DWD's window image (observed or forecast) for time t, or null.
function dwdWindow(t) {
  const m = dwd.meta;
  if (!m || !dwd.fc) return null;
  const ref = Date.parse(m.ref);
  if (t <= ref) return dwd.obs.get(t) ?? null;
  const i = Math.round((t - ref) / STEP) - 1;
  return i >= 0 && i < 24 ? dwd.fc.subarray(i * m.w * m.h, (i + 1) * m.w * m.h) : null;
}

// DWD's values at the point: time → mm/h (no entries where DWD has no data).
function dwdSeries(pt) {
  const out = new Map();
  const m = dwd.meta;
  if (!m || !dwd.fc || !pt) return out;
  const [px, py] = pixelOf(pt);
  const ax = px - m.x0, ay = py - m.y0;
  if (ax < 0 || ay < 0 || ax >= m.w || ay >= m.h) return out;
  for (const f of state.frames) {
    const win = dwdWindow(f.t);
    const b = win?.[ay * m.w + ax];
    if (b != null && b !== 255) out.set(f.t, fromByte(b));
  }
  return out;
}

// Outside KNMI's grid (the merged timeline's), only DWD's whole-area frames
// (meta.map, its own grid) reach the point (e.g. Berlin), so the graph reads
// those. Each frame's value at the point is read once and kept, not the frame.
const dwdPt = { key: null, vals: new Map(), pending: false };   // file → mm/h (null: no data)

function offGrid(pt) {
  const [x, y] = pixelOf(pt);
  return x < 1 || y < 1 || x >= W - 1 || y >= H - 1;
}

function dwdMapFile(t) {
  const m = dwd.meta?.map;
  if (!m) return null;
  const ref = Date.parse(dwd.meta.ref);
  if (t <= ref) return m.obs.find((o) => Date.parse(o.t) === t)?.file ?? null;
  return m.fc[Math.round((t - ref) / STEP) - 1] ?? null;
}

function loadDwdPoint() {
  const pt = state.point, m = dwd.meta?.map;
  if (!pt || !m || !offGrid(pt)) return;
  const x = pt.lng * 20037508.34 / 180;
  const y = Math.log(Math.tan((90 + pt.lat) * Math.PI / 360)) * 6378137;
  const cx = Math.floor((x - m.x0) / (m.x1 - m.x0) * m.w), cy = Math.floor((m.y1 - y) / (m.y1 - m.y0) * m.h);
  const key = `${dwd.meta.base}|${cx},${cy}`;
  if (dwdPt.key !== key) Object.assign(dwdPt, { key, vals: new Map() });
  if (cx < 1 || cy < 1 || cx >= m.w - 1 || cy >= m.h - 1) return;
  for (const f of state.frames) {
    const file = dwdMapFile(f.t);
    if (!file || dwdPt.vals.has(file)) continue;
    dwdPt.vals.set(file, undefined);   // loading
    greyImage(dwd.meta.base + file).then((bytes) => {
      if (dwdPt.key !== key) return;
      let sum = 0, n = 0;   // 3×3 mean, like sample()
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const b = bytes[(cy + dy) * m.w + cx + dx];
        if (b !== 255) { sum += fromByte(b); n++; }
      }
      dwdPt.vals.set(file, n ? sum / n : null);
      if (!dwdPt.pending) {
        dwdPt.pending = true;
        requestAnimationFrame(() => { dwdPt.pending = false; render(); });
      }
    }).catch((e) => { dwdPt.vals.delete(file); console.warn('DWD frame unavailable', file, e); });
  }
}

// DWD's whole area on the map: its own grid and canvas (meta.map from the
// job), one image per step, on the same timeline as KNMI's frames. Loaded and
// built only while the DWD view is on.
function syncDwdFrames() {
  const m = dwd.meta?.map;
  const src = mapShown();
  if (!m || !(src === 'dwd' || (src === 'both' && state.mixDwd))) return;
  if (!dwd.renderer || dwd.renderer.w !== m.w || dwd.renderer.h !== m.h) {
    dwd.overlay?.remove();
    dwd.renderer = Object.assign(makeRenderer(m.w, m.h), { w: m.w, h: m.h });
    const bounds = L.latLngBounds(L.CRS.EPSG3857.unproject(L.point(m.x0, m.y0)), L.CRS.EPSG3857.unproject(L.point(m.x1, m.y1)));
    dwd.overlay = new CanvasOverlay(dwd.renderer.canvas, bounds, { className: 'radar-frame', interactive: false }).addTo(map);
    dwd.built = new Map();
  }
  // In "Both" the merged frames cover KNMI's grid; DWD draws only around it.
  const ux = (x) => (x - m.x0) / (m.x1 - m.x0), vy = (y) => (m.y1 - y) / (m.y1 - m.y0);
  dwd.renderer.setHole(src === 'both' ? [ux(X0), vy(Y1), ux(X1), vy(Y0)] : null);
  const ref = Date.parse(dwd.meta.ref);
  const obs = new Map(m.obs.map((o) => [Date.parse(o.t), o.file]));
  const keep = new Map();
  dwd.frames = state.frames.map((f) => {
    const i = Math.round((f.t - ref) / STEP);
    const file = f.t <= ref ? obs.get(f.t) : m.fc[i - 1];
    if (!file) return { t: f.t };
    const fr = dwd.built.get(file) ?? { t: f.t, file };
    keep.set(file, fr);
    return fr;
  });
  for (const [file, fr] of dwd.built) {
    if (!keep.has(file)) { dwd.renderer.drop(fr.tex); dwd.renderer.drop(fr.flowTex); }
  }
  dwd.built = keep;
  for (const fr of dwd.frames) { dwd.renderer.drop(fr.flowTex); fr.flowTex = null; }
  // Load what's missing; no data (255) is transparent, the hatching shows it.
  for (const fr of dwd.frames.filter((x) => x.file && !x.bytes && !x.loading)) {
    fr.loading = true;
    greyImage(dwd.meta.base + fr.file).then((bytes) => {
      for (let i = 0; i < bytes.length; i++) if (bytes[i] === 255) bytes[i] = 0;
      fr.bytes = bytes;
      fr.tex = dwd.renderer.frameTexture(bytes);
      computeFlows(dwd.frames, dwd.renderer, m.w, m.h);
      requestDraw();
    }).catch((e) => console.warn('DWD frame unavailable', fr.file, e)).finally(() => { fr.loading = false; });
  }
  computeFlows(dwd.frames, dwd.renderer, m.w, m.h);
  requestDraw();
}

// ---------- KNMI alone ----------
// With the merged timeline, KNMI's own frames are a map option (own canvas on
// the same grid, loaded only while shown), and KNMI's forecast for the
// Netherlands window (one stacked image, like DWD's) gives its value at the
// point for the readout.

const knmiAlone = { meta: null, win: null, frames: [], built: new Map(), renderer: null, overlay: null };

async function loadKnmi(meta) {
  knmiAlone.meta = meta;
  if (!meta) { knmiAlone.win = null; return; }
  syncKnmiFrames();
  if (knmiAlone.win?.file === meta.win) return;
  try {
    const bytes = await greyImage(DATA + meta.win);
    knmiAlone.win = { file: meta.win, ref: Date.parse(meta.ref), bytes };
    render();
  } catch (e) {
    console.warn('KNMI window unavailable', e);
  }
}

// KNMI's forecast at the point: time → mm/h (no entries outside its coverage).
function knmiSeries(pt) {
  const out = new Map(), k = knmiAlone.win, m = knmiAlone.meta?.geom;
  if (!k || !pt || !m) return out;
  const [px, py] = pixelOf(pt);
  const ax = px - m.x0, ay = py - m.y0;
  if (ax < 0 || ay < 0 || ax >= m.w || ay >= m.h) return out;
  for (const f of state.frames) {
    const i = Math.round((f.t - k.ref) / STEP) - 1;
    if (i < 0 || (i + 1) * m.w * m.h > k.bytes.length) continue;
    const b = k.bytes[i * m.w * m.h + ay * m.w + ax];
    if (b !== 255) out.set(f.t, fromByte(b));
  }
  return out;
}

function syncKnmiFrames() {
  const m = knmiAlone.meta;
  if (mapShown() !== 'knmi' || !state.mix || !m) return;
  if (!knmiAlone.renderer) {
    knmiAlone.renderer = makeRenderer(W, H);
    knmiAlone.overlay = new CanvasOverlay(knmiAlone.renderer.canvas, BOUNDS, { className: 'radar-frame', interactive: false }).addTo(map);
  }
  const files = new Map([...m.obs, ...m.fc].map((e) => [Date.parse(e.t), e.file]));
  const keep = new Map();
  knmiAlone.frames = state.frames.map((f) => {
    const file = files.get(f.t);
    if (!file) return { t: f.t };
    const fr = knmiAlone.built.get(file) ?? { t: f.t, file };
    keep.set(file, fr);
    return fr;
  });
  for (const [file, fr] of knmiAlone.built) {
    if (!keep.has(file)) { knmiAlone.renderer.drop(fr.tex); knmiAlone.renderer.drop(fr.flowTex); }
  }
  knmiAlone.built = keep;
  for (const fr of knmiAlone.frames) { knmiAlone.renderer.drop(fr.flowTex); fr.flowTex = null; }
  for (const fr of knmiAlone.frames.filter((x) => x.file && !x.bytes && !x.loading)) {
    fr.loading = true;
    greyImage(DATA + fr.file).then((bytes) => {
      fr.bytes = bytes;
      fr.tex = knmiAlone.renderer.frameTexture(bytes);
      computeFlows(knmiAlone.frames, knmiAlone.renderer);
      requestDraw();
    }).catch((e) => console.warn('KNMI frame unavailable', fr.file, e)).finally(() => { fr.loading = false; });
  }
  computeFlows(knmiAlone.frames, knmiAlone.renderer);
  requestDraw();
}

// Map toggle: Both (KNMI and DWD merged, default), KNMI or DWD. It changes
// the map only; the graph and headline always use the timeline (merged when
// available). Remembered per device.
function setMapSource(src) {
  state.mapSource = ['both', 'knmi', 'dwd'].includes(src) ? src : 'both';
  store.set('mapsrc', state.mapSource);
  syncSourceButtons();
  syncDwdFrames();
  syncKnmiFrames();
  showCoverage();
  requestDraw();
}

// What the map can show right now: without a merged timeline, "Both" is KNMI;
// DWD only once its frames are listed.
function mapShown() {
  const s = state.mapSource;
  if (s === 'dwd') return dwd.meta ? 'dwd' : state.mix ? 'both' : 'knmi';
  if (s === 'both') return state.mix ? 'both' : 'knmi';
  return 'knmi';
}

function syncSourceButtons() {
  const shown = mapShown();
  for (const b of document.querySelectorAll('.source button')) {
    if (b.dataset.src === 'both') b.hidden = !state.mix;
    b.setAttribute('aria-pressed', String(b.dataset.src === shown));
  }
}
for (const b of document.querySelectorAll('.source button')) {
  b.addEventListener('click', () => setMapSource(b.dataset.src));
}

// ---------- sky: clouds from satellite, and measured sunshine ----------
// Radar only sees falling rain: a grey drizzly day and a sunny day with passing
// showers can look the same on it. job/sky.py publishes a cloud field from
// satellite (every 10 minutes, ~10–20 minutes behind) and KNMI stations'
// sunshine minutes over the last hour.

map.createPane('sat');
map.getPane('sat').style.zIndex = 300;   // over the basemap, under the veil and the radar
map.getPane('sat').style.pointerEvents = 'none';
const sat = { on: false, list: [], motion: null, bounds: null, r: null, overlay: null, textures: new Map() };

// Cloud fields (job/sky.py): one grid for a wide area, every 10 minutes, each
// with its motion towards the next; the newest drifts on along the latest
// motion (a short cloud forecast). Drawn here, the same way day and night.
function syncSat(block) {
  const b = block?.bbox;
  sat.bounds = b ? L.latLngBounds(L.CRS.EPSG3857.unproject(L.point(b[0], b[1])), L.CRS.EPSG3857.unproject(L.point(b[2], b[3]))) : null;
  if (sat.overlay && sat.bounds) sat.overlay.setBounds(sat.bounds);
  sat.list = (block?.frames ?? []).filter((e) => e.file).map((e) => ({ t: Date.parse(e.t), url: DATA + e.file, flow: e.flow ? DATA + e.flow : null }));
  sat.motion = block?.motion ? DATA + block.motion : null;
  $('clouds').hidden = !sat.list.length;
  const keep = new Set([...sat.list.flatMap((e) => [e.url, e.flow]), sat.motion]);
  for (const [u, x] of sat.textures) {
    if (!keep.has(u)) { sat.r?.drop(x.tex); sat.textures.delete(u); }
  }
  loadSat();
  requestDraw();
}

function makeCloudRenderer() {
  const canvas = document.createElement('canvas');
  const gl = canvas.getContext('webgl', { premultipliedAlpha: true, alpha: true, antialias: false });
  if (!gl) return null;
  const compile = (type, src) => {
    const sh = gl.createShader(type);
    gl.shaderSource(sh, src); gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(sh));
    return sh;
  };
  const prog = gl.createProgram();
  gl.attachShader(prog, compile(gl.VERTEX_SHADER, `
    attribute vec2 p;
    varying vec2 uv;
    void main() { uv = vec2(p.x * 0.5 + 0.5, 0.5 - p.y * 0.5); gl_Position = vec4(p, 0.0, 1.0); }`));
  gl.attachShader(prog, compile(gl.FRAGMENT_SHADER, `
    precision highp float;
    varying vec2 uv;
    uniform sampler2D a, b, flow;
    uniform float s, k, alpha;
    uniform bool between;
    uniform vec2 scale;
    uniform vec3 low, high;
    float at(sampler2D t, vec2 q) {
      if (q.x < 0.0 || q.y < 0.0 || q.x > 1.0 || q.y > 1.0) return 0.0;
      return texture2D(t, q).r;
    }
    vec2 motion(vec2 q) { return (texture2D(flow, q).rg - 128.0 / 255.0) * scale; }   // uv per 10 min
    void main() {
      float f;
      if (between) {
        vec2 m = motion(uv) * k;   // over the step between the fields
        f = mix(at(a, uv - m * s), at(b, uv + m * (1.0 - s)), s);
      } else {
        // Drift: trace back along the motion in 10-minute steps.
        vec2 q = uv;
        float n = ceil(k), dk = k / max(n, 1.0);
        for (int i = 0; i < 18; i++) {
          if (float(i) >= n) break;
          q -= motion(q) * dk;
        }
        f = at(a, q);
      }
      // Field → look: clear below ~0.15; cloud from grey (low, warm) to white
      // (high, cold), denser cloud more opaque.
      float d = clamp((f - 0.55) / 0.45, 0.0, 1.0);
      float op = smoothstep(0.15, 0.55, f) * (0.55 + 0.25 * d) * alpha;   // the map shows through even thick cloud
      gl_FragColor = vec4(mix(low, high, d) * op, op);
    }`));
  gl.linkProgram(prog);
  gl.useProgram(prog);
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
  const loc = gl.getAttribLocation(prog, 'p');
  gl.enableVertexAttribArray(loc);
  gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
  gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);   // field and motion are raw values
  const u = (n) => gl.getUniformLocation(prog, n);
  gl.uniform1i(u('a'), 0); gl.uniform1i(u('b'), 1); gl.uniform1i(u('flow'), 2);
  const texture = (src) => {
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    for (const [p, v] of [[gl.TEXTURE_MIN_FILTER, gl.LINEAR], [gl.TEXTURE_MAG_FILTER, gl.LINEAR], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_2D, p, v);
    if (src instanceof Uint8Array) gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, src);
    else gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, src);
    return tex;
  };
  const still = texture(new Uint8Array([128, 128, 0, 255]));
  return {
    canvas,
    texture,
    drop: (tex) => tex && gl.deleteTexture(tex),
    // a, b: fields; flow: motion per 10 minutes; s: 0..1 between a and b;
    // k: the step in tens of minutes (no b: drift from a).
    draw({ a, b, flow, s = 0, k = 0, alpha = 1, w, h }) {
      if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; gl.viewport(0, 0, w, h); }
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      if (!a) return;
      const bind = (unit, tex) => { gl.activeTexture(gl.TEXTURE0 + unit); gl.bindTexture(gl.TEXTURE_2D, tex); };
      bind(0, a); bind(1, b || a); bind(2, flow || still);
      gl.uniform2f(u('scale'), 255 / 4 / w, 255 / 4 / h);   // motion bytes: 128 = none, 4 steps per pixel
      gl.uniform1f(u('s'), s); gl.uniform1f(u('k'), k); gl.uniform1f(u('alpha'), alpha);
      gl.uniform1i(u('between'), b ? 1 : 0);
      const [lo, hi] = dark.matches ? [[0.5, 0.54, 0.58], [0.9, 0.92, 0.94]] : [[0.56, 0.6, 0.65], [0.9, 0.92, 0.95]];
      gl.uniform3f(u('low'), ...lo); gl.uniform3f(u('high'), ...hi);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    },
  };
}

// All of the hour's fields are loaded at once, so they're there by the time
// the timeline reaches them.
function loadSat() {
  if (!sat.on || !sat.bounds || !sat.list.length) return;
  if (!sat.r) {
    sat.r = makeCloudRenderer();
    if (!sat.r) return;
    sat.overlay = new CanvasOverlay(sat.r.canvas, sat.bounds, { pane: 'sat', interactive: false }).addTo(map);
  }
  for (const u of [...sat.list.flatMap((e) => [e.url, e.flow]), sat.motion]) {
    if (!u || sat.textures.has(u)) continue;
    const x = { tex: null };
    sat.textures.set(u, x);
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      if (sat.textures.get(u) !== x) return;
      x.tex = sat.r.texture(img);
      x.w = img.naturalWidth; x.h = img.naturalHeight;
      requestDraw();
    };
    img.onerror = () => sat.textures.delete(u);
    img.src = u;
  }
}
dark.addEventListener('change', requestDraw);

// After now, drifted clouds dim gently with the reliability strip under the
// graph (today's forecasts at the point; a stand-in, as both are drift
// forecasts of the same weather), by at most CLOUD_DIM. Without reliability:
// by time since the field.
const CLOUD_DIM = 0.3;
const driftAlpha = (min) => (min <= 30 ? 1 : Math.max(1 - CLOUD_DIM, 1 - (min - 30) / 120 * CLOUD_DIM));

function drawSat() {
  const label = $('clouds-time');
  const on = sat.on && sat.r && sat.list.length && state.frames.length;
  if (sat.overlay) sat.overlay.getElement().style.display = on ? '' : 'none';
  if (!on) { label.textContent = ''; return; }
  const t = state.frames[0].t + state.pos * STEP;
  const tex = (u) => (u ? sat.textures.get(u)?.tex ?? null : null);
  const imgs = sat.list.filter((e) => tex(e.url));
  if (!imgs.length) { label.textContent = ''; return sat.r.draw({ a: null, w: 1, h: 1 }); }
  const { w, h } = sat.textures.get(imgs[0].url);
  const n = state.pos <= state.nowIdx ? 1 : confAt(state.pos);
  const fade = n == null ? null : 1 - CLOUD_DIM * (1 - n);
  const i = imgs.findLastIndex((e) => e.t <= t);
  const a = imgs[Math.max(0, i)], b = i >= 0 ? imgs[i + 1] : null;
  if (i < 0) {
    sat.r.draw({ a: tex(a.url), w, h });
    label.textContent = hhmm(a.t);
  } else if (b) {
    const s = (t - a.t) / (b.t - a.t);
    sat.r.draw({ a: tex(a.url), b: tex(b.url), flow: tex(a.flow), s, k: (b.t - a.t) / 6e5, w, h });
    label.textContent = hhmm(s > 0.5 ? b.t : a.t);
  } else {
    const min = (t - a.t) / 60e3;
    sat.r.draw({ a: tex(a.url), flow: tex(sat.motion), k: min / 10, alpha: fade ?? driftAlpha(min), w, h });
    label.textContent = min < 5 ? hhmm(a.t) : `${hhmm(a.t)}, drifted`;
  }
}

function setClouds(on) {
  sat.on = on;
  store.set('clouds', on);
  $('clouds').setAttribute('aria-pressed', String(on));
  loadSat();
  homeName = null;
  homeLayers.forEach((l) => l.remove());
  homeLayers = [];
  if (state.point) highlightCountry(state.point);
  drawBorders();
  showCoverage();   // over clouds, no-radar areas get only the hatch lines
  requestDraw();
}
$('clouds').addEventListener('click', () => setClouds(!sat.on));

// Sun height in degrees, to leave out the night and the lowest sun.
function sunElevation(t, lat, lng) {
  const d = new Date(t);
  const day = (Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - Date.UTC(d.getUTCFullYear(), 0, 0)) / 864e5;
  const h = d.getUTCHours() + d.getUTCMinutes() / 60;
  const rad = Math.PI / 180;
  const decl = 23.44 * rad * Math.sin(2 * Math.PI / 365 * (day - 81));
  const ha = (h + lng / 15 - 12) * 15 * rad;
  return Math.asin(Math.sin(lat * rad) * Math.sin(decl) + Math.cos(lat * rad) * Math.cos(decl) * Math.cos(ha)) / rad;
}

const SUN_KM = 30;   // farther than this, a station says little about the sky here

// Measured sunshine near the point: the nearest station that records it, as
// [{t, v}] per 10 minutes ending at t (v = share of the time in sunshine,
// null at night).
function sunSeries(pt) {
  if (!pt || !state.frames.length) return null;
  if (DEMO) {
    const pts = [];
    for (let k = 6; k >= 1; k--) {
      const t = state.t0 - (k - 1) * 10 * 60e3, m = (t - state.t0) / 60e3;
      const wet = Math.max(...[0, 2.5, 5, 7.5, 10].map((d) => DEMO.rain(m - d)));
      pts.push({ t, v: Math.max(0, Math.min(1, 1 - wet * 2 + (DEMO.grey ? -1 : 0))) });
    }
    return { name: 'De Bilt', pts };
  }
  const s = state.sun;
  if (!s?.stations) return null;
  const km = (lat, lng) => Math.hypot((lat - pt.lat) * 111.2, (lng - pt.lng) * 111.2 * Math.cos(pt.lat * Math.PI / 180));
  let best = null;
  s.stations.forEach(([, name, lat, lng], k) => {
    const d = km(lat, lng);
    if (d <= SUN_KM && s.ss[k].some((v) => v != null) && (!best || d < best.d)) best = { name: shortName(name), lat, lng, d, k };
  });
  if (!best) return null;
  const pts = s.t.map((ts, j) => {
    const t = Date.parse(ts), v = s.ss[best.k][j];
    const day = sunElevation(t - 5 * 60e3, best.lat, best.lng) > 3;
    return { t, v: v == null || !day ? null : Math.min(1, v / 10) };
  });
  return pts.some((p) => p.v != null) ? { name: best.name, pts } : null;
}

// ---------- drizzle and rain from stations ----------
// Radar misses drizzle from low cloud (below the beam, drops too small to
// echo); KNMI's stations report it in their weather code (job/sky.py, checked
// 2026-10-18). Drizzle is patchy, so the map shows the stations themselves,
// and only near one (WET_KM) does the headline use it. Drizzle needs opaque
// cloud; its "possible" spell fades out over WET_FADE (persistence).
const WET_KM = 20;
// "recent": drizzle within the past hour but not at this moment (WaWa 22) —
// on a drizzly day the sensor's gaps, when drops get too fine to detect.
const wetKind = (ww) => {
  if (ww == null) return null;
  if (ww >= 50 && ww <= 58) return 'drizzle';
  if (ww === 22) return 'recent';
  if ((ww >= 40 && ww <= 42) || (ww >= 60 && ww <= 69) || (ww >= 80 && ww <= 99)) return 'rain';
  return null;
};

// "Groningen Airport Eelde" → "Groningen Eelde", "Lelystad Airport" → "Lelystad".
const shortName = (name) => name.replace(/ Airport\b/, '').trim();

// Each station's reports over the past hour: [{ sid, name, lat, lng, pts: [{ t, kind }] }].
function wetStations() {
  const s = state.sun;
  if (DEMO || !s?.stations || !s.ww) return [];
  return s.stations.map(([sid, name, lat, lng], k) => ({
    sid, name: shortName(name), lat, lng,
    pts: s.t.map((ts, j) => ({ t: Date.parse(ts), ww: s.ww[k][j], kind: wetKind(s.ww[k][j]) })).filter((p) => p.ww != null),
  })).filter((x) => x.pts.length);
}

// Nearest reporting station within WET_KM: its past hour, what it reports now
// (latest report, at most 30 minutes old), and the drifted cloud over it.
function wetStation(pt) {
  if (!pt) return null;
  const km = (lat, lng) => Math.hypot((lat - pt.lat) * 111.2, (lng - pt.lng) * 111.2 * Math.cos(pt.lat * Math.PI / 180));
  let best = null;
  for (const x of wetStations()) {
    const d = km(x.lat, x.lng);
    if (d <= WET_KM && (!best || d < best.d)) best = { ...x, d };
  }
  if (!best) return null;
  const last = best.pts[best.pts.length - 1];
  const fresh = last && Date.now() - last.t < 30 * 60e3;
  const c = state.sun?.cloud, v = c?.v?.[best.sid];
  const hour = best.pts.filter((p) => last && last.t - p.t < 60 * 60e3);
  const lastDrizzle = [...best.pts].reverse().find((p) => p.kind === 'drizzle');
  return {
    ...best, now: fresh ? last.kind : null, nowAt: last?.t, lastDrizzle: lastDrizzle?.t,
    // Drizzle that comes and goes: a gap now, or gaps within the hour.
    onOff: fresh && (last.kind === 'recent' || (last.kind === 'drizzle' && hour.some((p) => p.kind === 'recent'))),
    cloud: v ? { t0: Date.parse(c.t0), step: c.step * 60e3, v, clear: c.clear } : null,
  };
}

const wetMarks = (pt) => !!wetStation(pt)?.pts.some((p) => p.kind);

// How long "drizzle possible" lasts after a station's report, fading out. It
// used to end where the drifted cloud over the station cleared, but on the
// 2026-12-09 check a drizzling station whose cloud field cleared was still
// wet an hour later 72% of the time (77% under cloud): clearing told nothing.
// What holds is persistence: still wet 60 min on 77%, vs 7% for dry stations.
const WET_FADE = 90 * 60e3;

// The map: stations reporting drizzle or rain at the timeline's moment (past
// hour up to now; nothing over the forecast).
map.createPane('wet');
map.getPane('wet').style.zIndex = 455;
map.getPane('wet').style.pointerEvents = 'none';
let wetLayer = null, wetKey = '';
function drawWetDots() {
  const fr = state.frames;
  const t = fr.length && state.pos <= state.nowIdx + 0.01 ? fr[0].t + state.pos * STEP : null;
  const on = t == null ? [] : wetStations().map((x) => {
    // The report covering t (10-minute reports), or the latest one within 20 minutes for "now".
    const p = x.pts.find((q) => t > q.t - 10 * 60e3 && t <= q.t) ?? (t > x.pts[x.pts.length - 1].t && t - x.pts[x.pts.length - 1].t < 20 * 60e3 ? x.pts[x.pts.length - 1] : null);
    return p ? [x, p.kind ?? 'dry'] : null;
  }).filter(Boolean);
  $('drizzle').hidden = !wetStations().length;
  const key = state.wetOn + on.map(([x, k]) => x.sid + k).join() + dark.matches;
  if (key === wetKey) return;
  wetKey = key;
  wetLayer?.remove();
  wetLayer = null;
  if (!state.wetOn) return;
  const css = getComputedStyle(document.documentElement);
  // Every reporting station, so the spread shows: dry ones as small rings;
  // wet ones as a dot with a soft disc of ~WET_KM / 2 (roughly how far one
  // report goes: drizzle is patchy).
  wetLayer = L.layerGroup(on.flatMap(([x, k]) => {
    if (k === 'dry') {
      return [L.circleMarker([x.lat, x.lng], {
        pane: 'wet', interactive: false, radius: 3.5, weight: 1.5,
        color: css.getPropertyValue('--muted').trim(), opacity: 0.8, fillColor: css.getPropertyValue('--paper').trim(), fillOpacity: 0.9,
      })];
    }
    const fill = css.getPropertyValue(k === 'rain' ? '--rain' : '--drizzle').trim(), pale = k === 'recent';
    return [
      L.circle([x.lat, x.lng], { pane: 'wet', interactive: false, radius: WET_KM * 500, stroke: false, fillColor: fill, fillOpacity: pale ? 0.14 : 0.28 }),
      L.circleMarker([x.lat, x.lng], {
        pane: 'wet', interactive: false, radius: pale ? 4.5 : 5, weight: 1.5,
        color: css.getPropertyValue('--paper').trim(), fillColor: fill, fillOpacity: pale ? 0.5 : 1,
      }),
    ];
  })).addTo(map);
}

function setWet(on) {
  state.wetOn = on;
  store.set('drizzle', on);
  $('drizzle').setAttribute('aria-pressed', String(on));
  requestDraw();
}
state.wetOn = store.get('drizzle') !== false;
$('drizzle').setAttribute('aria-pressed', String(state.wetOn));
$('drizzle').addEventListener('click', () => setWet(!state.wetOn));

// ---------- sun forecast (ECMWF via Open-Meteo) ----------
// On the 2026-10-21 check (sky.json), ECMWF forecast sunny hours best of five
// models (73% right at 1–12 h); persisting the last measured hour is as good
// for 1–3 h but falls apart after. Sun fraction per hour = direct radiation /
// its clear-sky value, as job/sky.py scores it; only with the sun ≥ 10° up.
const sunFc = { key: null, at: 0, hours: [] };   // [{ t: hour end, v: 0..1 }]
const clearDni = (elev) => (elev <= 0 ? 0 : 1353 * 0.7 ** ((1 / Math.sin(Math.max(elev, 2) * Math.PI / 180)) ** 0.678));
async function loadSunForecast() {
  const pt = state.point;
  if (!pt || DEMO) return;
  const key = `${pt.lat.toFixed(2)},${pt.lng.toFixed(2)}`;
  if (sunFc.key === key && Date.now() - sunFc.at < 30 * 60e3) return;
  try {
    const res = await get(`https://api.open-meteo.com/v1/forecast?latitude=${pt.lat.toFixed(2)}&longitude=${pt.lng.toFixed(2)}` +
      '&hourly=direct_normal_irradiance&models=ecmwf_ifs025&forecast_hours=14&timezone=UTC');
    const h = (await res.json()).hourly;
    if (state.point !== pt) return;
    sunFc.hours = h.time.map((ts, j) => {
      const t = Date.parse(`${ts}Z`), el = sunElevation(t - 30 * 60e3, pt.lat, pt.lng), v = h.direct_normal_irradiance[j];
      return { t, v: v == null || el < 10 ? null : Math.min(1, v / clearDni(el)) };
    });
    Object.assign(sunFc, { key, at: Date.now() });
    render();
  } catch (e) {
    console.warn('sun forecast unavailable', e);
  }
}

// The sun per coming hour: for the next 3 hours the nearest station's last
// measured hour where there is one (winter check 2026-12-09: mean error 0.12
// vs 0.15–0.18 for the models at 1–3 h), after that the model.
const SUN_PERSIST = 3 * 3600e3;
function sunAhead() {
  const meas = sunSeries(state.point)?.pts.filter((p) => p.v != null) ?? [];
  const last = meas.length >= 3 && Date.now() - meas[meas.length - 1].t < 40 * 60e3
    ? meas.reduce((a, p) => a + p.v, 0) / meas.length : null;
  const now = Date.now();
  return sunFc.hours.map((x) => (x.v != null && last != null && x.t - now <= SUN_PERSIST ? { ...x, v: last, measured: true } : x));
}

// The next daylight hours in words: "Sun, model forecast: grey until 14:00,
// then sunny spells." Hidden at night or without a forecast.
function drawSunLine() {
  const p = $('sunline');
  const now = Date.now();
  const hours = sunFc.key ? sunAhead().filter((x) => x.t > now + 30 * 60e3 && x.v != null) : [];
  if (hours.length < 2 || hours[0].t - now > 3 * 3600e3) { p.hidden = true; return; }
  const level = (v) => (v >= 0.5 ? 'mostly sunny' : v >= 0.2 ? 'sunny spells' : 'grey');
  const runs = [];
  for (const x of hours) {
    if (runs.length && x.t - runs[runs.length - 1].end > 3600e3) break;   // night: stop at the day's end
    const l = level(x.v);
    if (runs.length && runs[runs.length - 1].l === l) runs[runs.length - 1].end = x.t;
    else runs.push({ l, start: x.t - 3600e3, end: x.t });
  }
  const parts = runs.map((r, i) => (i < runs.length - 1 ? `${r.l} until ${hhmm(r.end)}` : r.l));
  const tail = runs.length === 1 ? ` until ${hhmm(runs[0].end)}` : '';
  const src = hours[0].measured ? (hours.some((x) => !x.measured) ? 'as measured now, then model' : 'as measured now') : 'model forecast';
  p.textContent = `Sun (${src}): ${parts.join(', then ')}${tail}.`;
  p.hidden = false;
}

// Sun at time t from the series ("sunny", "some sun", "no sun"), or null.
function sunWord(sun, t) {
  const p = sun?.pts.find((x) => t > x.t - 10 * 60e3 && t <= x.t);
  if (p?.v == null) return null;
  return p.v >= 0.7 ? 'sunny' : p.v >= 0.2 ? 'some sun' : 'no sun';
}

// ---------- loading indicator ----------

const loading = { started: 0, timer: null, error: '' };

function updateLoading() {
  const fr = state.frames;
  const done = fr.filter((f) => f.bytes).length;
  if (fr.length && done === fr.length) {
    $('loading').hidden = true;
    clearInterval(loading.timer);
    loading.timer = null;
    return;
  }
  $('loading').hidden = false;
  const slow = state.src === 'wms' && Date.now() - loading.started > 12e3 ? ' · KNMI is slow' : '';
  $('loading-text').textContent = loading.error
    || (fr.length ? `Loading radar ${done}/${fr.length}${slow}` : 'Connecting to KNMI…');
  $('loading-bar').style.width = fr.length ? `${done / fr.length * 100}%` : '0%';
}

function startLoading() {
  loading.started = Date.now();
  loading.error = '';
  clearInterval(loading.timer);
  loading.timer = setInterval(updateLoading, 1000);
  updateLoading();
}

async function refresh() {
  if (state.refreshing) return;
  state.refreshing = true;
  try { await update(); } finally { state.refreshing = false; }
}

// Latest times and where to get each frame: the job's index when fresh,
// otherwise KNMI's WMS.
async function fetchPlan() {
  const plan = await planFrom(PAGES_DATA) ?? await branchData().then(planFrom).catch((e) => console.warn('data branch unavailable', e));
  if (plan) return plan;
  const [obs, fc] = await Promise.all([latestTimes(OBS), latestTimes(FC)]);
  return { t0: obs.time, ref: fc.ref ?? obs.time, data: null };
}

// The job's index at base, if fresh: the plan, with DATA set to base.
async function planFrom(base) {
  try {
    const res = await fetch(`${base}index.json?v=${Math.floor(Date.now() / 30e3)}`, { cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const idx = await res.json();
    const t0 = Date.parse(idx.t0);
    if (Date.now() - t0 < DATA_STALE) {
      if (DATA !== base) console.warn(`reading the job's data from ${base}`);
      DATA = base;
      const entries = (list, kind) => list.map((e) => [`${kind}|${Date.parse(e.t)}`, DATA + e.file]);
      const extra = (name) => fetch(`${DATA}${name}?v=${Math.floor(Date.now() / 30e3)}`, { cache: 'no-store' })
        .then((r) => (r.ok ? r.json() : null)).catch(() => null);
      const [skill, coverage, compare, sun] = await Promise.all(['skill.json', 'coverage.json', 'compare.json', 'sun.json'].map(extra));
      const dwd = idx.dwd?.fc ? { ...idx.dwd, base: DATA } : null;
      // The timeline: KNMI and DWD merged when the job made it, else KNMI's.
      const m = idx.mix;
      const data = m ? [...entries(m.obs, 'obs'), ...entries(m.fc, 'fc')] : [...entries(idx.obs, 'obs'), ...entries(idx.fc, 'fc')];
      const knmi = m ? { obs: idx.obs, fc: idx.fc, win: m.knmi_win, ref: m.knmi_ref, geom: m.win } : null;
      return { t0, ref: Date.parse(idx.ref), base, data, mix: !!m, mixDwd: m?.dwd ?? null, mixCoverage: m?.coverage ?? null, knmi, skill, coverage, compare, dwd, sun, clouds: idx.clouds ?? null };
    }
    console.warn(`job output at ${base} is stale`);
  } catch (e) {
    console.warn(`job output at ${base} unavailable`, e);
  }
  return null;
}

// The timeline is a regular 5-minute grid; any frame the job lacks comes from the WMS.
function planFrames({ t0, ref, data }) {
  const lookup = new Map(data ?? []);
  const spec = (kind, t, r) => {
    const url = lookup.get(`${kind}|${t}`);
    return url ? { kind, t, ref: r, src: 'data', url } : { kind, t, ref: r, src: 'wms', url: wmsUrl(kind, t, r) };
  };
  const frames = [];
  for (let k = PAST; k >= 0; k--) frames.push(spec('obs', t0 - k * STEP, null));
  // A forecast run can be newer than the latest observation; start right after it.
  for (let t = t0 + STEP; t <= ref + AHEAD * STEP; t += STEP) frames.push(spec('fc', t, ref));
  return frames;
}

async function update() {
  loading.error = '';
  let plan, wanted;
  const known = store.get('plan');
  try {
    // Fresh page, but nothing newer can have been published yet: reuse.
    plan = !state.t0 && known && Date.now() < dueAfter(known.t0, known.ref) ? known : await fetchPlan();
    if (plan.base) DATA = plan.base;   // a stored plan read from the branch keeps reading there
    wanted = planFrames(plan);
    if (!state.lut && wanted.some((f) => f.src === 'wms')) state.lut = await loadLegend();
  } catch (e) {
    return failed(e);
  }
  store.set('plan', plan);
  state.skill = plan.skill ?? null;
  state.compare = plan.compare ?? null;
  state.sun = plan.sun ?? null;
  syncSat(plan.clouds);
  loadDwd(plan.dwd);
  if (plan.coverage) store.set('coverage', plan.coverage);
  state.coverage.knmi = plan.coverage ?? store.get('coverage');
  state.mix = !!plan.mix;
  state.mixDwd = plan.mixDwd ?? null;
  state.coverage.both = plan.mixCoverage ?? null;
  loadKnmi(plan.knmi);
  syncSourceButtons();
  showCoverage();
  const { t0, ref } = plan;
  const due = dueAfter(t0, ref);
  state.nextCheck = Date.now() < due ? due : Date.now() + POLL_EVERY;
  // Nothing new and nothing missing: done. (Missing frames from a failed load are retried.)
  if (t0 === state.t0 && ref === state.ref && state.frames.every((f) => f.bytes)) return;
  state.src = plan.data ? 'data' : 'wms';
  loadBuienradar(false);
  loadSunForecast();

  // Keep frames we already have (observed frames never change). Flows are
  // recomputed, since a frame's neighbour may have changed.
  const have = new Map(state.frames.map((f) => [f.url, f]));
  const next = wanted.map((w) => have.get(w.url) ?? w);
  for (const f of state.frames) {
    gpu.drop(f.flowTex); f.flowTex = null;
    if (!next.includes(f)) gpu.drop(f.tex);
  }

  const atNow = !state.userScrubbed || Math.abs(state.pos - state.nowIdx) < 0.01;
  state.frames = next;
  state.nowIdx = PAST;
  state.t0 = t0; state.ref = ref;
  if (atNow) state.pos = state.nowIdx;
  $('updated').textContent = `radar ${hhmm(t0)}`;
  loadObserved();
  computeFlows();
  requestDraw();
  const dwdFiles = plan.dwd ? [plan.dwd.fc, ...plan.dwd.obs.map((o) => o.file), ...(plan.dwd.map?.fc ?? []), ...(plan.dwd.map?.obs ?? []).map((o) => o.file)] : [];
  const knmiFiles = plan.knmi ? [plan.knmi.win, ...[...plan.knmi.obs, ...plan.knmi.fc].map((e) => e.file)] : [];
  pruneCache(new Set([...next.map((f) => f.url), ...[...dwdFiles, ...knmiFiles].map((f) => DATA + f)]));
  loadDwdPoint();
  syncDwdFrames();
  syncKnmiFrames();

  // Now first, then the forecast in order, then the past.
  const idx = next.map((_, i) => i);
  const order = [state.nowIdx, ...idx.filter((i) => i > state.nowIdx), ...idx.filter((i) => i < state.nowIdx).reverse()]
    .map((i) => next[i]).filter((f) => !f.bytes);
  if (order.length && !loading.timer) startLoading();
  let error = null;
  const worker = async () => {
    while (order.length) {
      const f = order.shift();
      try { await loadFrame(f); } catch (e) { error = e; }
      updateLoading();
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  if (error) failed(error);
  else if (!/De Bilt/.test($('status').textContent)) showStatus('');
}

function failed(e) {
  console.warn(e);
  state.nextCheck = Date.now() + 60e3; // retry in a minute
  loading.error = 'KNMI isn’t responding · retrying in a minute';
  updateLoading();
  showStatus(e instanceof RateLimited
    ? 'KNMI’s shared radar service is busy right now. Trying again in a minute.'
    : 'KNMI’s radar service didn’t respond. Trying again in a minute.');
}

const checkIfDue = () => {
  if (document.visibilityState === 'visible' && Date.now() >= state.nextCheck) refresh();
};
setInterval(checkIfDue, 10e3);
document.addEventListener('visibilitychange', checkIfDue);

// ---------- timeline & playback ----------

function seek(pos) {
  state.pos = Math.max(0, Math.min(Math.max(state.frames.length - 1, 0), pos));
  requestDraw();
}

function stop() {
  state.playing = false;
  $('play').setAttribute('aria-pressed', 'false');
  $('play').setAttribute('aria-label', 'Play radar animation');
}

$('play').addEventListener('click', () => {
  if (state.playing) return stop();
  state.userScrubbed = true;
  state.playing = true;
  $('play').setAttribute('aria-pressed', 'true');
  $('play').setAttribute('aria-label', 'Pause radar animation');
  const last = state.frames.length - 1;
  if (state.pos >= last) seek(0);
  let prev = performance.now(), hold = 0;
  const tick = (now) => {
    if (!state.playing) return;
    const dt = now - prev; prev = now;
    const end = state.frames.length - 1;
    if (state.pos >= end) {
      hold += dt;
      if (hold > 1200) { hold = 0; seek(0); }
    } else {
      seek(Math.min(end, state.pos + dt / PLAY_MS));
    }
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
});

// ---------- forecast reliability ----------
// job/verify.py scores, per lead time and ~40 km tile, two things:
//   rain: when rain was forecast, how often it rained
//   dry:  when dry was forecast, how often it stayed dry
// Each moment uses the one matching its forecast: a few small showers make rain
// forecasts poor beyond ~20 min while dry forecasts stay nearly always right.
// Values for the point's tile (with neighbours), or nationally when the area
// had too little rain.

const SCALE = { rain: [0.7, 0.5, 0.3], dry: [0.98, 0.95, 0.9] };   // high / moderate / low from

function reliability(pt) {
  const sk = DEMO?.skill ?? state.skill;
  if (!sk?.rain || !pt) return null;
  const [px, py] = pixelOf(pt);
  const tx = Math.floor(px / sk.cell / sk.tile), ty = Math.floor(py / sk.cell / sk.tile);
  const i = tx >= 0 && ty >= 0 && tx < sk.nx && ty < sk.ny ? ty * sk.nx + tx : -1;
  const known = (a) => a && a.filter((v) => v >= 0).length >= a.length / 2;
  const norm = (a) => (known(a) ? a.map((v) => (v < 0 ? null : v / 1000)) : null);
  const byDist = (sk.nl.dry_by_distance ?? []).map(norm);
  if (i >= 0 && (known(sk.rain[i]) || known(sk.dry[i]))) return { rain: norm(sk.rain[i]), dry: norm(sk.dry[i]), byDist, area: 'here' };
  if (known(sk.nl.rain) || known(sk.nl.dry)) return { rain: norm(sk.nl.rain), dry: norm(sk.nl.dry), byDist, area: 'the Netherlands' };
  return { rain: null, dry: null, byDist, area: null };
}

// Distance class from the point to the nearest forecast rain in frame i, as in
// job/verify.py (DRY_BINS cells of ~4 km): 0 = adjacent, 1 = near, 2 = some
// distance, 3 = far or none. A dry gap between showers is far less certain
// than a spot with no rain around.
const binCache = new Map();
function dryBinAt(i) {
  const f = state.frames[i], pt = state.point;
  if (!f?.bytes || !pt) return null;
  if (DEMO) return DEMO.bin(i);
  const sk = state.skill, bins = sk?.nl?.dry_bins ?? [1, 3, 7], cell = sk?.cell ?? 4;
  const [px, py] = pixelOf(pt);
  const key = `${f.url}|${px},${py}`;
  if (binCache.has(key)) return binCache.get(key);
  if (binCache.size > 2000) binCache.clear();
  const R = (bins[bins.length - 1] + 1) * cell, wet = toByte(0.3);
  let best = Infinity;
  for (let dy = -R; dy <= R; dy++) {
    const y = py + dy;
    if (y < 0 || y >= H) continue;
    for (let dx = -R; dx <= R; dx++) {
      const x = px + dx;
      if (x < 0 || x >= W || f.bytes[y * W + x] < wet) continue;
      best = Math.min(best, Math.ceil(Math.max(Math.abs(dx), Math.abs(dy)) / cell));
    }
  }
  const bin = bins.findIndex((b) => best <= b);
  binCache.set(key, bin < 0 ? bins.length : bin);
  return binCache.get(key);
}

// Rain or dry, by what's forecast at frame i.
const kindAt = (series, i) => (series[i] != null && series[i] >= WET ? 'rain' : 'dry');

// Reliability (0–1) of a kind at a timeline position, interpolated between
// lead times; null for the past or when unknown.
function trustAt(pos, kind) {
  const r = reliability(state.point);
  let a = r?.[kind];
  if (kind === 'dry' && r?.byDist?.length) {
    const b = dryBinAt(Math.round(pos));
    if (b != null && r.byDist[b]) a = r.byDist[b];
  }
  if (!a || pos <= state.nowIdx) return null;
  const lead = pos - state.nowIdx;                    // in 5-minute steps
  if (lead < 1) return a[0] == null ? null : 1 + (a[0] - 1) * lead;
  const k = Math.min(a.length - 1, lead - 1), i = Math.floor(k);
  const x = a[i], y = a[Math.min(i + 1, a.length - 1)];
  return x == null || y == null ? null : x + (y - x) * (k - i);
}

// 0–1 confidence on each kind's own scale (dry forecasts are right far more often).
function confidence(kind, v) {
  const [high, mid, low] = SCALE[kind], floor = low - (mid - low);
  return Math.max(0, Math.min(1, (v - floor) / (high - floor)));
}
const trustOpacity = (n, floor = 0.25) => floor + (1 - floor) * n;

// Confidence (0–1) per timeline frame after now, from the reliability of what
// the frame forecasts at the point, smoothed over time (Gaussian, CONF_SMOOTH
// frames): rain and dry forecasts, and dry spots near or far from rain, differ
// so much in reliability that it would jump between neighbouring frames.
// Used by the strip, the curve's fade and the clouds.
const CONF_SMOOTH = 3;
function confSeries(series) {
  const raw = series.map((_, i) => {
    if (i <= state.nowIdx) return null;
    const kind = kindAt(series, i), v = trustAt(i, kind);
    return v == null ? null : confidence(kind, v);
  });
  const r = Math.ceil(CONF_SMOOTH * 2);
  return raw.map((v, i) => {
    if (v == null) return null;
    let sum = 0, wsum = 0;
    for (let d = -r; d <= r; d++) {
      const x = raw[i + d];
      if (x == null) continue;
      const wt = Math.exp(-(d * d) / (2 * CONF_SMOOTH * CONF_SMOOTH));
      sum += wt * x; wsum += wt;
    }
    return sum / wsum;
  });
}
// Smoothed confidence at a timeline position (between frames), or null.
function confAt(pos) {
  const c = confSeries(pointSeries()), i = Math.floor(pos), t = pos - i;
  const a = c[i] ?? c[i + 1], b = c[i + 1] ?? a;
  return a == null ? null : a + (b - a) * t;
}
const trustWord = (kind, v) => {
  const [high, mid, low] = SCALE[kind];
  return `${v >= high ? 'high' : v >= mid ? 'moderate' : v >= low ? 'low' : 'very low'} reliability`;
};

// Minutes ahead for which a kind stayed at or above a level (0 if not even 5 min).
function horizon(a, level) {
  let k = 0;
  while (k < a.length && a[k] != null && a[k] >= level) k++;
  return k * 5;
}

// KNMI vs Buienradar, 1 hour ahead, over the last days (job/compare.py).
function drawCompare() {
  const c = state.compare, p = $('versus');
  const k = c?.knmi?.[12], b = c?.br?.[12];
  const more = $('versus-more');
  if (!k || !b) { p.hidden = more.hidden = true; return; }
  p.hidden = more.hidden = false;
  if (k.events < 150 || k.csi == null || b.csi == null) {
    p.textContent = more.textContent = `Comparing KNMI and Buienradar forecasts: ${k.events} rain moments scored so far, results after a few rainy days.`;
    return;
  }
  const pct = (v) => `${Math.round(v * 100)}%`;
  const days = c.days === 1 ? 'today' : `last ${c.days} days`;
  const e = c.east, ek = e?.knmi?.[12], eb = e?.br?.[12], ed = e?.dwd?.[12];
  const east = ek && ed && ek.events >= 150 && ek.csi != null && eb.csi != null && ed.csi != null
    ? ` Eastern NL, where DWD covers too: KNMI ${pct(ek.csi)} · Buienradar ${pct(eb.csi)} · DWD ${pct(ed.csi)}.` : '';
  p.textContent = more.textContent = `Rain correctly forecast 1 hour ahead (${days}): KNMI ${pct(k.csi)} · Buienradar ${pct(b.csi)}.${east}`;
}

// The reliability line describes the claim the headline makes: dry throughout,
// rain throughout, or a turn (dry until T / dry from T), each half with its own
// kind of reliability.
function drawTrust(series) {
  const r = reliability(state.point);
  const p = $('trust');
  const ahead = aheadOf(series);
  // A station-based headline (drizzle the radar misses) has no radar reliability.
  if (!r || !ahead.length || ahead.some((v) => v === null) || state.stationVerdict) { p.hidden = true; return; }
  p.hidden = false;
  const hours = (DEMO?.skill ?? state.skill).hours;
  const tooLittle = `Too little rain in the last ${hours} hours to judge how reliable forecasts are today.`;
  const where = r.area === 'here' ? '' : ` across ${r.area}`;
  const vals = (kind, from, to) => {
    const out = [];
    for (let i = from; i < to; i++) out.push(trustAt(state.nowIdx + i, kind));
    return out;
  };
  // Level word for the least certain moment of a stretch.
  const level = (kind, from, to) => {
    const v = vals(kind, from, to).filter((x) => x != null);
    return v.length ? trustWord(kind, Math.min(...v)).replace(' reliability', '') : null;
  };
  const T = (i) => hhmm(state.frames[state.nowIdx + i].t);
  const { wetNow, at } = turnOf(ahead);
  const n = ahead.length;

  if (!wetNow && at < 0) {        // dry throughout
    const v = vals('dry', 1, n);
    if (!v.some((x) => x != null)) { p.textContent = tooLittle; return; }
    const m = horizon(v, SCALE.dry[0]);
    const near = v.some((x, k) => x != null && x < SCALE.dry[0] && dryBinAt(state.nowIdx + 1 + k) <= 1);
    const pct = (x) => (x >= 0.9995 ? 'over 99.9%' : `${Math.floor(x * 1000) / 10}%`);
    p.textContent = m >= (n - 1) * 5 ? `Dry forecasts held up well today, even 2 hours ahead (${pct(Math.min(...v.filter((x) => x != null)))} right).`
      : m >= 10 ? `Dry for now; ${near ? 'with showers close by, ' : ''}dry forecasts held up well for about ${m} minutes today, less beyond.`
      : `${near ? 'With showers this close, a' : 'A'} dry forecast has been unreliable today, even 10 minutes ahead.`;
    return;
  }
  if (wetNow && at < 0) {         // rain throughout
    if (!r.rain) { p.textContent = tooLittle; return; }
    const m = horizon(r.rain, 0.6);
    p.textContent = m >= 120 ? `Rain forecasts${where} held up well for the full 2 hours today.`
      : m >= 10 ? `Rain forecasts${where} held up well for about ${m} minutes today; less reliable beyond.`
      : `Rain forecasts${where} have been unreliable today, even 10 minutes ahead.`;
    return;
  }
  // A turn: each half with its own reliability. The last 10 minutes before the
  // turn are left out of the first half: whether it turns at T or a bit
  // earlier is what the second half (the turn's timing) already covers.
  const first = wetNow ? 'rain' : 'dry', then = wetNow ? 'dry' : 'rain';
  const a = level(first, 1, Math.max(2, at - 2)), b = level(then, at, Math.min(n, at + 3));
  if (!a && !b) { p.textContent = tooLittle; return; }
  const part = (kind, word, rel) => `${kind} ${rel} ${T(at)} ${word ?? 'unknown'}`;
  p.textContent = `Reliability: ${part(first, a, 'until')} · ${part(then, b, 'from')}.`;
}

// ---------- graph & verdict ----------

const NS = 'http://www.w3.org/2000/svg';
const graph = $('graph');
const el = (tag, attrs, parent) => {
  const n = document.createElementNS(NS, tag);
  for (const k in attrs) n.setAttribute(k, attrs[k]);
  parent.appendChild(n);
  return n;
};

function intensity(v) {
  return v < 1 ? 'light' : v < 5 ? 'moderate' : 'heavy';
}

// Rain at the point per frame: measured for the past and now, forecast after.
function pointSeries() {
  if (DEMO) return state.frames.map((f) => DEMO.rain((f.t - state.t0) / 60e3));
  if (state.point && dwd.meta?.map && offGrid(state.point)) {
    return state.frames.map((f) => dwdPt.vals.get(dwdMapFile(f.t)) ?? null);
  }
  return state.frames.map((f, i) => {
    if (i <= state.nowIdx) {
      const v = state.observed.get(f.t);
      return v !== undefined ? v : sample(f, state.point);
    }
    return forecastAt(f);
  });
}

// The forecast at the point: where KNMI, DWD and Buienradar all have a value,
// their mean (best of all sources beyond ~30 min and about right in amount on
// the 2026-10-21 benchmark: compare.py "mean3"); elsewhere the merged frame.
// Buienradar is point-only, so the map keeps the merged frames.
function forecastAt(f) {
  const m = sample(f, state.point);
  if (m == null || !state.mix) return m;
  const kv = pointParts.knmi.get(f.t), dv = pointParts.dwd.get(f.t), bv = br.series.get(f.t);
  return kv != null && dv != null && bv != null ? (kv + dv + bv) / 3 : m;
}
const pointParts = { knmi: new Map(), dwd: new Map() };

function render() {
  pointParts.knmi = knmiSeries(state.point);
  pointParts.dwd = dwdSeries(state.point);
  const series = pointSeries();
  drawGraph(series);
  drawVerdict(series);
  fitVerdict();
  drawTrust(series);
  drawSunLine();
  drawCompare();
  drawReadout(series);
}

// Phones: one compact panel (style.css). The headline stays on one line,
// shrinking to fit; the play button sits on the map (it animates the map);
// the sources are folded, with the 1-hour comparison inside.
const phone = matchMedia('(max-width: 859px)');
function fitVerdict() {
  const v = $('verdict');
  v.style.fontSize = '';
  if (!phone.matches) return;
  for (let px = 28; px > 18 && v.scrollWidth > v.clientWidth; px -= 1) v.style.fontSize = `${px - 1}px`;
}
function placeControls() {
  const play = $('play');
  if (phone.matches) document.querySelector('.mapwrap').append(play);
  else document.querySelector('.readout').prepend(play);
  $('credits').open = !phone.matches;
  fitVerdict();
}
phone.addEventListener('change', placeControls);
placeControls();

// Phones: the tab on the map's top edge trades about half the map for a
// taller chart (remembered per device).
function setTallGraph(on) {
  document.body.classList.toggle('tall-graph', on);
  $('split').setAttribute('aria-pressed', String(on));
  $('split').setAttribute('aria-label', on ? 'Bigger map' : 'Bigger chart');
  store.set('tallgraph', on);
  map.invalidateSize({ pan: false });
  render();
}
$('split').addEventListener('click', () => setTallGraph(!document.body.classList.contains('tall-graph')));

// Monotone cubic spline (Fritsch–Carlson) through [x, y] points: smooth, but
// never overshoots, so dry stretches stay flat on the baseline.
function monotonePath(pts) {
  const n = pts.length;
  if (n < 2) return n ? `M${pts[0][0]},${pts[0][1]}` : '';
  const dx = [], m = [], t = new Array(n);
  for (let i = 0; i < n - 1; i++) {
    dx[i] = pts[i + 1][0] - pts[i][0];
    m[i] = (pts[i + 1][1] - pts[i][1]) / dx[i];
  }
  t[0] = m[0]; t[n - 1] = m[n - 2];
  for (let i = 1; i < n - 1; i++) t[i] = m[i - 1] * m[i] <= 0 ? 0 : (m[i - 1] + m[i]) / 2;
  for (let i = 0; i < n - 1; i++) {
    if (m[i] === 0) { t[i] = t[i + 1] = 0; continue; }
    const a = t[i] / m[i], b = t[i + 1] / m[i], s = a * a + b * b;
    if (s > 9) { const k = 3 / Math.sqrt(s); t[i] = k * a * m[i]; t[i + 1] = k * b * m[i]; }
  }
  let d = `M${pts[0][0]},${pts[0][1]}`;
  for (let i = 0; i < n - 1; i++) {
    const [x0, y0] = pts[i], [x1, y1] = pts[i + 1], h = dx[i] / 3;
    d += `C${x0 + h},${y0 + t[i] * h},${x1 - h},${y1 - t[i + 1] * h},${x1},${y1}`;
  }
  return d;
}

function drawGraph(series) {
  const w = graph.clientWidth || 360, h = graph.clientHeight || 132;
  const top = 14, base = h - 30, plot = base - top;
  graph.setAttribute('viewBox', `0 0 ${w} ${h}`);
  graph.replaceChildren();
  const n = Math.max(series.length, PAST + 1 + AHEAD);
  const slot = w / n;
  const yOf = (v) => (v < 0.1 ? base : base - Math.min(1, Math.log10(v / 0.1) / Math.log10(200)) * plot);
  const cx = (i) => i * slot + slot / 2;
  const nowX = cx(state.nowIdx);

  // Fill colour follows height, and height follows intensity, so a vertical
  // gradient through the rain palette colours the curve by intensity.
  const defs = el('defs', {}, graph);
  const grad = el('linearGradient', { id: 'rainfill', gradientUnits: 'userSpaceOnUse', x1: 0, y1: base, x2: 0, y2: top }, defs);
  for (const v of [0.1, 0.3, 0.6, 1, 2, 4, 8, 20]) {
    el('stop', { offset: (base - yOf(v)) / plot, 'stop-color': cssColor(v) }, grad);
  }
  el('rect', { x: 0, y: 0, width: nowX, height: h }, el('clipPath', { id: 'clip-past' }, defs));
  el('rect', { x: nowX, y: 0, width: w - nowX, height: h }, el('clipPath', { id: 'clip-ahead' }, defs));
  // Forecast fades out with today's reliability at each lead time.
  const rel = reliability(state.point);
  // Confidence per forecast frame, from the reliability of what it forecasts.
  const smooth = confSeries(series);
  const conf = [];
  for (let i = state.nowIdx + 1; i < series.length; i++) if (smooth[i] != null) conf.push([cx(i), smooth[i]]);
  const offset = (x) => Math.max(0, Math.min(1, (x - nowX) / (w - nowX)));
  if (conf.length) {
    const fade = el('linearGradient', { id: 'trustfade', gradientUnits: 'userSpaceOnUse', x1: nowX, y1: 0, x2: w, y2: 0 }, defs);
    el('stop', { offset: 0, 'stop-color': '#fff' }, fade);
    for (const [x, n] of conf) el('stop', { offset: offset(x), 'stop-color': '#fff', 'stop-opacity': trustOpacity(n) }, fade);
    el('rect', { x: nowX, y: 0, width: w - nowX, height: h, fill: 'url(#trustfade)' }, el('mask', { id: 'trust-mask', maskUnits: 'userSpaceOnUse', x: 0, y: 0, width: w, height: h }, defs));
  }

  for (const [v, label] of [[1, 'moderate'], [5, 'heavy']]) {
    const y = yOf(v);
    el('line', { x1: 0, x2: w, y1: y, y2: y, class: 'grid', 'stroke-dasharray': '2 4' }, graph);
    el('text', { x: w, y: y - 4, 'text-anchor': 'end', class: 'band' }, graph).textContent = label;
  }
  el('line', { x1: 0, x2: w, y1: base, y2: base, class: 'grid' }, graph);

  // Measured sunshine over the past hour, along the top: yellow for sun,
  // grey for cloud (nearest KNMI station).
  const sun = sunSeries(state.point);
  if (sun && state.frames.length) {
    const xOf = (t) => (t - state.frames[0].t) / STEP * slot + slot / 2;
    for (const { t, v } of sun.pts) {
      const x0 = Math.max(0, xOf(t - 10 * 60e3)), x1 = Math.min(nowX - 4, xOf(t));
      if (v == null || x1 <= x0) continue;
      el('rect', { x: x0, y: 1, width: x1 - x0, height: 4, class: 'sun-cloud' }, graph);
      el('rect', { x: x0, y: 1, width: x1 - x0, height: 4, class: 'sun', opacity: v }, graph);
    }
    el('text', { x: 0, y: wetMarks(state.point) ? 19 : 15, class: 'band' }, graph).textContent = `sunshine · ${sun.name}`;
  }
  // Ahead: the last measured hour carried on, then the model (ECMWF), paler
  // than the measured strip.
  if (sunFc.key && state.frames.length) {
    const xOf = (t) => (t - state.frames[0].t) / STEP * slot + slot / 2;
    for (const { t, v } of sunAhead()) {
      const x0 = Math.max(nowX + 4, xOf(t - 3600e3)), x1 = Math.min(w, xOf(t));
      if (v == null || x1 <= x0) continue;
      el('rect', { x: x0, y: 1, width: x1 - x0, height: 4, class: 'sun-cloud', opacity: 0.6 }, graph);
      el('rect', { x: x0, y: 1, width: x1 - x0, height: 4, class: 'sun', opacity: v * 0.6 }, graph);
    }
  }

  // Drizzle and rain a nearby station measured over the past hour (under the
  // sun strip), and while it drizzles now with the radar dry here, "drizzle
  // possible", fading out over WET_FADE.
  const wst = wetStation(state.point);
  if (wst && state.frames.length) {
    const xOf = (t) => (t - state.frames[0].t) / STEP * slot + slot / 2;
    const marks = wst.pts.filter((p) => p.kind);
    for (const p of marks) {
      const x0 = Math.max(0, xOf(p.t - 10 * 60e3)), x1 = Math.min(nowX - 4, xOf(p.t));
      if (x1 > x0) el('rect', { x: x0, y: 6, width: x1 - x0, height: 3, class: `wet ${p.kind}` }, graph);
    }
    if (marks.length) {
      const word = marks.some((p) => p.kind !== 'rain') ? 'drizzle' : 'rain';
      const label = sun ? (sun.name === wst.name ? ` · ${word}` : ` · ${word} · ${wst.name}`) : `${word} · ${wst.name}`;
      if (sun) graph.lastChild.textContent += label;
      else el('text', { x: 0, y: 19, class: 'band' }, graph).textContent = label;
    }
    if ((wst.now === 'drizzle' || wst.now === 'recent') && (series[state.nowIdx] ?? 0) < WET) {
      const end = Math.min(w, xOf(state.frames[state.nowIdx].t + WET_FADE));
      if (end > nowX + 2) {
        const fade = el('linearGradient', { id: 'wetfade', gradientUnits: 'userSpaceOnUse', x1: nowX, y1: 0, x2: end, y2: 0 }, defs);
        el('stop', { offset: 0, 'stop-color': 'var(--drizzle)', 'stop-opacity': 0.55 }, fade);
        el('stop', { offset: 1, 'stop-color': 'var(--drizzle)', 'stop-opacity': 0 }, fade);
        const y = yOf(0.25);
        el('rect', { x: nowX, y, width: end - nowX, height: base - y, fill: 'url(#wetfade)' }, graph);
        el('line', { x1: nowX, x2: end, y1: y, y2: y, class: 'wet-edge' }, graph);
        el('text', { x: nowX + 4, y: y - 4, class: 'band' }, graph).textContent = 'drizzle possible';
      }
    }
  }

  // Reliability strip under the forecast: solid where today's forecasts held
  // up, fading gradually as they held up less.
  if (conf.length) {
    const strip = el('linearGradient', { id: 'truststrip', gradientUnits: 'userSpaceOnUse', x1: nowX, y1: 0, x2: w, y2: 0 }, defs);
    const color = getComputedStyle(document.documentElement).getPropertyValue('--rain').trim();
    el('stop', { offset: 0, 'stop-color': color }, strip);
    for (const [x, n] of conf) el('stop', { offset: offset(x), 'stop-color': color, 'stop-opacity': trustOpacity(n, 0.1) }, strip);
    const sy = base + 5;
    el('rect', { x: nowX, y: sy, width: w - nowX, height: 4, rx: 2, fill: 'url(#truststrip)' }, graph);
    el('text', { x: nowX - 6, y: sy + 4, 'text-anchor': 'end', class: 'band' }, graph).textContent = 'reliability';
  }

  // Curve per run of loaded values; frames still loading pulse on the baseline.
  let run = [];
  const flush = () => {
    if (run.length > 1) {
      const line = monotonePath(run);
      const area = `${line}L${run[run.length - 1][0]},${base}L${run[0][0]},${base}Z`;
      for (const [clip, cls] of [['clip-past', 'past'], ['clip-ahead', '']]) {
        const g = el('g', { 'clip-path': `url(#${clip})`, class: cls }, graph);
        if (clip === 'clip-ahead' && conf.length) g.setAttribute('mask', 'url(#trust-mask)');
        el('path', { d: area, class: 'area' }, g);
        el('path', { d: line, class: 'curve' }, g);
      }
    }
    run = [];
  };
  series.forEach((v, i) => {
    if (v === null) {
      flush();
      // Negative delay keeps the pulse in phase across redraws.
      el('line', { x1: cx(i) - slot / 2, x2: cx(i) + slot / 2, y1: base - 1.5, y2: base - 1.5, class: 'pending', style: `animation-delay:-${performance.now() % 1400}ms` }, graph);
    } else {
      run.push([cx(i), yOf(v)]);
    }
  });
  flush();

  // Buienradar's forecast for the same spot, for comparison.
  const brPts = [];
  state.frames.forEach((f, i) => {
    const v = br.series.get(f.t);
    if (v != null) brPts.push([cx(i), yOf(v)]);
  });
  if (brPts.length > 1) {
    el('path', { d: monotonePath(brPts), class: 'br' }, graph);
    el('line', { x1: w - 142, x2: w - 128, y1: 5, y2: 5, class: 'br' }, graph);
    el('text', { x: w - 124, y: 8, class: 'band' }, graph).textContent = 'Buienradar';
  }
  // Without the merged timeline: DWD's forecast as a line, where it covers.
  const dw = state.mix ? new Map() : dwdSeries(state.point);
  const dwPts = [];
  state.frames.forEach((f, i) => {
    const v = dw.get(f.t);
    if (v != null && i >= state.nowIdx) dwPts.push([cx(i), yOf(v)]);
  });
  if (dwPts.length > 1) {
    el('path', { d: monotonePath(dwPts), class: 'dwd' }, graph);
    el('line', { x1: w - 42, x2: w - 28, y1: 5, y2: 5, class: 'dwd' }, graph);
    el('text', { x: w, y: 8, 'text-anchor': 'end', class: 'band' }, graph).textContent = 'DWD';
  }

  el('line', { x1: nowX, x2: nowX, y1: 2, y2: base, class: 'now' }, graph);
  el('text', { x: nowX, y: h - 4, 'text-anchor': 'middle', class: 'tick now-label' }, graph).textContent = 'now';
  // Labels every 15 minutes, thinned to every 30 where they'd touch (narrow screens).
  const gap = 27;
  const every = slot * 3 >= gap ? 15 : 30;
  state.frames.forEach((f, i) => {
    const x = cx(i);
    if (Math.abs(x - nowX) < gap || x < gap / 2 || x > w - gap / 2) return;
    if (new Date(f.t).getMinutes() % every !== 0) return;
    el('text', { x, y: h - 4, 'text-anchor': 'middle', class: 'tick' }, graph).textContent = hhmm(f.t);
  });

  if (Math.abs(state.pos - state.nowIdx) > 0.01 && state.frames.length) {
    const x = state.pos * slot + slot / 2;
    el('line', { x1: x, x2: x, y1: 2, y2: base, class: 'cursor' }, graph);
    const v = valueAt(series, state.pos);
    el('circle', { cx: x, cy: v == null ? base : yOf(v), r: 3.5, class: 'cursor-dot' }, graph);
  }
}

// Point value between frames, interpolated in log space like the map.
function valueAt(series, pos) {
  const i = Math.floor(pos), t = pos - i;
  const a = series[i], b = series[i + 1];
  if (a == null) return b ?? null;
  if (b == null || t < 0.001) return a;
  return fromByte(Math.round(toByte(a) + (toByte(b) - toByte(a)) * t));
}

// From now on; off KNMI's grid only as far as DWD's run reaches (its last
// step can be a frame short of the timeline's).
function aheadOf(series) {
  const ahead = series.slice(state.nowIdx);
  if (!state.point || !dwd.meta?.map || !offGrid(state.point)) return ahead;
  const n = state.frames.slice(state.nowIdx).findIndex((f) => !dwdMapFile(f.t));
  return n > 0 ? ahead.slice(0, n) : ahead;
}

function drawVerdict(series) {
  let ahead = aheadOf(series);
  // Off KNMI's grid, DWD's frames are all read but have no data at the point
  // (outside its area, or a radar out): say so instead of waiting.
  if (state.point && dwd.meta?.map && offGrid(state.point) && ahead.some((v) => v === null) &&
      state.frames.slice(state.nowIdx, state.nowIdx + ahead.length).every((f) => dwdPt.vals.get(dwdMapFile(f.t)) !== undefined)) {
    $('verdict').textContent = 'No radar data here';
    $('detail').textContent = 'DWD’s latest run has no data for this spot (outside its radars’ reach, or a radar is out).';
    return;
  }
  // KNMI unavailable: fall back to Buienradar's forecast for the verdict.
  if (ahead.some((v) => v === null) && loading.error) {
    const alt = state.frames.slice(state.nowIdx).map((f) => br.series.get(f.t) ?? null);
    if (alt.length && alt.every((v) => v !== null)) {
      ahead = alt;
      verdictFor(ahead);
      $('detail').textContent += ' (Buienradar forecast; KNMI data unavailable.)';
      return;
    }
  }
  verdictFor(ahead);
}

// The forecast's main turn, shared by the verdict and the reliability line.
// Raining now: the frame (from now) where it turns dry, -1 if not within the
// forecast. Dry now: where rain starts (lone drizzle blips ignored), or -1.
function turnOf(ahead) {
  const wet = (v) => v >= WET;
  // Rain stops when the next 10 minutes are dry.
  const dryFrom = (from) => {
    for (let i = from; i < ahead.length; i++) if (!wet(ahead[i]) && !wet(ahead[i + 1] ?? 0)) return i;
    return -1;
  };
  if (wet(ahead[0])) return { wetNow: true, at: dryFrom(1), dryFrom };
  // Ignore lone 5-minute drizzle blips; they're mostly radar noise.
  return { wetNow: false, at: ahead.findIndex((v, i) => wet(v) && (v >= 0.5 || wet(ahead[i + 1] ?? 0))), dryFrom };
}

function verdictFor(ahead) {
  const t = (i) => `<span class="t">${hhmm(state.frames[state.nowIdx + i].t)}</span>`;
  if (!state.point || !ahead.length || ahead.some((v) => v === null)) {
    $('verdict').textContent = 'Reading the radar…';
    $('detail').textContent = '';
    return;
  }
  const until = ahead.length - 1;
  const endTime = hhmm(state.frames[state.nowIdx + until].t);
  const { wetNow, at, dryFrom } = turnOf(ahead);

  // A nearby station measures drizzle or rain the radar doesn't show.
  const wst = wetStation(state.point);
  state.stationVerdict = !!(wst?.now && !wetNow);
  if (state.stationVerdict) {
    const where = `${wst.name} (${Math.round(wst.d)}\u00a0km)`;
    $('verdict').textContent = wst.now === 'rain' ? 'Rain now' : wst.onOff ? 'Drizzle, on and off' : 'Drizzle now';
    let d = wst.now === 'recent'
      ? `${where} measured drizzle on and off over the past hour${wst.lastDrizzle ? `, last at ${hhmm(wst.lastDrizzle)}` : ''}; the radar doesn’t show it.`
      : `Measured at ${where} at ${hhmm(wst.nowAt)}; the radar doesn’t show it.`;
    if (at >= 0) d += ` Radar rain from ${hhmm(state.frames[state.nowIdx + at].t)}.`;
    else if (wst.now !== 'rain') d += ' Drizzle like this usually lasts the next hour or so.';
    $('detail').textContent = d;
    return;
  }

  if (wetNow) {
    const j = at;
    const peak = Math.max(...ahead.slice(0, j < 0 ? undefined : j));
    $('verdict').innerHTML = j < 0 ? `Rain until at least ${t(until)}` : `Dry from ${t(j)}`;
    $('detail').textContent = `${cap(intensity(ahead[0]))} rain now, up to ${peak.toFixed(1)}\u00a0mm/h.`;
    return;
  }
  const s = at;
  if (s < 0) {
    $('verdict').textContent = 'Dry for the next 2 hours';
    $('detail').textContent = `No rain expected here until at least ${endTime}.`;
    return;
  }
  const e = dryFrom(s + 1);
  const spell = ahead.slice(s, e < 0 ? undefined : e);
  const peak = Math.max(...spell);
  const mins = spell.length * 5;
  $('verdict').innerHTML = `Dry until ${t(s)}`;
  $('detail').textContent = e < 0
    ? `Then ${intensity(peak)} rain, up to ${peak.toFixed(1)}\u00a0mm/h, lasting past ${endTime}.`
    : `Then ${intensity(peak)} rain for about ${mins} min, up to ${peak.toFixed(1)}\u00a0mm/h.`;
}

const cap = (s) => s[0].toUpperCase() + s.slice(1);

function drawReadout(series) {
  const fr = state.frames;
  if (!fr.length) return;
  const atNow = Math.abs(state.pos - state.nowIdx) < 0.01;
  const tm = fr[0].t + state.pos * STEP;
  const v = valueAt(series, state.pos);
  const kind = state.pos > state.nowIdx ? 'forecast' : 'radar';
  const when = atNow ? `now (${hhmm(tm)})` : `${hhmm(tm)} ${kind}`;
  const what = v === null ? 'loading…' : v < WET ? 'dry' : `${intensity(v)} rain, ${v.toFixed(1)}\u00a0mm/h`;
  const tkind = v != null && v >= WET ? 'rain' : 'dry';
  const trust = trustAt(state.pos, tkind);
  const sure = trust == null || atNow ? '' : ` · ${trustWord(tkind, trust)}`;
  const bv = br.series.get(fr[Math.round(state.pos)]?.t);
  const ft = fr[Math.round(state.pos)]?.t, ahead = Math.round(state.pos) > state.nowIdx;
  const dv = dwdSeries(state.point).get(ft);
  const kv = state.mix && ahead ? knmiSeries(state.point).get(ft) : null;
  const fmt = (x) => (x < WET ? 'dry' : `${x.toFixed(1)}\u00a0mm/h`);
  // Merged: the two forecasts it averages, then Buienradar's.
  const other = (kv == null ? '' : ` · KNMI ${fmt(kv)}`)
    + (dv == null || Math.round(state.pos) < state.nowIdx ? '' : ` · DWD ${fmt(dv)}`)
    + (bv == null ? '' : ` · Buienradar ${fmt(bv)}`);
  const sky = state.pos <= state.nowIdx ? sunWord(sunSeries(state.point), tm) : null;
  $('readout').textContent = `${when} · ${what}${sky ? ` · ${sky}` : ''}${sure}${other}`;
}

// Scrub the shared timeline by dragging across the graph; it moves continuously.
function scrubTo(e) {
  const r = graph.getBoundingClientRect();
  const n = Math.max(state.frames.length, 1);
  seek((e.clientX - r.left) / r.width * n - 0.5);
}
graph.setAttribute('tabindex', '0');
graph.addEventListener('pointerdown', (e) => {
  if (e.pointerType === 'touch') return;   // touch: handled below
  stop();
  state.userScrubbed = true;
  graph.setPointerCapture(e.pointerId);
  scrubTo(e);
});
graph.addEventListener('pointermove', (e) => {
  if (e.pointerType !== 'touch' && graph.hasPointerCapture(e.pointerId)) scrubTo(e);
});
// Touch: raw touch events with iOS's own handling cancelled. Otherwise iOS
// takes the gesture over (as a scroll/bounce) once the finger drifts
// vertically, and the drag freezes; touch-action alone isn't honoured on svg.
let touchId = null;
graph.addEventListener('touchstart', (e) => {
  const t = e.changedTouches[0];
  touchId = t.identifier;
  e.preventDefault();
  stop();
  state.userScrubbed = true;
  scrubTo(t);
}, { passive: false });
graph.addEventListener('touchmove', (e) => {
  const t = [...e.changedTouches].find((x) => x.identifier === touchId);
  if (!t) return;
  e.preventDefault();
  scrubTo(t);
}, { passive: false });
const endTouch = (e) => { if ([...e.changedTouches].some((x) => x.identifier === touchId)) touchId = null; };
graph.addEventListener('touchend', endTouch);
graph.addEventListener('touchcancel', endTouch);
graph.addEventListener('keydown', (e) => {
  if (e.key === 'Home') { stop(); seek(state.nowIdx); e.preventDefault(); return; }
  const d = { ArrowLeft: -1, ArrowRight: 1 }[e.key];
  if (!d) return;
  stop();
  state.userScrubbed = true;
  seek(Math.round(state.pos) + d);
  e.preventDefault();
});
graph.addEventListener('dblclick', () => seek(state.nowIdx));
addEventListener('resize', render);

// ---------- start ----------

if (!gpu.ok) showStatus('This browser can’t draw the radar map (WebGL is unavailable).');
state.mapSource = store.get('mapsrc') ?? 'both';
syncSourceButtons();
if (store.get('tallgraph') === true) {
  document.body.classList.add('tall-graph');
  $('split').setAttribute('aria-pressed', 'true');
  $('split').setAttribute('aria-label', 'Bigger map');
  map.invalidateSize({ pan: false });
}
sat.on = store.get('clouds') === true;
$('clouds').setAttribute('aria-pressed', String(sat.on));
startLoading();
locate();
refresh();
