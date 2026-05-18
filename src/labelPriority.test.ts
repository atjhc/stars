import { describe, it, expect } from "bun:test";
import { labelPriorityOpacity } from "./labelPriority.ts";

const MAG_LIMIT = 7.5;

describe("labelPriorityOpacity", () => {
  it("supergiants (absmag < -2.5) fade only at the render edge", () => {
    // Betelgeuse-style — absmag ~-5.85. Visible until just before magLimit.
    expect(labelPriorityOpacity(-5.85, 5.0, MAG_LIMIT)).toBe(1);
    expect(labelPriorityOpacity(-5.85, 7.0, MAG_LIMIT)).toBe(1);
    expect(labelPriorityOpacity(-5.85, 7.25, MAG_LIMIT)).toBeCloseTo(0.5, 2);
    expect(labelPriorityOpacity(-5.85, 7.5, MAG_LIMIT)).toBe(0);
  });

  it("standard band stars (absmag -2.5..2.5) fade earlier than magLimit", () => {
    // Sirius-style — absmag ~1.42.
    expect(labelPriorityOpacity(1.42, 3.0, MAG_LIMIT)).toBe(1);
    expect(labelPriorityOpacity(1.42, 3.5, MAG_LIMIT)).toBe(1);
    expect(labelPriorityOpacity(1.42, 4.25, MAG_LIMIT)).toBeCloseTo(0.5, 2);
    expect(labelPriorityOpacity(1.42, 5.0, MAG_LIMIT)).toBe(0);
    expect(labelPriorityOpacity(1.42, 6.0, MAG_LIMIT)).toBe(0);
  });

  it("background band (absmag >= 2.5) only labels when actually bright", () => {
    // Faint exoplanet host. Even at apparent mag 4 the label is gone.
    expect(labelPriorityOpacity(5.0, 2.0, MAG_LIMIT)).toBe(1);
    expect(labelPriorityOpacity(5.0, 3.25, MAG_LIMIT)).toBeCloseTo(0.5, 2);
    expect(labelPriorityOpacity(5.0, 4.0, MAG_LIMIT)).toBe(0);
    expect(labelPriorityOpacity(5.0, 5.0, MAG_LIMIT)).toBe(0);
  });

  it("background band fades earlier than standard", () => {
    const bg = labelPriorityOpacity(5.0, 3.75, MAG_LIMIT);
    const std = labelPriorityOpacity(1.0, 3.75, MAG_LIMIT);
    expect(bg).toBeLessThan(std);
  });

  it("iconic band tracks magLimit on mobile (6.5)", () => {
    const mob = 6.5;
    expect(labelPriorityOpacity(-5.85, 6.0, mob)).toBe(1);
    expect(labelPriorityOpacity(-5.85, 6.5, mob)).toBe(0);
  });

  it("absmag exactly at the iconic boundary uses standard band", () => {
    // -2.5 is the boundary; uses `<` so -2.5 itself falls into standard.
    expect(labelPriorityOpacity(-2.5, 4.25, MAG_LIMIT)).toBeCloseTo(0.5, 2);
  });
});
