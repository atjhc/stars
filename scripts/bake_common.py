"""Shared helpers for dust-cube bake scripts.

bake-dust.py (Edenhofer 2024 inner cube) and bake-lallement.py
(Lallement+2022 outer cube) both load AT-HYG OB stars, transform
their positions into the galactic frame, and compute per-voxel UV
flux from those stars. The two scripts diverge on data source,
resolution, and normalization, but the illumination model is
identical — defined here so the inner and outer cubes light up
the same set of OB stars with the same physics.

A future Tier 2 bake (Planck 353 GHz galactic-scale model, etc.)
will reuse these helpers too.
"""

import csv
import gzip

import numpy as np


def equatorial_to_galactic_matrix():
    """IAU 1958 equatorial → galactic Cartesian rotation.

    The matrix `M` written below is `gal → eq`; transposing it yields
    `eq → gal`, which is what the function name and the call sites
    expect. Verified by checking that the returned matrix multiplied
    by a unit vector pointing to the Galactic Centre in equatorial
    coordinates yields `(1, 0, 0)` — galactic X points to the GC.
    """
    ra_ngp = np.radians(192.85948)
    dec_ngp = np.radians(27.12835)
    l_ncp = np.radians(122.93192)
    cra, sra = np.cos(ra_ngp), np.sin(ra_ngp)
    cdec, sdec = np.cos(dec_ngp), np.sin(dec_ngp)
    cl, sl = np.cos(l_ncp), np.sin(l_ncp)
    M = np.array([
        [-sra * sl - cra * sdec * cl,  sra * cl - cra * sdec * sl,  cra * cdec],
        [ cra * sl - sra * sdec * cl, -cra * cl - sra * sdec * sl,  sra * cdec],
        [ cdec * cl,                    cdec * sl,                    sdec       ],
    ])
    return M.T


def load_hot_stars(csv_paths, max_dist_pc=None):
    """Yield (gx_pc, gy_pc, gz_pc, is_ionizing, uv_weight) for O/B stars
    in the AT-HYG CSV(s).

    `max_dist_pc`: optional distance cutoff. The inner cube uses
    ~1200 pc (its volume only extends to ±1 kpc plus a small margin);
    the outer cube uses None (accept all OB stars in the catalogue).

    Luminosity is derived from `absmag` via the standard
    `L = 10**((4.74 - absmag)/2.5)` and weighted by `L**0.7` to soften
    the dominance of single very-luminous stars. Ionizing flag: O
    stars, plus B0-B2 (which produce significant ionizing UV).
    """
    eq_to_gal = equatorial_to_galactic_matrix()

    # The first CSV has a header; subsequent CSVs (the multi-part
    # AT-HYG release) reuse it. csv.DictReader is brittle about
    # header reuse — stream both files with one shared fieldnames.
    headers = None
    stars = []
    for p in csv_paths:
        opener = gzip.open if p.endswith(".gz") else open
        with opener(p, "rt") as f:
            if headers is None:
                reader = csv.DictReader(f)
                headers = reader.fieldnames
            else:
                reader = csv.DictReader(f, fieldnames=headers)
            for row in reader:
                spect = (row.get("spect") or "").strip().upper()
                if not spect:
                    continue
                first = spect[0]
                if first not in ("O", "B"):
                    continue
                try:
                    x = float((row.get("x0") or "0").strip() or "0")
                    y = float((row.get("y0") or "0").strip() or "0")
                    z = float((row.get("z0") or "0").strip() or "0")
                    dist_pc = float((row.get("dist") or "0").strip() or "0")
                except ValueError:
                    continue
                if x == 0 and y == 0 and z == 0:
                    continue
                if max_dist_pc is not None and (dist_pc <= 0 or dist_pc > max_dist_pc):
                    continue

                gal = eq_to_gal @ np.array([x, y, z])
                is_ionizing = first == "O" or (
                    first == "B" and len(spect) > 1 and spect[1] in "012"
                )
                try:
                    absmag = float((row.get("absmag") or "10").strip() or "10")
                except ValueError:
                    absmag = 10.0
                luminosity = 10 ** ((4.74 - absmag) / 2.5)
                uv_weight = luminosity ** 0.7
                stars.append((float(gal[0]), float(gal[1]), float(gal[2]),
                              is_ionizing, uv_weight))

    n_ion = sum(1 for s in stars if s[3])
    print(f"  Hot stars loaded: {len(stars)} ({n_ion} ionizing)")
    return stars


def bake_illumination(density, hot_stars, voxel_pc, origin_pc, illum_radius_pc=150):
    """Per-voxel UV flux from nearby OB stars. Returns (ion_flux,
    scat_flux) arrays matching density.shape.

    `origin_pc`: world-pc coordinates of voxel index (0, 0, 0). The
    inner cube places the Sun at the centre voxel; the outer cube
    places the Sun at index (nx//2, ny//2, nz//2) plus a half-voxel
    offset. Caller computes whichever convention applies and passes
    in.

    `illum_radius_pc`: maximum radius (in pc) over which each star
    illuminates voxels. The flux falls as 1/r²; this cutoff bounds
    the per-star work to a finite neighbourhood. 150 pc matches the
    historical value used by both bake scripts.
    """
    nz, ny, nx = density.shape
    ion_flux = np.zeros_like(density)
    scat_flux = np.zeros_like(density)
    radius_vox = int(np.ceil(illum_radius_pc / voxel_pc))
    r_sq_max = radius_vox * radius_vox

    x0_pc, y0_pc, z0_pc = origin_pc

    for gx, gy, gz, is_ionizing, uv_weight in hot_stars:
        vx = (gx - x0_pc) / voxel_pc
        vy = (gy - y0_pc) / voxel_pc
        vz = (gz - z0_pc) / voxel_pc

        ix0 = max(0, int(vx) - radius_vox)
        ix1 = min(nx, int(vx) + radius_vox + 1)
        iy0 = max(0, int(vy) - radius_vox)
        iy1 = min(ny, int(vy) + radius_vox + 1)
        iz0 = max(0, int(vz) - radius_vox)
        iz1 = min(nz, int(vz) + radius_vox + 1)
        if ix0 >= ix1 or iy0 >= iy1 or iz0 >= iz1:
            continue

        sub_density = density[iz0:iz1, iy0:iy1, ix0:ix1]
        dz = np.arange(iz0, iz1, dtype=np.float32)[:, None, None] - vz
        dy = np.arange(iy0, iy1, dtype=np.float32)[None, :, None] - vy
        dx = np.arange(ix0, ix1, dtype=np.float32)[None, None, :] - vx
        r_sq = np.maximum(dx * dx + dy * dy + dz * dz, 1.0)

        mask = (sub_density > 0) & (r_sq <= r_sq_max)
        flux = np.where(mask, uv_weight / r_sq, 0.0).astype(np.float32)
        scat_flux[iz0:iz1, iy0:iy1, ix0:ix1] += flux
        if is_ionizing:
            ion_flux[iz0:iz1, iy0:iy1, ix0:ix1] += flux

    # log-normalize so one very-bright star doesn't dominate the
    # whole texture's dynamic range.
    for arr, name in [(ion_flux, "ionizing"), (scat_flux, "scattering")]:
        m = arr > 0
        if m.any():
            arr[m] = np.log1p(arr[m])
            arr[m] /= arr[m].max()
        print(f"  {name} flux: {int(m.sum())} illuminated voxels")
    return ion_flux, scat_flux
