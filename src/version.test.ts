import { describe, expect, test } from "bun:test";
import { builtLabel } from "./version";

describe("builtLabel", () => {
  // Local-time constructors, so the test holds in any timezone.
  const built = new Date(2026, 11, 3, 8, 5).toISOString();

  test("shows HH:mm for a binary built today", () => {
    expect(builtLabel(new Date(2026, 11, 3, 23, 59), built)).toBe("(built 08:05)");
  });

  test("shows month and day for an older build", () => {
    expect(builtLabel(new Date(2026, 11, 4, 0, 1), built)).toBe("(built Dec 3)");
    expect(builtLabel(new Date(2027, 11, 3, 9, 0), built)).toBe("(built Dec 3)");
  });

  test("says dev build when run from source or the stamp is unreadable", () => {
    expect(builtLabel(new Date(), "dev")).toBe("(dev build)");
    expect(builtLabel(new Date(), "not a date")).toBe("(dev build)");
  });
});
