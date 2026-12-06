import * as ort from 'onnxruntime-web/wasm';

export interface HarmfulDetection {
  label: string;
  conf: number;
  box: [number, number, number, number];
}

export interface DetectionResult {
  peopleCount: number;
  headBoxes: [number, number, number, number][];
  harmfulBoxes: HarmfulDetection[];
  harmfulLabels: string[];
  occupiedCells: number;
  occupancyRatio: number;
  estimatedCapacity: number;
  densityEstimate: number;
  processingMs: number;
}

export interface DetectionOptions {
  mode?: 'image' | 'video' | 'camera';
  gridRows?: number;
  gridCols?: number;
  peoplePerCell?: number;
  harmfulDetectionEnabled?: boolean;
  personConfThreshold?: number;
}

const FAST_MODEL_URL = '/models/yolov8n.onnx';
const ACCURATE_MODEL_URL = '/models/yolov8s.onnx';
const WASM_URL = '/ort/ort-wasm-simd-threaded.wasm';
const MODEL_INPUT_SIZE = 416;
const PERSON_CLASS_ID = 0;

const HARMFUL_CLASSES: ReadonlyArray<{ id: number; label: string; minConf: number }> = [
  { id: 43, label: 'knife', minConf: 0.16 },
  { id: 76, label: 'scissors', minConf: 0.22 },
  { id: 34, label: 'baseball bat', minConf: 0.3 },
];

let fastSessionPromise: Promise<ort.InferenceSession> | null = null;
let fastSession: ort.InferenceSession | null = null;
let accurateSessionPromise: Promise<ort.InferenceSession> | null = null;
let accurateSession: ort.InferenceSession | null = null;

let cachedWasmBinary: ArrayBuffer | null = null;
const cachedModelBytes = new Map<string, ArrayBuffer>();

let offscreenCanvas: HTMLCanvasElement | null = null;
let offscreenCtx: CanvasRenderingContext2D | null = null;
let inputBuffer: Float32Array | null = null;
let inferQueue: Promise<unknown> = Promise.resolve();

let liveFrameCounter = 0;
let lastLiveHarmfulBoxes: HarmfulDetection[] = [];
let lastLiveHarmfulAt = 0;

export function resetLiveDetectorState(): void {
  liveFrameCounter = 0;
  lastLiveHarmfulBoxes = [];
  lastLiveHarmfulAt = 0;
}

function getCanvasAndBuffer(): {
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
  buffer: Float32Array;
} | null {
  if (typeof document === 'undefined') return null;
  if (!offscreenCanvas) {
    offscreenCanvas = document.createElement('canvas');
    offscreenCanvas.width = MODEL_INPUT_SIZE;
    offscreenCanvas.height = MODEL_INPUT_SIZE;
    offscreenCtx = offscreenCanvas.getContext('2d', { willReadFrequently: true });
  }
  if (!offscreenCtx) return null;
  if (!inputBuffer) {
    inputBuffer = new Float32Array(3 * MODEL_INPUT_SIZE * MODEL_INPUT_SIZE);
  }
  return { canvas: offscreenCanvas, ctx: offscreenCtx, buffer: inputBuffer };
}

async function fetchArrayBuffer(url: string, label: string): Promise<ArrayBuffer> {
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`Failed to load ${label} (${res.status} ${res.statusText})`);
  }
  return res.arrayBuffer();
}

async function createSessionFromUrl(modelUrl: string, label: string): Promise<ort.InferenceSession> {
  if (!cachedWasmBinary) {
    cachedWasmBinary = await fetchArrayBuffer(WASM_URL, 'ONNX Runtime WASM');
  }
  let modelBytes = cachedModelBytes.get(modelUrl);
  if (!modelBytes) {
    modelBytes = await fetchArrayBuffer(modelUrl, label);
    cachedModelBytes.set(modelUrl, modelBytes);
  }

  // Pass wasmBinary + object wasmPaths without a string prefix so ort uses its embedded JS glue
  // instead of calling import('/ort/*.mjs'), which Vite dev server blocks on /public files.
  ort.env.wasm.wasmPaths = { wasm: WASM_URL };
  ort.env.wasm.wasmBinary = cachedWasmBinary;
  ort.env.wasm.numThreads = 1;
  ort.env.wasm.simd = true;

  const session = await ort.InferenceSession.create(modelBytes, {
    executionProviders: ['wasm'],
    graphOptimizationLevel: 'all',
  });

  // Warm up with a blank tensor so the first real detection is immediate.
  try {
    const blank = new ort.Tensor(
      'float32',
      new Float32Array(3 * MODEL_INPUT_SIZE * MODEL_INPUT_SIZE),
      [1, 3, MODEL_INPUT_SIZE, MODEL_INPUT_SIZE],
    );
    const outputs = await session.run({ [session.inputNames[0]]: blank });
    for (const tensor of Object.values(outputs)) {
      tensor.dispose?.();
    }
    blank.dispose?.();
  } catch {
    // Ignore warmup failures; actual inference will still work.
  }

  return session;
}

async function loadFastSession(): Promise<ort.InferenceSession> {
  if (fastSession) return fastSession;
  if (!fastSessionPromise) {
    fastSessionPromise = createSessionFromUrl(FAST_MODEL_URL, 'YOLOv8n ONNX model')
      .then((s) => {
        fastSession = s;
        return s;
      })
      .catch((err) => {
        fastSessionPromise = null;
        throw err;
      });
  }
  return fastSessionPromise;
}

async function loadAccurateSession(): Promise<ort.InferenceSession> {
  if (accurateSession) return accurateSession;
  if (!accurateSessionPromise) {
    accurateSessionPromise = createSessionFromUrl(ACCURATE_MODEL_URL, 'YOLOv8s ONNX model')
      .then((s) => {
        accurateSession = s;
        return s;
      })
      .catch((err) => {
        accurateSessionPromise = null;
        throw err;
      });
  }
  return accurateSessionPromise;
}

export function warmupYoloDetector(): Promise<boolean> {
  return loadFastSession()
    .then(() => {
      // Preload YOLOv8s quietly after YOLOv8n is warm so images & weapon checks are instant.
      void loadAccurateSession().catch(() => {});
      return true;
    })
    .catch((err) => {
      console.error('YOLOv8n warmup failed:', err);
      return false;
    });
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

type NormBox = [number, number, number, number];

function boxArea(b: NormBox): number {
  return Math.max(1e-7, (b[2] - b[0]) * (b[3] - b[1]));
}

function intersectionArea(a: NormBox, b: NormBox): number {
  const ix1 = Math.max(a[0], b[0]);
  const iy1 = Math.max(a[1], b[1]);
  const ix2 = Math.min(a[2], b[2]);
  const iy2 = Math.min(a[3], b[3]);
  return Math.max(0, ix2 - ix1) * Math.max(0, iy2 - iy1);
}

function buildHeadBox(x1: number, y1: number, x2: number, y2: number): NormBox {
  const w = Math.max(0.005, x2 - x1);
  const h = Math.max(0.005, y2 - y1);
  const headH = Math.max(0.015, h * 0.34);
  const headW = Math.max(0.015, w * 0.62);
  const cx = x1 + w * 0.5;
  const hx1 = clamp01(cx - headW * 0.5);
  const hy1 = clamp01(y1);
  const hx2 = clamp01(hx1 + headW);
  const hy2 = clamp01(hy1 + headH);
  return [
    Math.round(hx1 * 10000) / 10000,
    Math.round(hy1 * 10000) / 10000,
    Math.round(hx2 * 10000) / 10000,
    Math.round(hy2 * 10000) / 10000,
  ];
}

function deduplicatePersons(
  raw: Array<{ box: NormBox; conf: number }>,
): { persons: NormBox[]; heads: NormBox[] } {
  const filtered: Array<{ box: NormBox; conf: number; head: NormBox }> = [];

  for (const item of raw) {
    const [x1, y1, x2, y2] = item.box;
    const w = x2 - x1;
    const h = y2 - y1;
    if (w < 0.006 || h < 0.008) continue;

    const areaRatio = w * h;
    let minConf = 0.08;
    if (areaRatio > 0.12) minConf = 0.25;
    else if (areaRatio > 0.02) minConf = 0.15;
    if (item.conf < minConf) continue;

    const head = buildHeadBox(x1, y1, x2, y2);
    if (head[2] - head[0] < 0.005 || head[3] - head[1] < 0.005) continue;
    filtered.push({ box: item.box, conf: item.conf, head });
  }

  filtered.sort((a, b) => b.conf - a.conf);

  const keptPersons: NormBox[] = [];
  const keptHeads: NormBox[] = [];

  for (const cand of filtered) {
    const pArea = boxArea(cand.box);
    const hArea = boxArea(cand.head);
    let suppress = false;

    for (let i = 0; i < keptPersons.length; i++) {
      const kp = keptPersons[i];
      const kpArea = boxArea(kp);
      const pInter = intersectionArea(cand.box, kp);
      if (pInter > 0) {
        const pIou = pInter / (pArea + kpArea - pInter);
        const pContain = pInter / Math.min(pArea, kpArea);
        if (pIou > 0.5 || ((pArea > 0.08 || kpArea > 0.08) && pContain > 0.65)) {
          suppress = true;
          break;
        }
      }

      const kh = keptHeads[i];
      const khArea = boxArea(kh);
      const hInter = intersectionArea(cand.head, kh);
      if (hInter > 0) {
        const hIou = hInter / (hArea + khArea - hInter);
        const hContain = hInter / Math.min(hArea, khArea);
        if (hIou > 0.5 || hContain > 0.72) {
          suppress = true;
          break;
        }
      }
    }

    if (!suppress) {
      keptPersons.push(cand.box);
      keptHeads.push(cand.head);
    }
  }

  return { persons: keptPersons, heads: keptHeads };
}

function deduplicateHarmful(raw: HarmfulDetection[]): HarmfulDetection[] {
  const priority = (label: string) => (label === 'knife' ? 2 : label === 'scissors' ? 1 : 0);
  const sorted = [...raw].sort((a, b) => {
    const diff = b.conf - a.conf;
    if (Math.abs(diff) > 0.08) return diff;
    return priority(b.label) - priority(a.label);
  });

  const kept: HarmfulDetection[] = [];
  for (const cand of sorted) {
    const cArea = boxArea(cand.box);
    let suppress = false;
    for (const k of kept) {
      const kArea = boxArea(k.box);
      const inter = intersectionArea(cand.box, k.box);
      if (inter <= 0) continue;
      const iou = inter / (cArea + kArea - inter);
      const contain = inter / Math.min(cArea, kArea);
      if (iou > 0.3 || contain > 0.55) {
        suppress = true;
        break;
      }
    }
    if (!suppress) kept.push(cand);
  }
  return kept;
}

function computeGridMetrics(
  headBoxes: NormBox[],
  gridRows: number,
  gridCols: number,
  peoplePerCell: number,
) {
  const occupied = new Set<string>();
  for (const [x1, y1, x2, y2] of headBoxes) {
    const cx = clamp01((x1 + x2) * 0.5);
    const cy = clamp01((y1 + y2) * 0.5);
    const col = Math.min(gridCols - 1, Math.max(0, Math.floor(cx * gridCols)));
    const row = Math.min(gridRows - 1, Math.max(0, Math.floor(cy * gridRows)));
    occupied.add(`${row},${col}`);
  }
  const occupiedCells = occupied.size;
  const totalCells = Math.max(1, gridRows * gridCols);
  const occupancyRatio = Math.round((occupiedCells / totalCells) * 1000) / 1000;
  const estimatedCapacity = Math.round(totalCells * peoplePerCell);
  const densityEstimate = Math.max(headBoxes.length, Math.round(occupiedCells * peoplePerCell));
  return { occupiedCells, occupancyRatio, estimatedCapacity, densityEstimate };
}

interface PassOptions {
  sx: number;
  sy: number;
  sw: number;
  sh: number;
  fullW: number;
  fullH: number;
  personFloor: number;
  harmfulEnabled: boolean;
  rotate90?: boolean;
  detectPersons?: boolean;
}

async function runSessionPass(
  session: ort.InferenceSession,
  source: HTMLVideoElement | HTMLImageElement | ImageBitmap | HTMLCanvasElement,
  opts: PassOptions,
): Promise<{ rawPersons: Array<{ box: NormBox; conf: number }>; rawHarmful: HarmfulDetection[] }> {
  const canvasInfo = getCanvasAndBuffer();
  if (!canvasInfo) throw new Error('Detection canvas unavailable');

  const { ctx, buffer } = canvasInfo;
  const { sx, sy, sw, sh, fullW, fullH, rotate90 = false, detectPersons = true } = opts;
  const effW = rotate90 ? sh : sw;
  const effH = rotate90 ? sw : sh;

  const scale = Math.min(MODEL_INPUT_SIZE / effW, MODEL_INPUT_SIZE / effH);
  const newW = Math.max(1, Math.round(effW * scale));
  const newH = Math.max(1, Math.round(effH * scale));
  const padX = Math.floor((MODEL_INPUT_SIZE - newW) / 2);
  const padY = Math.floor((MODEL_INPUT_SIZE - newH) / 2);

  ctx.fillStyle = '#727272';
  ctx.fillRect(0, 0, MODEL_INPUT_SIZE, MODEL_INPUT_SIZE);
  if (rotate90) {
    ctx.save();
    ctx.translate(padX + newW, padY);
    ctx.rotate(Math.PI / 2);
    ctx.drawImage(source, sx, sy, sw, sh, 0, 0, newH, newW);
    ctx.restore();
  } else {
    ctx.drawImage(source, sx, sy, sw, sh, padX, padY, newW, newH);
  }

  const imageData = ctx.getImageData(0, 0, MODEL_INPUT_SIZE, MODEL_INPUT_SIZE).data;
  const area = MODEL_INPUT_SIZE * MODEL_INPUT_SIZE;
  const inv255 = 1 / 255;

  for (let i = 0; i < area; i++) {
    const p = i * 4;
    buffer[i] = imageData[p] * inv255;
    buffer[area + i] = imageData[p + 1] * inv255;
    buffer[area * 2 + i] = imageData[p + 2] * inv255;
  }

  const inputTensor = new ort.Tensor('float32', buffer, [1, 3, MODEL_INPUT_SIZE, MODEL_INPUT_SIZE]);
  const outputs = await session.run({ [session.inputNames[0]]: inputTensor });
  const outputTensor = outputs[session.outputNames[0]];
  const data = outputTensor.data as Float32Array;
  const numAnchors = outputTensor.dims[2] ?? 3549;

  const rawPersons: Array<{ box: NormBox; conf: number }> = [];
  const rawHarmful: HarmfulDetection[] = [];

  const normOffsetX = sx / fullW;
  const normOffsetY = sy / fullH;
  const normScaleX = sw / fullW;
  const normScaleY = sh / fullH;

  for (let a = 0; a < numAnchors; a++) {
    const personScore = detectPersons ? data[(4 + PERSON_CLASS_ID) * numAnchors + a] : 0;

    let bestHarmClass: (typeof HARMFUL_CLASSES)[number] | null = null;
    let bestHarmScore = 0;
    if (opts.harmfulEnabled) {
      for (let h = 0; h < HARMFUL_CLASSES.length; h++) {
        const cls = HARMFUL_CLASSES[h];
        const score = data[(4 + cls.id) * numAnchors + a];
        if (score >= cls.minConf && score > bestHarmScore) {
          bestHarmScore = score;
          bestHarmClass = cls;
        }
      }
    }

    if (personScore < opts.personFloor && !bestHarmClass) {
      continue;
    }

    const cx = data[a];
    const cy = data[numAnchors + a];
    const bw = data[2 * numAnchors + a];
    const bh = data[3 * numAnchors + a];

    const localX1 = clamp01((cx - bw * 0.5 - padX) / newW);
    const localY1 = clamp01((cy - bh * 0.5 - padY) / newH);
    const localX2 = clamp01((cx + bw * 0.5 - padX) / newW);
    const localY2 = clamp01((cy + bh * 0.5 - padY) / newH);

    let rx1: number;
    let ry1: number;
    let rx2: number;
    let ry2: number;
    if (rotate90) {
      rx1 = localY1;
      ry1 = 1 - localX2;
      rx2 = localY2;
      ry2 = 1 - localX1;
    } else {
      rx1 = localX1;
      ry1 = localY1;
      rx2 = localX2;
      ry2 = localY2;
    }

    const x1 = clamp01(normOffsetX + rx1 * normScaleX);
    const y1 = clamp01(normOffsetY + ry1 * normScaleY);
    const x2 = clamp01(normOffsetX + rx2 * normScaleX);
    const y2 = clamp01(normOffsetY + ry2 * normScaleY);
    if (x2 <= x1 || y2 <= y1) continue;

    if (personScore >= opts.personFloor) {
      rawPersons.push({ box: [x1, y1, x2, y2], conf: personScore });
    }
    if (bestHarmClass) {
      rawHarmful.push({
        label: bestHarmClass.label,
        conf: Math.round(bestHarmScore * 100) / 100,
        box: [
          Math.round(x1 * 10000) / 10000,
          Math.round(y1 * 10000) / 10000,
          Math.round(x2 * 10000) / 10000,
          Math.round(y2 * 10000) / 10000,
        ],
      });
    }
  }

  inputTensor.dispose?.();
  for (const tensor of Object.values(outputs)) {
    tensor.dispose?.();
  }

  return { rawPersons, rawHarmful };
}

async function runTiledGrid(
  session: ort.InferenceSession,
  source: HTMLVideoElement | HTMLImageElement | ImageBitmap | HTMLCanvasElement,
  srcWidth: number,
  srcHeight: number,
  gridN: number,
  personFloor: number,
  harmfulEnabled: boolean,
): Promise<{ rawPersons: Array<{ box: NormBox; conf: number }>; rawHarmful: HarmfulDetection[] }> {
  const rawPersons: Array<{ box: NormBox; conf: number }> = [];
  const rawHarmful: HarmfulDetection[] = [];
  const stepX = srcWidth / gridN;
  const stepY = srcHeight / gridN;
  const tw = Math.min(srcWidth, Math.max(64, Math.round(stepX * 1.15)));
  const th = Math.min(srcHeight, Math.max(64, Math.round(stepY * 1.15)));

  for (let r = 0; r < gridN; r++) {
    for (let c = 0; c < gridN; c++) {
      const ox = Math.min(Math.max(0, Math.round(c * stepX)), Math.max(0, srcWidth - tw));
      const oy = Math.min(Math.max(0, Math.round(r * stepY)), Math.max(0, srcHeight - th));
      const tileRes = await runSessionPass(session, source, {
        sx: ox,
        sy: oy,
        sw: tw,
        sh: th,
        fullW: srcWidth,
        fullH: srcHeight,
        personFloor,
        harmfulEnabled,
      });
      rawPersons.push(...tileRes.rawPersons);
      rawHarmful.push(...tileRes.rawHarmful);
    }
  }

  return { rawPersons, rawHarmful };
}

export function detectFromSource(
  source: HTMLVideoElement | HTMLImageElement | ImageBitmap | HTMLCanvasElement,
  srcWidth: number,
  srcHeight: number,
  options: DetectionOptions = {},
): Promise<DetectionResult> {
  const task = inferQueue.then(() => runDetectionInternal(source, srcWidth, srcHeight, options));
  inferQueue = task.catch(() => undefined);
  return task;
}

async function runDetectionInternal(
  source: HTMLVideoElement | HTMLImageElement | ImageBitmap | HTMLCanvasElement,
  srcWidth: number,
  srcHeight: number,
  options: DetectionOptions,
): Promise<DetectionResult> {
  const startedAt = performance.now();
  if (srcWidth <= 0 || srcHeight <= 0) {
    throw new Error('Invalid media dimensions');
  }

  const mode = options.mode ?? 'camera';
  const harmfulEnabled = options.harmfulDetectionEnabled ?? true;
  const personFloor = options.personConfThreshold ?? (mode === 'image' ? 0.08 : 0.12);

  let rawPersons: Array<{ box: NormBox; conf: number }> = [];
  let rawHarmful: HarmfulDetection[] = [];

  if (mode === 'image') {
    let session: ort.InferenceSession;
    try {
      session = await loadAccurateSession();
    } catch {
      session = await loadFastSession();
    }
    const fastSess = await loadFastSession();

    const fullPass = await runSessionPass(session, source, {
      sx: 0,
      sy: 0,
      sw: srcWidth,
      sh: srcHeight,
      fullW: srcWidth,
      fullH: srcHeight,
      personFloor,
      harmfulEnabled,
    });
    rawPersons.push(...fullPass.rawPersons);
    rawHarmful.push(...fullPass.rawHarmful);

    const medianArea = (boxes: NormBox[]) => {
      if (boxes.length === 0) return 0;
      const areas = boxes.map((b) => (b[2] - b[0]) * (b[3] - b[1])).sort((a, b) => a - b);
      return areas[Math.floor(areas.length / 2)];
    };

    const kept1 = deduplicatePersons(rawPersons).persons;
    const maxAreaRatio = kept1.reduce((mx, b) => {
      const a = (b[2] - b[0]) * (b[3] - b[1]);
      return a > mx ? a : mx;
    }, 0);

    // Adaptive multi-scale tiling (2x2 -> 3x3 -> 4x4) for dense, distant, stadium & overhead crowds.
    if (kept1.length === 0 || (maxAreaRatio < 0.15 && kept1.length < 40)) {
      const tile2 = await runTiledGrid(fastSess, source, srcWidth, srcHeight, 2, personFloor, harmfulEnabled);
      rawPersons.push(...tile2.rawPersons);
      rawHarmful.push(...tile2.rawHarmful);

      const kept2 = deduplicatePersons(rawPersons).persons;
      const medArea2 = medianArea(kept2);
      if (kept2.length <= 12 || (kept2.length >= 8 && medArea2 < 0.025)) {
        const tile3 = await runTiledGrid(fastSess, source, srcWidth, srcHeight, 3, personFloor, harmfulEnabled);
        rawPersons.push(...tile3.rawPersons);
        rawHarmful.push(...tile3.rawHarmful);

        const kept3 = deduplicatePersons(rawPersons).persons;
        const medArea3 = medianArea(kept3);
        if (kept3.length <= 20 || (kept3.length >= 15 && medArea3 < 0.012)) {
          const tile4 = await runTiledGrid(fastSess, source, srcWidth, srcHeight, 4, personFloor, harmfulEnabled);
          rawPersons.push(...tile4.rawPersons);
          rawHarmful.push(...tile4.rawHarmful);
        }
      }
    }

    // Check 90-degree rotated orientation for vertically held knives/weapons.
    if (harmfulEnabled && rawHarmful.length === 0) {
      const rotPass = await runSessionPass(session, source, {
        sx: 0,
        sy: 0,
        sw: srcWidth,
        sh: srcHeight,
        fullW: srcWidth,
        fullH: srcHeight,
        personFloor,
        harmfulEnabled: true,
        rotate90: true,
        detectPersons: false,
      });
      rawHarmful.push(...rotPass.rawHarmful);
    }
  } else {
    // Live camera or playing video: fast YOLOv8n backbone + periodic YOLOv8s weapon & overhead fallback.
    const fastSess = await loadFastSession();
    const fastPass = await runSessionPass(fastSess, source, {
      sx: 0,
      sy: 0,
      sw: srcWidth,
      sh: srcHeight,
      fullW: srcWidth,
      fullH: srcHeight,
      personFloor,
      harmfulEnabled,
    });
    rawPersons.push(...fastPass.rawPersons);
    rawHarmful.push(...fastPass.rawHarmful);

    // Overhead / distant crowd video fallback when full-frame pass sees 0 people.
    if (mode === 'video' && rawPersons.length === 0) {
      const tile2 = await runTiledGrid(fastSess, source, srcWidth, srcHeight, 2, 0.1, harmfulEnabled);
      rawPersons.push(...tile2.rawPersons);
      rawHarmful.push(...tile2.rawHarmful);
      if (rawPersons.length <= 2) {
        const tile3 = await runTiledGrid(fastSess, source, srcWidth, srcHeight, 3, 0.1, harmfulEnabled);
        rawPersons.push(...tile3.rawPersons);
        rawHarmful.push(...tile3.rawHarmful);
      }
    }

    // Kick off YOLOv8s background load and run periodic accurate + rotated weapon checks.
    if (!accurateSession) {
      void loadAccurateSession().catch(() => {});
    }
    if (!harmfulEnabled) {
      lastLiveHarmfulBoxes = [];
      lastLiveHarmfulAt = 0;
    } else {
      liveFrameCounter += 1;
      if (accurateSession && liveFrameCounter % 4 === 1) {
        const checkRotated = liveFrameCounter % 8 === 1;
        const weaponPass = await runSessionPass(accurateSession, source, {
          sx: 0,
          sy: 0,
          sw: srcWidth,
          sh: srcHeight,
          fullW: srcWidth,
          fullH: srcHeight,
          personFloor,
          harmfulEnabled: true,
          rotate90: checkRotated,
          detectPersons: !checkRotated,
        });
        if (!checkRotated && weaponPass.rawPersons.length > rawPersons.length) {
          rawPersons = weaponPass.rawPersons;
        }
        const mergedThisCheck = deduplicateHarmful([...rawHarmful, ...weaponPass.rawHarmful]);
        lastLiveHarmfulBoxes = mergedThisCheck;
        lastLiveHarmfulAt = Date.now();
        rawHarmful = mergedThisCheck;
      } else if (lastLiveHarmfulBoxes.length > 0 && Date.now() - lastLiveHarmfulAt < 2500) {
        rawHarmful.push(...lastLiveHarmfulBoxes);
      }
    }
  }

  const { heads } = deduplicatePersons(rawPersons);
  const harmfulBoxes = deduplicateHarmful(rawHarmful);
  const harmfulLabels = Array.from(new Set(harmfulBoxes.map((h) => h.label))).sort();

  const gridRows = options.gridRows ?? 6;
  const gridCols = options.gridCols ?? 8;
  const peoplePerCell = options.peoplePerCell ?? 2;
  const grid = computeGridMetrics(heads, gridRows, gridCols, peoplePerCell);

  return {
    peopleCount: heads.length,
    headBoxes: heads,
    harmfulBoxes,
    harmfulLabels,
    occupiedCells: grid.occupiedCells,
    occupancyRatio: grid.occupancyRatio,
    estimatedCapacity: grid.estimatedCapacity,
    densityEstimate: grid.densityEstimate,
    processingMs: Math.round(performance.now() - startedAt),
  };
}
