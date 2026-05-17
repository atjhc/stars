#!/usr/bin/env python3
"""Fetch confirmed exoplanets from the NASA Exoplanet Archive and join
them against the AT-HYG host-star catalog by Gaia DR3 source ID.

Filter to planets with both physical radius (pl_rade) and orbital
semi-major axis (pl_orbsmax) so the runtime always has enough to
draw a body and an orbit. Mass is kept when available for the detail
card but isn't required.

Output: dist/tiles/exoplanets.json — keyed by Gaia DR3 numeric ID
(matches the AT-HYG `gaia` column). The runtime looks up planets
by the focused host star's gaia_id.
"""

import csv
import gzip
import io
import json
import math
import sys
import urllib.parse
import urllib.request
from pathlib import Path

ARCHIVE_TAP = "https://exoplanetarchive.ipac.caltech.edu/TAP/sync"

REPO = Path(__file__).resolve().parent.parent
ATHYG_PARTS = [
    REPO / "vendor/athyg/data/athyg_v33-1.csv.gz",
    REPO / "vendor/athyg/data/athyg_v33-2.csv.gz",
]
AUGMENTATIONS = REPO / "data/augmentations.json"
OUTPUT = REPO / "dist/tiles/exoplanets.json"

# Columns pulled from the Exoplanet Archive's PSCompPars view (one row
# per planet, populated with the discovery team's preferred values).
ARCHIVE_COLUMNS = [
    "pl_name", "hostname", "gaia_dr3_id",
    "pl_rade", "pl_bmasse", "pl_dens",
    "pl_orbsmax", "pl_orbeccen", "pl_orbper", "pl_orbincl", "pl_orblper",
    "pl_eqt",
    "disc_year", "discoverymethod",
    "st_teff", "st_lum",
]


def fetch_archive_rows() -> list[dict]:
    cols = ",".join(ARCHIVE_COLUMNS)
    where = "pl_rade is not null and pl_orbsmax is not null and gaia_dr3_id is not null"
    query = f"select {cols} from pscomppars where {where}"
    url = f"{ARCHIVE_TAP}?{urllib.parse.urlencode({'query': query, 'format': 'csv'})}"
    print(f"Querying Exoplanet Archive...", file=sys.stderr)
    with urllib.request.urlopen(url, timeout=180) as resp:
        text = resp.read().decode("utf-8")
    rows = list(csv.DictReader(io.StringIO(text)))
    print(f"  {len(rows)} planets", file=sys.stderr)
    return rows


def names_for(row: dict) -> list[str]:
    """Same name-resolution priority as scripts/build-catalog.py's
    `get_names`. The runtime matches against star.name + star.aliases,
    so we have to emit the identical set of strings the build
    pipeline will surface in the catalog."""
    names: list[str] = []
    proper = (row.get("proper") or "").strip()
    if proper:
        names.append(proper)
    bayer = (row.get("bayer") or "").strip()
    flam = (row.get("flam") or "").strip()
    con = (row.get("con") or "").strip()
    if bayer and con:
        names.append(f"{bayer} {con}")
    if flam and con:
        names.append(f"{flam} {con}")
    gl = (row.get("gl") or "").strip()
    if gl:
        names.append(gl)
    hip = (row.get("hip") or "").strip()
    if hip:
        names.append(f"HIP {hip}")
    hd = (row.get("hd") or "").strip()
    if hd:
        names.append(f"HD {hd}")
    hr = (row.get("hr") or "").strip()
    if hr:
        names.append(f"HR {hr}")
    return names


def build_gaia_index() -> dict[str, list[str]]:
    """Map Gaia DR3 source ID → list of names the runtime might see
    (LabelRow.name + LabelRow.aliases). Used to surface a host's
    planets after the user selects the star, since the runtime catalog
    doesn't carry the Gaia ID itself."""
    gaia_to_names: dict[str, list[str]] = {}
    for path in ATHYG_PARTS:
        with gzip.open(path, "rt") as f:
            reader = csv.DictReader(f) if path == ATHYG_PARTS[0] else csv.DictReader(
                f, fieldnames=ATHYG_PARTS_FIELDNAMES
            )
            for row in reader:
                gaia = (row.get("gaia") or "").strip()
                if not gaia:
                    continue
                ns = names_for(row)
                if ns:
                    gaia_to_names[gaia] = ns

    # Augmentation-injected synthetic stars (TRAPPIST-1, etc.) can supply
    # a Gaia DR3 ID via their `synthetic.gaia` field so their Archive
    # planets join the same way Tycho-2-resolved hosts do.
    with open(AUGMENTATIONS) as f:
        augs = json.load(f)
    for key, aug in augs.items():
        synth = aug.get("synthetic") if isinstance(aug, dict) else None
        if not synth:
            continue
        gaia = (synth.get("gaia") or "").strip()
        if not gaia:
            continue
        ns = [aug.get("name") or key, *(aug.get("aliases") or [])]
        ns = [n for n in ns if n]
        if ns:
            gaia_to_names[gaia] = ns
    return gaia_to_names


# Part 2 has no header — column order matches part 1.
ATHYG_PARTS_FIELDNAMES = [
    "id", "tyc", "gaia", "hyg", "hip", "hd", "hr", "gl", "bayer", "flam",
    "con", "proper", "ra", "dec", "pos_src", "dist", "x0", "y0", "z0",
    "dist_src", "mag", "absmag", "ci", "mag_src", "rv", "rv_src",
    "pm_ra", "pm_dec", "pm_src", "vx", "vy", "vz", "spect", "spect_src",
]


EARTH_DENSITY_GCM3 = 5.513

# Deuterium-burning limit: 13 M_jup in Earth-masses. IAU 2003 definition
# of "planet" caps mass at this — above it the object can fuse deuterium
# and is a brown dwarf. The Archive's pscomppars view includes a long
# tail of substellar companions (HN Peg b, nu Oph b/c, HR 8799 e, …)
# above this threshold; filter them so we render only actual planets.
PLANET_MASS_MAX_ME = 13.0 * 317.8


def derive_density(mass_me: float | None, radius_re: float) -> float | None:
    """ρ = M / R³ × ρ⊕ — Archive density (pl_dens) is often missing
    even when mass is present, so reconstruct it from mass + radius."""
    if mass_me is None or radius_re <= 0:
        return None
    return mass_me / (radius_re ** 3) * EARTH_DENSITY_GCM3


def composition_class(radius_re: float, density: float | None) -> str:
    """Honest classification: confident only when radius or density
    forces a single interpretation. Returns "unknown" for the
    Fulton-gap / sub-Neptune ambiguity where radius alone can't
    distinguish dense rocky from water world from mini-gas-envelope.

    - radius < 1.6 R⊕                → rocky (below Fulton gap)
    - radius ≥ 8 R⊕                  → gasGiant (only H/He envelopes get this big)
    - density ≥ 4 g/cm³              → rocky (Earth-like bulk)
    - density < 1 g/cm³ AND radius ≥ 3.5 → gasGiant (puffy H/He envelope)
    - 1 ≤ density < 4, 3.5 ≤ radius < 8 → neptune (genuine ice giant range)
    - everything else                → unknown
    """
    if radius_re < 1.6:
        return "rocky"
    if radius_re >= 8.0:
        return "gasGiant"
    if density is not None:
        if density >= 4.0:
            return "rocky"
        if density < 1.0 and radius_re >= 3.5:
            return "gasGiant"
        if 1.0 <= density < 4.0 and 3.5 <= radius_re < 8.0:
            return "neptune"
    return "unknown"


def to_float(s: str) -> float | None:
    s = (s or "").strip()
    if not s:
        return None
    try:
        return float(s)
    except ValueError:
        return None


def to_int(s: str) -> int | None:
    f = to_float(s)
    return int(f) if f is not None else None


def strip_gaia_prefix(s: str) -> str:
    s = s.strip()
    return s.split()[-1] if s.lower().startswith("gaia dr3 ") else s


# Kopparapu et al. 2013/2014 conservative habitable-zone limits, fit
# coefficients for S_eff(Teff). Inner = moist greenhouse, outer =
# maximum greenhouse. Valid for 2600 K ≤ Teff ≤ 7200 K — Teff outside
# that band is clamped (the fit's polynomial blows up beyond it).
_KOPPARAPU_COEFS = {
    # (S_eff_sun, a, b, c, d)
    "moist_greenhouse":   (1.0140, 8.1774e-5, 1.7063e-9, -4.3241e-12, -6.6462e-16),
    "maximum_greenhouse": (0.3438, 5.8942e-5, 1.6558e-9, -3.0045e-12, -5.2983e-16),
}


def kopparapu_hz_au(teff_k: float, lum_lsun: float) -> tuple[float, float] | None:
    """Conservative HZ inner/outer in AU. None when inputs are non-finite
    or non-positive."""
    if teff_k is None or lum_lsun is None or lum_lsun <= 0:
        return None
    teff = max(2600.0, min(7200.0, teff_k))
    ts = teff - 5780.0
    def seff(s, a, b, c, d):
        return s + a*ts + b*ts**2 + c*ts**3 + d*ts**4
    s_inner = seff(*_KOPPARAPU_COEFS["moist_greenhouse"])
    s_outer = seff(*_KOPPARAPU_COEFS["maximum_greenhouse"])
    return (math.sqrt(lum_lsun / s_inner), math.sqrt(lum_lsun / s_outer))


def main() -> None:
    gaia_to_names = build_gaia_index()
    print(f"  AT-HYG: {len(gaia_to_names)} stars with Gaia DR3 IDs", file=sys.stderr)

    archive_rows = fetch_archive_rows()

    by_gaia: dict[str, dict] = {}
    matched = 0
    for r in archive_rows:
        gaia = strip_gaia_prefix(r["gaia_dr3_id"])
        names = gaia_to_names.get(gaia)
        if not names:
            continue
        matched += 1
        radius_re = to_float(r["pl_rade"])
        if radius_re is None:
            continue
        mass_me = to_float(r["pl_bmasse"])
        if mass_me is not None and mass_me > PLANET_MASS_MAX_ME:
            continue  # brown dwarf, not a planet
        # Archive's pl_dens preferred when present (matches the team's
        # reported uncertainties); fall back to mass+radius reconstruction.
        # Explicit `is None` check rather than `or`: a literal pl_dens=0
        # would falsy-collapse to the derived value.
        archive_density = to_float(r["pl_dens"])
        density = archive_density if archive_density is not None else derive_density(mass_me, radius_re)
        planet = {
            "name": r["pl_name"],
            "radius_re": radius_re,
            "mass_me": mass_me,
            "density_gcm3": round(density, 3) if density is not None else None,
            "a_au": to_float(r["pl_orbsmax"]),
            "e": to_float(r["pl_orbeccen"]),
            "period_days": to_float(r["pl_orbper"]),
            "incl_deg": to_float(r["pl_orbincl"]),
            "lper_deg": to_float(r["pl_orblper"]),
            "eqt_k": to_float(r["pl_eqt"]),
            "class": composition_class(radius_re, density),
            "disc_year": to_int(r["disc_year"]),
            "disc_method": (r["discoverymethod"] or "").strip() or None,
        }
        entry = by_gaia.setdefault(gaia, {"host": r["hostname"], "planets": []})
        # Stellar params come from the planet row in pscomppars; first
        # row wins (the Archive's preferred consensus is identical
        # across rows for a given host).
        if "teff_k" not in entry:
            entry["teff_k"] = to_float(r["st_teff"])
        if "lum_lsun" not in entry:
            log_l = to_float(r["st_lum"])
            entry["lum_lsun"] = (10.0 ** log_l) if log_l is not None else None
        entry["planets"].append(planet)

    for entry in by_gaia.values():
        entry["planets"].sort(key=lambda p: (p["a_au"] is None, p["a_au"]))
        hz = kopparapu_hz_au(entry.get("teff_k"), entry.get("lum_lsun"))
        if hz is not None:
            entry["hz_inner_au"] = round(hz[0], 4)
            entry["hz_outer_au"] = round(hz[1], 4)

    aliases: dict[str, str] = {}
    for gaia in by_gaia:
        for name in gaia_to_names[gaia]:
            aliases.setdefault(name, gaia)

    OUTPUT.parent.mkdir(parents=True, exist_ok=True)
    with open(OUTPUT, "w") as f:
        json.dump({"by_gaia": by_gaia, "aliases": aliases}, f, separators=(",", ":"))

    n_planets = sum(len(e["planets"]) for e in by_gaia.values())
    print(f"  matched {matched} planets to {len(by_gaia)} host stars "
          f"({len(aliases)} aliases); wrote {n_planets} planets to "
          f"{OUTPUT.relative_to(REPO)}", file=sys.stderr)


if __name__ == "__main__":
    main()
