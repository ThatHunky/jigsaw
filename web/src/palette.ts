// Loaded on demand (dynamic import from theme.ts): turns a picture's pixels into a Material 3
// colour scheme, dark or light. Kept out of the main bundle; the first paint uses the fallback scheme in
// style.css.
//
// Scheme: a deliberate hybrid on the 2025 (M3 Expressive) colour spec. Neutral, neutral-variant
// and secondary palettes come from Tonal Spot, so sheets and toolbars stay calm under a picture
// that is already full of colour; primary and tertiary come from Vibrant, so the one hero action
// and the heat accents (combo, streak) are vivid. Their chroma follows the picture's own
// colourfulness and stops a notch below Vibrant's (60 and 48 instead of 74 and 56), so a
// nearly grey picture gets a restrained accent and an olive one is not neon lime.
// Tones and contrast come from the spec itself.

import {
  DynamicScheme, Hct, MaterialDynamicColors, QuantizerCelebi, SchemeTonalSpot, SchemeVibrant, Score, TonalPalette, Variant,
  argbFromRgb, hexFromArgb,
} from '@material/material-color-utilities';

/** CSS role name → MaterialDynamicColors method. */
const ROLES = {
  primary: 'primary', 'on-primary': 'onPrimary', 'primary-container': 'primaryContainer', 'on-primary-container': 'onPrimaryContainer',
  secondary: 'secondary', 'on-secondary': 'onSecondary', 'secondary-container': 'secondaryContainer', 'on-secondary-container': 'onSecondaryContainer',
  tertiary: 'tertiary', 'on-tertiary': 'onTertiary', 'tertiary-container': 'tertiaryContainer', 'on-tertiary-container': 'onTertiaryContainer',
  error: 'error', 'on-error': 'onError', 'error-container': 'errorContainer', 'on-error-container': 'onErrorContainer',
  surface: 'surface', 'surface-dim': 'surfaceDim', 'surface-bright': 'surfaceBright',
  'surface-container-lowest': 'surfaceContainerLowest', 'surface-container-low': 'surfaceContainerLow', 'surface-container': 'surfaceContainer',
  'surface-container-high': 'surfaceContainerHigh', 'surface-container-highest': 'surfaceContainerHighest',
  'on-surface': 'onSurface', 'on-surface-variant': 'onSurfaceVariant', outline: 'outline', 'outline-variant': 'outlineVariant',
  'inverse-surface': 'inverseSurface', 'inverse-on-surface': 'inverseOnSurface', 'inverse-primary': 'inversePrimary',
} as const;
/** Map ramp for the stats sheet, fewest to most: primary palette in even tone steps, from
 *  close to the surface to far from it (dark to light on the dark theme, the reverse on light). */
const RAMP_TONES = [34, 48, 62, 76, 90];

export type Roles = Record<string, string>;

export function schemeFor(source: number, isDark = true): Roles {
  const hct = Hct.fromInt(source);
  const calm = new SchemeTonalSpot(hct, isDark, 0, '2025');
  const vivid = new SchemeVibrant(hct, isDark, 0, '2025');
  const p = vivid.primaryPalette, t = vivid.tertiaryPalette;
  const s = new DynamicScheme({
    sourceColorHct: hct, variant: Variant.TONAL_SPOT, isDark, contrastLevel: 0, specVersion: '2025',
    primaryPalette: TonalPalette.fromHueAndChroma(p.hue, Math.min(p.chroma, 60, 26 + 1.4 * hct.chroma)),
    secondaryPalette: calm.secondaryPalette,
    tertiaryPalette: TonalPalette.fromHueAndChroma(t.hue, Math.min(t.chroma, 48, 26 + 1.1 * hct.chroma)),
    neutralPalette: calm.neutralPalette, neutralVariantPalette: calm.neutralVariantPalette,
  });
  const mdc = new MaterialDynamicColors();
  const out: Roles = {};
  for (const [css, fn] of Object.entries(ROLES)) out[`--md-sys-color-${css}`] = hexFromArgb(mdc[fn]().getArgb(s));
  (isDark ? RAMP_TONES : [...RAMP_TONES].reverse()).forEach((t, i) => { out[`--st-ramp-${i}`] = hexFromArgb(s.primaryPalette.tone(t)); });
  return out;
}

/** The source colour of a small RGBA sample, as Material You picks one from a wallpaper. */
export function sourceOf(rgba: Uint8ClampedArray): number {
  const px: number[] = [];
  for (let i = 0; i < rgba.length; i += 4) if (rgba[i + 3] > 250) px.push(argbFromRgb(rgba[i], rgba[i + 1], rgba[i + 2]));
  return Score.score(QuantizerCelebi.quantize(px, 128), { fallbackColorARGB: FALLBACK_SOURCE })[0];
}

/** The game's dusk violet: the seed when a picture gives nothing usable. */
export const FALLBACK_SOURCE = 0xff2b2650;
