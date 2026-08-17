#!/usr/bin/env python3
"""Fit a density-weighted PCA ellipsoid to each nebula.

Reads data/nebulae.json and dist/tiles/dust_volume.bin, segments the
dust volume by Voronoi assignment to the labeled cloud centroids
(each dense voxel goes to whichever cloud is closest), then fits a
density-weighted covariance ellipsoid per cloud. Result
{center_pc, axes_pc, rotation} is written back into data/nebulae.json
under the `ellipsoid` key. Used at runtime for camera framing,
selection glow, and (later) hull-mesh seeding.

Run after snap-nebula-labels.py and before build-catalog.py.
"""

import json
import os
import numpy as np

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
VOLUME_PATH = os.path.join(ROOT, "dist", "tiles", "dust_volume.bin")
META_PATH = os.path.join(ROOT, "dist", "tiles", "dust_meta.json")
NEBULAE_PATH = os.path.join(ROOT, "data", "nebulae.json")

# Floor in (0-255) below which voxels are treated as diffuse / noise.
# 40 keeps the cloud cores and excludes most of the low-level haze
# that, when uniformly distributed inside a search sphere, was washing
# every ellipsoid out to the sphere radius.
DENSITY_FLOOR = 40
# Cap on how far a voxel can be from its nearest cloud centroid before
# we drop it entirely — keeps unrelated distant structures (e.g.
# unlabelled clumps) from being claimed by the closest label.
MAX_ASSIGN_PC = 200
# Semi-axes are stored as 1-sigma values. Callers (camera framing,
# glow shader, hull seeding) apply their own multiplier — framing
# typically wants ~1.6σ to keep the bulk of the cloud in view without
# pulling the camera out past the MAX_ORBIT_RADIUS zoom cap; the glow
# shader uses ~2σ to encompass most of the diffuse halo.
SIGMA_MULTIPLIER = 1.0
MIN_AXIS_PC = 18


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

    # Collect coordinates of every voxel above the density floor.
    mask = density >= DENSITY_FLOOR
    zz, yy, xx = np.where(mask)
    vx = ((xx - half_xy) * res_pc).astype(np.float32)
    vy = ((yy - half_xy) * res_pc).astype(np.float32)
    vz = ((zz - half_z) * res_pc).astype(np.float32)
    vw = density[zz, yy, xx].astype(np.float32)
    print(f"  {len(vx)} voxels above density floor {DENSITY_FLOOR}")

    # Per-voxel: which cloud's centroid is nearest, and how far.
    nearest = np.zeros(len(vx), dtype=np.int32)
    nearest_d2 = np.full(len(vx), np.inf, dtype=np.float32)
    for ci, c in enumerate(centroids):
        d2 = (vx - c[0]) ** 2 + (vy - c[1]) ** 2 + (vz - c[2]) ** 2
        closer = d2 < nearest_d2
        nearest_d2 = np.where(closer, d2, nearest_d2)
        nearest = np.where(closer, ci, nearest)
    within = nearest_d2 <= MAX_ASSIGN_PC ** 2

    for ci, name in enumerate(names):
        ndef = nebulae[name]
        sel = (nearest == ci) & within
        if not np.any(sel):
            ndef["ellipsoid"] = None
            print(f"  {name:30s} — no voxels assigned; skipping")
            continue

        w = vw[sel]
        px = vx[sel]
        py = vy[sel]
        pz = vz[sel]
        total = float(w.sum())

        cx = float((w * px).sum() / total)
        cy = float((w * py).sum() / total)
        cz = float((w * pz).sum() / total)

        dx = px - cx
        dy = py - cy
        dz = pz - cz

        cov = np.empty((3, 3))
        cov[0, 0] = float((w * dx * dx).sum() / total)
        cov[1, 1] = float((w * dy * dy).sum() / total)
        cov[2, 2] = float((w * dz * dz).sum() / total)
        cov[0, 1] = cov[1, 0] = float((w * dx * dy).sum() / total)
        cov[0, 2] = cov[2, 0] = float((w * dx * dz).sum() / total)
        cov[1, 2] = cov[2, 1] = float((w * dy * dz).sum() / total)

        eigvals, eigvecs = np.linalg.eigh(cov)
        order = np.argsort(-eigvals)
        eigvals = eigvals[order]
        eigvecs = eigvecs[:, order]
        axes = np.maximum(
            SIGMA_MULTIPLIER * np.sqrt(np.maximum(eigvals, 0)), MIN_AXIS_PC,
        )

        # Force right-handed basis so downstream consumers can treat
        # the matrix as a proper rotation without checking handedness.
        if np.linalg.det(eigvecs) < 0:
            eigvecs[:, 2] = -eigvecs[:, 2]

        ndef["ellipsoid"] = {
            "center_pc": [round(cx, 2), round(cy, 2), round(cz, 2)],
            "axes_pc": [round(float(axes[0]), 2), round(float(axes[1]), 2), round(float(axes[2]), 2)],
            # Column-major: rotation[col][row]. Each column is a unit
            # principal axis in galactic coordinates.
            "rotation": [
                [round(float(eigvecs[r, c]), 6) for r in range(3)]
                for c in range(3)
            ],
        }
        print(
            f"  {name:30s} axes_pc=({axes[0]:5.1f},{axes[1]:5.1f},{axes[2]:5.1f})"
            f"  center=({cx:+6.0f},{cy:+6.0f},{cz:+6.0f})  n={int(sel.sum())}"
        )

    with open(NEBULAE_PATH, "w") as f:
        json.dump(nebulae, f, indent=2)
    print(f"Updated {NEBULAE_PATH}")


if __name__ == "__main__":
    main()
