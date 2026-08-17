#!/usr/bin/env python3
"""Bake a parametric galactic-scale dust cube (Tier 2 of the
unified-volume plan's resolution hierarchy).

Tier 0 (Edenhofer 2024, 6 pc, ~1.25 kpc) and Tier 1 (Lallement+2022,
25 pc, ~4 kpc) are reconstruction-based — every voxel's value is
constrained by Gaia parallaxes and reddening measurements. Tier 2
spans the full ~20 kpc of the Milky Way disk's bright dust extent,
where no comparable 3D reconstruction exists. We synthesise it from
a parametric model:

  rho(R, z) = rho_0 * exp(-R/Rd) * exp(-|z|/zd) * arm_gain(R, theta)

with `R` measured from the Galactic Centre. Numbers:

  - `R_sun` = 8.5 kpc (Sun's galactocentric distance)
  - `R_d`   = 4 kpc   (radial scale length of the dust disk; from
                       Drimmel & Spergel 2001 / similar)
  - `z_d`   = 100 pc  (vertical scale height for the thin-disk dust)
  - 4 logarithmic spiral arms, pitch angle 12°, +50% density along
    each arm's centerline with a Gaussian fall-off (sigma ~500 pc)

The output is normalised against the inner cube's
`max_density_mag_per_pc` so a Tier 2 voxel matching the disk's
typical density at the Sun's location maps to the same uint8 code
as an equally-dense Tier 0 voxel — keeping the runtime's crossfade
between adjacent tiers seamless.

Emission channels (G/B) are flat low-gain proxies on density. AT-HYG
OB-star coverage thins past ~3 kpc, so per-star UV illumination is
not credible at this scale. A future Tier 2 swap-in (Planck 353 GHz
3D dust + spiral-arm parametric envelope) could carry real HII /
reflection structure.

Usage:
  python3 scripts/bake-galactic.py [--resolution-pc N] [--reach-kpc N]

Output:
  dist/tiles/dust_galactic.bin
  dist/tiles/dust_galactic_meta.json
"""

import argparse
import json
import os
import sys

import numpy as np


ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT_DIR = os.path.join(ROOT, "dist", "tiles")
OUT_BIN = os.path.join(OUT_DIR, "dust_galactic.bin")
OUT_META = os.path.join(OUT_DIR, "dust_galactic_meta.json")
INNER_META_DEFAULT = os.path.join(OUT_DIR, "dust_meta.json")

# Sun's galactocentric distance. Modern consensus (Gravity 2019,
# Reid+ 2019): 8.122 ± 0.031 kpc. Round to 8.5 for convenience and
# pre-Gaia-era heritage.
R_SUN_PC = 8500.0

# Dust thin-disk scale parameters. R_d from Drimmel & Spergel 2001;
# z_d is intentionally thickened to 300 pc (real cold-gas z_d is
# ~100 pc) to spread the visible volume across more ray samples at
# galactic-zoom view. At 100 pc/voxel and z_d=100, only ~2 voxels
# at each ray's midplane have meaningful density, and the shader's
# hiiEm = ionFlux² × density is *cubic* in density, so the integrated
# disk emission is invisibly dim. Thickening to 300 pc gives ~6 dense
# voxels per ray and lifts the integrated emission into visibility.
R_D_PC = 4000.0
Z_D_PC = 300.0

# Spiral arm parameters. 4 arms, log-spiral, pitch 12° — matches
# Reid 2019 / BeSSeL fits in spirit if not detail.
ARM_PITCH_DEG = 12.0
ARM_COUNT = 4
ARM_INNER_R_PC = 3500.0  # arms start inside this radius
ARM_OUTER_R_PC = 18000.0
ARM_SIGMA_PC = 500.0  # Gaussian width across the arm
ARM_GAIN = 0.5  # fractional density boost at arm centerline (+50%)

# Arms are usually labelled by their starting position angle. Use
# four roughly evenly-spaced phases.
ARM_PHASES_DEG = [25.0, 115.0, 205.0, 295.0]

# --- Face-on appearance model (NASA/Hurt "Roadmap to the Milky Way"
# artist concept as the target). The procedural galaxy is rendered
# with its own colour ramp in the shader (warm bulge → blue arms →
# pink HII knots), driven by three repurposed channels:
#   R = brightness   (bulge + bar + arm-boosted disk, radial falloff)
#   G = warmth       (1 = old-star yellow bulge, 0 = blue disk/arms)
#   B = HII knots     (pink star-forming clumps strung along the arms)
BULGE_RADIUS_PC = 1600.0   # round bulge e-folding radius
BAR_HALF_LEN_PC = 3800.0   # bar semi-major (Milky Way bar ~ half-len 4 kpc)
BAR_HALF_WID_PC = 1100.0   # bar semi-minor
BAR_ANGLE_DEG = 25.0       # bar orientation in the galactic plane
WARM_RADIUS_PC = 4500.0    # warmth (old-star colour) fades out by here
ARM_BRIGHT_GAIN = 4.5      # arm centerline brightness over interarm disk
ARM_WIDTH_PC = 800.0       # Gaussian half-width of the bright arms (face-on)
ARM_AMPS = [1.0, 0.55, 1.0, 0.55]  # 2 dominant + 2 minor arms (Hurt/MW)
BRIGHT_GAMMA = 0.5         # tone-compress so arms aren't dwarfed by the bulge
CLUMP_STRENGTH = 1.3       # fBm clump modulation of arm brightness (0..1)
MOTTLE_STRENGTH = 0.5      # isotropic fBm mottle of the whole disk (0..1)
LANE_OFFSET_PC = -450.0    # dust-lane offset from arm centerline (signed)
LANE_WIDTH_PC = 320.0      # dust-lane Gaussian half-width
LANE_DEPTH = 0.85           # max fractional darkening at lane centre
KNOT_GLOW = 0.28           # brightness boost added at HII knots
EDGE_START_PC = 15000.0    # disk brightness starts dropping here…
EDGE_END_PC = 20000.0      # …and reaches zero here
KNOT_THRESHOLD = 0.965     # noise quantile above which a voxel seeds a knot
KNOT_SF_PEAK_PC = 6500.0   # star-formation radius where knots peak
KNOT_SF_WIDTH_PC = 4500.0  # Gaussian width of the star-forming annulus
KNOT_SEED = 1234           # deterministic RNG seed for reproducible bakes


def _fbm(rng, coords0, coords1, cells, octaves):
    """Multi-octave value noise (fBm) sampled at normalised coordinates.

    coords0/coords1 are arrays in [0, 1] of equal shape; `cells` is the
    base lattice resolution (n0, n1). Each octave doubles the lattice
    frequency and halves the amplitude. The lattice wraps (grid-wrap),
    so a coordinate that is periodic (e.g. an angle mapped to [0, 1])
    gets seamless periodic noise. Returns values normalised to [0, 1].
    """
    from scipy.ndimage import map_coordinates
    out = np.zeros_like(coords0, dtype=np.float32)
    amp = 1.0
    norm = 0.0
    for o in range(octaves):
        n0, n1 = cells[0] << o, cells[1] << o
        grid = rng.standard_normal((n0, n1)).astype(np.float32)
        out += amp * map_coordinates(
            grid, [coords0 * n0, coords1 * n1], order=3, mode="grid-wrap")
        norm += amp
        amp *= 0.5
    out /= norm
    # Percentile stretch, not min/max: summed Gaussian octaves have
    # rare extremes that a min/max stretch pins the whole field to,
    # leaving the typical variation at only ~±0.15 around the mean —
    # visually flat. Mapping p5..p95 to 0..1 (clipped) gives the bulk
    # of the field real contrast.
    lo, hi = np.percentile(out, [5.0, 95.0])
    return np.clip((out - lo) / (hi - lo + 1e-9), 0.0, 1.0).astype(np.float32)


def galaxy_appearance(xs, ys):
    """Build the three face-on appearance channels in the galactic
    plane (each shape (ny, nx), values in [0, 1]):

      brightness — bulge + bar + arm-boosted exponential disk, with
                   fBm clump/mottle texture, broken dark dust lanes
                   hugging the arms, and a smooth radial edge falloff.
      warmth     — 1 in the old-star bulge/bar (yellow), → 0 in the
                   blue star-forming disk and arms.
      knots      — sparse pink HII clumps strung along the arms,
                   concentrated in the mid-radius star-forming annulus.

    The shader maps these to colour (see createEmissionMaterial).

    Texture model: the Hurt concept's arms are not smooth ramps — they
    are strings of star clouds with dark dust filaments threading the
    inner edges. Two fBm fields provide that: one sampled in SPIRAL
    coordinates (s = theta - ln(R)/tan(pitch), ln R) so its clumps
    stretch along the arm flow, and one in plain XY for isotropic
    disk mottle."""
    X = xs[None, :] - R_SUN_PC
    Y = ys[:, None]
    R_gc = np.sqrt(X * X + Y * Y).astype(np.float32)
    theta = np.arctan2(Y, X).astype(np.float32)

    # Round bulge — sharply concentrated, dominates the centre.
    bulge = np.exp(-R_gc / BULGE_RADIUS_PC).astype(np.float32)

    # Bar — elongated Gaussian rotated by BAR_ANGLE_DEG in the plane.
    ang = np.radians(BAR_ANGLE_DEG)
    xb = np.cos(ang) * X + np.sin(ang) * Y
    yb = -np.sin(ang) * X + np.cos(ang) * Y
    bar = np.exp(-0.5 * ((xb / BAR_HALF_LEN_PC) ** 2
                         + (yb / BAR_HALF_WID_PC) ** 2)).astype(np.float32)

    # Nearest arm: SIGNED cross-track distance and per-arm amplitude.
    # Two arms are dominant and two minor (ARM_AMPS), matching the
    # two-major-arm structure of the Milky Way / Hurt concept.
    tan_pitch = np.tan(np.radians(ARM_PITCH_DEG))
    log_term = np.log(np.maximum(R_gc, 1.0) / 8000.0) / tan_pitch
    best_abs = np.full_like(R_gc, np.inf)
    best_signed = np.zeros_like(R_gc)
    best_amp = np.ones_like(R_gc)
    for ph, amp in zip(ARM_PHASES_DEG, ARM_AMPS):
        dtheta = ((theta - (np.radians(ph) + log_term) + np.pi)
                  % (2 * np.pi)) - np.pi
        d = R_gc * dtheta
        take = np.abs(d) < best_abs
        best_abs = np.where(take, np.abs(d), best_abs)
        best_signed = np.where(take, d, best_signed)
        best_amp = np.where(take, np.float32(amp), best_amp)
    arm_band = (R_gc > ARM_INNER_R_PC) & (R_gc < ARM_OUTER_R_PC)
    prox = np.exp(-(best_abs * best_abs)
                  / (2.0 * ARM_WIDTH_PC * ARM_WIDTH_PC))
    prox = np.where(arm_band, prox * best_amp, 0.0).astype(np.float32)

    # fBm texture fields. Spiral-space noise clumps stretch along the
    # arm flow; XY-space noise mottles the whole disk isotropically.
    rng = np.random.default_rng(KNOT_SEED)
    s_norm = ((theta - log_term) / (2.0 * np.pi)) % 1.0
    lnr_norm = np.clip((np.log(np.maximum(R_gc, 500.0)) - np.log(500.0))
                       / (np.log(25000.0) - np.log(500.0)), 0.0, 1.0)
    clump = _fbm(rng, s_norm.astype(np.float32),
                 lnr_norm.astype(np.float32), (20, 24), 4)
    ones = np.ones_like(R_gc)
    mx = (((xs[None, :] / 40000.0) + 0.5) % 1.0).astype(np.float32) * ones
    my = (((ys[:, None] / 40000.0) + 0.5) % 1.0).astype(np.float32) * ones
    mottle = _fbm(rng, my, mx, (20, 20), 3)

    # Smooth structure only at this stage, and DISK/ARMS ONLY: the
    # gamma below exists to lift the dim arms/disk toward visibility,
    # but it also crushed the bulge:arm ratio (γ=0.5 turns a 10× ratio
    # into 3.2×, and after normalisation the bulge read as a dull
    # olive patch barely brighter than the arms). So: gamma the disk
    # component alone, then add the bulge/bar at FULL contrast after
    # it — the bulge keeps its steep bright core (the Hurt concept's
    # glowing centre) while the arms keep their lifted visibility.
    # ALL texture (beads, mottle, lanes) is also applied post-gamma —
    # the tone-compression halves every contrast ratio it sees, so
    # texture baked in pre-gamma comes out washed flat.
    disk = np.exp(-R_gc / R_D_PC).astype(np.float32)
    disk_arm = 0.45 * disk * (1.0 + (ARM_BRIGHT_GAIN - 1.0) * prox)

    # Smooth radial cutoff at the disk edge.
    t = np.clip((R_gc - EDGE_START_PC) / (EDGE_END_PC - EDGE_START_PC),
                0.0, 1.0)
    edge = (1.0 - t * t * (3.0 - 2.0 * t))
    disk_part = disk_arm * edge
    disk_part = (disk_part / disk_part.max()).astype(np.float32)
    disk_part = np.power(disk_part, BRIGHT_GAMMA).astype(np.float32)
    # Inner-disk suppression: the γ=0.5 gamma flattens the exponential
    # disk to exp(-R/8kpc), which keeps the whole inner disk (R < 4-5
    # kpc) near-saturated — a huge bright area that the bloom pass
    # integrates into a white blob at default exposure. The Hurt
    # concept's counterpart region is DARKER than the arm ring (dust
    # lanes spiral through it), so dim it directly; the Gaussian's
    # 3.2 kpc scale leaves the R > 5 kpc arms untouched.
    disk_part *= (1.0 - 0.55 * np.exp(-(R_gc / 3200.0) ** 2)
                  ).astype(np.float32)
    # Stack the smooth bulge/bar on top of the gamma'd disk at full
    # contrast, and CLIP rather than normalise: dividing by the
    # bulge-peak max (~2.4) would rescale the arms down to ~0.17 and
    # dim the whole disk. Clipping saturates only the bulge core —
    # which the tone-map and bloom render as the concept's glowing
    # centre — while the arm/disk levels stay where they were tuned.
    # Coefficients sized so the bulge PEAK lands just above the 0.9
    # ceiling and the clip engages only in a small central core. An
    # earlier version stacked to ~2.4 and clipped a ~2 kpc-wide
    # PLATEAU at 0.9 — the bloom pass integrates over area, so that
    # wide saturated disk exploded into a white blob at default
    # exposure. A small clipped core keeps the bulge bright without
    # feeding bloom a big saturated region.
    brightness = np.clip(
        0.8 * disk_part + (0.55 * bulge + 0.45 * bar) * edge,
        0.0, 0.9).astype(np.float32)

    # --- Post-gamma texture ------------------------------------------
    # The bulge/bar core stays smooth (shield); arms get the spiral-
    # flow bead texture; the interarm disk gets isotropic mottle.
    core = np.minimum(bulge + bar, 1.0)
    shield = 1.0 - core
    arm_gate = np.clip(prox, 0.0, 1.0) * shield
    disk_gate = (1.0 - np.clip(prox, 0.0, 1.0)) * shield
    tex = (1.0
           + (clump - 0.5) * CLUMP_STRENGTH * arm_gate
           + (mottle - 0.5) * MOTTLE_STRENGTH * disk_gate)
    brightness *= np.clip(tex, 0.05, 2.0)

    # Dust lanes: dark filaments offset to one side of each arm
    # centerline (LANE_OFFSET_PC), broken up by the clump noise so
    # they read as filamentary, not a solid parallel stripe. Applied
    # post-gamma for the same contrast-survival reason as above.
    lane_d = best_signed - LANE_OFFSET_PC
    lane_band = np.exp(-(lane_d * lane_d)
                       / (2.0 * LANE_WIDTH_PC * LANE_WIDTH_PC))
    lane_gate = np.where(arm_band, best_amp, 0.0)
    lane_noise = 0.35 + 0.65 * clump
    lane = LANE_DEPTH * lane_band * lane_gate * lane_noise
    brightness *= (1.0 - lane * shield)

    # HII knots: sparse bright seeds where a white-noise field exceeds
    # a high quantile, gated to the arms and the star-forming annulus,
    # then slightly blurred so each knot spans a few voxels.
    noise = rng.random(R_gc.shape).astype(np.float32)
    sf = np.exp(-((R_gc - KNOT_SF_PEAK_PC) / KNOT_SF_WIDTH_PC) ** 2)
    seeds = (noise > KNOT_THRESHOLD).astype(np.float32) * prox * sf
    from scipy.ndimage import gaussian_filter
    knots = gaussian_filter(seeds, sigma=1.2).astype(np.float32)
    if knots.max() > 0:
        knots = (knots / knots.max()).astype(np.float32)
    # Knots also glow: add their light to the brightness channel so
    # they read as bright pink beads, not just recoloured disk.
    brightness = np.clip(brightness + KNOT_GLOW * knots, 0.0, 1.0)

    # Light in-plane blur: kills the voxel-grid moiré the bright bulge
    # otherwise shows at extreme face-on zoom (see git history).
    brightness = gaussian_filter(brightness, sigma=1.5).astype(np.float32)

    # Warmth: old-star light concentrates in the bulge/bar. Use the
    # bulge+bar fraction, smoothly fading out with radius.
    warm_src = np.maximum(bulge, bar)
    radial_warm = np.exp(-(R_gc / WARM_RADIUS_PC) ** 2).astype(np.float32)
    warmth = np.clip(warm_src + 0.4 * radial_warm, 0.0, 1.0).astype(np.float32)

    return brightness, warmth, knots


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--resolution-pc", type=float, default=100.0,
                   help="Voxel size in pc (default 100). 50 quadruples "
                        "the file size; 200 quarters it.")
    p.add_argument("--reach-kpc", type=float, default=20.0,
                   help="Half-extent in XY (kpc, default 20). The cube "
                        "is centred on the Sun, so this is the reach "
                        "from Sol toward each cardinal galactic-plane "
                        "direction.")
    p.add_argument("--z-half-kpc", type=float, default=2.0,
                   help="Half-extent in Z (kpc, default 2). The thin "
                        "dust disk has zd=100 pc so 2 kpc captures the "
                        "thick disk too, with negligible density "
                        "outside.")
    p.add_argument("--inner-meta", default=INNER_META_DEFAULT,
                   help="Path to dust_meta.json for the inner cube. "
                        "Used as the shared physical reference "
                        "(max_density_mag_per_pc) so a Tier 2 voxel "
                        "at the disk's local density matches the same "
                        "uint8 code as an equally-dense Tier 0 voxel. "
                        "Default %(default)s.")
    p.add_argument("--sun-density-mag-per-pc", type=float, default=None,
                   help="Override the per-pc absorption at the Sun's "
                        "position. Without this, the typical local "
                        "thin-disk dust density is taken as 5×10⁻⁴ "
                        "mag/pc, matching V-band extinction observations "
                        "(Av ≈ 0.5 mag/kpc near the Sun).")
    args = p.parse_args()

    res = float(args.resolution_pc)
    half_xy = float(args.reach_kpc) * 1000.0
    half_z = float(args.z_half_kpc) * 1000.0

    nx = int(round(2 * half_xy / res))
    ny = int(round(2 * half_xy / res))
    nz = int(round(2 * half_z / res))
    # Make sure the count is positive and the cube is centred. We
    # place voxel centres on a grid running from -half + res/2 to
    # +half - res/2, matching the inner/outer cubes' convention.
    xs = (np.arange(nx, dtype=np.float32) - (nx - 1) / 2.0) * res
    ys = (np.arange(ny, dtype=np.float32) - (ny - 1) / 2.0) * res
    zs = (np.arange(nz, dtype=np.float32) - (nz - 1) / 2.0) * res

    print(f"Galactic dust cube: {nx} × {ny} × {nz} @ {res:.0f} pc/voxel")
    print(f"  XY extent: ±{half_xy/1000:.1f} kpc")
    print(f"  Z extent:  ±{half_z/1000:.1f} kpc")
    print(f"  File size: ~{nx*ny*nz*3 / 1e6:.1f} MB (RGB uint8)")

    # Build the face-on appearance channels in the galactic plane.
    print("Building face-on appearance (bulge + bar + arms + knots)...")
    brightness2d, warmth2d, knots2d = galaxy_appearance(xs, ys)
    print(f"  brightness max={brightness2d.max():.3f} "
          f"at Sun={brightness2d[ny//2, nx//2]:.4f}; "
          f"warmth max={warmth2d.max():.3f}; "
          f"knots>0 frac={(knots2d > 0.01).mean():.4f}")

    # Vertical structure: a thin sech²(z/2zd) disk so the galaxy reads
    # as a flat disk edge-on (smooth zero-slope top — no midplane seam,
    # see parametric_disk). Colour channels (warmth, knots) are
    # constant in z; only brightness carries the vertical profile.
    z_sech = 1.0 / np.cosh(zs / (2.0 * Z_D_PC))
    z_profile = (z_sech * z_sech).astype(np.float32)[:, None, None]

    # R = brightness (drives both emission magnitude and extinction).
    # Triangular-PDF dither (±1 LSB) before the 8-bit quantisation: the
    # bright bulge's smooth steep gradient otherwise quantises into
    # visible contour rings (256 levels, amplified by bloom). Dithering
    # converts the banding into imperceptible noise. TPDF (sum of two
    # uniforms) decorrelates the error from the signal.
    dith_rng = np.random.default_rng(KNOT_SEED + 1)
    brightness3d = brightness2d[None, :, :] * z_profile
    tpdf = (dith_rng.random(brightness3d.shape, dtype=np.float32)
            - dith_rng.random(brightness3d.shape, dtype=np.float32))
    density_u8 = (brightness3d * 255.0 + tpdf).clip(0, 255).astype(np.uint8)
    # G = warmth, B = HII knots — colour channels, broadcast across z.
    warmth3d = np.broadcast_to(warmth2d[None, :, :], (nz, ny, nx))
    knots3d = np.broadcast_to(knots2d[None, :, :], (nz, ny, nx))
    warm_u8 = (warmth3d * 255.0).clip(0, 255).astype(np.uint8)
    knot_u8 = (knots3d * 255.0).clip(0, 255).astype(np.uint8)

    # Keep sharing the inner cube's physical reference in the meta for
    # cross-tier bookkeeping, even though R is now a normalised
    # brightness rather than a physical density.
    max_density = None
    if os.path.exists(args.inner_meta):
        try:
            with open(args.inner_meta) as f:
                inner_meta = json.load(f)
            max_density = inner_meta.get("max_density_mag_per_pc")
        except (OSError, json.JSONDecodeError) as e:
            print(f"  Warning: failed to read inner meta ({e})")
    if max_density is None:
        max_density = 0.0030072929803282022
    max_density = float(max_density)
    sun_density = (args.sun_density_mag_per_pc
                   if args.sun_density_mag_per_pc is not None else 5.0e-4)

    rgb = np.stack([density_u8, warm_u8, knot_u8], axis=-1)
    assert rgb.shape == (nz, ny, nx, 3)

    os.makedirs(OUT_DIR, exist_ok=True)
    rgb.tofile(OUT_BIN)
    print(f"Wrote {OUT_BIN}  ({rgb.nbytes / 1e6:.2f} MB)")

    extent_pc = [float(nx * res), float(ny * res), float(nz * res)]
    meta = {
        "shape": [int(nz), int(ny), int(nx)],
        "extent_pc": extent_pc,
        "resolution_pc": res,
        "channels": 3,
        "max_density_mag_per_pc": max_density,
        "max_density_source": "inner_meta" if os.path.exists(args.inner_meta) else "self",
        "sun_density_mag_per_pc": sun_density,
        "r_d_pc": R_D_PC,
        "z_d_pc": Z_D_PC,
        "r_sun_pc": R_SUN_PC,
        "arm_pitch_deg": ARM_PITCH_DEG,
        "arm_phases_deg": ARM_PHASES_DEG,
        "arm_gain": ARM_GAIN,
        "format": (
            "RGB uint8: R=brightness (bulge+bar+arm-boosted disk, "
            "sech² vertical profile), G=warmth (1=yellow old-star "
            "bulge/bar, 0=blue disk/arms), B=HII-knot intensity "
            "(pink star-forming clumps along arms). Shader maps these "
            "to a warm-bulge / blue-arm / pink-knot colour ramp."
        ),
        "source": (
            "Parametric Milky Way appearance model targeting the "
            "NASA/JPL/R. Hurt 'Roadmap to the Milky Way' artist "
            "concept: bright bar+bulge, log-spiral arms with HII "
            "knots, sech² thin disk. Synthetic, NOT a reconstruction "
            "from observations."
        ),
        "license": "Synthetic — no source-data license",
        "coordinates": (
            "Galactic Cartesian; Sun at origin; "
            "X→Galactic Centre, Y→rotation, Z→Northern Galactic Pole"
        ),
    }
    with open(OUT_META, "w") as f:
        json.dump(meta, f, indent=2)
    print(f"Wrote {OUT_META}")


if __name__ == "__main__":
    main()
