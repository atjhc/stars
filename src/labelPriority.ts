// Three label-priority bands control how aggressively a tier-0 label
// fades with apparent magnitude. Splitting the tier lets "truly notable"
// stars (Sol, supergiants like Betelgeuse / Deneb) stay visible from
// across the neighborhood while intrinsically faint curiosities — most
// explicitly-tagged notables are M-dwarf exoplanet hosts — only get a
// label when they're actually bright in the current view.
//
// magLimit is the per-device render cutoff (7.5 desktop / 6.5 mobile);
// the iconic band tracks it so labels live or die with the star itself,
// while the standard / background bands cut in well before the render
// edge so distant vantage points (e.g. orbiting the Beehive at ~187 pc)
// don't drown in 2nd-magnitude bright-star labels.

// Supergiants (Deneb, Rigel, Betelgeuse, Antares, Canopus) fall below
// -2.5; brighter dwarfs/giants (Sirius, Vega, Procyon) sit in standard;
// intrinsically faint stars (M-dwarf hosts) land in background.
const ICONIC_ABSMAG_MAX = -2.5;
const STANDARD_ABSMAG_MAX = 2.5;

const STANDARD_FADE_START = 3.5;
const STANDARD_FADE_END = 5.0;

const BACKGROUND_FADE_START = 2.5;
const BACKGROUND_FADE_END = 4.0;

// Returns label opacity in [0, 1] from the star's intrinsic brightness
// and current apparent magnitude. The Sol exemption lives at the call
// site, not here — see `labels.ts`.
export function labelPriorityOpacity(
  absmag: number,
  appMag: number,
  magLimit: number,
): number {
  let fadeStart: number;
  let fadeEnd: number;
  if (absmag < ICONIC_ABSMAG_MAX) {
    fadeStart = magLimit - 0.5;
    fadeEnd = magLimit;
  } else if (absmag < STANDARD_ABSMAG_MAX) {
    fadeStart = STANDARD_FADE_START;
    fadeEnd = STANDARD_FADE_END;
  } else {
    fadeStart = BACKGROUND_FADE_START;
    fadeEnd = BACKGROUND_FADE_END;
  }
  if (appMag <= fadeStart) return 1;
  if (appMag >= fadeEnd) return 0;
  return 1 - (appMag - fadeStart) / (fadeEnd - fadeStart);
}
