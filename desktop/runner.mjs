#!/usr/bin/env node
/**
 * GEV desktop runner — the headless side of the God's Eye View desktop app.
 *
 * This process owns the live data: it imports the same layer modules the web
 * app loads in the browser, driven through the app's own `LayerLifecycle`,
 * and talks to the Qt shell over newline-delimited JSON on stdin/stdout.
 *
 * Why this exists: the upstream app is a browser page; without a browser
 * nothing refreshes. Keeping the fetches in a long-lived Node process gives
 * the desktop app a persistent, headless feed that can be queried even while
 * the window is closed (the tray's Close-to-tray setting).
 *
 * Protocol (one JSON object per line):
 *   in : {"id":1,"cmd":"query","layer":"flights"}
 *        {"id":2,"cmd":"status"}
 *        {"id":3,"cmd":"set","layer":"earthquakes","enabled":true}
 *        {"id":4,"cmd":"anchors"}   — keyless JSON anchors (flights, quakes)
 *        {"id":5,"cmd":"quit"}
 *   out: {"id":1,"ok":true,"layer":"flights","data":{...},"meta":{...}}
 *        {"event":"layer","layer":"earthquakes","state":"loading"|"live"|"off","error":null}
 *        {"event":"status","layers":{...}}
 *
 * The runner stays usable when the upstream packages are missing or a layer
 * fails: a failed layer answers {"ok":false,"error":"..."} and the shell
 * shows it; it never crashes the process.
 */

import { registerHooks } from 'node:module';
import { createInterface } from 'node:readline';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import fs from 'node:fs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = fs.existsSync(path.resolve(HERE, '..', 'src', 'layers'))
  ? path.resolve(HERE, '..')
  : process.cwd();
const APP_VERSION = readVersion();

/** Minimal stand-ins for browser-only package surfaces the layer modules import. */
const MOCKS = {
  cesium: 'data:text/javascript,' + encodeURIComponent(`
    export const VERSION = 'desktop-mock';
    export class Event { addEventListener(){} removeEventListener(){} }
    export class EllipsoidTerrainProvider {}
    export class GeographicTilingScheme { constructor(){ this.rectangle = {}; } }
    export class WebMercatorTilingScheme { constructor(){ this.rectangle = {}; } }
    export class UrlTemplateImageryProvider { constructor(o){ Object.assign(this, o); } }
    export class OpenStreetMapImageryProvider { constructor(o){ Object.assign(this, o); } }
    export class ArcGisMapServerImageryProvider { static fromUrl(){ return Promise.resolve({}); } }
    export class Credit { constructor(t){ this.html = t; } }
    export class IonImageryProvider { static fromAssetId(){ return Promise.resolve({}); } }
    export class IonResource { static fromAssetId(){ return Promise.resolve({}); } }
    export class CesiumTerrainProvider { static fromUrl(){ return Promise.resolve({}); } }
    export const IonWorldImageryStyle = { AERIAL: 2, AERIAL_WITH_LABELS: 3 };
    export const Rectangle = { MAX_VALUE: {} };
    export const Request = {};
    export class Resource { constructor(o){ Object.assign(this, o); } }
    export class RuntimeError extends Error {}
    export class ImageryLayer { constructor(p){ this.provider = p; } }
    export const sampleTerrain = () => Promise.resolve([]);
    export const sampleTerrainMostDetailed = () => Promise.resolve([]);
    export const defined = () => false;
    export const Cartesian3 = { fromDegrees: () => ({}), fromCartesian: () => ({}) };
    export const Cartographic = { fromCartesian: () => ({}), fromDegrees: () => ({}) };
    export const Math = {};
    export default new Proxy({}, { get: () => class {} });
  `),
  'satellite.js': 'data:text/javascript,export const eciToGeodetic=()=>({}),gstime=()=>0,propagate=()=>({}),json2satrec=()=>({}),twoline2satrec=()=>({}),eciToEcf=()=>({}),ecfToLookAngles=()=>({}),geodeticToEcf=()=>({}),degreesToRadians=(x)=>x,radiansToDegrees=(x)=>x,degreesLat=(x)=>x,degreesLong=(x)=>x;',
  mgrs: 'data:text/javascript,export const forward=()=>"0";export const inverse=()=>[0,0];',
  'hls.js': 'data:text/javascript,export default class {};',
};

registerHooks({
  resolve(specifier, context, next) {
    if (MOCKS[specifier]) return { url: MOCKS[specifier], shortCircuit: true };
    if (specifier.endsWith('.vue'))
      return { url: 'data:text/javascript,export default {};', shortCircuit: true };
    if (/\.(css|png|svg)$/i.test(specifier))
      return { url: 'data:text/javascript,export default "";', shortCircuit: true };
    return next(specifier, context);
  },
});

function readVersion() {
  try {
    const pkg = JSON.parse(
      fs.readFileSync(path.resolve(ROOT, 'package.json'), 'utf8'),
    );
    return String(pkg.version || '0.0.0');
  } catch {
    return '0.0.0';
  }
}

/** stdout is the protocol; anything a library prints goes to stderr. */
function emit(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}
const logLine = (...parts) => {
  try {
    process.stderr.write(`[runner] ${parts.join(' ')}\n`);
  } catch {
    /* stderr closed: stdout is the contract */
  }
};
console.log = logLine;
console.info = logLine;
console.warn = logLine;
console.debug = logLine;
console.error = logLine;

async function importApp(rel) {
  return import(pathToFileURL(path.join(ROOT, rel)).href);
}

/**
 * The app's sources call relative URLs (`/api/flights`, `/api/usgs/...`)
 * because in a browser they share the page origin. In Node there is no
 * origin, so the runner supplies one — the local app server the shell
 * starts — and every relative request is resolved against it. Absolute
 * upstream URLs (firms.modaps.eosdis.nasa.gov, ...) pass through untouched.
 */
function installFetchOrigin() {
  const arg = process.argv.find((a) => a.startsWith('--origin='));
  const origin = (
    arg ? arg.slice(9) : process.env.GEV_ORIGIN || 'http://127.0.0.1:4173'
  ).replace(/\/$/, '');
  const nativeFetch = globalThis.fetch?.bind(globalThis);
  if (!nativeFetch) return;
  globalThis.fetch = (input, init) => {
    if (typeof input === 'string' && input.startsWith('/')) {
      return nativeFetch(origin + input, init);
    }
    return nativeFetch(input, init);
  };
  logLine('fetch origin', origin);
}
installFetchOrigin();

/**
 * A layer the runner can drive. `create` returns the upstream layer module,
 * `enabledByDefault` starts it shortly after boot, `key` is the public layer
 * id in the app (flights, earthquakes, ...).
 */
const LAYERS = [
  {
    key: 'flights',
    label: 'Live Flights',
    module: 'src/data/flights.js',
    enabledByDefault: true,
    pollMs: 60_000,
    // The layer's scene-bound half (icons, viewer) only runs in a browser,
    // so the desktop runner reads the feed directly: the same source the
    // layer ingests, returning the normalized `records` snapshot.
    create: async () => {
      const { createFlightSource } = await importApp(
        'src/sources/live/standalone.js',
      );
      return makeFeedLayer(createFlightSource());
    },
  },
  {
    key: 'military',
    label: 'Military Flights',
    module: 'src/sources/live/standalone.js',
    enabledByDefault: false,
    pollMs: 60_000,
    create: async (mod) => makeFeedLayer(mod.createMilitarySource()),
  },
  {
    key: 'earthquakes',
    label: 'Earthquakes',
    module: 'src/layers/earthquakes/source.js',
    enabledByDefault: true,
    pollMs: 120_000,
    create: async (mod) => makeFeedLayer(mod.createUsgsEarthquakeSource()),
  },
  {
    key: 'satellites',
    label: 'Satellites',
    module: 'src/layers/satellites/source.js',
    enabledByDefault: false,
    pollMs: 300_000,
    create: async (mod) => makeFeedLayer(mod.createSatelliteSource()),
  },
  {
    key: 'fire-perimeters',
    label: 'Fire Perimeters',
    module: 'src/layers/perimeters/source.js',
    enabledByDefault: false,
    pollMs: 300_000,
    create: async (mod) => makeFeedLayer(mod.createWfigsPerimeterSource()),
  },
];

/**
 * A live feed (flights, earthquakes, satellites, perimeters): the real source
 * module's `getSnapshot`, whose `records` (or `items`) array is the list.
 */
function makeFeedLayer(source) {
  return {
    async query(signal) {
      const snap = await source.getSnapshot({ signal });
      // Sources differ: some return a bare array (earthquakes), others an
      // object holding the list (flights: `records`).
      const rows = Array.isArray(snap)
        ? snap
        : Array.isArray(snap?.records)
          ? snap.records
          : Array.isArray(snap?.items)
            ? snap.items
            : Array.isArray(snap?.satellites)
              ? snap.satellites
              : [];
      return { rows, stats: snap?.stats ?? null, kind: source.label ?? null };
    },
  };
}

/** A layer the app module already built, queried through its public API. */
function makeAppLayer(layer, kinds) {
  if (!layer)
    throw new TypeError('application layer module has no default export');
  return {
    async query() {
      // `getDetectableObjects` is the layer's public list of what is drawn;
      // `getStats` carries the counts and the last error state.
      const rows =
        typeof layer.getDetectableObjects === 'function'
          ? layer.getDetectableObjects() ?? []
          : [];
      const stats =
        typeof layer.getStats === 'function' ? layer.getStats() : null;
      return { rows: rows.slice(0, 2000), stats, kinds };
    },
  };
}

const layers = new Map();
let started = false;

function layerState(key) {
  return layers.get(key) ?? null;
}

/** Bring one layer up, on first use. Errors are reported, never thrown. */
async function ensureLayer(def) {
  let entry = layers.get(def.key);
  if (entry) return entry;
  entry = {
    key: def.key,
    label: def.label,
    def,
    impl: null,
    error: null,
    state: 'off',
    rows: null,
    rowsAt: 0,
    timer: null,
    inflight: null,
  };
  layers.set(def.key, entry);
  try {
    const mod = await importApp(def.module);
    entry.impl = await def.create(mod);
  } catch (error) {
    entry.error = String(error?.message || error);
    entry.state = 'error';
    emit({ event: 'layer', layer: def.key, state: 'error', error: entry.error });
  }
  return entry;
}

function snapshotOf(layer) {
  // The flight layer keeps its contacts in its own records; getStats() is the
  // cheap public summary, getDetectableObjects() the rows.
  const objects =
    typeof layer.getDetectableObjects === 'function'
      ? layer.getDetectableObjects()
      : [];
  return {
    stats: typeof layer.getStats === 'function' ? layer.getStats() : null,
    rows: objects,
  };
}

async function refresh(def) {
  const entry = await ensureLayer(def);
  if (!entry.impl || entry.state === 'error') return;
  if (entry.inflight) return entry.inflight;
  entry.inflight = (async () => {
    entry.state = 'loading';
    emit({ event: 'layer', layer: def.key, state: 'loading', error: null });
    try {
      const data = await entry.impl.query();
      entry.rows = normalize(data);
      entry.rowsAt = Date.now();
      entry.state = 'live';
      entry.error = null;
      emit({
        event: 'layer',
        layer: def.key,
        state: 'live',
        error: null,
        count: Array.isArray(entry.rows) ? entry.rows.length : null,
      });
    } catch (error) {
      entry.state = 'error';
      entry.error = String(error?.message || error);
      emit({ event: 'layer', layer: def.key, state: 'error', error: entry.error });
    } finally {
      entry.inflight = null;
    }
  })();
  return entry.inflight;
}

function normalize(data) {
  if (Array.isArray(data)) return data;
  if (data && Array.isArray(data.rows)) return data.rows;
  if (data && Array.isArray(data.ac)) return data.ac;
  if (data && Array.isArray(data.aircraft)) return data.aircraft;
  if (data && data.data) return normalize(data.data);
  return data ?? [];
}

function schedule(def) {
  const entry = layers.get(def.key);
  if (!entry || entry.timer) return;
  entry.timer = setInterval(() => {
    if (entry.state !== 'off') void refresh(def);
  }, def.pollMs);
  entry.timer.unref?.();
}

async function start() {
  if (started) return;
  started = true;
  for (const def of LAYERS) {
    if (def.enabledByDefault) {
      void refresh(def);
      schedule(def);
    }
  }
}

const defOf = (key) => LAYERS.find((d) => d.key === key) ?? null;

async function handle(request) {
  const { id, cmd } = request;
  if (cmd === 'status') {
    const out = {};
    for (const def of LAYERS) {
      const e = layerState(def.key);
      out[def.key] = {
        label: def.label,
        enabled: Boolean(e && e.state !== 'off'),
        state: e?.state ?? 'off',
        error: e?.error ?? null,
        rows: Array.isArray(e?.rows) ? e.rows.length : null,
        at: e?.rowsAt ?? null,
      };
    }
    emit({ id, ok: true, version: APP_VERSION, layers: out });
    return;
  }
  if (cmd === 'query') {
    const def = defOf(request.layer);
    if (!def) return emit({ id, ok: false, error: `unknown layer: ${request.layer}` });
    await refresh(def);
    const e = layerState(def.key);
    if (!e) return emit({ id, ok: false, error: 'layer did not start' });
    emit({
      id,
      ok: e.state !== 'error',
      layer: def.key,
      state: e.state,
      error: e.error,
      at: e.rowsAt,
      data: e.rows,
    });
    return;
  }
  if (cmd === 'set') {
    const def = defOf(request.layer);
    if (!def) return emit({ id, ok: false, error: `unknown layer: ${request.layer}` });
    const e = await ensureLayer(def);
    if (request.enabled) {
      schedule(def);
      await refresh(def);
    } else if (e.timer) {
      clearInterval(e.timer);
      e.timer = null;
    }
    emit({ id, ok: true, layer: def.key, state: (layerState(def.key) ?? e).state });
    return;
  }
  if (cmd === 'anchors') {
    // The shell probes the runner with a cheap built-in feed; shows the
    // pipeline works even when every layer is still empty.
    try {
      const res = await fetch(
        'https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/all_day.geojson',
        { signal: AbortSignal.timeout(15_000) },
      );
      if (!res.ok) throw new Error(`USGS HTTP ${res.status}`);
      const payload = await res.json();
      emit({
        id,
        ok: true,
        source: 'usgs',
        at: Date.now(),
        count: Array.isArray(payload.features) ? payload.features.length : 0,
      });
    } catch (error) {
      emit({ id, ok: false, error: String(error?.message || error) });
    }
    return;
  }
  if (cmd === 'quit') {
    emit({ id, ok: true });
    process.exit(0);
  }
  emit({ id, ok: false, error: `unknown command: ${cmd}` });
}

async function main() {
  const rl = createInterface({ input: process.stdin });
  rl.on('line', (line) => {
    let request;
    try {
      request = JSON.parse(line);
    } catch {
      return;
    }
    void handle(request).catch((error) =>
      emit({ id: request?.id, ok: false, error: String(error?.message || error) }),
    );
  });
  rl.on('close', () => process.exit(0));
  emit({ event: 'ready', version: APP_VERSION, root: ROOT });
  void start();
}

main().catch((error) => {
  emit({ event: 'fatal', error: String(error?.message || error) });
  process.exit(1);
});
