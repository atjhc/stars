import * as THREE from "three";
import type { Star, SystemGroup } from "./types.ts";
import { camera, animateTo, setMinOrbitOverride } from "./scene.ts";
import { LY_TO_SCENE, SOL_NAME } from "./constants.ts";
import { inSolarSystemView } from "./planets.ts";
import { addRecent } from "./recents.ts";
import { refreshSearch } from "./search.ts";
import { starRadiusScene } from "./color.ts";
import { computeStarMinOrbit, setHoveredStar } from "./stars.ts";
import {
  getSelectedSystem, setSelectedSystem,
  getHoveredSystem, setHoveredSystem,
  getSelectedMesh, setSelectedMesh,
  getLastHoveredMesh, setLastHoveredMesh,
  setSelectedSubset,
  setLabelsDirty, isInSelectedGroup, setPinnedTile,
} from "./systemStore.ts";
import { focusTarget, effectiveSystemSubset } from "./systemDispatch.ts";

// System hover / select drivers. Canvas label updates — glow, subtitle
// text, pinning — all happen in labels.ts's systemGroups loop once the
// labels are dirty, so these just flip the dirty flag.
export function showSystemMembers(_group: SystemGroup) {
  setLabelsDirty(true);
}

export function hideSystemMembers(_group: SystemGroup) {
  setLabelsDirty(true);
}

// Hover. Canvas label glow is applied from labels.ts based on
// shouldHighlightLabel(target, hlCtx) — which reads lastHoveredMesh —
// so setting the mesh + flagging labels dirty is all we need.
export function showHover(target: THREE.Object3D) {
  const lastHovered = getLastHoveredMesh();
  if (lastHovered === target) return;
  setLastHoveredMesh(target);
  // Don't glow the focused star — it's already prominent at close zoom.
  // Also don't disc-glow Sol while the camera is inside the Solar System
  // but focused on a planet: the user is studying a planet and Sol's
  // brightening reads as a distraction. The label still highlights via
  // setLastHoveredMesh.
  const suppressSolHoverGlow = (target.userData as Star).name === SOL_NAME
    && inSolarSystemView()
    && getSelectedMesh() !== target;
  if (target === getSelectedMesh() || suppressSolHoverGlow) {
    setHoveredStar(null);
  } else {
    setHoveredStar(target.position);
  }
  setLabelsDirty(true);
}

export function hideHover() {
  setLastHoveredMesh(null);
  setHoveredStar(null);
  setLabelsDirty(true);
}

export function hoverTarget(target: THREE.Object3D, meshToSystem: Map<THREE.Object3D, SystemGroup>, clusterOf?: Map<THREE.Object3D, SystemGroup>) {
  const cluster = clusterOf?.get(target);

  // Clusters keep their aggregate hover — hovering any Pleiades member
  // lights up the cluster label. That's the "cluster label" half of what
  // the system designation drives.
  if (cluster) {
    showHover(target);
    if (getHoveredSystem() !== cluster && getSelectedSystem() !== cluster) {
      const hovered = getHoveredSystem();
      if (hovered && hovered !== getSelectedSystem()) hideSystemMembers(hovered);
      setHoveredSystem(cluster);
      showSystemMembers(cluster);
    }
    return;
  }

  // Binary/trinary members and solo stars: individual hover only. The
  // system grouping isn't a hover target — it's metadata for search and
  // on-screen collapse — so hovering Toliman must not drag Proxima into
  // a highlighted state.
  const hovered = getHoveredSystem();
  if (hovered && hovered !== getSelectedSystem()) {
    hideSystemMembers(hovered);
    setHoveredSystem(null);
  }
  showHover(target);
}

export function unhoverAll() {
  hideHover();
  const hovered = getHoveredSystem();
  if (hovered && hovered !== getSelectedSystem()) {
    hideSystemMembers(hovered);
    setHoveredSystem(null);
  }
}

// Minimum orbit radius for a system — keeps the effective members
// framed when zoomed in. For a binary/trinary whose label is partially
// collapsed on screen, "effective members" is just the collapsed
// subset so the user can zoom in further to that sub-group (e.g. the
// A+B pair within Alpha Centauri after Proxima breaks out).
function systemMinOrbit(group: SystemGroup): number {
  const { members, centroid } = effectiveSystemSubset(group);
  if (members.length === 0) return 3;
  let maxR = 0;
  let maxMemberFloor = 0;
  for (const m of members) {
    const d = m.position.distanceTo(centroid);
    if (d > maxR) maxR = d;
    const star = m.userData as Star;
    const mf = computeStarMinOrbit(starRadiusScene(star.lum, star.ci));
    if (mf > maxMemberFloor) maxMemberFloor = mf;
  }
  // 1.5× gives the members room to breathe on screen. The member floor
  // handles the coincident-binary edge case — you can't zoom closer
  // than you could if you selected the largest member by itself.
  return Math.max(maxR * 1.5, maxMemberFloor);
}

// Selection. `subset` lets a caller (URL restore, future features) pin
// the effective-subset explicitly; without it, the current screen-space
// collapsed members are snapshotted — so clicking a partially-collapsed
// label like "Rigil Kentaurus · Toliman" refines the selection to just
// those two.
export function selectSystem(
  group: SystemGroup,
  updateDetailPanel: () => void,
  subset?: THREE.Object3D[],
) {
  setSelectedMesh(null);
  setPinnedTile(null);
  const prevSys = getSelectedSystem();
  if (prevSys && prevSys !== group) hideSystemMembers(prevSys);
  setSelectedSystem(group);
  const snap = subset
    ?? (group.kind !== "cluster"
        && group.collapsedMembers.length >= 2
        && group.collapsedMembers.length < group.meshes.length
      ? [...group.collapsedMembers]
      : null);
  setSelectedSubset(snap);
  // Cluster overrides take precedence over the auto-derived spread:
  // `arrivalRadiusLy` sets the arrival distance; `minOrbitRadiusLy`
  // sets the floor (so the user can't dive past the framed view).
  // `auto` is computed lazily so a fully-overridden cluster skips the
  // member-spread walk entirely.
  const isCluster = group.kind === "cluster";
  const hasArrival = isCluster && group.arrivalRadiusLy !== undefined;
  const hasMin = isCluster && group.minOrbitRadiusLy !== undefined;
  const auto = hasArrival && hasMin ? 0 : systemMinOrbit(group);
  const arrivalDist = hasArrival ? group.arrivalRadiusLy! * LY_TO_SCENE : auto;
  const minDist = hasMin ? group.minOrbitRadiusLy! * LY_TO_SCENE : auto;
  setMinOrbitOverride(minDist);
  showSystemMembers(group);
  setLabelsDirty(true);
  animateTo(focusTarget(group, camera.position), arrivalDist);
  setLastHoveredMesh(null);
  addRecent(group.name);
  refreshSearch();
  updateDetailPanel();
}

export function clearStarSystemSelection() {
  setSelectedMesh(null);
  setPinnedTile(null);
  setMinOrbitOverride(null);
  const prevSys = getSelectedSystem();
  if (prevSys) { hideSystemMembers(prevSys); setSelectedSystem(null); }
  setLabelsDirty(true);
}

export function selectStar(target: THREE.Object3D, updateDetailPanel: () => void, updateLabelVisibility: () => void) {
  const prevSys = getSelectedSystem();
  if (prevSys) { hideSystemMembers(prevSys); setSelectedSystem(null); }
  setSelectedMesh(target);
  const star = target.userData as Star;
  setPinnedTile(star.tile ?? null);
  // Per-star arrival: framed at the standard 15% disc fill. The orbit
  // floor is separately set to the star's photosphere radius so the
  // user can scroll-zoom all the way in — at radius distance the disc
  // diameter spans the full sky, which is the natural "you're at the
  // surface" stop. Useful for visualizing exoplanets close to a giant.
  const radius = starRadiusScene(star.lum, star.ci);
  const arrivalDist = computeStarMinOrbit(radius);
  setMinOrbitOverride(radius);
  addRecent(star.name);
  refreshSearch();
  setLabelsDirty(true);
  animateTo(target.position, arrivalDist);
  updateLabelVisibility();
  setLastHoveredMesh(null);
  updateDetailPanel();
}

// Clicking a member always selects the individual star so the user can
// zoom close to a binary's components. System-level selection is still
// reachable via the system label's click handler.
export function selectTarget(
  target: THREE.Object3D,
  updateDetailPanel: () => void,
  updateLabelVisibility: () => void,
) {
  selectStar(target, updateDetailPanel, updateLabelVisibility);
}
