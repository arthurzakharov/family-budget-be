import { describe, expect, test } from "bun:test";
import { iconType } from "@/lib/icons";

const bytes = (...values: (number | string)[]) =>
  new Uint8Array(
    values.flatMap((v) =>
      typeof v === "number" ? [v] : Array.from(v, (c) => c.charCodeAt(0)),
    ),
  );
const text = (value: string) => new TextEncoder().encode(value);

describe("iconType", () => {
  test("tells raster images by their first bytes", () => {
    expect(iconType(bytes(0x89, "PNG", 0x0d, 0x0a, 0x1a, 0x0a, 0))).toBe(
      "image/png",
    );
    expect(iconType(bytes(0xff, 0xd8, 0xff, 0xe0))).toBe("image/jpeg");
    expect(iconType(bytes("GIF89a", 1))).toBe("image/gif");
    expect(iconType(bytes("RIFF", 0, 0, 0, 0, "WEBPVP8 "))).toBe("image/webp");
    expect(iconType(bytes(0, 0, 0, 0x1c, "ftypavif"))).toBe("image/avif");
  });

  test("takes SVG without scripts; refuses anything else", () => {
    expect(
      iconType(
        text(
          '﻿<?xml version="1.0"?>\n<!-- logo -->\n<!DOCTYPE svg>\n<svg viewBox="0 0 1 1"><path d="M0 0"/></svg>',
        ),
      ),
    ).toBe("image/svg+xml");
    for (const refused of [
      "<svg><script>alert(1)</script></svg>",
      '<svg><a href="javascript:alert(1)"/></svg>',
      '<svg onload="alert(1)"></svg>',
      "<svg><foreignObject/></svg>",
      "<html><svg/></html>",
      "hello",
    ]) {
      expect(iconType(text(refused))).toBeNull();
    }
    expect(iconType(bytes(0xff, 0xfe, 0x00))).toBeNull();
    expect(iconType(new Uint8Array())).toBeNull();
  });
});
