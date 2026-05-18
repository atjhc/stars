import { describe, it, expect } from "bun:test";
import { cameraDistanceOpacity, OBJECT_FADE_BANDS } from "./objectLabelFade.ts";

describe("cameraDistanceOpacity", () => {
  const b = { near: 600, far: 1500 };

  it("returns 1 at or below near", () => {
    expect(cameraDistanceOpacity(0, b)).toBe(1);
    expect(cameraDistanceOpacity(600, b)).toBe(1);
  });

  it("returns 0 at or beyond far", () => {
    expect(cameraDistanceOpacity(1500, b)).toBe(0);
    expect(cameraDistanceOpacity(2000, b)).toBe(0);
  });

  it("smoothsteps through the band", () => {
    // Smoothstep midpoint is exactly 0.5 → 1 - 0.5 = 0.5.
    expect(cameraDistanceOpacity(1050, b)).toBeCloseTo(0.5, 5);
    // Just above near eases in slowly (smoothstep, not linear).
    const earlyLinear = 1 - (700 - 600) / (1500 - 600);  // ≈ 0.889
    const earlySmooth = cameraDistanceOpacity(700, b);
    expect(earlySmooth).toBeGreaterThan(earlyLinear);
  });
});

describe("OBJECT_FADE_BANDS", () => {
  it.each(Object.entries(OBJECT_FADE_BANDS))("%s band: near < far", (_, b) => {
    expect(b.near).toBeLessThan(b.far);
  });
});
