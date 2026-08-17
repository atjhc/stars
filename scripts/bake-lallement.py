#!/usr/bin/env python3
"""Bake the Vergely+2022 / Lallement+2022 dust extinction cube into
Drake's runtime format.

Provides an outer ~3 kpc dust layer beyond Edenhofer's local 1.25 kpc
bubble (which is what `bake-dust.py` produces). The two volumes will
be sampled together at render time, with Edenhofer winning where it
has data.

Source:
  R. Lallement et al. 2022 (A&A 661, A147)
  J.L. Vergely et al. 2022 (A&A 664, A174)
  Data: Zenodo 10.5281/zenodo.10405177 — `explore_cube_density_values_*.fits`.
  Paper license: CC-BY 4.0 (A&A Open Access). Data accompanies the paper,
  publicly hosted on the EXPLORE platform / Zenodo. Cite both papers.

Cube parameters (per the paper, confirmed against FITS header at run):
  Volume: 6 × 6 × 0.8 kpc³ centred on the Sun.
  Coordinates: Cartesian galactic — X→Galactic Centre, Y→rotation,
  Z→Northern Galactic Pole. This matches the convention used by
  bake-dust.py (`x_pc, y_pc, z_pc`) so the runtime needs no new
  coordinate transform.
  Values: differential extinction (dA0 / dr) in mag · pc⁻¹.
  Voxel sizes available: 5, 25, 50 pc. We default to the 25 pc cube
  (~5 MB output) for a useful resolution-vs-size trade-off.

Usage:
  python3 scripts/bake-lallement.py \\
      data/cache/explore_cube_density_values_025pc_v2.fits

Writes (alongside the existing dust_volume.bin / dust_meta.json):
  dist/tiles/dust_outer.bin
  dist/tiles/dust_outer_meta.json

Dependencies: numpy, astropy.
"""

import argparse
import json
import os
import sys

import numpy as np
from astropy.io import fits
from scipy.ndimage import map_coordinates

from bake_common import bake_illumination, load_hot_stars


ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT_DIR = os.path.join(ROOT, "dist", "tiles")
OUT_BIN = os.path.join(OUT_DIR, "dust_outer.bin")
OUT_META = os.path.join(OUT_DIR, "dust_outer_meta.json")
INNER_BIN_DEFAULT = os.path.join(OUT_DIR, "dust_volume.bin")
INNER_META_DEFAULT = os.path.join(OUT_DIR, "dust_meta.json")

# Cross-calibration / masking. The shader's inner/outer crossfade band
# lives entirely inside the inner cube, spanning dEdge ∈ [0, 300] pc
# (where dEdge is the per-axis distance to the nearest inner face).
# Outside dEdge=0, only the outer cube contributes; past dEdge=300,
# only the inner cube. The mask transition runs from dEdge=300 (where
# the shader's crossfade saturates to innerWeight=1) to dEdge=380.
# Past 380 pc deep the outer cube is fully zeroed. The band width
# (80 pc) is narrow because past dEdge=300 the shader is inner-only
# regardless, so the mask's softness is purely about gz-compression
# friendliness — the actual visible transition is the shader's band.
# Capped below the inner cube's Z half-extent (399 pc) so the mask
# actually triggers in the Z-thin region near the galactic plane.
MASK_START_PC = 300.0
MASK_END_PC = 380.0

def _inner_max_density(meta_path):
    """Return the inner cube's recorded max_density_mag_per_pc, or None.

    Inner cubes baked before the Phase 2 unified-pipeline change don't
    have this field — callers should fall back to per-cube percentile
    normalization when None is returned."""
    try:
        with open(meta_path) as f:
            meta = json.load(f)
    except (OSError, json.JSONDecodeError):
        return None
    v = meta.get("max_density_mag_per_pc")
    return float(v) if v is not None else None


def load_inner_cube(bin_path, meta_path):
    """Load the Edenhofer inner cube's normalized R channel (density)."""
    with open(meta_path) as f:
        meta = json.load(f)
    nz, ny, nx = meta["shape"]
    raw = np.fromfile(bin_path, dtype=np.uint8).reshape(nz, ny, nx, 3)
    # R channel is the normalized density (post 99.5-pct ceiling).
    density_norm = raw[..., 0].astype(np.float32) / 255.0
    return density_norm, meta


def sample_inner_at_outer_grid(inner_density, inner_meta, outer_resolution_pc,
                                outer_shape):
    """Trilinearly sample the inner cube at each outer voxel center.
    Returns an array matching outer_shape with NaN outside the inner extent."""
    nz_o, ny_o, nx_o = outer_shape
    xs = (np.arange(nx_o, dtype=np.float32) - (nx_o - 1) / 2) * outer_resolution_pc
    ys = (np.arange(ny_o, dtype=np.float32) - (ny_o - 1) / 2) * outer_resolution_pc
    zs = (np.arange(nz_o, dtype=np.float32) - (nz_o - 1) / 2) * outer_resolution_pc

    inner_res = float(inner_meta["resolution_pc"])
    half_x, half_y, half_z = [e / 2.0 for e in inner_meta["extent_pc"]]
    nz_i, ny_i, nx_i = inner_density.shape

    # Galactic coords → inner-cube voxel-fractional index. Centred voxel:
    # voxel i spans [-half + i*res, -half + (i+1)*res], so the center
    # of voxel i is at -half + (i+0.5)*res. Invert: i = (pos + half)/res - 0.5.
    ix = (xs + half_x) / inner_res - 0.5
    iy = (ys + half_y) / inner_res - 0.5
    iz = (zs + half_z) / inner_res - 0.5

    Iz, Iy, Ix = np.meshgrid(iz, iy, ix, indexing="ij")

    # map_coordinates does trilinear (order=1) with cval=0 outside.
    sampled = map_coordinates(
        inner_density, [Iz.ravel(), Iy.ravel(), Ix.ravel()],
        order=1, cval=0.0, mode="constant",
    ).reshape(outer_shape).astype(np.float32)

    # Mark out-of-bounds (with a 1-voxel safety margin) as NaN.
    in_bounds = (
        (Iz > 1) & (Iz < nz_i - 2) &
        (Iy > 1) & (Iy < ny_i - 2) &
        (Ix > 1) & (Ix < nx_i - 2)
    )
    sampled = np.where(in_bounds, sampled, np.nan)
    return sampled


def cross_calibrate(outer_density_norm, inner_sampled, threshold=0.05):
    """Compute the scalar S such that outer / S ≈ inner at matched positions.

    Uses only voxels where both cubes report meaningful density (above a
    noise threshold) to avoid the ratio being dominated by tiny-divisor
    artifacts. Returns 1.0 (no calibration) if there's no overlap."""
    valid = (
        ~np.isnan(inner_sampled)
        & (inner_sampled > threshold)
        & (outer_density_norm > threshold)
    )
    n = int(valid.sum())
    if n < 100:
        print(f"  Calibration: only {n} matched voxels; skipping calibration.")
        return 1.0
    ratios = outer_density_norm[valid] / inner_sampled[valid]
    scale = float(np.median(ratios))
    p25, p75 = np.percentile(ratios, [25, 75])
    print(
        f"  Calibration: {n} matched voxels (>{threshold:.2f} both sides). "
        f"Median outer/inner = {scale:.3f}  (IQR {p25:.3f}..{p75:.3f})"
    )
    return scale


def build_soft_mask(outer_resolution_pc, outer_shape, inner_extent_pc,
                    start_pc=MASK_START_PC, end_pc=MASK_END_PC):
    """Soft mask that is 1 outside the inner cube and 0 deep inside it.

    Smoothstep transition between `start_pc` and `end_pc` deep. The
    transition lives entirely past the shader's [0, 600] crossfade band,
    so masking outer-cube voxels in this range has no visible effect on
    the shader's final mix — it just lets the bytes compress and asserts
    that the outer cube has nothing to say where the inner cube is the
    sole authority."""
    nz, ny, nx = outer_shape
    xs = (np.arange(nx, dtype=np.float32) - (nx - 1) / 2) * outer_resolution_pc
    ys = (np.arange(ny, dtype=np.float32) - (ny - 1) / 2) * outer_resolution_pc
    zs = (np.arange(nz, dtype=np.float32) - (nz - 1) / 2) * outer_resolution_pc

    half = [e / 2.0 for e in inner_extent_pc]
    dx = half[0] - np.abs(xs)
    dy = half[1] - np.abs(ys)
    dz = half[2] - np.abs(zs)
    d_edge = np.minimum(
        np.minimum(dx[None, None, :], dy[None, :, None]),
        dz[:, None, None],
    )
    t = np.clip((d_edge - start_pc) / (end_pc - start_pc), 0.0, 1.0)
    inside = t * t * (3.0 - 2.0 * t)
    return (1.0 - inside).astype(np.float32)


def axis_metadata(hdr, axis, voxel_pc):
    """Return (n, cdelt, world_at_voxel0, world_at_voxel_n-1) for one
    FITS axis. If WCS keywords are absent (as in the EXPLORE v2 cubes,
    which ship metadata-light), assume the cube is Sun-centred with a
    uniform voxel size given as `voxel_pc`."""
    n = int(hdr[f"NAXIS{axis}"])
    if f"CDELT{axis}" in hdr:
        crval = float(hdr.get(f"CRVAL{axis}", 0.0))
        crpix = float(hdr.get(f"CRPIX{axis}", (n + 1) / 2))
        cdelt = float(hdr[f"CDELT{axis}"])
    else:
        cdelt = float(voxel_pc)
        crpix = (n + 1) / 2  # FITS 1-indexed; the centre voxel
        crval = 0.0
    w0 = crval + (1 - crpix) * cdelt
    w1 = crval + (n - crpix) * cdelt
    return n, cdelt, w0, w1


def main():
    p = argparse.ArgumentParser(
        description="Bake Lallement/Vergely 3D dust cube for Drake.",
    )
    p.add_argument(
        "fits_path",
        help="Path to a Lallement/Vergely FITS density cube "
             "(e.g. explore_cube_density_values_025pc_v2.fits).",
    )
    p.add_argument(
        "--voxel-pc", type=float, default=None,
        help="Voxel size in pc, used only if the FITS file has no WCS "
             "(as in the EXPLORE v2 cubes). If omitted, parsed from "
             "the filename (e.g. '_050pc_' → 50 pc).",
    )
    p.add_argument(
        "--athyg", nargs="+", default=None,
        help="AT-HYG CSV path(s) for OB-star illumination. Without "
             "this the G/B channels are left zero — density-only "
             "output, the dust is visible only by extinction.",
    )
    p.add_argument(
        "--threshold-percentile", type=float, default=30.0,
        help="Subtract this percentile of non-zero density before "
             "normalization, zeroing the diffuse Lallement floor. "
             "Lallement's smoothing kernel leaves non-zero density "
             "everywhere, which piles up into uniform pink fog along "
             "long galactic rays; the threshold restores Edenhofer-"
             "style 'sparse clouds in true voids'. Default %(default)s.",
    )
    p.add_argument(
        "--gamma", type=float, default=1.5,
        help="Power applied to normalised density before uint8 "
             "quantisation. >1 pushes typical voxels toward darker "
             "codes (suppressing uint8 banding in smooth diffuse "
             "regions) while leaving bright cores near saturation. "
             "Default %(default)s.",
    )
    p.add_argument(
        "--norm-percentile", type=float, default=99.5,
        help="Non-zero density percentile used as the uint8 "
             "normalization ceiling (default %(default)s, matching "
             "bake-dust.py).",
    )
    p.add_argument(
        "--max-density", type=float, default=None,
        help="Absolute mag·pc⁻¹ ceiling override (default: auto from "
             "--norm-percentile).",
    )
    p.add_argument(
        "--crop-pc", type=float, default=None,
        help="Crop the cube to ±crop_pc on the galactic plane (X, Y) "
             "before writing. Useful for trimming the EXPLORE cubes' "
             "extrapolated edges where the reconstruction has no real "
             "constraints. Z extent is preserved.",
    )
    p.add_argument(
        "--inner-volume", default=INNER_BIN_DEFAULT,
        help="Path to the inner Edenhofer cube binary, used for cross-"
             "calibration and inner-extent masking. Default: %(default)s.",
    )
    p.add_argument(
        "--inner-meta", default=INNER_META_DEFAULT,
        help="Path to the inner cube meta JSON. Default: %(default)s.",
    )
    p.add_argument(
        "--no-calibrate", action="store_true",
        help="Skip cross-calibration against the inner cube. Without "
             "calibration the outer cube's uint8 codes mean a different "
             "physical density than the inner cube's — this creates a "
             "visible brightness step at the cube boundary even after "
             "masking.",
    )
    p.add_argument(
        "--no-mask-inner", action="store_true",
        help="Skip the soft mask that zeroes the outer cube inside the "
             "inner cube extent. The shader's [0, 600] pc crossfade band "
             "already weights outer→0 at innerWeight=1, so this is "
             "belt-and-suspenders; disabling it preserves the outer "
             "data verbatim (useful for debugging).",
    )
    p.add_argument(
        "--scale-height-pc", type=float, default=200.0,
        help="Exponential dust scale height in pc. The cube is "
             "multiplied by exp(-|z|/h) to attenuate Lallement's "
             "smoothing-kernel artifacts above and below the galactic "
             "plane. The local dust thin disk has h≈120 pc and the "
             "thick disk h≈300-400 pc; 200 pc is a middle-ground that "
             "halves diffuse density at |z|=140 pc and reaches 14%% by "
             "|z|=400 pc. Default %(default)s.",
    )
    p.add_argument(
        "--no-scale-height", action="store_true",
        help="Skip exponential scale-height attenuation. Preserves the "
             "raw Lallement vertical density distribution (useful for "
             "comparing against the un-attenuated baseline).",
    )
    args = p.parse_args()

    if not os.path.exists(args.fits_path):
        print(f"FITS file not found: {args.fits_path}", file=sys.stderr)
        sys.exit(1)

    print(f"Reading {args.fits_path}")
    with fits.open(args.fits_path) as hdul:
        # The EXPLORE cube ships density in the primary HDU. Fall back
        # to the first image extension if the primary is header-only.
        hdu = hdul[0] if hdul[0].data is not None else hdul[1]
        hdr = hdu.header
        data = hdu.data

    voxel_pc = args.voxel_pc
    if voxel_pc is None:
        # Recover voxel size from filename: '_050pc_' / '_025pc_' / etc.
        import re
        m = re.search(r"_(\d{3})pc_", os.path.basename(args.fits_path))
        if m:
            voxel_pc = float(m.group(1))
            print(f"  Inferred voxel size {voxel_pc} pc from filename")
        else:
            print(
                "ERROR: voxel size not given via --voxel-pc and not "
                "inferrable from filename. Pass --voxel-pc explicitly.",
                file=sys.stderr,
            )
            sys.exit(2)

    nx, dx, x0, x1 = axis_metadata(hdr, 1, voxel_pc)
    ny, dy, y0, y1 = axis_metadata(hdr, 2, voxel_pc)
    nz, dz, z0, z1 = axis_metadata(hdr, 3, voxel_pc)

    print(
        f"  Cube ({nz}, {ny}, {nx})  voxels ({dz:.1f}, {dy:.1f}, {dx:.1f}) pc"
    )
    print(f"  X (towards GC):   [{x0:8.1f}, {x1:8.1f}] pc")
    print(f"  Y (rotation):     [{y0:8.1f}, {y1:8.1f}] pc")
    print(f"  Z (NGP):          [{z0:8.1f}, {z1:8.1f}] pc")

    # Drake's shader assumes the volume is centred on the Sun and
    # voxels are cubic. Verify and warn but don't abort — the data may
    # still be usable with a small offset.
    if max(abs(x0 + x1), abs(y0 + y1), abs(z0 + z1)) > max(abs(dx), abs(dy), abs(dz)):
        print(
            "  WARNING: cube is not centred on the Sun. The runtime "
            "assumes (0,0,0) = Sol; if the Lallement product places the "
            "Sun off-centre, a translation will need to be added to "
            "the scene-to-volume transform.",
            file=sys.stderr,
        )
    if not (abs(dx - dy) < 1e-3 and abs(dx - dz) < 1e-3):
        print(
            f"  WARNING: anisotropic voxels — Drake's shader treats them "
            f"as cubes; expect visual stretching along the longer axes."
        )

    resolution_pc = float(abs(dx))

    # Optional crop on the galactic plane. The EXPLORE v2 cubes ship a
    # ±12.5 kpc reconstruction, but values past ~3 kpc are smoothed
    # extrapolation with no real data constraint. A ±4 kpc crop keeps
    # the meaningful reconstruction without dragging unconstrained
    # regions into the runtime.
    arr = np.asarray(data, dtype=np.float32)
    if args.crop_pc is not None:
        keep_xy = int(round(args.crop_pc / resolution_pc))
        cx, cy = nx // 2, ny // 2
        x_lo, x_hi = max(0, cx - keep_xy), min(nx, cx + keep_xy)
        y_lo, y_hi = max(0, cy - keep_xy), min(ny, cy + keep_xy)
        arr = arr[:, y_lo:y_hi, x_lo:x_hi]
        nz, ny, nx = arr.shape
        print(f"  Cropped to {nx} × {ny} × {nz}  (±{args.crop_pc:.0f} pc on XY)")

    extent_pc = [
        float(round(nx * resolution_pc)),
        float(round(ny * resolution_pc)),
        float(round(nz * resolution_pc)),
    ]

    # Clean NaNs and clip negatives. Posterior reconstruction can dip
    # slightly negative in true voids.
    arr = np.nan_to_num(arr, nan=0.0, posinf=0.0, neginf=0.0)
    np.clip(arr, 0.0, None, out=arr)

    # Threshold to kill the diffuse Lallement floor. Unlike Edenhofer
    # — which assigns true zeros to voids — the EXPLORE reconstruction
    # has non-zero density everywhere in its bounded region (its
    # smoothing kernel is wider than the data spacing). That diffuse
    # floor piles up along long galactic rays into a uniform pink
    # haze. Subtracting the 30th-percentile floor turns most of the
    # cube into true zero, leaving only the actual cloud structure
    # — matching the inner cube's "sparse clouds in true voids"
    # character.
    nonzero = arr[arr > 0]
    if len(nonzero) == 0:
        print("ERROR: no non-zero voxels in input.", file=sys.stderr)
        sys.exit(2)
    if args.threshold_percentile > 0:
        thresh = float(np.percentile(nonzero, args.threshold_percentile))
        arr = np.maximum(arr - thresh, 0.0)
        print(
            f"  Threshold at p{args.threshold_percentile} = {thresh:.5g} mag/pc "
            f"(subtracted; {int((arr == 0).sum())} voxels now zero)",
        )

    # Pick a uint8 normalization ceiling. The Lallement values are
    # heavily long-tailed (typical diffuse dust ~1e-4 mag/pc, dense
    # cores ~1e-2). Linear normalization against the max would crush
    # all visible structure into the bottom few uint8 codes; the
    # 99.5th-percentile mirrors bake-dust.py's choice and opens up
    # ~10× more dynamic range.
    #
    # Phase 2 of the unified-volume plan: prefer the inner cube's
    # max_density_mag_per_pc as a shared physical reference. The same
    # physical density then maps to the same uint8 code in both cubes
    # by construction (modulo the threshold + gamma transforms, which
    # the calibration step still corrects for). Falls back to outer's
    # own p99.5 when the inner cube hasn't recorded the field yet.
    if args.max_density is not None:
        max_density = args.max_density
        print(f"  Using CLI --max-density = {max_density:.5g} mag/pc")
    elif (not args.no_calibrate and os.path.exists(args.inner_meta)
          and _inner_max_density(args.inner_meta) is not None):
        max_density = _inner_max_density(args.inner_meta)
        print(
            f"  Shared reference from inner cube meta: "
            f"max_density = {max_density:.5g} mag/pc"
        )
    else:
        nonzero = arr[arr > 0]
        max_density = float(np.percentile(nonzero, args.norm_percentile))
        print(
            f"  Normalize by p{args.norm_percentile} of post-threshold "
            f"non-zero density = {max_density:.5g} mag/pc",
        )

    # Track where max_density came from so the meta can record it.
    if args.max_density is not None:
        max_density_source = "cli"
    elif (not args.no_calibrate and os.path.exists(args.inner_meta)
          and _inner_max_density(args.inner_meta) is not None):
        max_density_source = "inner_meta"
    else:
        max_density_source = "outer_p99.5"

    np.clip(arr, 0.0, max_density, out=arr)
    density_norm = arr / max_density  # [0, 1]
    # Apply gamma to fight uint8 banding in the diffuse mid-range and
    # push the typical voxel toward darker codes. The brightest cores
    # still saturate near 1.0. Gamma > 1 concentrates contrast on the
    # high-density end.
    if args.gamma != 1.0:
        density_norm = np.power(density_norm, args.gamma)

    # Cross-calibrate against the inner cube so equal physical density
    # produces equal uint8 codes in both volumes. Without this, the
    # outer cube's p30-threshold + gamma-1.5 normalization yields
    # uint8 codes that are typically 2-8× brighter than the inner
    # cube's at the same physical position, and the cube boundary is
    # visible as a brightness step.
    calibration_scale = 1.0
    inner_density_for_mask = None
    if not args.no_calibrate and os.path.exists(args.inner_volume):
        print(f"  Loading inner cube from {args.inner_volume} for calibration…")
        inner_density, inner_meta = load_inner_cube(args.inner_volume, args.inner_meta)
        inner_sampled = sample_inner_at_outer_grid(
            inner_density, inner_meta, resolution_pc, density_norm.shape,
        )
        calibration_scale = cross_calibrate(density_norm, inner_sampled)
        if calibration_scale > 0:
            density_norm = density_norm / calibration_scale
            np.clip(density_norm, 0.0, 1.0, out=density_norm)
        inner_density_for_mask = inner_meta  # reuse meta for mask geometry
    elif not args.no_calibrate:
        print(
            f"  Inner cube not found at {args.inner_volume}; "
            f"skipping calibration (pass --no-calibrate to silence).",
        )

    # Scale-height attenuation. Lallement's smoothing kernel bleeds
    # non-zero density to high galactic latitudes where the real dust
    # column is near zero, creating a uniform pink fog that piles up
    # along long galactic rays. Attenuating restores the physical
    # thin-disk distribution and eliminates the rectangular high-Z
    # slab artifact at the outer cube boundary. Applied AFTER
    # cross-calibration so the scale is on the inner cube's [0,1]
    # reference.
    #
    # The profile is sech²(z / 2h), NOT exp(-|z|/h). A plain
    # exponential has a slope discontinuity (a V-shaped kink) at the
    # midplane; integrated edge-on over the cube's full ~4 kpc depth,
    # that kink becomes a sharp bright ridge — a visible horizontal
    # SEAM bisecting the galactic plane. sech²(z/2h) has the same
    # exp(-|z|/h) tail falloff (sech²(u) → 4e^(-2u) for large u) but a
    # smooth, zero-slope rounded top, so the midplane integrates
    # cleanly with no seam. It's also the self-gravitating isothermal
    # disk profile, so it's the physically correct vertical shape.
    scale_height_pc = None
    if not args.no_scale_height:
        h = float(args.scale_height_pc)
        nz_o, ny_o, nx_o = density_norm.shape
        zs = (np.arange(nz_o, dtype=np.float32) - (nz_o - 1) / 2) * resolution_pc
        sech = 1.0 / np.cosh(zs / (2.0 * h))
        z_profile = (sech * sech).astype(np.float32)
        z_factor = z_profile.reshape(nz_o, 1, 1)
        density_norm = density_norm * z_factor
        scale_height_pc = h
        # Sample the factor at a few illustrative heights for the log.
        sample_z = [0, 100, 200, 400, 1000]
        sample_f = [float((1.0 / np.cosh(z / (2.0 * h))) ** 2) for z in sample_z]
        sample = ", ".join(f"|z|={z}→{f:.3f}" for z, f in zip(sample_z, sample_f))
        print(f"  Scale-height attenuation (sech²): h={h:.0f} pc  ({sample})")

    # Soft-mask outer voxels deep inside the inner cube extent. The
    # transition lives past the shader's [0, 600] pc crossfade band,
    # so it has no visible effect — it just makes the bytes zero where
    # the inner cube is authoritative.
    mask = None
    if not args.no_mask_inner and inner_density_for_mask is not None:
        mask = build_soft_mask(
            resolution_pc, density_norm.shape, inner_density_for_mask["extent_pc"],
        )
        density_norm = density_norm * mask
        masked_voxels = int((mask < 1.0).sum())
        print(
            f"  Soft mask: {masked_voxels} voxels in transition / fully masked "
            f"(smoothstep {MASK_START_PC:.0f}..{MASK_END_PC:.0f} pc deep)",
        )

    density_u8 = (density_norm * 255.0).clip(0, 255).astype(np.uint8)

    # Emission channels. Without an --athyg catalog they're left zero
    # — the dust is then visible only by extinction against background
    # stars. With it we compute per-voxel OB-star UV flux exactly the
    # way bake-dust.py does for the inner cube, so the outer dust
    # picks up the same red/blue contrast (Hα near O stars, scattered
    # blue near B stars) instead of looking like uniform pink fog.
    if args.athyg:
        print(f"  Loading hot stars from {len(args.athyg)} AT-HYG file(s)…")
        hot_stars = load_hot_stars(args.athyg)
        # Voxel (0,0,0) sits at the corner of the (possibly cropped)
        # cube. Sun is at the centre, so corner-pc is -extent/2.
        x0_pc = -extent_pc[0] / 2 + resolution_pc / 2
        y0_pc = -extent_pc[1] / 2 + resolution_pc / 2
        z0_pc = -extent_pc[2] / 2 + resolution_pc / 2
        print(
            f"  Computing illumination over {nx}×{ny}×{nz} voxels "
            f"at {resolution_pc} pc…",
        )
        ion_flux, scat_flux = bake_illumination(
            density_norm, hot_stars, resolution_pc, (x0_pc, y0_pc, z0_pc),
        )
        # Mask emission to match density. The shader multiplies emission
        # by density so any masked-out region already renders dark, but
        # zeroing the bytes directly compresses better and asserts that
        # the outer cube contributes nothing where the inner is sole
        # authority.
        if mask is not None:
            ion_flux = ion_flux * mask
            scat_flux = scat_flux * mask
        # The scale-height factor isn't applied to emission separately —
        # bake_illumination ran on the already-attenuated density, so
        # ionizing-flux destinations away from the plane received less
        # density to weight against and inherited the attenuation
        # implicitly. No extra multiplication needed.
        hii_u8 = (ion_flux * 255).clip(0, 255).astype(np.uint8)
        scat_u8 = (scat_flux * 255).clip(0, 255).astype(np.uint8)
    else:
        print("  No --athyg given: emission channels left zero "
              "(dust will appear as extinction only).")
        hii_u8 = np.zeros_like(density_u8)
        scat_u8 = np.zeros_like(density_u8)

    # (nz, ny, nx, 3) packed Z-Y-X row-major — same layout as
    # dist/tiles/dust_volume.bin so the runtime loads both with the
    # same Data3DTexture configuration.
    rgb = np.stack([density_u8, hii_u8, scat_u8], axis=-1)
    assert rgb.shape == (nz, ny, nx, 3)

    os.makedirs(OUT_DIR, exist_ok=True)
    rgb.tofile(OUT_BIN)
    print(f"Wrote {OUT_BIN}  ({rgb.nbytes / 1e6:.2f} MB)")

    meta = {
        "shape": [int(nz), int(ny), int(nx)],
        "extent_pc": extent_pc,
        "norm_percentile": float(args.norm_percentile),
        "resolution_pc": resolution_pc,
        "channels": 3,
        "max_density_mag_per_pc": float(max_density),
        "max_density_source": max_density_source,
        "calibration_scale": calibration_scale,
        "inner_mask_pc": (
            [float(MASK_START_PC), float(MASK_END_PC)]
            if mask is not None else None
        ),
        "scale_height_pc": scale_height_pc,
        "source": (
            "Lallement+2022 (A&A 661 A147); "
            "Vergely+2022 (A&A 664 A174); "
            "data: EXPLORE platform / Zenodo 10.5281/zenodo.10405177"
        ),
        "license": "CC-BY 4.0 (paper); data accompanies paper",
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
