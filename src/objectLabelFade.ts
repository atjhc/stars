import * as THREE from "three";
import { SCALE, LY_PER_PARSEC } from "./constants.ts";

// Camera-distance fade for non-star labels (clusters, nebulae, black
// holes, neutron stars). Stars use apparent-magnitude fade because
// intrinsic luminosity gives a meaningful "would you actually see it"
// signal; these other types have no equivalent (BHs/NSs are physically
// point-like, clusters/nebulae are diffuse), so we cut off purely by
// how far the camera is from the object.

export interface FadeBand {
  near: number;
  far: number;
}

const pcToScene = (pc: number) => pc * SCALE;
const band = (nearPc: number, farPc: number): FadeBand => ({
  near: pcToScene(nearPc), far: pcToScene(farPc),
});

// BHs are rare (3 entries; Gaia BH1/BH2/BH3 at 480–1160 pc) so the band
// runs wider — keep them visible from the local neighborhood.
export const OBJECT_FADE_BANDS = {
  cluster: band(200, 450),
  nebula: band(300, 600),
  blackhole: band(400, 800),
  neutronstar: band(200, 450),
} as const;

export function cameraDistanceOpacity(camDistScene: number, b: FadeBand): number {
  return 1 - THREE.MathUtils.smoothstep(camDistScene, b.near, b.far);
}

// Once the camera is this far from sol, the user is operating at
// galactic-overview scale: stars are point dust and only the rarer,
// larger-scale features (dust clouds, black holes, neutron stars)
// carry useful information. Each of those label types skips its
// camera-distance fade past this threshold so they stay visible.
const GALACTIC_OVERVIEW_LY = 2500;
const GALACTIC_OVERVIEW_SCENE =
  (GALACTIC_OVERVIEW_LY / LY_PER_PARSEC) * SCALE;

export function isGalacticOverview(cameraOriginDistScene: number): boolean {
  return cameraOriginDistScene >= GALACTIC_OVERVIEW_SCENE;
}
