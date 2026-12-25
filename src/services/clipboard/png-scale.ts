/**
 * @fileoverview PNG downscaling to a caller-set `maxDimension` with pre-decode
 * header/size caps, full PNG color-type normalization, premultiplied-alpha
 * box averaging, and verbatim pre-IDAT color chunk preservation.
 * @module services/clipboard/png-scale
 */

import { convertIndexedToRgb, type DecodedPng, decode, encode } from 'fast-png';
import { readPngDimensions } from './png-dimensions.js';
import { clipboardOutcome, contentTooLarge } from './types.js';

/** Maximum source PNG byte size accepted for scaling (64 MiB). */
export const MAX_SCALE_SOURCE_BYTES = 64 * 1024 * 1024;

/** Maximum source PNG pixel count accepted when scaling is required (64 MP). */
export const MAX_SCALE_SOURCE_PIXELS = 64_000_000;

/** Pre-IDAT color metadata chunks preserved verbatim from the source PNG. */
const COLOR_CHUNK_TYPES: ReadonlySet<string> = new Set(['cICP', 'iCCP', 'sRGB', 'cHRM', 'gAMA']);

/** PNG signature (8) + IHDR length (4) + type (4) + data (13) + CRC (4). */
const ENCODED_IHDR_END = 33;

/** Result of scaling (or passing through) a PNG image for `maxDimension`. */
export interface PngScaleResult {
  /** Resulting PNG bytes (original buffer when unchanged or zero-byte). */
  bytes: Buffer;
  /** Resulting image height in pixels. Absent on zero-byte PNGs. */
  height?: number;
  /** Original pixel dimensions, present only when the image was downscaled. */
  scaledFrom?: { height: number; width: number };
  /** Resulting image width in pixels. Absent on zero-byte PNGs. */
  width?: number;
}

/** Scale an integer sample of `depth` bits to an 8-bit `[0, 255]` value. */
function sampleTo8Bit(sample: number, depth: 1 | 2 | 4 | 8 | 16): number {
  switch (depth) {
    case 1:
      return sample * 255;
    case 2:
      return sample * 85;
    case 4:
      return sample * 17;
    case 8:
      return sample;
    case 16:
      return Math.round(sample / 257);
  }
}

/** Convert 8- or 16-bit packed samples into an 8-bit `Uint8Array` (zero-copy when already 8-bit). */
function toUint8Samples(data: DecodedPng['data'], depth: 8 | 16): Uint8Array {
  if (depth === 8 && data instanceof Uint8Array) return data;
  const out = new Uint8Array(data.length);
  for (let i = 0; i < out.length; i++) out[i] = sampleTo8Bit(data[i] ?? 0, depth);
  return out;
}

/**
 * Normalize a `fast-png` decoded image into tightly packed 8-bit samples
 * preserving color-space family (Gray/GrayA → 1/2ch, RGB/RGBA/Palette → 3/4ch)
 * and expanding any `tRNS` transparency into an explicit alpha channel.
 */
function normalizeTo8Bit(decoded: DecodedPng): {
  channels: 1 | 2 | 3 | 4;
  data: Uint8Array;
} {
  const { width, height, channels, depth, data, palette, transparency } = decoded;
  const pixelCount = width * height;

  if (palette !== undefined) {
    if (palette.length === 0) throw new Error('Empty PNG palette');
    const entryLen = palette[0]?.length;
    if (entryLen !== 3 && entryLen !== 4) {
      throw new Error(`Unsupported PNG palette entry size: ${String(entryLen)}`);
    }
    const expanded = convertIndexedToRgb(decoded);
    if (expanded.length !== pixelCount * entryLen) {
      throw new Error('Unexpected indexed PNG sample count');
    }
    return { channels: entryLen, data: expanded };
  }

  if (channels === 1 && depth < 8) {
    const bytesPerLine = Math.ceil((width * depth) / 8);
    if (data.length !== bytesPerLine * height) {
      throw new Error('Unexpected sub-8-bit grayscale PNG byte count');
    }
    const mask = (1 << depth) - 1;
    const hasTrns = transparency !== undefined && transparency.length >= 1;
    const trnsGray = hasTrns ? (transparency[0] ?? -1) : -1;
    const outChannels: 1 | 2 = hasTrns ? 2 : 1;
    const out = new Uint8Array(pixelCount * outChannels);
    let dst = 0;
    for (let y = 0; y < height; y++) {
      const rowOffset = y * bytesPerLine;
      for (let x = 0; x < width; x++) {
        const bitOffset = x * depth;
        const byte = data[rowOffset + (bitOffset >> 3)] ?? 0;
        const shift = 8 - depth - (bitOffset & 7);
        const sample = (byte >> shift) & mask;
        out[dst++] = sampleTo8Bit(sample, depth);
        if (hasTrns) out[dst++] = sample === trnsGray ? 0 : 255;
      }
    }
    return { channels: outChannels, data: out };
  }

  if (depth !== 8 && depth !== 16) {
    throw new Error(`Unsupported PNG bit depth: ${String(depth)}`);
  }

  if (channels === 1) {
    if (data.length !== pixelCount) throw new Error('Unexpected grayscale PNG sample count');
    const hasTrns = transparency !== undefined && transparency.length >= 1;
    if (!hasTrns && depth === 8 && data instanceof Uint8Array) {
      return { channels: 1, data };
    }
    const trnsGray = hasTrns ? (transparency[0] ?? -1) : -1;
    const outChannels: 1 | 2 = hasTrns ? 2 : 1;
    const out = new Uint8Array(pixelCount * outChannels);
    let dst = 0;
    for (let i = 0; i < pixelCount; i++) {
      const sample = data[i] ?? 0;
      out[dst++] = sampleTo8Bit(sample, depth);
      if (hasTrns) out[dst++] = sample === trnsGray ? 0 : 255;
    }
    return { channels: outChannels, data: out };
  }

  if (channels === 2) {
    if (data.length !== pixelCount * 2) {
      throw new Error('Unexpected grayscale-alpha PNG sample count');
    }
    return { channels: 2, data: toUint8Samples(data, depth) };
  }

  if (channels === 3) {
    if (data.length !== pixelCount * 3) throw new Error('Unexpected RGB PNG sample count');
    const hasTrns = transparency !== undefined && transparency.length >= 3;
    if (!hasTrns) return { channels: 3, data: toUint8Samples(data, depth) };
    const tr = transparency[0] ?? -1;
    const tg = transparency[1] ?? -1;
    const tb = transparency[2] ?? -1;
    const out = new Uint8Array(pixelCount * 4);
    for (let p = 0; p < pixelCount; p++) {
      const s = p * 3;
      const d = p * 4;
      const r = data[s] ?? 0;
      const g = data[s + 1] ?? 0;
      const b = data[s + 2] ?? 0;
      out[d] = sampleTo8Bit(r, depth);
      out[d + 1] = sampleTo8Bit(g, depth);
      out[d + 2] = sampleTo8Bit(b, depth);
      out[d + 3] = r === tr && g === tg && b === tb ? 0 : 255;
    }
    return { channels: 4, data: out };
  }

  if (channels === 4) {
    if (data.length !== pixelCount * 4) throw new Error('Unexpected RGBA PNG sample count');
    return { channels: 4, data: toUint8Samples(data, depth) };
  }

  throw new Error(`Unsupported PNG channel count: ${String(channels)}`);
}

/** Clamp a floating-point channel value to an 8-bit integer `[0, 255]`. */
function clampByte(value: number): number {
  return Math.min(255, Math.max(0, Math.round(value)));
}

/**
 * Area/box-averaging downscale from `(srcW, srcH)` to `(dstW, dstH)`.
 * For alpha-bearing images (`channels === 2 | 4`), weights color channels by
 * `area * alpha` (premultiplied alpha) so transparent borders do not bleed dark
 * fringes into adjacent opaque pixels.
 */
function downscaleBox(
  src: Uint8Array,
  srcW: number,
  srcH: number,
  dstW: number,
  dstH: number,
  channels: 1 | 2 | 3 | 4,
): Uint8Array {
  const dst = new Uint8Array(dstW * dstH * channels);
  const scaleX = srcW / dstW;
  const scaleY = srcH / dstH;
  const hasAlpha = channels === 2 || channels === 4;

  for (let dy = 0; dy < dstH; dy++) {
    const y0 = dy * scaleY;
    const y1 = (dy + 1) * scaleY;
    const syStart = Math.floor(y0);
    const syEnd = Math.min(srcH, Math.ceil(y1));

    for (let dx = 0; dx < dstW; dx++) {
      const x0 = dx * scaleX;
      const x1 = (dx + 1) * scaleX;
      const sxStart = Math.floor(x0);
      const sxEnd = Math.min(srcW, Math.ceil(x1));
      const dstIdx = (dy * dstW + dx) * channels;

      if (!hasAlpha) {
        let sumW = 0;
        let c0 = 0;
        let c1 = 0;
        let c2 = 0;
        for (let sy = syStart; sy < syEnd; sy++) {
          const wy = Math.min(sy + 1, y1) - Math.max(sy, y0);
          if (wy <= 0) continue;
          const rowBase = sy * srcW * channels;
          for (let sx = sxStart; sx < sxEnd; sx++) {
            const wx = Math.min(sx + 1, x1) - Math.max(sx, x0);
            if (wx <= 0) continue;
            const w = wx * wy;
            const sIdx = rowBase + sx * channels;
            sumW += w;
            c0 += (src[sIdx] ?? 0) * w;
            if (channels === 3) {
              c1 += (src[sIdx + 1] ?? 0) * w;
              c2 += (src[sIdx + 2] ?? 0) * w;
            }
          }
        }
        if (sumW > 0) {
          dst[dstIdx] = clampByte(c0 / sumW);
          if (channels === 3) {
            dst[dstIdx + 1] = clampByte(c1 / sumW);
            dst[dstIdx + 2] = clampByte(c2 / sumW);
          }
        }
      } else {
        let sumW = 0;
        let sumA = 0;
        let c0 = 0;
        let c1 = 0;
        let c2 = 0;
        for (let sy = syStart; sy < syEnd; sy++) {
          const wy = Math.min(sy + 1, y1) - Math.max(sy, y0);
          if (wy <= 0) continue;
          const rowBase = sy * srcW * channels;
          for (let sx = sxStart; sx < sxEnd; sx++) {
            const wx = Math.min(sx + 1, x1) - Math.max(sx, x0);
            if (wx <= 0) continue;
            const w = wx * wy;
            const sIdx = rowBase + sx * channels;
            const a = src[sIdx + channels - 1] ?? 0;
            const aw = w * a;
            sumW += w;
            sumA += aw;
            c0 += (src[sIdx] ?? 0) * aw;
            if (channels === 4) {
              c1 += (src[sIdx + 1] ?? 0) * aw;
              c2 += (src[sIdx + 2] ?? 0) * aw;
            }
          }
        }
        if (sumW > 0 && sumA > 0) {
          dst[dstIdx] = clampByte(c0 / sumA);
          if (channels === 4) {
            dst[dstIdx + 1] = clampByte(c1 / sumA);
            dst[dstIdx + 2] = clampByte(c2 / sumA);
          }
          dst[dstIdx + channels - 1] = clampByte(sumA / sumW);
        }
      }
    }
  }

  return dst;
}

/**
 * Extract verbatim pre-`IDAT` color chunks (`cICP`, `iCCP`, `sRGB`, `cHRM`,
 * `gAMA` — length, type, data, and CRC) from a PNG buffer in source order.
 */
function extractPreIdatColorChunks(bytes: Buffer): Buffer[] {
  const chunks: Buffer[] = [];
  let offset = 8; // skip PNG signature
  while (offset + 12 <= bytes.byteLength) {
    const length = bytes.readUInt32BE(offset);
    const chunkEnd = offset + 12 + length;
    if (chunkEnd > bytes.byteLength) break;
    const type = bytes.toString('ascii', offset + 4, offset + 8);
    if (type === 'IDAT') break;
    if (COLOR_CHUNK_TYPES.has(type)) {
      chunks.push(bytes.subarray(offset, chunkEnd));
    }
    offset = chunkEnd;
  }
  return chunks;
}

/**
 * Downscale a PNG so its longest edge is at most `maxDimension` pixels.
 *
 * Inspects `IHDR` before decoding:
 * - Zero-byte buffers return unchanged with no dimensions.
 * - Buffers larger than `MAX_SCALE_SOURCE_BYTES` throw `ContentTooLargeError`.
 * - Missing/invalid PNG headers or decode failures throw `format_unavailable`.
 * - Images already within `maxDimension` return original bytes untouched.
 * - Images requiring scaling whose pixel count exceeds `MAX_SCALE_SOURCE_PIXELS`
 *   throw `ContentTooLargeError` with pixel counts.
 */
export function scalePngToMaxDimension(
  bytes: Buffer,
  maxDimension: number,
  platform: string,
): PngScaleResult {
  if (bytes.byteLength === 0) return { bytes };

  if (bytes.byteLength > MAX_SCALE_SOURCE_BYTES) {
    throw contentTooLarge({
      bytes: bytes.byteLength,
      limit: MAX_SCALE_SOURCE_BYTES,
      format: 'image',
      scaleCap: 'source_bytes',
    });
  }

  const dims = readPngDimensions(bytes);
  if (!dims) {
    throw clipboardOutcome(platform, 'Clipboard image is not a valid PNG.', {
      category: 'format_unavailable',
    });
  }

  const longEdge = Math.max(dims.width, dims.height);
  if (longEdge <= maxDimension) {
    return { bytes, width: dims.width, height: dims.height };
  }

  const pixels = dims.width * dims.height;
  if (pixels > MAX_SCALE_SOURCE_PIXELS) {
    throw contentTooLarge({
      bytes: bytes.byteLength,
      limit: MAX_SCALE_SOURCE_BYTES,
      pixels,
      pixelLimit: MAX_SCALE_SOURCE_PIXELS,
      format: 'image',
      scaleCap: 'source_pixels',
    });
  }

  let normalized: { channels: 1 | 2 | 3 | 4; data: Uint8Array };
  try {
    const decoded = decode(bytes);
    if (decoded.width !== dims.width || decoded.height !== dims.height) {
      throw new Error('Decoded PNG dimensions do not match IHDR');
    }
    normalized = normalizeTo8Bit(decoded);
  } catch (err) {
    throw clipboardOutcome(
      platform,
      'Clipboard image could not be decoded as PNG.',
      { category: 'format_unavailable' },
      err,
    );
  }

  const ratio = maxDimension / longEdge;
  const targetWidth =
    dims.width >= dims.height ? maxDimension : Math.max(1, Math.round(dims.width * ratio));
  const targetHeight =
    dims.height >= dims.width ? maxDimension : Math.max(1, Math.round(dims.height * ratio));

  const scaledData = downscaleBox(
    normalized.data,
    dims.width,
    dims.height,
    targetWidth,
    targetHeight,
    normalized.channels,
  );

  const encoded = encode({
    width: targetWidth,
    height: targetHeight,
    data: scaledData,
    depth: 8,
    channels: normalized.channels,
  });
  const encodedBuf = Buffer.from(encoded.buffer, encoded.byteOffset, encoded.byteLength);

  const colorChunks = extractPreIdatColorChunks(bytes);
  const outBytes =
    colorChunks.length === 0
      ? encodedBuf
      : Buffer.concat([
          encodedBuf.subarray(0, ENCODED_IHDR_END),
          ...colorChunks,
          encodedBuf.subarray(ENCODED_IHDR_END),
        ]);

  return {
    bytes: outBytes,
    width: targetWidth,
    height: targetHeight,
    scaledFrom: { width: dims.width, height: dims.height },
  };
}
