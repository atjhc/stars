import * as THREE from "three";
import { scene, animateTo, setMinOrbitOverride, distanceFromCamera, camera } from "./scene.ts";
import { SCALE, LY_PER_PARSEC, solDistanceFade, TILE_BASE_URL, formatAstroDistance } from "./constants.ts";
import { setLabelsDirty } from "./systemStore.ts";
import { isDustVisible, setSelectedEllipsoid } from "./dust.ts";
import { registerLabelType, type LabelTypeHandler } from "./labelRegistry.ts";
import { favoriteIcon } from "./detail.ts";
import { isFavorite } from "./favorites.ts";
import {
  registerCanvasLabel, updateCanvasLabel, hideCanvasLabel,
} from "./labelCanvas.ts";
import { inAnyFocusedSystemView } from "./exoplanets.ts";
import { cameraDistanceOpacity, OBJECT_FADE_BANDS, isGalacticOverview } from "./objectLabelFade.ts";

const NEBULA_CANVAS_FONT = `13px "Helvetica Neue", Helvetica, Arial, sans-serif`;
const NEBULA_CANVAS_COLOR = "rgba(255,180,120,0.85)";
const NEBULA_CANVAS_SHADOW = { color: "rgba(200,120,60,0.7)", blur: 6 };
const NEBULA_CANVAS_GLOW = { color: "rgba(255,160,80,1.0)", blur: 12 };
const NEBULA_SUBTITLE_FONT = `9px "Helvetica Neue", Helvetica, Arial, sans-serif`;
const NEBULA_SUBTITLE_COLOR = "rgba(170,170,170,0.9)";

interface SceneEllipsoid {
  center: [number, number, number];
  axes: [number, number, number];      // 1-sigma semi-axes, scene units, descending
  rotation: number[][];                 // column-major; each column = unit principal axis
}

interface NebulaEntry {
  aliases?: string[];
  type: string;
  pos_pc: [number, number, number];
  wikipedia?: string;
  notes?: string;
  scene_pos: [number, number, number];
  dist_pc: number;
  scene_ellipsoid?: SceneEllipsoid;
}

interface NebulaLabel {
  name: string;
  entry: NebulaEntry;
  anchor: THREE.Object3D;
}

// Zoom floor for a selected nebula. Low enough that the user can
// descend into the cloud interior after framing.
const NEBULA_MIN_ORBIT = 5;
// Framing inflates the 1σ ellipsoid axes to capture the cloud's
// visible extent (~95% of mass for a Gaussian distribution).
const FRAMING_SIGMA = 2.0;
// Fraction of vertical half-FOV the inflated largest axis should
// subtend at the landing distance. Lower → cloud fills less of the
// screen and the camera sits farther back.
const FRAMING_FILL = 0.55;
// Fallback framing radius for clouds without a baked ellipsoid (e.g.
// stale data that predates bake-cloud-ellipsoids.py).
const FALLBACK_ORBIT = 600;

const nebulaLabels: NebulaLabel[] = [];
let selectedNebula: NebulaLabel | null = null;
let hoveredNebula: NebulaLabel | null = null;
let maxSolDist = 0;


// Detail-panel distance formatter — intentionally surfaces both ly and pc.
// Subtitles use formatAstroDistance (km → AU → ly cascade).
function formatDistFull(pc: number): string {
  return `${(pc * LY_PER_PARSEC).toFixed(1)} ly (${pc.toFixed(2)} pc)`;
}

function canvasIdFor(name: string): string { return `nebula:${name}`; }

function applyGlow(nl: NebulaLabel) {
  updateCanvasLabel(canvasIdFor(nl.name), {
    shadowColor: NEBULA_CANVAS_GLOW.color,
    shadowBlur: NEBULA_CANVAS_GLOW.blur,
  });
}
function removeGlow(nl: NebulaLabel) {
  updateCanvasLabel(canvasIdFor(nl.name), {
    shadowColor: NEBULA_CANVAS_SHADOW.color,
    shadowBlur: NEBULA_CANVAS_SHADOW.blur,
  });
}

function computeFraming(entry: NebulaEntry): { target: THREE.Vector3; radius: number } {
  if (!entry.scene_ellipsoid) {
    return {
      target: new THREE.Vector3(entry.scene_pos[0], entry.scene_pos[1], entry.scene_pos[2]),
      radius: FALLBACK_ORBIT,
    };
  }
  const e = entry.scene_ellipsoid;
  const target = new THREE.Vector3(e.center[0], e.center[1], e.center[2]);
  // axes[0] is the largest 1σ semi-axis (descending order from the
  // bake). FRAMING_SIGMA inflates it to capture the bulk of the cloud.
  const a = e.axes[0]! * FRAMING_SIGMA;
  const halfFovV = (camera.fov * 0.5) * Math.PI / 180;
  // Camera distance such that the inflated semi-axis subtends
  // FRAMING_FILL × half-FOV at the eye.
  const radius = a / Math.tan(FRAMING_FILL * halfFovV);
  return { target, radius };
}

function buildDetailHtml(nl: NebulaLabel): string {
  const e = nl.entry;
  const distPc = distanceFromCamera(nl.anchor.position) / SCALE;
  const aliasLine = e.aliases && e.aliases.length > 0
    ? `<div class="star-aliases">${e.aliases.join(" · ")}</div>` : "";
  const wikiLink = e.wikipedia
    ? `<div class="star-wiki"><a href="${e.wikipedia}" target="_blank">Wikipedia</a></div>` : "";
  const notes = e.notes ? `<div class="star-notes">${e.notes}</div>` : "";

  return `
    ${favoriteIcon(nl.name)}
    <div class="star-name">${nl.name}</div>
    ${aliasLine}
    <div class="detail-body">
      <div class="star-detail">Type: ${e.type}<br>Distance: ${formatDistFull(distPc)}</div>
      ${notes}
      ${wikiLink}
    </div>`;
}

const nebulaHandler: LabelTypeHandler = {
  type: "nebula",
  searchKind: "n",
  searchKeywords: ["nebula", "molecular cloud", "dark nebula"],
  searchLabel: "Nebula",

  setVisible(v) {
    for (const nl of nebulaLabels) {
      nl.anchor.visible = v && isDustVisible();
      const isActive = nl === selectedNebula || nl === hoveredNebula;
      if (nl.anchor.visible) {
        updateCanvasLabel(canvasIdFor(nl.name), {
          hidden: false,
          opacityTarget: isActive ? 1.0 : solDistanceFade(nl.anchor.position.length(), maxSolDist),
        });
      } else {
        updateCanvasLabel(canvasIdFor(nl.name), { hidden: true });
      }
    }
  },

  update() {
    if (maxSolDist === 0 && nebulaLabels.length > 0) {
      for (const nl of nebulaLabels) {
        const d = nl.anchor.position.length();
        if (d > maxSolDist) maxSolDist = d;
      }
    }
    const hideForSolarView = inAnyFocusedSystemView();
    // At galactic-overview scale, nebula labels take priority over
    // the per-cloud camera-distance fade — at that zoom level dust
    // clouds (and the other rare features) are the readable signal,
    // so they stay visible regardless of camera distance.
    const overviewMode = isGalacticOverview(camera.position.length());
    for (const nl of nebulaLabels) {
      const isActive = nl === selectedNebula || nl === hoveredNebula;
      if (!nl.anchor.visible) {
        updateCanvasLabel(canvasIdFor(nl.name), { hidden: true });
        continue;
      }
      if (hideForSolarView && !isActive) {
        hideCanvasLabel(canvasIdFor(nl.name));
        continue;
      }
      const camDist = distanceFromCamera(nl.anchor.position);
      const camDistFade = isActive || overviewMode ? 1
        : cameraDistanceOpacity(camDist, OBJECT_FADE_BANDS.nebula);
      if (camDistFade <= 0) {
        hideCanvasLabel(canvasIdFor(nl.name));
        continue;
      }
      const subtitles = isActive ? [formatAstroDistance(camDist)] : [];
      const solDist = nl.anchor.position.length();
      const opacity = isActive ? 1.0
        : solDistanceFade(solDist, maxSolDist) * camDistFade;
      updateCanvasLabel(canvasIdFor(nl.name), {
        hidden: false,
        opacityTarget: opacity,
        pinned: isActive,
        subtitles,
      });
    }
  },

  selectByName(name) {
    const nl = nebulaLabels.find((n) => n.name === name);
    if (!nl) return false;
    if (selectedNebula && selectedNebula !== nl) removeGlow(selectedNebula);
    selectedNebula = nl;
    applyGlow(nl);
    // Frame the cloud from outside its bulk so the user sees its
    // shape and position rather than landing inside an apparent void.
    // Target is the ellipsoid's emission centroid; radius derives
    // from the cloud's largest principal axis.
    const framing = computeFraming(nl.entry);
    setMinOrbitOverride(NEBULA_MIN_ORBIT);
    setSelectedEllipsoid(nl.entry.scene_ellipsoid ?? null);
    animateTo(framing.target, framing.radius);
    setLabelsDirty(true);
    return true;
  },

  clearSelection() {
    if (selectedNebula) {
      removeGlow(selectedNebula);
      selectedNebula = null;
      setMinOrbitOverride(null);
      setSelectedEllipsoid(null);
    }
    if (hoveredNebula) { removeGlow(hoveredNebula); hoveredNebula = null; }
  },

  getSelectedName() {
    return selectedNebula?.name ?? null;
  },

  setHoverByName(name) {
    const next = name ? nebulaLabels.find((n) => n.name === name) ?? null : null;
    if (hoveredNebula === next) return;
    if (hoveredNebula && selectedNebula !== hoveredNebula) removeGlow(hoveredNebula);
    hoveredNebula = next;
    if (next && selectedNebula !== next) applyGlow(next);
  },

  handleClick(div) {
    const name = div.getAttribute("data-label-name");
    return name ? this.selectByName(name) : false;
  },

  detailHtml() {
    return selectedNebula ? buildDetailHtml(selectedNebula) : null;
  },

};

export async function initNebulaeLabels(): Promise<void> {
  const resp = await fetch(`${TILE_BASE_URL}nebulae.json`);
  if (!resp.ok) return;
  const data: Record<string, NebulaEntry> = await resp.json();

  for (const [name, entry] of Object.entries(data)) {
    const anchor = new THREE.Object3D();
    anchor.position.set(entry.scene_pos[0], entry.scene_pos[1], entry.scene_pos[2]);
    scene.add(anchor);

    const nl: NebulaLabel = { name, entry, anchor };
    nebulaLabels.push(nl);

    registerCanvasLabel({
      id: canvasIdFor(name),
      kind: "nebula",
      anchor: anchor.position,
      text: name,
      font: NEBULA_CANVAS_FONT,
      color: NEBULA_CANVAS_COLOR,
      shadowColor: NEBULA_CANVAS_SHADOW.color,
      shadowBlur: NEBULA_CANVAS_SHADOW.blur,
      subtitleFont: NEBULA_SUBTITLE_FONT,
      subtitleColor: NEBULA_SUBTITLE_COLOR,
      rank: 2000 + (isFavorite(name) ? 5000 : 0),
      marginTop: 0,
      centered: true,
      opacityTarget: 0,
      payload: { name },
    });
  }

  registerLabelType(nebulaHandler);
  console.log(`Nebula labels: ${nebulaLabels.length} placed`);
}
