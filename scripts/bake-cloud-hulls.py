#!/usr/bin/env python3
"""Extract per-cloud iso-surface hulls from the dust volume.

For each labeled nebula, Voronoi-assigns dense voxels to its centroid,
smooths the resulting binary mask, runs marching cubes to produce a
triangulated hull, transforms the vertices into scene-space, and
writes a compact binary mesh to dist/tiles/nebulae/hulls/<slug>.bin.

Used at runtime as a Fresnel-rim "outer shell" overlay when a nebula
is selected.

Run after bake-cloud-ellipsoids.py and before build-catalog.py.

Binary format (little-endian):
  u32 vertex_count
  u32 index_count
  f32[vertex_count * 3]  positions   (scene-space)
  f32[vertex_count * 3]  normals     (unit)
  u32[index_count * 3]   indices     (triangle list)

Dependencies: numpy, scipy, scikit-image.
"""

import json
import os
import re
import struct
import numpy as np
from scipy import ndimage
from skimage import measure

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
VOLUME_PATH = os.path.join(ROOT, "dist", "tiles", "dust_volume.bin")
META_PATH = os.path.join(ROOT, "dist", "tiles", "dust_meta.json")
NEBULAE_PATH = os.path.join(ROOT, "data", "nebulae.json")
OUT_DIR = os.path.join(ROOT, "dist", "tiles", "nebulae", "hulls")

DENSITY_FLOOR = 40
MAX_ASSIGN_PC = 200
# Standard deviation of the Gaussian smoothing applied to the binary
# mask before marching cubes, in voxels. Smooths sub-voxel staircase
# artifacts so the resulting hull is rounded rather than blocky.
SMOOTH_SIGMA_VOX = 1.2
ISO_LEVEL = 0.5

# SCALE must match constants.ts. Hard-coded rather than imported so the
# script stays standalone (no JS toolchain in the bake pipeline).
SCALE = 3

# Galactic → equatorial-scene rotation (same as build-catalog.py).
RA_NGP = np.radians(192.85948)
DEC_NGP = np.radians(27.12835)
L_NCP = np.radians(122.93192)
cos_ra, sin_ra = np.cos(RA_NGP), np.sin(RA_NGP)
cos_dec, sin_dec = np.cos(DEC_NGP), np.sin(DEC_NGP)
cos_l, sin_l = np.cos(L_NCP), np.sin(L_NCP)
R_EQ = np.array([
    [-sin_ra*sin_l - cos_ra*sin_dec*cos_l,  sin_ra*cos_l - cos_ra*sin_dec*sin_l,  cos_ra*cos_dec],
    [ cos_ra*sin_l - sin_ra*sin_dec*cos_l, -cos_ra*cos_l - sin_ra*sin_dec*sin_l,  sin_ra*cos_dec],
    [ cos_dec*cos_l,                         cos_dec*sin_l,                         sin_dec       ],
])
P_AX = np.array([[1, 0, 0], [0, 0, 1], [0, -1, 0]])
M_GAL_TO_SCENE = P_AX @ R_EQ


def slugify(name: str) -> str:
    s = name.lower()
    s = re.sub(r"[^a-z0-9]+", "-", s).strip("-")
    return s


def main():
    with open(META_PATH) as f:
        meta = json.load(f)
    nz, ny, nx = meta["shape"]
    res_pc = meta["resolution_pc"]
    half_xy = (nx - 1) // 2
    half_z = (nz - 1) // 2

    channels = meta.get("channels", 3)
    data = np.fromfile(VOLUME_PATH, dtype=np.uint8).reshape(nz, ny, nx, channels)
    density = data[:, :, :, 0]

    with open(NEBULAE_PATH) as f:
        nebulae = json.load(f)

    names = list(nebulae.keys())
    centroids = np.array([nebulae[n]["pos_pc"] for n in names], dtype=np.float32)

    # Identify all dense voxels once; Voronoi-assign to nearest cloud
    # centroid. Mirrors the segmentation in bake-cloud-ellipsoids.py so
    # the hull and the glow ellipsoid cover the same dust.
    mask3 = density >= DENSITY_FLOOR
    zz, yy, xx = np.where(mask3)
    vx = ((xx - half_xy) * res_pc).astype(np.float32)
    vy = ((yy - half_xy) * res_pc).astype(np.float32)
    vz_ = ((zz - half_z) * res_pc).astype(np.float32)

    nearest = np.zeros(len(vx), dtype=np.int32)
    nearest_d2 = np.full(len(vx), np.inf, dtype=np.float32)
    for ci, c in enumerate(centroids):
        d2 = (vx - c[0]) ** 2 + (vy - c[1]) ** 2 + (vz_ - c[2]) ** 2
        closer = d2 < nearest_d2
        nearest_d2 = np.where(closer, d2, nearest_d2)
        nearest = np.where(closer, ci, nearest)
    within = nearest_d2 <= MAX_ASSIGN_PC ** 2

    os.makedirs(OUT_DIR, exist_ok=True)

    manifest = {}
    total_verts = 0
    total_tris = 0
    for ci, name in enumerate(names):
        sel = (nearest == ci) & within
        if not np.any(sel):
            print(f"  {name:30s} — no voxels assigned; skipping")
            continue

        # Cloud-local bbox in voxel indices, padded so MC has room to
        # close surfaces at the boundary.
        cloud_xx = xx[sel]
        cloud_yy = yy[sel]
        cloud_zz = zz[sel]
        pad = 3
        x0 = max(0, int(cloud_xx.min()) - pad)
        x1 = min(nx, int(cloud_xx.max()) + pad + 1)
        y0 = max(0, int(cloud_yy.min()) - pad)
        y1 = min(ny, int(cloud_yy.max()) + pad + 1)
        z0 = max(0, int(cloud_zz.min()) - pad)
        z1 = min(nz, int(cloud_zz.max()) + pad + 1)

        sub_shape = (z1 - z0, y1 - y0, x1 - x0)
        cloud_mask = np.zeros(sub_shape, dtype=np.float32)
        # Local indices inside the sub-volume.
        cloud_mask[cloud_zz - z0, cloud_yy - y0, cloud_xx - x0] = 1.0

        smoothed = ndimage.gaussian_filter(cloud_mask, sigma=SMOOTH_SIGMA_VOX)
        if smoothed.max() < ISO_LEVEL:
            print(f"  {name:30s} — smoothed mask peak {smoothed.max():.2f} < iso; skipping")
            continue

        # spacing = (z, y, x) in pc; verts come out in that frame.
        verts, faces, normals, _ = measure.marching_cubes(
            smoothed, level=ISO_LEVEL,
            spacing=(res_pc, res_pc, res_pc),
        )
        if len(verts) == 0:
            print(f"  {name:30s} — empty mesh; skipping")
            continue

        # verts is (N, 3) in (z, y, x) order with values in pc relative
        # to the sub-volume origin. Reorder to (x, y, z) and shift to
        # galactic pc by adding the sub-volume's lower-corner offset.
        gx = verts[:, 2] + (x0 - half_xy) * res_pc
        gy = verts[:, 1] + (y0 - half_xy) * res_pc
        gz = verts[:, 0] + (z0 - half_z) * res_pc
        gal_pts = np.stack([gx, gy, gz], axis=1)
        scene_pts = (M_GAL_TO_SCENE @ gal_pts.T).T * SCALE

        # Normals likewise (z, y, x) in voxel space — reorder and
        # rotate into scene space. They're already unit-length per
        # skimage.measure.marching_cubes.
        nx_ = normals[:, 2]
        ny_ = normals[:, 1]
        nz2 = normals[:, 0]
        gal_n = np.stack([nx_, ny_, nz2], axis=1)
        scene_n = (M_GAL_TO_SCENE @ gal_n.T).T
        # Flip so normals point OUTWARD. skimage outputs gradient
        # direction (highest → lowest density), which here points
        # outward from the cloud center already. Re-normalize after
        # the rotation to absorb any FP drift.
        nlen = np.linalg.norm(scene_n, axis=1, keepdims=True)
        scene_n = scene_n / np.maximum(nlen, 1e-9)

        # Convert faces to flat uint32 index buffer.
        indices = faces.astype(np.uint32).flatten()

        slug = slugify(name)
        out_path = os.path.join(OUT_DIR, f"{slug}.bin")
        positions = scene_pts.astype(np.float32).flatten()
        normals_flat = scene_n.astype(np.float32).flatten()
        with open(out_path, "wb") as f:
            f.write(struct.pack("<II", len(scene_pts), len(indices)))
            f.write(positions.tobytes())
            f.write(normals_flat.tobytes())
            f.write(indices.tobytes())

        manifest[name] = f"tiles/nebulae/hulls/{slug}.bin"
        total_verts += len(scene_pts)
        total_tris += len(faces)
        print(
            f"  {name:30s} verts={len(scene_pts):6d}  tris={len(faces):6d}  "
            f"file={os.path.getsize(out_path)//1024} KB"
        )

    manifest_path = os.path.join(os.path.dirname(OUT_DIR), "hulls.json")
    with open(manifest_path, "w") as f:
        json.dump(manifest, f, indent=2)
    print(f"Wrote manifest: {manifest_path}  ({len(manifest)} clouds)")
    print(f"Totals: {total_verts} verts, {total_tris} triangles")


if __name__ == "__main__":
    main()
