## Drake - Stellar Neighborhood Viewer

3D visualization of nearby stars using Three.js, served with Bun.

### Dev

```sh
bun install
bun run dev     # starts dev server with HMR at http://localhost:3000
bun run build   # builds static site to dist/
```

### Deploy

Configured for Vercel static deployment via `vercel.json`. Run `vercel` to deploy.

`/tiles/*` ships with a 24h `Cache-Control: public, max-age=86400`
header. To iterate against the deployed site without serving stale
artifacts, append `?debug=1` to the page URL — `src/constants.ts`
switches `TILE_BASE_URL` to `/tiles-debug/`, which Vercel rewrites
back to `/tiles/` but with `Cache-Control: no-store`. The dev server
mirrors the rewrite (`server.ts`) so the same flag works locally.

### Updating star data

AT-HYG v3.3 is vendored as a git submodule at `vendor/athyg/`. The full
catalog ships as two part-files (only part 1 has a header; the script
concatenates them into a single logical stream).

```sh
# Ensure submodule + LFS data are present
git submodule update --init
cd vendor/athyg && git lfs pull --include="data/athyg_v33-*.csv.gz" && cd ../..

# Download cluster member astrometry from VizieR (first time or when updating)
python3 scripts/fetch-hunt2023-astro.py

python3 scripts/build-catalog.py data/augmentations.json dist/tiles/ \
  vendor/athyg/data/athyg_v33-1.csv.gz vendor/athyg/data/athyg_v33-2.csv.gz
```

The build injects ~14k synthetic cluster members from Hunt & Reffert (2023)
astrometric data. These are faint Gaia-identified members not in AT-HYG's
Tycho-2-based catalog. If `hunt2023-astro.json` is missing, the build still
runs but clusters will have fewer visible members.

`.csv` and `.csv.gz` inputs are both accepted.

Output under `dist/tiles/`:

- `meta.json` — tile manifest, label tier visibility, bucket cull distances
- `notable.json` — all tier-0 (notable) labels, eager-loaded at runtime
- `systems.json` — system groupings
- `tile_bright.bin` — brightness bucket: M < 0 stars, always loaded, no cull
- `tile_<octree_path>.bin` — medium bucket (M ≥ 0), spatially tiled
- `tile_<path>.lbl.json` — sparse tier-0 + tier-1 label rows for the tile (lazy)

### Brightness buckets

Stars are split by absolute magnitude, each bucket with its own streaming
policy. This lets distant naked-eye stars render from any camera position
without needing to stream in their enormous distant tiles.

- **bright** (M < 0): ~40k stars, single always-loaded file (~620 KB). No
  distance cull — Vega, Deneb, Betelgeuse, etc. always render.
- **medium** (M ≥ 0): ~1.8M stars, octree-tiled and streamed. Cull distance
  is the apparent-mag m=6.5 limit for an M=0 star (~200 pc × SCALE).

Buckets are orthogonal to label tiers — a tier-0 notable lives in whichever
brightness bucket its absolute magnitude puts it in.

### Star clusters

Open star clusters are defined in `data/clusters.json` with hand-curated
metadata (name, aliases, wikipedia, notes) and `seed_stars` (bright members
that may be missing from automated catalogs).

**Membership** comes from [Hunt & Reffert (2023)](https://vizier.cds.unistra.fr/viz-bin/VizieR?-source=J/A+A/673/A114)
(Gaia DR3, `J/A+A/673/A114/members`), stored as Gaia source ID lists in
`data/cluster-members/hunt2023.json`. At build time, these IDs are joined
against AT-HYG's `gaia` column. Bright stars often lack Gaia astrometry
(saturation), so `seed_stars` from `clusters.json` are always included
regardless of Gaia membership.

If `hunt2023.json` is missing, the build falls back to a spatial-radius
heuristic (all catalog stars within `radius_pc` of the seed centroid).

**To update cluster membership:**

**To add a new cluster:**

1. Add an entry to `data/clusters.json` with `aliases`, `seed_stars`,
   `wikipedia`, and `notes`.
2. Query Hunt & Reffert (2023) on VizieR for the cluster's Gaia DR3
   member IDs. VizieR uses Melotte/Collinder/NGC designations (e.g.
   `NGC_6124`, `Melotte_22`). Filter for `Prob > 0.5` and add the
   Gaia ID list to `data/cluster-members/hunt2023.json` under the
   display name used in `clusters.json`.
3. Fetch astrometry for the new members:
   `python3 scripts/fetch-hunt2023-astro.py`
4. Rebuild: `python3 scripts/build-catalog.py ...`

**Cluster data files:**

- `data/clusters.json` — Cluster metadata: name, aliases, seed stars,
  wikipedia, notes. Keyed by display name.
- `data/cluster-members/hunt2023.json` — Gaia DR3 source IDs per cluster
  from Hunt & Reffert (2023). Used at build time to assign AT-HYG stars
  to clusters via `gaia` column matching.
- `data/cluster-members/hunt2023-astro.json` — RA/Dec/parallax/Gmag/BP-RP
  per member, fetched from VizieR. Members not in AT-HYG (too faint for
  Tycho-2) are injected as synthetic tier-2 point-cloud stars so clusters
  appear visually complete. Also provides positions for centroid computation.

**Runtime behavior:** cluster labels render at a fixed centroid (computed
from all members), with a distinct style. Member star labels are hidden
when they collide with the cluster label on screen but reappear as you
zoom in. Selecting/hovering a cluster glows member star billboards without
glowing their individual labels. Clusters are searchable by name, alias,
or the term "cluster".

### Dust volumes

Drake renders interstellar dust as a layered 3D volume:

- **Inner cube** (Edenhofer 2024, ~1.25 kpc, 6 pc voxels) — built by
  `scripts/bake-dust.py` from the HEALPix sphere stack on Zenodo
  (~3.25 GB source). Includes per-voxel hot-star illumination channels
  for HII and reflection-nebula emission. Records the p99.5-percentile
  `max_density_mag_per_pc` to `dust_meta.json` so the outer cube can
  use it as a shared physical reference.
- **Galactic cube** (procedural Milky Way *appearance* model, ~20 kpc,
  100 pc voxels) — optional, built by `scripts/bake-galactic.py`.
  Synthetic, targeting the NASA/JPL/R. Hurt "Roadmap to the Milky Way"
  artist concept seen face-on: bright bar+bulge, blue-white log-spiral
  arms with pink HII knots, sech² thin disk. This tier is shown only
  at galaxy scale (zoomed out); near Sol it crossfades to the real
  Edenhofer/Lallement data (see the real↔procedural crossfade in
  `src/dust.ts`). Because the procedural galaxy is a look, not a
  reconstruction, its three channels are REPURPOSED away from the
  density/ion/scat meaning the real cubes use:
  - **R = brightness** — `1.2·bulge + bar + arm-boosted disk`, with a
    smooth radial edge cutoff and a `pow(·, 0.5)` gamma so the dim
    arms/disk aren't dwarfed by the bulge. Carries a sech² vertical
    profile (thin disk, no midplane seam). Drives emission magnitude
    AND extinction.
  - **G = warmth** — 1 in the old-star yellow bulge/bar, → 0 in the
    blue star-forming disk/arms.
  - **B = HII-knot intensity** — sparse pink clumps strung along the
    arms (white-noise seeds gated to arm proximity × a mid-radius
    star-forming annulus, blurred).
  The shader maps these to a warm-bulge / blue-arm / pink-knot colour
  ramp, distinct from the real cubes' red-HII / blue-reflection model.
- **Outer cube** (Lallement+2022 / Vergely+2022, ~4 kpc, 25 pc voxels) —
  optional, built by `scripts/bake-lallement.py` from the EXPLORE
  platform's input dataset on Zenodo. Real OB-star illumination from
  AT-HYG when `--athyg` is passed (~28k hot stars at galactic scale).
  Calibrated against the inner cube via three independent passes:
  1. **Shared reference** — outer's uint8 ceiling matches inner's
     recorded `max_density_mag_per_pc` so the same physical density
     produces the same code in both cubes.
  2. **Cross-calibration** — empirical median-ratio fit at matched
     positions in the overlap region corrects the residual
     reconstruction-method mismatch (Lallement's EXPLORE smoothing
     kernel reports ~1.9× the density Edenhofer's posterior mean
     does at the same physical point).
  3. **Scale-height attenuation** — multiplies by a `sech²(z/2h)`
     profile (h=200 pc, configurable via `--scale-height-pc`) to
     kill Lallement's smoothing-kernel artifacts at high galactic
     latitudes. `sech²` (not `exp(-|z|/h)`) because the plain
     exponential has a slope kink at the midplane that integrates
     edge-on into a sharp horizontal SEAM bisecting the disk;
     `sech²` shares the `exp(-|z|/h)` tail but has a smooth
     zero-slope top (the self-gravitating isothermal disk shape).
  4. **Inner-extent soft mask** — outer voxels well inside the inner
     cube's footprint are zeroed (smoothstep over `dEdge ∈ [300, 380]`
     pc), asserting that the inner cube is the sole authority there.

All three cubes use galactic Cartesian coords with the Sun at the
origin (X→Galactic Centre, Y→rotation, Z→Northern Galactic Pole),
so the same scene-to-volume transform applies to all.

**Real data vs procedural galaxy.** Real 3D dust only exists near
Sol, so the renderer shows REAL data (inner Edenhofer + outer
Lallement) when zoomed in and the PROCEDURAL galaxy at large scale,
crossfading between them by CAMERA DISTANCE (`realPresence = 1 -
smoothstep(4600, 10000, camDist)`; SCALE = 3 su/pc, so this is 1
below 5 klyr, 0 above ~11 klyr). This is a `mix`, NOT a `max`: a
max blend lets the procedural emission floor (much brighter than the
sparse, patchy real data — only ~34% of Lallement midplane voxels
emit) overpaint the real clouds everywhere. The real and procedural
tiers use DIFFERENT colour models (real: red-HII / blue-reflection;
procedural: warm-bulge / blue-arm / pink-knot), computed separately
per sample and blended by `realPresence`.

**Within the real-data regime**, inner↔outer is a resolution mip
crossfade. Two per-SAMPLE spatial edge fades soften the cube
boundaries (Tier 0↔1: 300 pc band inside inner, capped by its 399 pc
Z half; outer edge: 1000 pc band inside outer, capped by its 1012 pc
Z half). Plus a per-FRAME camera-distance band: the inner (high-res)
tier fades in over camDist [1500, 6000] su (1.6 → 6.5 klyr) so
high-res arrives gradually on approach, not as a pop; outer (mid-res)
has no camera fade. Inner and outer share the SAME emission scale
(2.0): cross-calibrated to the same physical density, an equal scale
makes the inner↔outer crossfade brightness-NEUTRAL by construction.
The real-cloud emission is `flux² × density²` — density enters
SQUARED, not linearly: the (since-fixed) AdditiveBlending bug used to
multiply the final colour by integrated optical depth, a hidden
density-superlinear response that made dense cores pop; with honest
ONE/ONE blending a linear density term rendered diffuse gas as bright
as the cores (pale fog everywhere, then near-invisible when dimmed).
Squaring density restores the core-vs-fog contrast inside the
emission model. The procedural galaxy runs at a much lower emission
scale with its own quadratic response and post-tone-map gain (see
`bake-galactic.py` entry).

Per-tier step floors are 9 / 75 / 150 scene units (half-voxel for
6 pc inner and 100 pc galactic, full-voxel for 25 pc outer) with a
256-step budget split 128/64/96. Ray-AABB culling against the
outermost tier; three per-tier intersections feed the step-size
allocator.

**Anti-aliasing.** Sampling jitter is tier-selective. The 6 pc inner
tier is already marched at half-voxel spacing, so it uses deterministic
midpoint samples with no perpendicular offset; stochastic offsets there
only add visible Monte Carlo grain to close cloud views. The 25 pc outer
tier keeps along-ray white-noise dither plus a modest 0.2-step
perpendicular offset. The coarse galactic tier keeps the full 0.6-step
perpendicular offset: along-ray jitter kills the concentric rings its
~150–900 su steps beat into against the thin disk, while perpendicular
jitter decorrelates the pixel lattice from the voxel grid's trilinear
creases (which otherwise cross-hatch the near-saturated bulge face-on).
The stochastic phases use sin-hash white noise, NOT interleaved gradient
noise — IGN's diagonal ridge structure imprints as a woven herringbone
when used as a spatial offset in smooth regions. The galactic bake also
helps at the source: its brightness channel
is lightly blurred (1.5-voxel σ, kills voxel-grid moiré) and TPDF-
dithered before 8-bit quantisation (kills bulge contour banding).

**Blending (critical).** Both dust draw calls (emission→RT and the
in-scene RT composite) use explicit `CustomBlending` with ONE/ONE
colour factors — NEVER `THREE.AdditiveBlending`. The alpha channel
of the dust output is NOT opacity: it carries the integrated optical
depth for the skybox extinction lookup, and Three's AdditiveBlending
uses SRC_ALPHA as the colour factor. On float render targets blend
factors are UNCLAMPED, so any sightline with tau > 1 (the galactic
bulge: tau ≈ 2.8) silently multiplied the dust colour by tau at BOTH
draws — a tau² ≈ 8× amplification, brightest exactly where the dust
is thickest, that blew the bulge out to a giant white blob and was
immune to every shader-side brightness cap.

Equally critical: do NOT give either dust draw separate alpha blend
factors (`blendSrcAlpha`/`blendDstAlpha`) — both use ONE/ONE for
colour AND alpha. The composite used to set ZERO/ONE alpha factors
to keep dust tau out of the scene buffer's alpha, and the resulting
`glBlendFuncSeparate` broke the ENTIRE draw (colour included) on
ANGLE Metal in windowed Chrome 150 — headless Chrome and Chrome
≤ 148 rendered it fine, which made the bug look machine-specific.
Symptom: dust invisible except pale "balls" where star billboards
sat. Diagnosed by reading the march RT back to the CPU
(`__dustRTStats` below) and finding it identical in broken and
working browsers — only the composite draw was lost. Letting tau
accumulate into scene alpha is harmless: nothing downstream reads
it (the skybox extinction samples the dust RT directly).

Field diagnostics, available in any session from the DevTools
console: `__dustDebug()` (uniforms, 3D-texture dims — a failed .bin
fetch degrades to 1×1×1 — RT size, camDist),
`__dustRTStats(__sceneDebug.renderer)` (reads the march RT back to
the CPU: texel coverage stats + 8×8 occupancy grid, distinguishes
"march broken" from "composite broken"), `window.__sceneDebug`
(renderer/scene/camera/composer/passes for live pipeline bisection),
and the `?dustdbg=1` URL flag (march renders step-count / distance /
luminance as raw colour).

When a tier's file is missing, the runtime binds the next-coarser-
available tier's texture (and half-size) in its place. Each
crossfade `mix` then collapses to identity at that level, so the
shader degenerates cleanly to 2-tier (no Tier 2) or 1-tier (no
Tier 1 either) behaviour.

Shared bake helpers (`equatorial_to_galactic_matrix`,
`load_hot_stars`, `bake_illumination`) live in `scripts/bake_common.py`
so the two cubes' OB-star illumination model stays in lockstep.

```sh
# One-time outer-cube bake (25 pc resolution, ±4 kpc crop, OB illum):
mkdir -p data/cache
curl -L -o data/cache/explore_cube_density_values_025pc_v2.fits \
  "https://zenodo.org/records/10405177/files/explore_cube_density_values_025pc_v2.fits"
python3 scripts/bake-lallement.py \
  data/cache/explore_cube_density_values_025pc_v2.fits \
  --athyg vendor/athyg/data/athyg_v33-1.csv.gz vendor/athyg/data/athyg_v33-2.csv.gz \
  --crop-pc 4000
```

For lower resolution / smaller output, swap in the 50 pc file
(`_050pc_v2.fits`, ~41 MB).

### Planet textures

Equirectangular surface maps fetched once and dropped into
`dist/tiles/planets/`:

```sh
python3 scripts/fetch-planet-textures.py
```

The runtime loads `tiles/planets/<name>.<ext>` per body and falls back
to flat grey if the file is missing.

Sources and licences:

- **Mercury, Venus, Earth, Luna, Mars, Jupiter, Saturn (+ ring), Uranus, Neptune** —
  [Solar System Scope](https://www.solarsystemscope.com/textures) (CC-BY 4.0)
- **Ceres** — [NASA/JPL Dawn HAMO mosaic](https://commons.wikimedia.org/wiki/File:PIA20354-Ceres-DwarfPlanet-MercatorMap-HAMO-20160322.jpg) (Public Domain)
- **Pluto** — [Wikimedia New Horizons global mosaic](https://commons.wikimedia.org/wiki/File:Pluto-map-sept-16-2015.jpg) (CC-BY-SA 4.0)
- **Eris, Haumea, Makemake** — Solar System Scope "fictional" maps
  (CC-BY 4.0); no real-data maps exist since no spacecraft has visited
  these bodies
- **Eros** — no published global map; stays flat grey at runtime
- **Phoebe** — [Cassini PIA07775 cylindrical mosaic, pre-cropped Wikimedia variant](https://commons.wikimedia.org/wiki/File:Phoebe_map_PIA07775_cropped.jpg)
  (Public Domain). Already 2048×1024; no post-process needed.
- **Hyperion** — no published cylindrical map; stays flat grey at
  runtime. The real spacecraft mesh carries the visual signature.

### Source modules

- `src/main.ts` — Entry point: input wiring, render loop, system label hooks
- `src/renderLoop.ts` — Wake-on-demand rAF scheduler: idle when nothing is changing, wake on input / animation / label fade / tile streaming. Caps at 30 fps on mobile (thermal headroom).
- `src/catalog.ts` — Eager catalog loader (meta + notable + systems) and lazy per-tile label fetch
- `src/starfield.ts` — Octree streaming for geometry + label tiles, billboard spawning, dynamic SystemGroups
- `src/billboard.ts` — Billboard mesh + label factories
- `src/types.ts` — `Star` is an alias for `LabelRow`; `SystemGroup` shape
- `src/constants.ts` — Magic numbers, thresholds, shared CSS
- `src/scene.ts` — Three.js setup, camera orbit, galactic grid, bloom, animation
- `src/quality.ts` — `getRenderPixelRatio` (DPR cap, default 2) and `isMobileQuality` (proxy for "high-DPR mobile device" used to gate mobile-specific quality reductions). Leaf module so modules in the renderLoop ↔ scene cycle can read these eagerly.
- `src/interaction.ts` — Hover/select state, star/system highlighting
- `src/labels.ts` — Per-frame label visibility, fade thresholds, system collapse clustering
- `src/detail.ts` — Info panel rendering
- `src/search.ts` — Search UI
- `src/searchFilter.ts` — Pure search matching logic (testable without DOM)
- `src/labelVisibility.ts` — Pure highlight/visibility decision functions (testable)
- `src/labelRegistry.ts` — Unified label type registry for cross-type coordination
- `src/labelCanvas.ts` — 2D canvas label overlay; sole label renderer (replaced CSS2DRenderer)
- `src/nebulaeLabels.ts` — Nebula label registrations + selection handler. On select: frames the camera from outside the cloud's PCA ellipsoid, triggers the dust shader's selection glow, and lazy-loads the Fresnel-rim hull mesh.
- `src/nebulaHulls.ts` — Lazy loader + Fresnel-rim renderer for per-cloud iso-surface meshes baked by `scripts/bake-cloud-hulls.py`. One shared mesh + material; geometry is swapped on selection and fades in over 500 ms.
- `src/blackholes.ts` — Black hole labels + point rendering, registered via labelRegistry
- `src/neutronstars.ts` — Neutron star / pulsar labels + marker-disc rendering + GR lensing on close zoom
- `src/planets.ts` — Solar System planet/moon labels + textured sun-lit globe rendering + elliptical orbit rings + Saturn rings, registered via labelRegistry. Positions propagated from JPL Keplerian elements via `src/keplerian.ts` to current date on page load. Bodies with a `parent` field (e.g. Luna) use geocentric elements and offset from the parent's heliocentric position. Surface maps lazy-loaded per body from `dist/tiles/planets/`.
- `src/exoplanets.ts` — Confirmed exoplanet rendering for non-Sol host stars. Lazy-loads `dist/tiles/exoplanets.json` on demand, mounts a sun-lit body + orbit-ellipse group at the focused host's scene position, exposes a detail-panel section + click navigation. See `docs/exoplanets.md`.
- `src/keplerian.ts` — Pure helper for JPL Approximate Positions: roll elements forward, solve Kepler, return heliocentric ecliptic Cartesian.
- `src/dust.ts` — 3D dust volume ray marcher. Three tiers: 6 pc inner cube (Edenhofer 2024 + hot-star illumination, ~1.25 kpc reach), 25 pc outer cube (Lallement+2022 / Vergely+2022, ~4 kpc reach, OB-illuminated from AT-HYG), and a 100 pc procedural galaxy cube (~20 kpc reach, Hurt-concept appearance). REAL data (inner+outer) shows when zoomed in; the PROCEDURAL galaxy shows at large scale; they crossfade by camera distance via `realPresence = 1 - smoothstep(4600, 10000, camDist)` (a `mix`, not `max`, so the procedural floor doesn't overpaint the sparse real data). Real and procedural use separate colour models (real: red-HII/blue-reflection from the ion/scat channels; procedural: warm-bulge/blue-arm/pink-knot ramp from repurposed warmth/knot channels), accumulated as premultiplied colour + luminance and blended by `realPresence`. Within the real regime, inner↔outer is a resolution mip crossfade (per-sample edge fades + a per-frame `innerPresence` band [1500,6000] su; inner and outer share emission scale 2.0 for brightness-neutral handoff; real emission is flux² × density² — see the density-squared note above). The march runs on a fullscreen NDC quad rendered via a dedicated orthographic camera, with the world ray reconstructed per pixel from `gl_FragCoord` + the scene camera's inverse view/projection matrices. The mid-NDC unprojection (z=0, not z=1) avoids the precision blowup Drake's per-zoom adaptive far plane introduces. Emission accumulates with self-extinction (caps edge-on blowout), Reinhard tone-map, post-tone-map `magScale` exposure, mild desaturation, + per-pixel jitter. When the outer/galactic files are absent the runtime falls back to a 1×1×1 zero texture and the chain degrades cleanly.
- `src/skybox.ts` — Galactic-coordinate Milky Way panorama backdrop (ESO/Brunier eso0932a, CC-BY 4.0). Equirectangular sphere with custom shader; samples via the inverse of `src/dust.ts`'s `GAL_TO_SCENE` so the panorama plane lines up with the dust volume.
- `src/systemStore.ts` — Centralized selection/hover state for stars, clusters, systems
- `src/systemDispatch.ts` — Polymorphic dispatch functions for SystemGroup variants
- `src/statsPhase.ts` — Tiny phase-timing shim (no internal imports). `debug.ts` installs the real implementation; consumers in the `debug → starfield → labelCanvas` chain call through here without re-introducing the cycle.
- `src/gpuTimer.ts` — `EXT_disjoint_timer_query_webgl2` wrapper. Attributes per-pass GPU time; CPU `statsPhase` only sees JS time. See `docs/profiling.md` for caveats (per-query overhead on macOS).

### Other files

- `server.ts` — Bun.serve() entry point with HTML imports; serves `/tiles/*` from `dist/tiles/`
- `build.ts` — Static build script (bundles to `dist/`)
- `index.html` — App shell (styles + markup + viewport wrapper)
- `scripts/build-catalog.py` — Builds the unified catalog from AT-HYG + augmentations
- `scripts/audit-notable.py` — Reports tier-0 stars missing wikipedia / notes / traditional aliases (`--json` for machine-readable output)
- `scripts/bake-dust.py` — Downloads Edenhofer 2024 HEALPix sphere stack (~3.25 GB from Zenodo), resamples to 6 pc Cartesian, bakes RGBA dust texture with hot-star illumination
- `scripts/bake-lallement.py` — Bakes the Lallement+2022 / Vergely+2022 outer cube (Zenodo 10.5281/zenodo.10405177) into Drake's runtime format. Supports the EXPLORE FITS layout (no WCS, voxel size in the filename), uses the inner cube's `max_density_mag_per_pc` as a shared physical reference (auto-detected from `dist/tiles/dust_meta.json`), cross-calibrates against inner densities at matched positions, applies a `sech²(z/2h)` scale-height attenuation (h=200 pc) to kill high-Z fog without the midplane seam a plain `exp(-|z|/h)` kink would integrate into edge-on, and soft-masks the inner cube's footprint. Optional `--athyg` runs OB-star illumination over all hot stars in the catalogue (no distance cutoff). `--crop-pc N` trims the EXPLORE cube to a meaningful radius (~4 kpc default). Writes `dist/tiles/dust_outer.{bin,_meta.json}`.
- `scripts/bake_common.py` — Shared helpers for the dust bake scripts: IAU 1958 equatorial→galactic rotation matrix, AT-HYG OB-star loader with optional distance cutoff, per-voxel UV-flux illumination model. Both `bake-dust.py` and `bake-lallement.py` import from here so the inner and outer cubes light up the same set of OB stars with the same physics.
- `scripts/bake-galactic.py` — Generates the procedural galaxy *appearance* cube (no source data), targeting the NASA/JPL/R. Hurt "Roadmap to the Milky Way" artist concept seen face-on. Three repurposed channels: R = brightness, G = warmth (yellow bulge/bar → blue disk/arms), B = HII-knot intensity. The brightness pipeline is ORDER-SENSITIVE: (1) smooth structure only — exponential disk with arm ridges (2 dominant + 2 minor arms via `ARM_AMPS`), radial edge cutoff; (2) `pow(·, BRIGHT_GAMMA=0.5)` tone-compression so the dim arms/disk aren't dwarfed; (3) THEN all texture post-gamma (the gamma halves any contrast baked before it): anisotropic fBm clump beads sampled in spiral coordinates `(s = θ − ln R/tan pitch, ln R)` so clumps stretch along the arm flow, isotropic XY fBm mottle in the interarm disk, and broken dark dust lanes offset to one side of each arm centerline (`LANE_OFFSET_PC`, gated by clump noise so they read filamentary); (4) bulge+bar added at full contrast AFTER the gamma with small-clip coefficients (a wide clipped plateau feeds bloom's area integration and whites out); (5) HII-knot glow, 1.5σ blur, sech² vertical profile, TPDF dither. fBm fields use a p5–p95 percentile stretch (min/max leaves ±0.15 flat). Default 400×400×40 at 100 pc → 19 MB. Writes `dist/tiles/dust_galactic.{bin,_meta.json}`. Iterate on the look via the bake constants (`BULGE_*`, `BAR_*`, `ARM_*`, `CLUMP_*`, `LANE_*`, `KNOT_*`, `BRIGHT_GAMMA`) and the shader's `uGalacticEmissionScale` + procedural ramp colours. In the shader the procedural luminance is QUADRATIC in R (emission ∝ brightness²) with a deliberately low emission scale + post-tone-map gain (`mix(2.6, 1.0, realOut)`): the low scale keeps the accumulation in Reinhard's near-linear region so arm:interarm ratios survive tone-mapping, the gain restores display level, and the squaring gives the punchy bead/lane contrast of the concept art.
- `scripts/snap-nebula-labels.py` — Snaps nebula label positions to nearest emission peaks in the baked dust volume
- `scripts/bake-cloud-ellipsoids.py` — Fits a density-weighted PCA ellipsoid per nebula (Voronoi-segmented from the dust volume). Drives camera framing on selection and feeds the glow/hull pipelines. Run after `snap-nebula-labels.py`, before `build-catalog.py`.
- `scripts/bake-cloud-hulls.py` — Extracts a marching-cubes iso-surface per nebula from the same Voronoi segmentation. Writes one binary mesh per cloud to `dist/tiles/nebulae/hulls/<slug>.bin` and a manifest at `dist/tiles/nebulae/hulls.json`. Rendered as a Fresnel-rim "outer shell" when a nebula is selected. Requires `scikit-image`.
- `scripts/fetch-hunt2023-astro.py` — Downloads RA/Dec/parallax/photometry from VizieR for Hunt & Reffert cluster members
- `scripts/fetch-planet-textures.py` — Downloads Solar System Scope equirectangular surface maps into `dist/tiles/planets/`
- `scripts/fetch-skybox.py` — Downloads ESO/Brunier Milky Way panorama (eso0932a, CC-BY 4.0) from Wikimedia and downsamples to 4096×2048 JPEG at `dist/tiles/skybox.jpg`
- `scripts/fetch-exoplanets.py` — Queries the NASA Exoplanet Archive `pscomppars` view for confirmed planets with radius + semi-major axis, joins to AT-HYG by Gaia DR3 ID, and writes the runtime data to `dist/tiles/exoplanets.json`. Re-run after the Archive updates.
- `scripts/merge-augmentations.py` — Merges research-batch JSON files into `data/augmentations.json`, preserving existing fields
- `data/augmentations.json` — Hand-curated overrides: Wikipedia links, names, notes, aliases, system groupings, synthetic companions. Keyable by Gliese ID / HIP / "Sol" OR by IAU proper name; both entries merge with proper-name winning on conflict.
- `data/clusters.json` — Star cluster definitions: name, aliases, seed stars, wikipedia, notes
- `data/cluster-members/hunt2023.json` — Gaia DR3 membership IDs from Hunt & Reffert (2023), keyed by cluster name
- `data/cluster-members/hunt2023-astro.json` — RA/Dec/parallax/Gmag/BP-RP for each member (fetched from VizieR)
- `data/constellations.json` — All 88 IAU constellations + 2 asterisms: line pairs, embedded star positions (HYG v38), descriptions, Wikipedia links. Sourced from Stellarium modern_iau sky culture.
- `data/nebulae.json` — Molecular cloud definitions: positions (galactic Cartesian), metadata, wikipedia
- `data/blackholes.json` — Stellar-mass black holes: RA/Dec, distance, mass, metadata
- `data/neutronstars.json` — Nearby neutron stars (Magnificent Seven + notable pulsars within 1 kpc): RA/Dec, distance, mass, radius, kind (`ins`/`pulsar`), metadata
- `data/planets.json` — Solar System planets: JPL Approximate Positions Keplerian elements (per-century rates), physical radius (km), IAU rotational elements (`rotation: [α₀, δ₀, W₀, Ẇ]`), metadata. Runtime fetches the *built* copy at `dist/tiles/planets.json`, so edits here only take effect after re-running `scripts/build-catalog.py`.
- `data/cache/` — Downloaded source data (gitignored): FITS cubes, etc.
- `dist/tiles/dust_volume.bin` — Inner-cube baked RGB 3D texture (Edenhofer; density + hot-star illumination)
- `dist/tiles/dust_meta.json` — Inner-cube dimensions and format metadata
- `dist/tiles/dust_outer.bin` — Outer-cube baked RGB 3D texture (Lallement+2022; density + uniform-gain emission proxies). Optional — built by `scripts/bake-lallement.py`. When absent the shader falls back to inner-only.
- `dist/tiles/dust_outer_meta.json` — Outer-cube dimensions, voxel size, source attribution
- `dist/tiles/nebulae.json` — Runtime nebula data with baked scene coordinates
- `dist/tiles/planets/` — Equirectangular planet surface maps (Solar System Scope, CC-BY 4.0)
- `.claude/skills/research/SKILL.md` — Documented workflow for filling tier-0 metadata gaps in batches via research subagents
- `docs/starfield.md` — Star rendering: shader math, tile streaming, binary format, tier model, catalog scope, bloom
- `docs/camera.md` — Camera system: orbit model, floating-origin precision, transit animation
- `docs/labels.md` — Canvas label rendering pipeline, collision system, label type registry
- `docs/clusters.md` — Star cluster processing: membership from Hunt & Reffert (2023), synthetic injection, runtime behavior
- `docs/blackholes.md` — Black hole rendering: gravitational lensing, selection, deep zoom
- `docs/neutronstars.md` — Neutron star rendering: billboard shader, bloom pipeline, scene routing, lensing
- `docs/planets.md` — Solar System planets: data, ecliptic→equatorial transform, sun-lit globe shader, label gating
- `docs/exoplanets.md` — Confirmed exoplanets: NASA Archive fetch + Gaia DR3 join, render pipeline, composition classes, navigation
- `docs/nebulae.md` — Nebula/ISM rendering: 3D dust volume with hot-star illumination, accuracy breakdown
- `docs/constellations.md` — Constellation system: 88 IAU constellations, Stellarium data source, Sol-distance fading, overlay selection, label priority, embedded star positions
- `docs/data-corrections.md` — Corrections applied on top of AT-HYG source data
- `docs/data-sources.md` — External data sources, what we extract, known issues, coordinate transforms
- `docs/profiling.md` — Perf measurement infrastructure and optimization log
- `docs/vision.md` — Long-term vision: full-scale-range viewer (planet surface → galaxy). Not on the current roadmap.
- `vendor/athyg/` — AT-HYG v3.3 star catalog (git submodule, LFS for CSV data)

### Stack

- **Runtime/bundler:** Bun (HTML imports, HMR)
- **3D:** Three.js with custom GLSL shaders, 2D canvas overlay for labels, UnrealBloomPass
- **Data:** [AT-HYG v3.3](https://codeberg.org/astronexus/athyg) with Gaia DR3 distances (CC-BY-SA 4.0); cluster membership from [Hunt & Reffert 2023](https://vizier.cds.unistra.fr/viz-bin/VizieR?-source=J/A+A/673/A114) (Gaia DR3); 3D dust from [Edenhofer et al. 2024](https://zenodo.org/records/8187943) (CC-BY 4.0) for the inner ~1.25 kpc bubble and [Lallement+2022 / Vergely+2022](https://zenodo.org/records/10405177) (paper CC-BY 4.0; data accompanies paper) for the outer ~4 kpc layer; planet surface maps from [Solar System Scope](https://www.solarsystemscope.com/textures) (CC-BY 4.0), Wikimedia/[New Horizons](https://commons.wikimedia.org/wiki/File:Pluto-map-sept-16-2015.jpg) (CC-BY-SA 4.0), [NASA Dawn](https://commons.wikimedia.org/wiki/File:PIA20354-Ceres-DwarfPlanet-MercatorMap-HAMO-20160322.jpg) (Public Domain)
- **Hosting:** Vercel (static)
