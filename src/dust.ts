import * as THREE from "three";
import { camera, getRenderPixelRatio, qualityProfile, GAL_TO_SCENE, scene, BLOOM_OVERSCAN } from "./scene.ts";
import { composerNdcToHalfResUvGlsl } from "./shaderLib.ts";
import { SCALE, TILE_BASE_URL } from "./constants.ts";
import { magLimitUniform } from "./starfield.ts";
import { kick, registerKeepFrame } from "./renderLoop.ts";
import { isSkyboxVisible } from "./skybox.ts";
// Camera world position + inverse view/projection matrices + viewport.
// The dust pass is now a fullscreen NDC quad rather than a 3D box;
// the fragment shader reconstructs the world-space ray direction from
// the pixel's NDC using these matrices, which sidesteps the precision
// blowup a perspective-correct varying suffered at close zoom (cube
// vertices at ±12000 scene units while the camera sits at fractions
// of a unit). Each pixel runs the shader exactly once with a
// predictable gl_FragCoord — no BackSide multi-face overlap.
const dustCamPosUniform: THREE.IUniform<THREE.Vector3> = { value: new THREE.Vector3() };
const dustInvViewMatUniform: THREE.IUniform<THREE.Matrix4> = { value: new THREE.Matrix4() };
const dustInvProjMatUniform: THREE.IUniform<THREE.Matrix4> = { value: new THREE.Matrix4() };
const dustViewportUniform: THREE.IUniform<THREE.Vector2> = { value: new THREE.Vector2(1, 1) };

interface DustMeta {
  shape: [number, number, number];
  resolution_pc: number;
  extent_pc: [number, number, number];
}

const emissionScene = new THREE.Scene();
// Orthographic camera covering NDC [-1, 1] × [-1, 1] × [0, 1]. The
// dust pass uses a fullscreen quad in NDC, so this camera's only
// job is to make Three.js NOT clip our mesh — it does no projection
// (the dust vertex shader writes gl_Position directly).
const emissionCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
let emissionMesh: THREE.Mesh | null = null;
let wantVisible = true;

const TARGET_OPACITY = 0.025;
const FADE_DURATION_MS = 1200;
let fadeStartMs = -1;

// Selection glow: when a nebula is selected, dust inside the cloud's
// 1σ × GLOW_SIGMA ellipsoid brightens; dust outside it dims. Fades
// smoothly so selecting feels like the cloud lighting up.
const SELECTION_FADE_DURATION_MS = 500;
const GLOW_SIGMA = 1.8;
const selectionActiveUniform = { value: 0 };
const selCenterUniform = { value: new THREE.Vector3() };
const selInvRotUniform = { value: new THREE.Matrix3() };
const selInvAxesUniform = { value: new THREE.Vector3(1, 1, 1) };
let selectionFadeStartMs = -1;
let selectionFadeFromValue = 0;
let selectionTargetValue = 0;

registerKeepFrame(() => fadeStartMs >= 0 || selectionFadeStartMs >= 0);

export interface SelectedEllipsoid {
  center: [number, number, number];
  axes: [number, number, number];
  rotation: number[][];
}

export function setSelectedEllipsoid(e: SelectedEllipsoid | null): void {
  if (e) {
    selCenterUniform.value.set(e.center[0], e.center[1], e.center[2]);
    // rotation is stored column-major (each entry is one column of
    // the local → world rotation R). Its transpose is the inverse,
    // and Matrix3.set takes args in row-major order, so feeding the
    // columns directly yields R^T (the world → local matrix).
    selInvRotUniform.value.set(
      e.rotation[0]![0]!, e.rotation[0]![1]!, e.rotation[0]![2]!,
      e.rotation[1]![0]!, e.rotation[1]![1]!, e.rotation[1]![2]!,
      e.rotation[2]![0]!, e.rotation[2]![1]!, e.rotation[2]![2]!,
    );
    selInvAxesUniform.value.set(
      1 / (e.axes[0] * GLOW_SIGMA),
      1 / (e.axes[1] * GLOW_SIGMA),
      1 / (e.axes[2] * GLOW_SIGMA),
    );
    selectionTargetValue = 1;
  } else {
    selectionTargetValue = 0;
  }
  selectionFadeFromValue = selectionActiveUniform.value;
  selectionFadeStartMs = performance.now();
  kick();
}

// Half-resolution render target for the emission pass. Volumetric glow
// is inherently smooth, so half-res + bilinear upscale is nearly
// indistinguishable from full-res at ~4× less GPU cost.
let halfResRT: THREE.WebGLRenderTarget | null = null;
let inSceneDustMesh: THREE.Mesh | null = null;


const SHARED_VERTEX = `
  // Fullscreen NDC quad — the geometry's local position is in [-1, 1]
  // on x and y. Write directly to clip space at the far plane so every
  // pixel runs the fragment shader exactly once with a predictable
  // gl_FragCoord. No matrices needed here.
  void main() {
    gl_Position = vec4(position.xy, 1.0, 1.0);
  }
`;

const EMISSION_FRAGMENT = `
  uniform sampler3D uDustInner;
  uniform sampler3D uDustOuter;
  uniform sampler3D uDustGalactic;
  // Half-extents in the galactic frame, in scene units. Tiers nest:
  // inner (Edenhofer 2024, 6 pc voxels) ⊂ outer (Lallement+2022,
  // 25 pc) ⊂ galactic (parametric 100 pc Milky-Way disk model).
  // When the galactic file is missing the runtime binds the outer
  // texture as galactic and sets uGalacticHalfSize=uOuterHalfSize,
  // so the outer→galactic mix becomes an identity blend and the
  // shader degenerates to the original 2-tier behaviour.
  uniform vec3 uInnerHalfSize;
  uniform vec3 uOuterHalfSize;
  uniform vec3 uGalacticHalfSize;
  // Per-tier brightness scale for the HII / scattering channels.
  // The outer cube's 25 pc voxels integrate a much longer column of
  // material per ray than the inner cube's 6 pc voxels; the galactic
  // tier's 100 pc voxels integrate longer still. The per-step
  // stepScale factor handles the per-voxel-size normalisation, so
  // these scales are tuning knobs (quieter coarser tiers feel less
  // dominant against the foreground stars they don't really light).
  uniform float uInnerEmissionScale;
  uniform float uOuterEmissionScale;
  uniform float uGalacticEmissionScale;
  uniform mat3 uSceneToGal;
  uniform vec3 uCamWorldPos;
  uniform float uOpacity;
  uniform float uMagLimit;
  uniform float uDebugView;
  uniform float uExtinctionStrength;
  uniform float uSelectionActive;
  uniform vec3 uSelCenter;
  uniform mat3 uSelInvRot;
  uniform vec3 uSelInvAxes;
  uniform mat4 uInvViewMat;
  uniform mat4 uInvProjMat;
  uniform vec2 uViewport;

  // Slab method ray-AABB intersection. Returns (tEnter, tExit) along
  // the ray; ray misses the box when tExit < max(tEnter, 0).
  //
  // Why the safeRd guard: when rd has a component very close to zero
  // (axis-aligned views, common when orbiting a galactic-aligned cube),
  // 1.0 / rd produces ±inf, and downstream subtractions can yield NaN.
  // NaN propagates through min()/max() unpredictably and can return a
  // tEnd < tStart even when the ray clearly intersects. Floor each
  // component's magnitude at 1e-6 while preserving sign.
  vec2 rayBoxIntersect(vec3 ro, vec3 rd, vec3 boxMin, vec3 boxMax) {
    vec3 rdSign = step(0.0, rd) * 2.0 - 1.0;
    vec3 safeRd = rdSign * max(abs(rd), vec3(1e-6));
    vec3 invD = 1.0 / safeRd;
    vec3 t0 = (boxMin - ro) * invD;
    vec3 t1 = (boxMax - ro) * invD;
    vec3 tmin = min(t0, t1);
    vec3 tmax = max(t0, t1);
    return vec2(
      max(max(tmin.x, tmin.y), tmin.z),
      min(min(tmax.x, tmax.y), tmax.z)
    );
  }

  void main() {
    // Reconstruct world-space ray direction from the pixel's NDC.
    // We unproject at NDC z = 0 (middle of the depth range) and treat
    // the resulting view-space point as a direction from the camera
    // origin. Going to NDC z = 1 (far plane) and dividing by w would
    // amplify precision errors by ~far, and Drake's far plane scales
    // with orbit radius (up to ~6×10^8 at galactic zoom), which made
    // worldFar collapse to ~zero on screen.
    vec2 ndc = (gl_FragCoord.xy / uViewport) * 2.0 - 1.0;
    vec4 viewMid = uInvProjMat * vec4(ndc, 0.0, 1.0);
    vec3 viewDir = viewMid.xyz / viewMid.w;
    // Rotate the view-space direction into world space using only the
    // 3×3 part (no translation).
    vec3 worldDir = mat3(uInvViewMat) * viewDir;
    vec3 rayDir = normalize(worldDir);

    // Skip empty space between the camera and the volume. Without
    // this, a fixed step budget gets entirely consumed crossing the
    // void at galactic zoom and the ray never enters the cube.
    // Intersection done in galactic frame because uSceneToGal is an
    // orthogonal rotation: tighter than the rendered mesh's AABB,
    // which is the enclosing box of the rotated cube.
    vec3 galCam = uSceneToGal * uCamWorldPos;
    vec3 galDir = uSceneToGal * rayDir;
    // Cull against the GALACTIC cube — outermost tier, so it bounds
    // any possible dust contribution. When no galactic file was
    // baked, uGalacticHalfSize equals uOuterHalfSize at init time,
    // so this reduces to outer-only culling (the prior behaviour).
    vec2 tBox = rayBoxIntersect(galCam, galDir, -uGalacticHalfSize, uGalacticHalfSize);
    float tStart = max(tBox.x, 0.0);
    float tEnd = tBox.y;
    if (tEnd <= tStart) discard;

    float marchDist = tEnd - tStart;

    // Per-tier ray-box tests to budget step sizes. Each tier's voxel
    // size dictates a different Nyquist step (half-voxel inside, full-
    // voxel outside) so a single fixed step would either undersample
    // the inner cube or waste budget on the galactic tier.
    vec2 tBoxInner = rayBoxIntersect(galCam, galDir, -uInnerHalfSize, uInnerHalfSize);
    float innerClipStart = max(tBoxInner.x, tStart);
    float innerClipEnd = min(tBoxInner.y, tEnd);
    bool hitsInner = tBoxInner.y > max(tBoxInner.x, 0.0) && innerClipEnd > innerClipStart;
    float innerDist = hitsInner ? (innerClipEnd - innerClipStart) : 0.0;

    vec2 tBoxOuter = rayBoxIntersect(galCam, galDir, -uOuterHalfSize, uOuterHalfSize);
    float outerClipStart = max(tBoxOuter.x, tStart);
    float outerClipEnd = min(tBoxOuter.y, tEnd);
    bool hitsOuter = tBoxOuter.y > max(tBoxOuter.x, 0.0) && outerClipEnd > outerClipStart;
    float outerDist = hitsOuter ? (outerClipEnd - outerClipStart) : 0.0;

    float outerOnlyDist = max(outerDist - innerDist, 0.0);
    float galacticOnlyDist = max(marchDist - outerDist, 0.0);

    // Inner: half-voxel floor (9 su) for 2× Nyquist sampling of 6 pc
    // voxels — budget 128 steps. Outer: full-voxel floor (75 su) for
    // ~1× sampling of 25 pc voxels — budget 64. Galactic: HALF-voxel
    // floor (150 su) at 2× Nyquist of 100 pc voxels — budget 96. The
    // galaxy's thin disk (~900 su sech²) and bright bulge have a steep
    // vertical gradient; a full-voxel (300 su) step took only ~3
    // samples through it, so single-sample jitter left visible grain
    // in the bulge face-on (and the disk beat into rings edge-on). At
    // half-voxel the disk is sampled ~6×, smoothing both. The /96
    // adaptive divisor keeps long oblique paths under the 256 loop cap
    // (20 kpc edge-on ≈ 96 steps).
    float innerStep = hitsInner ? max(innerDist / 128.0, 9.0) : 9.0;
    float outerStep = outerOnlyDist > 0.0 ? max(outerOnlyDist / 64.0, 75.0) : 75.0;
    float galacticStep = galacticOnlyDist > 0.0 ? max(galacticOnlyDist / 96.0, 150.0) : 150.0;

    // Interleaved gradient noise (Jimenez 2014) for the per-sample
    // jitter dither. Perceptually much smoother than a sin-hash white
    // noise — its spectrum is closer to blue noise, so the residual
    // grain from single-sample jittering reads as fine even texture
    // rather than clumpy speckle in bright regions like the bulge.
    float jitter = fract(sin(dot(gl_FragCoord.xy,
                         vec2(45.164, 91.7))) * 33421.5533);
    // Two decorrelated phases for PERPENDICULAR jitter. The along-ray
    // jitter above cannot decorrelate the pixel lattice from the
    // voxel grid in the view plane — trilinear filtering of a steep
    // gradient (the near-saturated bulge) has C1 creases at voxel
    // boundaries, and the regular pixel grid samples them into a
    // cross-hatch moiré. A sub-voxel offset in the plane
    // perpendicular to the ray, different per pixel, converts that
    // hatch into fine noise. Scaled by the current march step so it
    // stays sub-voxel in every tier. These use sin-hash WHITE noise,
    // not IGN: IGN's diagonal ridge structure imprints as a woven
    // herringbone when used as a spatial offset in smooth regions;
    // white noise reads as unstructured (invisible) grain instead.
    float jPerp1 = fract(sin(dot(gl_FragCoord.xy,
                         vec2(12.9898, 78.233))) * 43758.5453) - 0.5;
    float jPerp2 = fract(sin(dot(gl_FragCoord.xy,
                         vec2(63.7264, 10.873))) * 24634.6345) - 0.5;
    vec3 perpA = normalize(cross(rayDir,
        abs(rayDir.y) < 0.9 ? vec3(0.0, 1.0, 0.0) : vec3(1.0, 0.0, 0.0)));
    vec3 perpB = cross(rayDir, perpA);
    vec3 pos = uCamWorldPos + rayDir * tStart;

    float accumDensity = 0.0;
    float accumExt = 0.0;
    float stepsTaken = 0.0;
    // Premultiplied emitted colour and its luminance, accumulated
    // along the ray. Generalises the old accumHII/accumRef scalars so
    // both the real-cloud red/blue model and the procedural galaxy's
    // warm/blue/pink ramp can contribute through one pipeline.
    vec3 accumCol = vec3(0.0);
    float accumLum = 0.0;
    float traveled = 0.0;
    // Soft logarithmic mag-limit coupling. Applied AFTER Reinhard
    // tone-mapping (see post-loop), not per-step — multiplying into
    // the Reinhard input only barely shifts the output (e.g. a 6x
    // input change becomes a barely-perceptible ~10% display shift
    // for a total=3 pixel because the curve has already saturated
    // there). Post-tone-map scaling gives the slider a linear
    // response the user can see when pressing - / =. The /4 divisor
    // damps the per-mag flux ratio so the dimming end has 6x range
    // without hitting zero too fast.
    //
    // Clamped to <= 1.0: the slider can DIM dust below default but
    // not brighten it past default. The final shader output is
    // color * emAlpha (quadratic in toneTotal), so any magScale > 1
    // pushes dust pixels past the 1.0 bloom threshold, where they
    // additively blow out the bloom pass against the already-bright
    // skybox + foreground stars. Asymmetric on purpose: dimming
    // dust at low mag-limit is meaningful (less star data visible
    // → less dust visible), brightening it past the default-tuned
    // exposure is what was over-driving the bloom pass.
    float magScale = min(pow(2.512, (uMagLimit - 7.5) / 4.0), 1.0);

    for (int i = 0; i < 256; i++) {
      if (traveled > marchDist) break;
      if (accumDensity > 4.0) break;
      stepsTaken += 1.0;

      // Tier classification + stepping uses the unjittered position.
      vec3 galPos = uSceneToGal * pos;
      vec3 absCls = abs(galPos);
      bool insideInner = all(lessThanEqual(absCls, uInnerHalfSize));
      bool insideOuter = all(lessThanEqual(absCls, uOuterHalfSize));
      bool insideGalactic = all(lessThanEqual(absCls, uGalacticHalfSize));
      // Per-step size: fine inside the finest containing tier.
      float marchStep = insideInner ? innerStep
                        : (insideOuter ? outerStep : galacticStep);
      float stepScale = marchStep / 18.0;
      if (!insideGalactic) {
        pos += rayDir * marchStep;
        traveled += marchStep;
        continue;
      }

      // Stochastic jittered sampling: offset the SAMPLE position by a
      // per-pixel fraction of the current march step. The galactic
      // tier marches in coarse steps (~600–900 su at galaxy zoom)
      // comparable to the thin disk's vertical scale, so a uniform
      // sample grid beats against the disk into coherent concentric
      // rings. Jittering each sample decorrelates adjacent pixels —
      // the rings become fine noise the tone-map/bloom smooth away.
      // Scaled by marchStep, so it auto-sizes per tier (tiny near
      // Sol where steps are 9 su, large at galaxy scale).
      // Fine real-data samples still need along-ray dither to break broad
      // quantisation contours, but a large perpendicular offset only adds
      // Monte Carlo grain there. Scale that offset by tier: subtle in the
      // inner cube, moderate in the outer cube, and full strength where the
      // coarse galactic grid would otherwise show voxel banding.
      float perpJitter = insideInner ? 0.1 : (insideOuter ? 0.2 : 0.6);
      vec3 sampleGal = uSceneToGal * (pos + rayDir * (jitter * marchStep)
          + (perpA * jPerp1 + perpB * jPerp2) * (perpJitter * marchStep));
      vec3 absGal = abs(sampleGal);
      vec3 uvInner = sampleGal / (uInnerHalfSize * 2.0) + 0.5;
      vec3 uvOuter = sampleGal / (uOuterHalfSize * 2.0) + 0.5;
      vec3 uvGalactic = sampleGal / (uGalacticHalfSize * 2.0) + 0.5;
      vec4 innerTexel = insideInner ? texture(uDustInner, uvInner) : vec4(0.0);
      vec4 outerTexel = insideOuter ? texture(uDustOuter, uvOuter) : vec4(0.0);
      vec4 galacticTexel = texture(uDustGalactic, uvGalactic);
      float camDist = length(uCamWorldPos);
      // Spatial edge fades for the real-data cubes, softening their
      // box boundaries so the cube edges don't read as hard seams.
      // Tier 0↔1: 300 pc band inside inner (capped by inner's 399 pc
      // Z half-extent). Outer edge: 1000 pc band inside outer (capped
      // by outer's 1012 pc Z half).
      vec3 inDistInner = uInnerHalfSize - absGal;
      float dEdgeInner = min(min(inDistInner.x, inDistInner.y), inDistInner.z);
      float wInner = smoothstep(0.0, 300.0, dEdgeInner);
      vec3 inDistOuter = uOuterHalfSize - absGal;
      float dEdgeOuter = min(min(inDistOuter.x, inDistOuter.y), inDistOuter.z);
      float wOuter = smoothstep(0.0, 1000.0, dEdgeOuter);

      // --- Real-data composite (high fidelity; shown when zoomed in) ---
      // Outer (Lallement, 25 pc) is the base real cloud; inner
      // (Edenhofer, 6 pc) replaces it where present, fading in by
      // camera distance over [1500, 6000] su (1.6 → 6.5 klyr) so
      // resolution increases on approach. SCALE = 3 su/pc → 1 klyr
      // ≈ 920 su. Inner and outer share an emission scale so this
      // crossfade is brightness-neutral.
      float innerPresence = 1.0 - smoothstep(1500.0, 6000.0, camDist);
      float wInnerEff = wInner * innerPresence;
      vec4 realTexel = outerTexel * wOuter;
      float realEm = uOuterEmissionScale;
      if (insideInner) {
        realTexel = mix(realTexel, innerTexel, wInnerEff);
        realEm = mix(realEm, uInnerEmissionScale, wInnerEff);
      }

      // --- Procedural galaxy (synthetic; shown at galaxy scale) --------
      vec4 procTexel = galacticTexel;
      float procEm = uGalacticEmissionScale;

      // --- Real ↔ procedural crossfade by CAMERA DISTANCE -------------
      // Real measured data only exists near Sol, so show it when
      // zoomed in (< ~5 klyr) and dissolve smoothly into the
      // procedural Milky Way at galaxy scale. This is a mix, NOT a
      // max: a max() blend lets the procedural emission floor (much
      // brighter than the sparse, patchy real data — only ~34% of
      // Lallement midplane voxels emit) overpaint the real clouds
      // everywhere. realPresence = 1 below 5 klyr (4600 su), 0 above
      // ~11 klyr (10000 su).
      float realPresence = 1.0 - smoothstep(4600.0, 10000.0, camDist);
      vec4 texel = mix(procTexel, realTexel, realPresence);

      float density = texel.r;

      float transmittance = exp(-accumDensity);
      // Self-extinction coefficient for emission: tuned so the
      // visible-brightness asymptote em/k matches top-down disk
      // brightness. A long edge-on ray through the disk saturates
      // at em/k rather than continuing to accumulate uniformly —
      // physically, the dust in front of the far side blocks its
      // emission, capping what the camera sees at the "front face"
      // brightness instead of the full path integral. Without this
      // (small) coefficient, edge-on paths blow out to white
      // because they accumulate ~30× the emission top-down does.
      accumDensity += density * uOpacity * 1.5 * stepScale;
      // Raw integrated density for backdrop extinction. Decoupled
      // from uOpacity (which controls emission brightness) so we
      // can dial extinction independently of dust glow.
      accumExt += density * stepScale;

      // --- Per-sample emitted colour + luminance --------------------
      // Real cloud (inner/outer): the HII-red / reflection-blue model.
      // ionFlux/scatFlux are channels G/B of the real tiers; emission
      // is quadratic in them (HII ∝ ionising flux²).
      vec3 hiiColor = vec3(0.9, 0.2, 0.25);
      vec3 refColor = vec3(0.3, 0.45, 0.85);
      // Density enters SQUARED (was linear): the old AdditiveBlending
      // bug multiplied the final colour by the integrated optical
      // depth, which acted as a hidden density-superlinear response —
      // dense cloud cores popped while diffuse gas stayed dim. With
      // honest ONE/ONE blending, a linear density term renders the
      // diffuse regions as bright as the cores (pale fog everywhere).
      // Squaring density restores the core-vs-fog contrast in the
      // emission model itself, where it belongs.
      float rDens2 = realTexel.r * realTexel.r;
      float rHiiEm = realTexel.g * realTexel.g * rDens2;
      float rRefEm = realTexel.b * realTexel.b * rDens2 * 0.5;
      vec3 realCol = hiiColor * rHiiEm + refColor * rRefEm;  // premultiplied
      float realLum = rHiiEm + rRefEm;
      // Procedural galaxy: its own warm-bulge / blue-arm / pink-knot
      // ramp, driven by the galactic cube's repurposed channels
      // (G = warmth, B = HII-knot intensity; R = brightness). Emission
      // is LINEAR in brightness so the bulge and arms read at the
      // intended relative levels.
      vec3 procArm   = vec3(0.55, 0.68, 1.00);  // silvery blue-white arms
      vec3 procBulge = vec3(1.00, 0.82, 0.52);  // glowing cream bulge
      vec3 procHII   = vec3(1.00, 0.36, 0.46);  // pink HII knots
      vec3 procRamp = mix(procArm, procBulge, procTexel.g);
      procRamp = mix(procRamp, procHII, procTexel.b);
      // Quadratic response: emission ∝ brightness². A linear response
      // flattens face-on — most disk columns integrate to similar
      // luminance and Reinhard compresses what remains, so arms/beads
      // barely read against the interarm haze. Squaring the channel
      // amplifies arm:interarm (~1.9x → ~3.6x) and makes the bead/
      // lane texture pop, matching the punchy contrast of the Hurt
      // concept. (The bake's γ=0.5 already lifted dim structure, so
      // the net response in physical units stays sane.)
      float procLum = procTexel.r * procTexel.r;
      vec3 procCol = procRamp * procLum;
      // Blend the two colour models by camera distance (real near,
      // procedural far) and apply each tier's emission scale.
      vec3 emColor = mix(procCol * procEm, realCol * realEm, realPresence);
      float emLum = mix(procLum * procEm, realLum * realEm, realPresence);
      // Near-camera damp: when the camera is inside a dense cloud,
      // a few dense voxels in the immediate vicinity (transmittance
      // ≈ 1, no foreground extinction) would otherwise blow out
      // the frame. Smoothstep ramps emission from 0 at the camera
      // to full over ~25 pc; samples farther down the ray are
      // unaffected so the disk-from-above surface brightness stays
      // honest.
      float distFromCam = tStart + traveled;
      float nearRamp = smoothstep(0.0, 80.0, distFromCam);
      // Per-step constant tuned for the single-sample-per-pixel
      // fullscreen-quad pipeline. The Reinhard tone-map at the end of
      // the shader absorbs bright tails. magScale is applied AFTER
      // tone-mapping so the slider produces a visible linear response;
      // multiplying it in here would have its effect compressed by
      // Reinhard into a barely-perceptible shift.
      float brightness = uOpacity * 8.0 * stepScale * nearRamp;
      // Selection glow: brighten dust inside the selected cloud's
      // ellipsoid, dim everything else. The world point is mapped
      // into ellipsoid-local space and scaled by 1/axes; norm <= 1
      // is inside. The smoothstep gives a soft tail so the boundary
      // isn't a hard edge.
      float emMult = 1.0;
      if (uSelectionActive > 0.0) {
        vec3 local = uSelInvRot * (pos - uSelCenter);
        float norm = length(local * uSelInvAxes);
        float inside = 1.0 - smoothstep(1.0, 1.4, norm);
        float selMult = mix(0.20, 2.5, inside);
        emMult = mix(1.0, selMult, uSelectionActive);
      }
      accumCol += emColor * transmittance * brightness * emMult;
      accumLum += emLum * transmittance * brightness * emMult;

      pos += rayDir * marchStep;
      traveled += marchStep;
    }

    // March-diagnostic view (?dustdbg=1): raw counters as colour, no
    // tone-mapping, no discard — for cross-browser pipeline bisection.
    if (uDebugView > 0.5) {
      gl_FragColor = vec4(stepsTaken / 256.0,
                          traveled / max(marchDist, 1.0),
                          min(accumLum * 20.0, 1.0), 0.0);
      return;
    }

    float total = accumLum;
    // Reinhard tone-map. K=1 in the denominator gives a smooth roll-
    // off into [0,1] — pixels with total=1 land at 0.5, total=4 at
    // 0.8, total=10 at 0.91. Suppresses the blown-out white core
    // along long galactic-overview rays while keeping dim pixels
    // close to linear.
    float toneTotal = total / (1.0 + total);
    // Apply the magnitude-limit exposure here, post-tone-map, so
    // the slider scales output linearly. Pre-tone-map scaling gets
    // squashed by Reinhard into a visually invisible shift.
    toneTotal *= magScale;
    // Procedural-regime contrast preservation: the galaxy's face-on
    // accumulated luminance would sit in Reinhard's saturated top,
    // where a 2x arm:interarm luminance ratio collapses to a ~15%
    // display difference — the whole disk flattens into featureless
    // haze. Instead uGalacticEmissionScale is tuned LOW so the
    // procedural accumulation stays in Reinhard's near-linear region
    // (ratios survive), and this post-tone-map gain restores the
    // overall display level. The soft ceiling below still guards
    // the top end.
    float realOut = 1.0 - smoothstep(4600.0, 10000.0, length(uCamWorldPos));
    toneTotal *= mix(2.6, 1.0, realOut);
    // Soft ceiling at 0.85 with asymptote near 1.05. With magScale
    // clamped to <= 1.0, toneTotal here can't structurally exceed
    // Reinhard's [0, 1) anyway — this cap is a safety net against
    // a future bake whose per-step contributions push the Reinhard
    // saturation hard enough to land near 1.0, where the squared
    // output (color * emAlpha = avg * toneTotal^2) would otherwise
    // sit right at the bloom threshold.
    float over = max(toneTotal - 0.85, 0.0);
    toneTotal = min(toneTotal, 0.85 + over / (1.0 + over * 5.0));
    // accumCol is the premultiplied emitted colour; dividing by total
    // recovers the average tint direction, then toneTotal sets the
    // magnitude.
    vec3 color = total > 0.001 ? (accumCol / total) * toneTotal : vec3(0.0);
    // Mild desaturation toward luminance, scaled by realPresence: it
    // exists to tame the REAL clouds' saturated magenta blend, but the
    // procedural galaxy's ramp is already art-directed — desaturating
    // it just grays out the Hurt-concept blue arms / yellow bulge. At
    // galaxy zoom (realPresence 0) the ramp passes through untouched.
    float luma = dot(color, vec3(0.299, 0.587, 0.114));
    color = mix(color, vec3(luma), 0.2 * realOut);
    float emAlpha = toneTotal;
    float opticalDepth = accumExt * uExtinctionStrength;
    if (emAlpha < 0.001 && opticalDepth < 0.001) discard;
    // RGB premultiplied for AdditiveBlending into the zero-cleared RT;
    // alpha carries optical depth for the skybox extinction lookup.
    gl_FragColor = vec4(color * emAlpha, opticalDepth);
  }
`;

function createEmissionMaterial(
  innerTex: THREE.Data3DTexture,
  outerTex: THREE.Data3DTexture,
  galacticTex: THREE.Data3DTexture,
  innerHalfSize: THREE.Vector3,
  outerHalfSize: THREE.Vector3,
  galacticHalfSize: THREE.Vector3,
): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    uniforms: {
      uDustInner: { value: innerTex },
      uDustOuter: { value: outerTex },
      uDustGalactic: { value: galacticTex },
      uInnerHalfSize: { value: innerHalfSize },
      uOuterHalfSize: { value: outerHalfSize },
      uGalacticHalfSize: { value: galacticHalfSize },
      // Inner/outer emission scales are calibrated so the SAME cloud
      // renders at the same screen brightness whether the high-res
      // inner (Edenhofer) or mid-res outer (Lallement) tier is the
      // active mip level — without this match, the cloud brightens
      // ~2x as the inner tier fades in on approach. Verified with a
      // top-down brightness sweep across the camera-distance bands.
      uInnerEmissionScale: { value: 2.0 },
      uOuterEmissionScale: { value: 2.0 },
      // Galactic tier emission scale. The parametric galactic disk
      // is reference context underneath the real Lallement/Edenhofer
      // dust-cloud data — it should NOT compete with or overwhelm
      // the actual dust clouds at any zoom. This scale is tuned so
      // the smooth disk stays a backdrop, leaving the Lallement
      // clouds as the dominant visible structure even at galactic-
      // overview zoom.
      uGalacticEmissionScale: { value: 0.12 },
      uInvViewMat: dustInvViewMatUniform,
      uInvProjMat: dustInvProjMatUniform,
      uViewport: dustViewportUniform,
      uSceneToGal: { value: new THREE.Matrix3().copy(GAL_TO_SCENE).invert() },
      uCamWorldPos: dustCamPosUniform,
      uOpacity: { value: 0 },
      uMagLimit: magLimitUniform,
      uDebugView: {
        value: new URLSearchParams(location.search).has("dustdbg") ? 1.0 : 0.0,
      },
      uExtinctionStrength: { value: 0.025 },
      uSelectionActive: selectionActiveUniform,
      uSelCenter: selCenterUniform,
      uSelInvRot: selInvRotUniform,
      uSelInvAxes: selInvAxesUniform,
    },
    vertexShader: SHARED_VERTEX,
    fragmentShader: EMISSION_FRAGMENT,
    // Explicit ONE/ONE additive blending — NOT THREE.AdditiveBlending.
    // AdditiveBlending uses SRC_ALPHA as the colour factor, and our
    // alpha channel is not opacity: it carries the optical depth for
    // the skybox extinction lookup. On float render targets blend
    // factors are UNCLAMPED, so tau > 1 (dense sightlines like the
    // galactic bulge) silently multiplied the emission by tau —
    // brightest exactly where the dust is thickest, blowing the bulge
    // out to white. ONE/ONE adds the premultiplied colour untouched
    // and writes alpha as pure data.
    blending: THREE.CustomBlending,
    blendEquation: THREE.AddEquation,
    blendSrc: THREE.OneFactor,
    blendDst: THREE.OneFactor,
    depthWrite: false,
    depthTest: false,
    side: THREE.DoubleSide,
  });
}

function buildDustTexture(data: Uint8Array, shape: [number, number, number]): THREE.Data3DTexture {
  const [zSize, ySize, xSize] = shape;
  const tex = new THREE.Data3DTexture(data, xSize, ySize, zSize);
  // RGB8: 3-channel sized internal format. WebGL2 needs a sized
  // internal format for texImage3D; unsized RGB is invalid.
  tex.format = THREE.RGBFormat;
  tex.internalFormat = "RGB8";
  tex.type = THREE.UnsignedByteType;
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.wrapR = THREE.ClampToEdgeWrapping;
  // Rows aren't always 4-byte aligned (e.g. 333 × 3 = 999 bytes); set
  // UNPACK_ALIGNMENT to 1 so each row reads correctly.
  tex.unpackAlignment = 1;
  tex.needsUpdate = true;
  return tex;
}

async function fetchVolume(
  metaUrl: string, binUrl: string,
): Promise<{ data: Uint8Array; meta: DustMeta } | null> {
  const [m, b] = await Promise.all([fetch(metaUrl), fetch(binUrl)]);
  if (!m.ok || !b.ok) return null;
  const meta = (await m.json()) as DustMeta;
  const data = new Uint8Array(await b.arrayBuffer());
  return { data, meta };
}

export async function initDust(): Promise<void> {
  const inner = await fetchVolume(
    `${TILE_BASE_URL}dust_meta.json`,
    `${TILE_BASE_URL}dust_volume.bin`,
  );
  if (!inner) {
    console.warn("Dust volume not available");
    return;
  }

  // Outer cube (Lallement+2022, ~4 kpc) and galactic cube
  // (parametric Milky Way model, ~20 kpc) are best-effort. When a
  // tier is missing we bind the next-coarser-available tier's
  // texture in its place and match its half-size; the shader's
  // mix() collapses to identity for that level, degenerating
  // cleanly to inner-only (no outer or galactic) or inner+outer
  // (no galactic).
  const [outer, galactic] = await Promise.all([
    fetchVolume(
      `${TILE_BASE_URL}dust_outer_meta.json`,
      `${TILE_BASE_URL}dust_outer.bin`,
    ),
    fetchVolume(
      `${TILE_BASE_URL}dust_galactic_meta.json`,
      `${TILE_BASE_URL}dust_galactic.bin`,
    ),
  ]);

  const innerTex = buildDustTexture(inner.data, inner.meta.shape);
  const innerHalf = new THREE.Vector3(
    inner.meta.extent_pc[0] * 0.5 * SCALE,
    inner.meta.extent_pc[1] * 0.5 * SCALE,
    inner.meta.extent_pc[2] * 0.5 * SCALE,
  );

  let outerTex: THREE.Data3DTexture;
  let outerHalf: THREE.Vector3;
  if (outer) {
    outerTex = buildDustTexture(outer.data, outer.meta.shape);
    outerHalf = new THREE.Vector3(
      outer.meta.extent_pc[0] * 0.5 * SCALE,
      outer.meta.extent_pc[1] * 0.5 * SCALE,
      outer.meta.extent_pc[2] * 0.5 * SCALE,
    );
    console.log(
      `Outer dust: ${outer.meta.shape.join("×")} @ ` +
      `${outer.meta.resolution_pc} pc/vox  ` +
      `extent ${outer.meta.extent_pc.map((v) => v.toFixed(0)).join("×")} pc`,
    );
  } else {
    // Fall back to inner: shader's outer texel = inner texel, but
    // wOuter=1 at any inside-inner sample so the inner blend wins.
    outerTex = innerTex;
    outerHalf = innerHalf.clone();
  }

  let galacticTex: THREE.Data3DTexture;
  let galacticHalf: THREE.Vector3;
  if (galactic) {
    galacticTex = buildDustTexture(galactic.data, galactic.meta.shape);
    galacticHalf = new THREE.Vector3(
      galactic.meta.extent_pc[0] * 0.5 * SCALE,
      galactic.meta.extent_pc[1] * 0.5 * SCALE,
      galactic.meta.extent_pc[2] * 0.5 * SCALE,
    );
    console.log(
      `Galactic dust: ${galactic.meta.shape.join("×")} @ ` +
      `${galactic.meta.resolution_pc} pc/vox  ` +
      `extent ${galactic.meta.extent_pc.map((v) => v.toFixed(0)).join("×")} pc`,
    );
  } else {
    // Fall back to outer: shader's galactic texel = outer texel,
    // and galacticHalf=outerHalf, so the outer→galactic crossfade
    // mixes outer against itself — identity blend, no visible step.
    galacticTex = outerTex;
    galacticHalf = outerHalf.clone();
  }

  // Fullscreen NDC quad. The vertex shader writes gl_Position
  // directly from the quad's local position (in [-1,1]) so no
  // model/view/projection is involved — every pixel runs the
  // fragment shader exactly once with a predictable gl_FragCoord.
  // This replaces the previous BackSide box mesh, which produced
  // a skewed black hole near close-zoom stars: the box's far-face
  // vertices were thousands of scene units away while the camera
  // sat at fractions of a unit, and perspective-correct varying
  // interpolation lost enough precision to corrupt the ray
  // direction in random fragments.
  const geometry = new THREE.PlaneGeometry(2, 2);
  const emMat = createEmissionMaterial(
    innerTex, outerTex, galacticTex,
    innerHalf, outerHalf, galacticHalf,
  );
  emissionMesh = new THREE.Mesh(geometry, emMat);
  emissionMesh.frustumCulled = false;
  emissionScene.add(emissionMesh);

  const [hw, hh] = computeDustRTSize();
  halfResRT = new THREE.WebGLRenderTarget(hw, hh, { type: THREE.HalfFloatType });
  dustViewportUniform.value.set(hw, hh);

  // In-scene depth-tested upscale mesh. Rendered as part of the main
  // RenderPass so the GPU's hardware depth test occludes dust behind
  // planet meshes. The quad is positioned at NDC z = far plane so the
  // depth test passes wherever no opaque geometry wrote a closer Z;
  // planets (which write depth) hide dust on their pixels, while stars
  // (depthWrite:false) don't.
  // The mesh samples halfResRT — already raymarched at half-res before
  // composer.render() — so this is just an upscale, not a re-march.
  // Pixels in the overscan band fall outside [0,1] and are discarded
  // below — negligible, since the dust there would also be cropped out.
  const inSceneDustMaterial = new THREE.ShaderMaterial({
    uniforms: { tDust: { value: halfResRT.texture } },
    vertexShader: `
      ${composerNdcToHalfResUvGlsl(BLOOM_OVERSCAN)}
      varying vec2 vDustUv;
      void main() {
        vDustUv = composerNdcToHalfResUv(position.xy);
        gl_Position = vec4(position.xy, 1.0, 1.0);
      }
    `,
    fragmentShader: `
      uniform sampler2D tDust;
      varying vec2 vDustUv;
      void main() {
        if (any(lessThan(vDustUv, vec2(0.0))) || any(greaterThan(vDustUv, vec2(1.0)))) discard;
        gl_FragColor = texture2D(tDust, vDustUv);
      }
    `,
    // ONE/ONE add for BOTH colour and alpha. Same colour rationale as
    // the emission material: the RT's alpha is optical-depth data, and
    // THREE.AdditiveBlending's SRC_ALPHA colour factor — unclamped on
    // the HalfFloat composer target — multiplied the dust colour by
    // tau on its way into tDiffuse (the second half of an overall tau²
    // bulge blowout).
    //
    // Do NOT set blendSrcAlpha/blendDstAlpha here (previously ZERO/ONE
    // to leave the scene buffer's alpha untouched): the resulting
    // glBlendFuncSeparate breaks this entire draw — colour included —
    // on ANGLE Metal in WINDOWED Chrome 150 (headless and Chrome ≤148
    // are fine), which erased the dust layer except where star
    // billboards happened to sit. Letting tau accumulate into the
    // scene buffer's alpha is harmless: nothing downstream reads it —
    // the skybox extinction samples the dust RT directly, and the
    // composer passes only forward it to the canvas, where a LARGER
    // alpha is strictly safer under premultiplied compositing.
    blending: THREE.CustomBlending,
    blendEquation: THREE.AddEquation,
    blendSrc: THREE.OneFactor,
    blendDst: THREE.OneFactor,
    depthWrite: false,
    depthTest: true,
    transparent: true,
  });
  inSceneDustMesh = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), inSceneDustMaterial);
  inSceneDustMesh.frustumCulled = false;
  // High render order so it draws after all opaque geometry; planets
  // have already written depth by then.
  inSceneDustMesh.renderOrder = 1000;
  scene.add(inSceneDustMesh);

  syncInSceneDustVisibility();
  console.log(
    `Inner dust: ${inner.meta.shape.join("×")} @ ` +
    `${inner.meta.resolution_pc} pc/vox  ` +
    `extent ${inner.meta.extent_pc.map((v) => v.toFixed(0)).join("×")} pc`,
  );
  fadeStartMs = performance.now();
}

export function updateDust(): void {
  dustCamPosUniform.value.copy(camera.position);
  // Ensure matrices are current before we copy them — Three.js auto-
  // updates these inside render(), but updateDust runs first.
  camera.updateMatrixWorld();
  dustInvViewMatUniform.value.copy(camera.matrixWorld);
  dustInvProjMatUniform.value.copy(camera.projectionMatrix).invert();
  if (fadeStartMs >= 0 && emissionMesh) {
    const elapsed = performance.now() - fadeStartMs;
    const t = Math.min(1, elapsed / FADE_DURATION_MS);
    const eased = 1 - Math.pow(1 - t, 3);
    (emissionMesh.material as THREE.ShaderMaterial).uniforms.uOpacity.value = TARGET_OPACITY * eased;
    if (t >= 1) fadeStartMs = -1;
  }
  if (selectionFadeStartMs >= 0) {
    const elapsed = performance.now() - selectionFadeStartMs;
    const t = Math.min(1, elapsed / SELECTION_FADE_DURATION_MS);
    const eased = 1 - Math.pow(1 - t, 3);
    selectionActiveUniform.value =
      selectionFadeFromValue + (selectionTargetValue - selectionFadeFromValue) * eased;
    if (t >= 1) selectionFadeStartMs = -1;
  }
}

// Ray march to the half-res RT. Run every frame — the target-relative
// math in the fragment shader keeps the output stable across frames
// at deep zoom without any skip heuristic.
export function renderDustToRT(renderer: THREE.WebGLRenderer): void {
  if (!halfResRT) return;
  // Skip the bind+clear entirely when nothing consumes the RT. The
  // skybox needs a zero-cleared buffer for its extinction lookup
  // (so toggling dust off doesn't leave stale optical depth), and
  // the emission pass needs to render into it. If neither is on,
  // there's no consumer.
  const dustVisible = emissionMesh != null && wantVisible;
  if (!dustVisible && !isSkyboxVisible()) return;

  const prevTarget = renderer.getRenderTarget();
  const prevAutoClear = renderer.autoClear;
  renderer.setRenderTarget(halfResRT);
  renderer.setClearColor(0x000000, 0);
  renderer.clear(true, true, false);
  renderer.autoClear = false;

  if (dustVisible) renderer.render(emissionScene, emissionCamera);

  renderer.autoClear = prevAutoClear;
  renderer.setRenderTarget(prevTarget);
}

function syncInSceneDustVisibility(): void {
  if (inSceneDustMesh) inSceneDustMesh.visible = wantVisible && emissionMesh != null;
}

// Always-on accessor for the dust RT, used by the skybox shader to
// read integrated optical depth from the alpha channel for backdrop
// extinction. Stays valid when dust is toggled off (the RT is cleared
// each frame regardless), so the skybox can sample unconditionally
// and get zero extinction when there's no dust pass running.
export function getDustExtinctionTexture(): THREE.Texture | null {
  return halfResRT?.texture ?? null;
}

// Quarter-res on mobile (divisor 4), half-res on desktop. The dust
// volume is baked at 6 pc/voxel — low enough frequency that bilinear
// upsample doesn't alias at typical viewing distance. On mobile this
// is one of the largest single bandwidth savings, since dust ray-
// marching is texture-fetch heavy.
function computeDustRTSize(): [number, number] {
  const dustDiv = qualityProfile.dustDiv;
  const hw = Math.round(window.innerWidth * getRenderPixelRatio() / dustDiv);
  const hh = Math.round(window.innerHeight * getRenderPixelRatio() / dustDiv);
  return [hw, hh];
}

export function handleDustResize(): void {
  if (!halfResRT) return;
  const [hw, hh] = computeDustRTSize();
  halfResRT.setSize(hw, hh);
  dustViewportUniform.value.set(hw, hh);
}

export function setDustVisible(v: boolean): void {
  wantVisible = v;
  syncInSceneDustVisibility();
}
export function isDustVisible(): boolean {
  return wantVisible;
}
export function toggleDust(): void {
  wantVisible = !wantVisible;
  syncInSceneDustVisibility();
}

// Field-debugging handle: dumps the live dust pipeline state so a
// misbehaving session (dim/missing dust) can be diagnosed from the
// browser console with `__dustDebug()`. Reports which 3D textures
// actually loaded (a failed .bin fetch silently degrades to a 1×1×1
// zero fallback), the live uniform values, and RT status.
declare global {
  interface Window {
    __dustDebug?: () => unknown;
    __dustRTStats?: (renderer: THREE.WebGLRenderer) => unknown;
  }
}
if (typeof window !== "undefined") {
  window.__dustDebug = () => {
    const mat = emissionMesh?.material as THREE.ShaderMaterial | undefined;
    const u = mat?.uniforms;
    const dims = (t: THREE.Texture | undefined) => {
      const img = (t as THREE.Data3DTexture | undefined)?.image;
      return img ? `${img.width}x${img.height}x${img.depth}` : "none";
    };
    return {
      wantVisible,
      meshReady: emissionMesh != null,
      opacity: u?.uOpacity?.value,
      emScales: u
        ? [u.uInnerEmissionScale!.value, u.uOuterEmissionScale!.value,
           u.uGalacticEmissionScale!.value]
        : null,
      innerTex: dims(u?.uDustInner?.value as THREE.Texture),
      outerTex: dims(u?.uDustOuter?.value as THREE.Texture),
      galacticTex: dims(u?.uDustGalactic?.value as THREE.Texture),
      magLimit: u?.uMagLimit?.value,
      rt: halfResRT ? `${halfResRT.width}x${halfResRT.height}` : "none",
      camDist: dustCamPosUniform.value.length().toFixed(0),
    };
  };
  // Reads the half-res march RT back to the CPU so we can tell WHICH
  // pipeline stage lost the dust (march output vs composite/display).
  // Returns texel coverage stats + an 8x8 occupancy grid.
  window.__dustRTStats = (renderer: THREE.WebGLRenderer) => {
    if (!halfResRT) return "no rt";
    const w = halfResRT.width, h = halfResRT.height;
    const buf = new Uint16Array(w * h * 4);
    renderer.readRenderTargetPixels(halfResRT, 0, 0, w, h, buf);
    const h2f = (n: number) => {
      const s = (n & 0x8000) ? -1 : 1, e = (n >> 10) & 0x1f, f = n & 0x3ff;
      if (e === 0) return s * f * Math.pow(2, -24);
      if (e === 31) return f ? NaN : s * Infinity;
      return s * (1 + f / 1024) * Math.pow(2, e - 15);
    };
    let nonzero = 0, nan = 0, sum = 0;
    const grid: number[][] = Array.from({ length: 8 }, () => new Array(8).fill(0));
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        const r = h2f(buf[i]!), g = h2f(buf[i + 1]!), b = h2f(buf[i + 2]!);
        if (Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b)) { nan++; continue; }
        const v = Math.abs(r) + Math.abs(g) + Math.abs(b);
        if (v > 1e-5) {
          nonzero++; sum += v;
          grid[Math.floor(y / h * 8)]![Math.floor(x / w * 8)]!++;
        }
      }
    }
    const cell = (w * h) / 64;
    return {
      w, h,
      nonzeroFrac: +(nonzero / (w * h)).toFixed(4),
      nanFrac: +(nan / (w * h)).toFixed(4),
      meanNonzero: +(sum / Math.max(nonzero, 1)).toFixed(5),
      grid: grid.map((row) => row.map((c) => +(c / cell).toFixed(2))),
    };
  };
}
