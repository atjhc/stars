import * as THREE from "three";
import { scene } from "./scene.ts";
import { TILE_BASE_URL } from "./constants.ts";
import { kick, registerKeepFrame } from "./renderLoop.ts";

// Per-nebula iso-surface hulls extracted from the dust volume at
// build time (scripts/bake-cloud-hulls.py). Lazily fetched and
// rendered as a Fresnel-rim shell when the user selects a nebula.
//
// When a cloud is selected, every other cloud's hull is also shown
// at a much lower opacity. This puts the focused cloud into the
// context of the whole local-region dust structure, which helps the
// user reason about how the clouds sit relative to each other
// (and to known star-chart features).

interface HullManifest {
  [cloudName: string]: string;  // path under the TILE_BASE_URL
}

interface CloudHull {
  mesh: THREE.Mesh;
  material: THREE.ShaderMaterial;
  fadeStartMs: number;
  fadeFromOpacity: number;
  fadeTargetOpacity: number;
}

const FADE_DURATION_MS = 500;
const TARGET_FOCUS_OPACITY = 0.35;
// Context hulls (every cloud other than the focused one) are kept
// dim enough that the focused cloud still reads as primary, but
// bright enough to trace the silhouettes of the surrounding ISM.
const TARGET_CONTEXT_OPACITY = 0.14;
const RIM_COLOR = new THREE.Color(0.85, 0.35, 0.45);

let manifest: HullManifest | null = null;
const geometryCache = new Map<string, THREE.BufferGeometry>();
const inflightLoads = new Map<string, Promise<THREE.BufferGeometry | null>>();

const hulls = new Map<string, CloudHull>();
let focusedCloud: string | null = null;

registerKeepFrame(() => {
  for (const h of hulls.values()) {
    if (h.fadeStartMs >= 0) return true;
  }
  return false;
});

const HULL_VERTEX = `
  varying vec3 vNormalWorld;
  varying vec3 vViewDir;
  void main() {
    vec4 worldPos = modelMatrix * vec4(position, 1.0);
    vNormalWorld = normalize(mat3(modelMatrix) * normal);
    vViewDir = cameraPosition - worldPos.xyz;
    gl_Position = projectionMatrix * viewMatrix * worldPos;
  }
`;

const HULL_FRAGMENT = `
  uniform float uOpacity;
  uniform vec3 uColor;
  varying vec3 vNormalWorld;
  varying vec3 vViewDir;
  void main() {
    vec3 N = normalize(vNormalWorld);
    vec3 V = normalize(vViewDir);
    // abs() so the rim shows from inside the hull too — useful when
    // the user has zoomed past the shell into the cloud interior.
    // Clamp before pow: FP error in normalize+dot can push ndv just
    // over 1.0, making (1 - ndv) slightly negative. pow(negative,
    // fractional_exponent) is NaN in WebGL, which then propagates
    // through gl_FragColor and, under additive blending, poisons
    // the entire framebuffer to NaN — which the GPU resolves as a
    // pure-black canvas. The max() guard prevents that.
    float ndv = clamp(abs(dot(N, V)), 0.0, 1.0);
    float fres = pow(max(0.0, 1.0 - ndv), 3.5);
    float a = fres * uOpacity;
    if (a < 0.001) discard;
    // Premultiplied alpha for AdditiveBlending.
    gl_FragColor = vec4(uColor * a, a);
  }
`;

function makeHull(geom: THREE.BufferGeometry): CloudHull {
  const material = new THREE.ShaderMaterial({
    uniforms: {
      uOpacity: { value: 0 },
      uColor: { value: RIM_COLOR },
    },
    vertexShader: HULL_VERTEX,
    fragmentShader: HULL_FRAGMENT,
    transparent: true,
    depthWrite: false,
    depthTest: true,
    side: THREE.DoubleSide,
    blending: THREE.AdditiveBlending,
  });
  const mesh = new THREE.Mesh(geom, material);
  mesh.frustumCulled = false;
  mesh.renderOrder = 900;
  mesh.visible = false;
  scene.add(mesh);
  return { mesh, material, fadeStartMs: -1, fadeFromOpacity: 0, fadeTargetOpacity: 0 };
}

function startFade(hull: CloudHull, to: number): void {
  if (hull.fadeTargetOpacity === to && hull.fadeStartMs < 0) return;
  hull.fadeFromOpacity = hull.material.uniforms.uOpacity!.value as number;
  hull.fadeTargetOpacity = to;
  hull.fadeStartMs = performance.now();
  if (to > 0) hull.mesh.visible = true;
  kick();
}

async function fetchHullGeometry(url: string): Promise<THREE.BufferGeometry | null> {
  const resp = await fetch(`${TILE_BASE_URL}${url.replace(/^tiles\//, "")}`);
  if (!resp.ok) {
    console.warn(`Hull fetch failed: ${url} (${resp.status})`);
    return null;
  }
  const buf = await resp.arrayBuffer();
  const view = new DataView(buf);
  const vCount = view.getUint32(0, true);
  const iCount = view.getUint32(4, true);
  const positions = new Float32Array(buf, 8, vCount * 3);
  const normals = new Float32Array(buf, 8 + vCount * 12, vCount * 3);
  const indices = new Uint32Array(buf, 8 + vCount * 24, iCount);

  const geom = new THREE.BufferGeometry();
  geom.setAttribute("position", new THREE.BufferAttribute(positions, 3));
  geom.setAttribute("normal", new THREE.BufferAttribute(normals, 3));
  geom.setIndex(new THREE.BufferAttribute(indices, 1));
  return geom;
}

async function getHullGeometry(name: string): Promise<THREE.BufferGeometry | null> {
  const cached = geometryCache.get(name);
  if (cached) return cached;
  const inflight = inflightLoads.get(name);
  if (inflight) return inflight;
  if (!manifest) return null;
  const url = manifest[name];
  if (!url) return null;
  const load = fetchHullGeometry(url).then((g) => {
    inflightLoads.delete(name);
    if (g) geometryCache.set(name, g);
    return g;
  });
  inflightLoads.set(name, load);
  return load;
}

async function ensureHull(name: string): Promise<void> {
  if (hulls.has(name)) return;
  const geom = await getHullGeometry(name);
  if (!geom) return;
  // Selection may have been dismissed while the fetch was in flight.
  if (focusedCloud === null) return;
  if (hulls.has(name)) return;  // raced with another caller
  const hull = makeHull(geom);
  hulls.set(name, hull);
  const target = focusedCloud === name ? TARGET_FOCUS_OPACITY : TARGET_CONTEXT_OPACITY;
  startFade(hull, target);
}

export async function initNebulaHulls(): Promise<void> {
  try {
    const resp = await fetch(`${TILE_BASE_URL}nebulae/hulls.json`);
    if (!resp.ok) {
      console.warn("Nebula hull manifest missing — hulls disabled");
      return;
    }
    manifest = await resp.json();
    console.log(`Nebula hulls: ${Object.keys(manifest ?? {}).length} clouds in manifest`);
  } catch (e) {
    console.warn("Nebula hull manifest fetch failed:", e);
  }
}

export async function showHullForCloud(name: string): Promise<void> {
  if (!manifest) return;
  focusedCloud = name;

  // Adjust opacity of already-loaded hulls so the new focus pops
  // and previous focus drops to context immediately.
  for (const [n, h] of hulls.entries()) {
    const target = n === name ? TARGET_FOCUS_OPACITY : TARGET_CONTEXT_OPACITY;
    startFade(h, target);
  }

  // Load focused cloud first so it appears with minimum delay.
  await ensureHull(name);
  if (focusedCloud !== name) return;

  // Kick off background loads for the remaining clouds.
  for (const otherName of Object.keys(manifest)) {
    if (otherName === name) continue;
    void ensureHull(otherName);
  }
}

export function hideHull(): void {
  focusedCloud = null;
  for (const h of hulls.values()) {
    startFade(h, 0);
  }
}

export function updateNebulaHulls(): void {
  const now = performance.now();
  for (const h of hulls.values()) {
    if (h.fadeStartMs < 0) continue;
    const elapsed = now - h.fadeStartMs;
    const t = Math.min(1, elapsed / FADE_DURATION_MS);
    const eased = 1 - Math.pow(1 - t, 3);
    const v = h.fadeFromOpacity + (h.fadeTargetOpacity - h.fadeFromOpacity) * eased;
    h.material.uniforms.uOpacity!.value = v;
    if (t >= 1) {
      h.fadeStartMs = -1;
      if (h.fadeTargetOpacity === 0) h.mesh.visible = false;
    }
  }
}
