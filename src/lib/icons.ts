/**
 * Account icons: small images (logos, avatars) shown before account names.
 * The type is told by the file's bytes, never by its name or the type the
 * browser claims.
 */

/** The most an icon may weigh: plenty for a logo or an avatar. */
export const MAX_ICON_BYTES = 256 * 1024;

export const ICON_TYPES = [
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/avif",
  "image/svg+xml",
] as const;
export type IconType = (typeof ICON_TYPES)[number];

const ascii = (bytes: Uint8Array, from: number, to: number) =>
  String.fromCharCode(...bytes.subarray(from, to));

/** An SVG document's start: optional XML declaration, comments and doctype, then `<svg`. */
const SVG_START =
  /^﻿?\s*(<\?xml[^>]*>\s*)?(<!--[\s\S]*?-->\s*)*(<!DOCTYPE[^>]*>\s*)?(<!--[\s\S]*?-->\s*)*<svg[\s>]/i;
/** What lets an SVG run code; such files are refused. */
const SVG_ACTIVE = /<script|<foreignObject|javascript:|\son[a-z]+\s*=/i;

/**
 * The image type of `bytes`, or `null` when they are not a supported image:
 * PNG, JPEG, GIF, WebP, AVIF, or SVG without scripts.
 */
export function iconType(bytes: Uint8Array): IconType | null {
  const head = (length: number) => ascii(bytes, 0, length);
  if (
    bytes.length >= 8 &&
    [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every(
      (b, i) => bytes[i] === b,
    )
  ) {
    return "image/png";
  }
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (head(6) === "GIF87a" || head(6) === "GIF89a") return "image/gif";
  if (head(4) === "RIFF" && ascii(bytes, 8, 12) === "WEBP") {
    return "image/webp";
  }
  if (["ftypavif", "ftypavis"].includes(ascii(bytes, 4, 12))) {
    return "image/avif";
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
  return SVG_START.test(text) && !SVG_ACTIVE.test(text)
    ? "image/svg+xml"
    : null;
}
