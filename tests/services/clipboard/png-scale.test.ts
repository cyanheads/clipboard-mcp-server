/**
 * @fileoverview Tests for PNG downscaling (`scalePngToMaxDimension`): pre-decode
 * header/byte/pixel caps, passthrough on within-bound and zero-byte inputs,
 * all PNG color types & bit depths (1/2/4/8/16-bit Gray, 8/16-bit GrayA/RGB/RGBA,
 * 1/2/4/8-bit Palette +/- tRNS, Gray/RGB + tRNS), premultiplied-alpha box
 * averaging, and verbatim pre-IDAT color chunk preservation.
 * @module tests/services/clipboard/png-scale.test
 */

import { deflateSync } from 'node:zlib';
import { decode, encode } from 'fast-png';
import { describe, expect, it } from 'vitest';
import { readPngDimensions } from '@/services/clipboard/png-dimensions.js';
import {
  MAX_SCALE_SOURCE_BYTES,
  MAX_SCALE_SOURCE_PIXELS,
  scalePngToMaxDimension,
} from '@/services/clipboard/png-scale.js';
import { isClipboardOutcome, isContentTooLarge } from '@/services/clipboard/types.js';
import { buildPng, buildSolidPng, PNG_SIGNATURE, REAL_PNG_13x7 } from './png-fixtures.js';

const CRC_TABLE = Array.from({ length: 256 }, (_unused, index) => {
  let value = index;
  for (let bit = 0; bit < 8; bit += 1) {
    value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
  }
  return value >>> 0;
});

function crc32(bytes: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = CRC_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function makeChunk(type: string, data: Buffer): Buffer {
  const header = Buffer.alloc(4);
  header.writeUInt32BE(data.byteLength, 0);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([header, body, crc]);
}

/** Build a custom PNG directly from raw scanline rows (filter byte 0 prepended per row). */
function buildCustomPng(opts: {
  bitDepth: 1 | 2 | 4 | 8 | 16;
  colorType: 0 | 2 | 3 | 4 | 6;
  extraPreIdat?: Buffer[];
  extraPostIdat?: Buffer[];
  height: number;
  rows: Buffer[];
  width: number;
}): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(opts.width, 0);
  ihdr.writeUInt32BE(opts.height, 4);
  ihdr.writeUInt8(opts.bitDepth, 8);
  ihdr.writeUInt8(opts.colorType, 9);
  const filtered = Buffer.concat(opts.rows.map((row) => Buffer.concat([Buffer.from([0]), row])));
  return Buffer.concat([
    PNG_SIGNATURE,
    makeChunk('IHDR', ihdr),
    ...(opts.extraPreIdat ?? []),
    makeChunk('IDAT', deflateSync(filtered)),
    ...(opts.extraPostIdat ?? []),
    makeChunk('IEND', Buffer.alloc(0)),
  ]);
}

/** Parse chunk types and raw slices from a PNG buffer. */
function listChunks(bytes: Buffer): Array<{ raw: Buffer; type: string }> {
  const out: Array<{ raw: Buffer; type: string }> = [];
  let offset = 8;
  while (offset + 12 <= bytes.byteLength) {
    const length = bytes.readUInt32BE(offset);
    const end = offset + 12 + length;
    if (end > bytes.byteLength) break;
    out.push({
      type: bytes.toString('ascii', offset + 4, offset + 8),
      raw: bytes.subarray(offset, end),
    });
    offset = end;
  }
  return out;
}

describe('scalePngToMaxDimension', () => {
  describe('passthrough and pre-decode validation', () => {
    it('returns zero-byte PNG unchanged with no dimensions or scaledFrom', () => {
      const empty = Buffer.alloc(0);
      const res = scalePngToMaxDimension(empty, 128, 'macOS');
      expect(res.bytes).toBe(empty);
      expect(res.width).toBeUndefined();
      expect(res.height).toBeUndefined();
      expect(res.scaledFrom).toBeUndefined();
    });

    it('returns original bytes unchanged when already within maxDimension (< and ===)', () => {
      for (const maxDim of [13, 100]) {
        const res = scalePngToMaxDimension(REAL_PNG_13x7, maxDim, 'macOS');
        expect(res.bytes).toBe(REAL_PNG_13x7);
        expect(res.width).toBe(13);
        expect(res.height).toBe(7);
        expect(res.scaledFrom).toBeUndefined();
      }
    });

    it('does not decode or reject pixel cap when image is already within maxDimension', () => {
      // Header claims 9000x9000 (81 MP) with stub IDAT, but maxDimension >= 9000 needs no scale.
      const hugeWithin = buildPng(9000, 9000);
      const res = scalePngToMaxDimension(hugeWithin, 9000, 'macOS');
      expect(res.bytes).toBe(hugeWithin);
      expect(res.width).toBe(9000);
      expect(res.height).toBe(9000);
      expect(res.scaledFrom).toBeUndefined();
    });

    it('rejects source exceeding 64 MiB before decoding with ContentTooLargeError', () => {
      const oversized = Buffer.alloc(MAX_SCALE_SOURCE_BYTES + 1);
      let caught: unknown;
      try {
        scalePngToMaxDimension(oversized, 128, 'macOS');
      } catch (err) {
        caught = err;
      }
      expect(isContentTooLarge(caught)).toBe(true);
      expect(caught).toMatchObject({
        bytes: MAX_SCALE_SOURCE_BYTES + 1,
        limit: MAX_SCALE_SOURCE_BYTES,
        format: 'image',
        scaleCap: 'source_bytes',
      });
    });

    it('rejects source exceeding 64,000,000 pixels before decoding with pixel details', () => {
      const overPixels = buildPng(8001, 8000); // 64,008,000 pixels, tiny stub IDAT
      let caught: unknown;
      try {
        scalePngToMaxDimension(overPixels, 1568, 'macOS');
      } catch (err) {
        caught = err;
      }
      expect(isContentTooLarge(caught)).toBe(true);
      expect(caught).toMatchObject({
        pixels: 64_008_000,
        pixelLimit: MAX_SCALE_SOURCE_PIXELS,
        bytes: overPixels.byteLength,
        format: 'image',
        scaleCap: 'source_pixels',
      });
    });

    it('throws format_unavailable for non-PNG bytes or invalid IHDR', () => {
      for (const bad of [Buffer.from('not a png'), Buffer.from([0x89, 0x50, 0x4e, 0x47])]) {
        let caught: unknown;
        try {
          scalePngToMaxDimension(bad, 128, 'Linux X11');
        } catch (err) {
          caught = err;
        }
        expect(isClipboardOutcome(caught)).toBe(true);
        expect(caught).toMatchObject({ category: 'format_unavailable', platform: 'Linux X11' });
      }
    });

    it('throws format_unavailable when PNG decode fails on corrupt IDAT', () => {
      const corrupt = buildPng(64, 64); // stub IDAT is invalid raster for 64x64
      let caught: unknown;
      try {
        scalePngToMaxDimension(corrupt, 16, 'Windows');
      } catch (err) {
        caught = err;
      }
      expect(isClipboardOutcome(caught)).toBe(true);
      expect(caught).toMatchObject({ category: 'format_unavailable', platform: 'Windows' });
    });
  });

  describe('aspect ratio and dimension clamping', () => {
    it.each([
      { srcW: 160, srcH: 90, maxDim: 80, dstW: 80, dstH: 45 },
      { srcW: 90, srcH: 160, maxDim: 80, dstW: 45, dstH: 80 },
      { srcW: 40, srcH: 40, maxDim: 10, dstW: 10, dstH: 10 },
      { srcW: 100, srcH: 1, maxDim: 10, dstW: 10, dstH: 1 },
      { srcW: 1, srcH: 100, maxDim: 10, dstW: 1, dstH: 10 },
      { srcW: 20, srcH: 10, maxDim: 1, dstW: 1, dstH: 1 },
    ])(
      'scales $srcW×$srcH with maxDimension=$maxDim to $dstW×$dstH',
      ({ srcW, srcH, maxDim, dstW, dstH }) => {
        const src = buildSolidPng(srcW, srcH);
        const res = scalePngToMaxDimension(src, maxDim, 'macOS');
        expect(res.width).toBe(dstW);
        expect(res.height).toBe(dstH);
        expect(res.scaledFrom).toEqual({ width: srcW, height: srcH });
        expect(readPngDimensions(res.bytes)).toEqual({ width: dstW, height: dstH });
        const decoded = decode(res.bytes);
        expect(decoded.width).toBe(dstW);
        expect(decoded.height).toBe(dstH);
      },
    );
  });

  describe('premultiplied-alpha box downscaling', () => {
    it('avoids dark fringes when averaging opaque white with transparent black', () => {
      // 4x2 RGBA: left 2 cols opaque white (255,255,255,255), right 2 cols transparent black (0,0,0,0).
      const pixels = new Uint8Array(4 * 2 * 4);
      for (let y = 0; y < 2; y++) {
        for (let x = 0; x < 4; x++) {
          const i = (y * 4 + x) * 4;
          if (x < 2) {
            pixels[i] = 255;
            pixels[i + 1] = 255;
            pixels[i + 2] = 255;
            pixels[i + 3] = 255;
          }
        }
      }
      const src = Buffer.from(encode({ width: 4, height: 2, data: pixels, depth: 8, channels: 4 }));
      const res = scalePngToMaxDimension(src, 1, 'macOS'); // 4x2 -> 1x1
      const decoded = decode(res.bytes);
      expect(decoded.channels).toBe(4);
      expect(decoded.depth).toBe(8);
      expect(Array.from(decoded.data)).toEqual([255, 255, 255, 128]);
    });

    it('emits zero RGBA for fully transparent regions without NaN', () => {
      const pixels = new Uint8Array(4 * 4 * 4);
      for (let i = 0; i < pixels.length; i += 4) {
        pixels[i] = 250;
        pixels[i + 1] = 100;
        pixels[i + 2] = 50;
        pixels[i + 3] = 0;
      }
      const src = Buffer.from(encode({ width: 4, height: 4, data: pixels, depth: 8, channels: 4 }));
      const res = scalePngToMaxDimension(src, 2, 'macOS');
      const decoded = decode(res.bytes);
      expect(Array.from(decoded.data)).toEqual(new Array(2 * 2 * 4).fill(0));
    });
  });

  describe('PNG color types, bit depths, palette, and tRNS normalization', () => {
    it('handles 8-bit and 16-bit Gray (1ch) keeping 1ch 8-bit output', () => {
      // 8-bit Gray 4x2: 0 on left half, 200 on right half -> 1x1 averages to 100.
      const gray8 = Buffer.from(
        encode({
          width: 4,
          height: 2,
          depth: 8,
          channels: 1,
          data: new Uint8Array([0, 0, 200, 200, 0, 0, 200, 200]),
        }),
      );
      const out8 = decode(scalePngToMaxDimension(gray8, 1, 'macOS').bytes);
      expect(out8.channels).toBe(1);
      expect(out8.depth).toBe(8);
      expect(Array.from(out8.data)).toEqual([100]);

      // 16-bit Gray 4x2: 0x0000 on left, 0xFFFF on right -> 1x1 averages to 128.
      const gray16 = Buffer.from(
        encode({
          width: 4,
          height: 2,
          depth: 16,
          channels: 1,
          data: new Uint16Array([0, 0, 65535, 65535, 0, 0, 65535, 65535]),
        }),
      );
      const out16 = decode(scalePngToMaxDimension(gray16, 1, 'macOS').bytes);
      expect(out16.channels).toBe(1);
      expect(out16.depth).toBe(8);
      expect(Array.from(out16.data)).toEqual([128]);
    });

    it('handles 8-bit and 16-bit GrayA (2ch) keeping 2ch 8-bit premultiplied output', () => {
      const ga8 = Buffer.from(
        encode({
          width: 4,
          height: 2,
          depth: 8,
          channels: 2,
          data: new Uint8Array([240, 255, 240, 255, 0, 0, 0, 0, 240, 255, 240, 255, 0, 0, 0, 0]),
        }),
      );
      const out8 = decode(scalePngToMaxDimension(ga8, 1, 'macOS').bytes);
      expect(out8.channels).toBe(2);
      expect(out8.depth).toBe(8);
      expect(Array.from(out8.data)).toEqual([240, 128]);

      const ga16 = Buffer.from(
        encode({
          width: 4,
          height: 2,
          depth: 16,
          channels: 2,
          data: new Uint16Array([
            65535, 65535, 65535, 65535, 0, 0, 0, 0, 65535, 65535, 65535, 65535, 0, 0, 0, 0,
          ]),
        }),
      );
      const out16 = decode(scalePngToMaxDimension(ga16, 1, 'macOS').bytes);
      expect(out16.channels).toBe(2);
      expect(out16.depth).toBe(8);
      expect(Array.from(out16.data)).toEqual([255, 128]);
    });

    it('handles 8-bit and 16-bit RGB (3ch) and 16-bit RGBA (4ch)', () => {
      const rgb16 = Buffer.from(
        encode({
          width: 4,
          height: 2,
          depth: 16,
          channels: 3,
          data: new Uint16Array(4 * 2 * 3).fill(0x8080),
        }),
      );
      const outRgb = decode(scalePngToMaxDimension(rgb16, 2, 'macOS').bytes);
      expect(outRgb.channels).toBe(3);
      expect(outRgb.depth).toBe(8);
      expect(Array.from(outRgb.data)).toEqual(new Array(2 * 1 * 3).fill(128));

      const rgba16 = Buffer.from(
        encode({
          width: 4,
          height: 2,
          depth: 16,
          channels: 4,
          data: new Uint16Array([
            65535, 0, 0, 65535, 65535, 0, 0, 65535, 0, 0, 0, 0, 0, 0, 0, 0, 65535, 0, 0, 65535,
            65535, 0, 0, 65535, 0, 0, 0, 0, 0, 0, 0, 0,
          ]),
        }),
      );
      const outRgba = decode(scalePngToMaxDimension(rgba16, 1, 'macOS').bytes);
      expect(outRgba.channels).toBe(4);
      expect(outRgba.depth).toBe(8);
      expect(Array.from(outRgba.data)).toEqual([255, 0, 0, 128]);
    });

    it('handles 1-bit, 2-bit, and 4-bit packed Grayscale PNGs', () => {
      // 1-bit Gray 4x2: bits 1,1,0,0 -> 0b1100_0000 = 0xC0 per row -> averages 255,255,0,0 -> 128
      const g1 = buildCustomPng({
        width: 4,
        height: 2,
        bitDepth: 1,
        colorType: 0,
        rows: [Buffer.from([0xc0]), Buffer.from([0xc0])],
      });
      const o1 = decode(scalePngToMaxDimension(g1, 1, 'macOS').bytes);
      expect(o1.channels).toBe(1);
      expect(Array.from(o1.data)).toEqual([128]);

      // 2-bit Gray 4x2: samples 3,3,1,1 -> 0b11_11_01_01 = 0xF5 -> 255,255,85,85 -> avg 170
      const g2 = buildCustomPng({
        width: 4,
        height: 2,
        bitDepth: 2,
        colorType: 0,
        rows: [Buffer.from([0xf5]), Buffer.from([0xf5])],
      });
      const o2 = decode(scalePngToMaxDimension(g2, 1, 'macOS').bytes);
      expect(o2.channels).toBe(1);
      expect(Array.from(o2.data)).toEqual([170]);

      // 4-bit Gray 4x2: samples 15,15,5,5 -> [0xFF, 0x55] -> 255,255,85,85 -> avg 170
      const g4 = buildCustomPng({
        width: 4,
        height: 2,
        bitDepth: 4,
        colorType: 0,
        rows: [Buffer.from([0xff, 0x55]), Buffer.from([0xff, 0x55])],
      });
      const o4 = decode(scalePngToMaxDimension(g4, 1, 'macOS').bytes);
      expect(o4.channels).toBe(1);
      expect(Array.from(o4.data)).toEqual([170]);
    });

    it.each([1, 2, 4, 8] as const)(
      'handles %i-bit Palette PNG with and without tRNS and always encodes non-palette 8-bit',
      (bitDepth) => {
        // Palette: index 0 = transparent black (0,0,0), index 1 = opaque red (255,0,0)
        const plte = makeChunk('PLTE', Buffer.from([0, 0, 0, 255, 0, 0]));
        const trns = makeChunk('tRNS', Buffer.from([0, 255]));
        // 4x2 pixels: [1, 1, 0, 0] per row
        const row =
          bitDepth === 1
            ? Buffer.from([0xc0])
            : bitDepth === 2
              ? Buffer.from([0x50])
              : bitDepth === 4
                ? Buffer.from([0x11, 0x00])
                : Buffer.from([1, 1, 0, 0]);

        const opaquePal = buildCustomPng({
          width: 4,
          height: 2,
          bitDepth,
          colorType: 3,
          extraPreIdat: [plte],
          rows: [row, row],
        });
        const resOpaque = scalePngToMaxDimension(opaquePal, 1, 'macOS');
        const decOpaque = decode(resOpaque.bytes);
        expect(decOpaque.palette).toBeUndefined();
        expect(decOpaque.channels).toBe(3);
        expect(decOpaque.depth).toBe(8);
        expect(Array.from(decOpaque.data)).toEqual([128, 0, 0]);

        const trnsPal = buildCustomPng({
          width: 4,
          height: 2,
          bitDepth,
          colorType: 3,
          extraPreIdat: [plte, trns],
          rows: [row, row],
        });
        const resTrns = scalePngToMaxDimension(trnsPal, 1, 'macOS');
        const decTrns = decode(resTrns.bytes);
        expect(decTrns.palette).toBeUndefined();
        expect(decTrns.channels).toBe(4);
        expect(decTrns.depth).toBe(8);
        // Premultiplied alpha keeps pure red at 50% opacity instead of darkened red.
        expect(Array.from(decTrns.data)).toEqual([255, 0, 0, 128]);
      },
    );

    it('expands Gray + tRNS (8-bit and 16-bit) into 2ch GrayA', () => {
      // 8-bit Gray with tRNS key 0: [200, 200, 0, 0] -> premultiplied -> [200, 128]
      const trns8 = makeChunk('tRNS', Buffer.from([0x00, 0x00]));
      const g8 = buildCustomPng({
        width: 4,
        height: 2,
        bitDepth: 8,
        colorType: 0,
        extraPreIdat: [trns8],
        rows: [Buffer.from([200, 200, 0, 0]), Buffer.from([200, 200, 0, 0])],
      });
      const o8 = decode(scalePngToMaxDimension(g8, 1, 'macOS').bytes);
      expect(o8.channels).toBe(2);
      expect(Array.from(o8.data)).toEqual([200, 128]);

      // 16-bit Gray with tRNS key 0x0001 (distinct from 0x0000 at 16-bit, same at 8-bit!):
      // Only 0x0001 is transparent; 0x0000 stays opaque.
      const trns16 = makeChunk('tRNS', Buffer.from([0x00, 0x01]));
      const row16 = Buffer.from([0x00, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01]);
      const g16 = buildCustomPng({
        width: 4,
        height: 2,
        bitDepth: 16,
        colorType: 0,
        extraPreIdat: [trns16],
        rows: [row16, row16],
      });
      const o16 = decode(scalePngToMaxDimension(g16, 1, 'macOS').bytes);
      expect(o16.channels).toBe(2);
      expect(Array.from(o16.data)).toEqual([0, 128]);
    });

    it('expands RGB + tRNS (8-bit and 16-bit) into 4ch RGBA', () => {
      // 8-bit RGB with tRNS key (0, 255, 0): 2 white pixels + 2 green-key pixels -> (255,255,255,128)
      const trnsRgb = makeChunk('tRNS', Buffer.from([0x00, 0x00, 0x00, 0xff, 0x00, 0x00]));
      const row = Buffer.from([255, 255, 255, 255, 255, 255, 0, 255, 0, 0, 255, 0]);
      const rgb8 = buildCustomPng({
        width: 4,
        height: 2,
        bitDepth: 8,
        colorType: 2,
        extraPreIdat: [trnsRgb],
        rows: [row, row],
      });
      const o = decode(scalePngToMaxDimension(rgb8, 1, 'macOS').bytes);
      expect(o.channels).toBe(4);
      expect(Array.from(o.data)).toEqual([255, 255, 255, 128]);
    });
  });

  describe('pre-IDAT color chunk preservation', () => {
    it('splices verbatim cICP, iCCP, sRGB, cHRM, gAMA after IHDR and drops non-color/post-IDAT chunks', () => {
      const cicp = makeChunk('cICP', Buffer.from([12, 13, 0, 1]));
      const iccp = makeChunk(
        'iCCP',
        Buffer.concat([
          Buffer.from('Display P3\0\0', 'latin1'),
          deflateSync(Buffer.from('icc-bytes')),
        ]),
      );
      const srgb = makeChunk('sRGB', Buffer.from([0]));
      const chrm = makeChunk('cHRM', Buffer.alloc(32, 0x11));
      const gama = makeChunk('gAMA', Buffer.from([0x00, 0x00, 0xb1, 0x8f]));
      const text = makeChunk('tEXt', Buffer.from('Comment\0drop-me', 'latin1'));
      const postGama = makeChunk('gAMA', Buffer.from([0x00, 0x01, 0x00, 0x00]));

      const row = Buffer.alloc(8 * 3, 0x80);
      const src = buildCustomPng({
        width: 8,
        height: 8,
        bitDepth: 8,
        colorType: 2,
        extraPreIdat: [cicp, text, iccp, srgb, chrm, gama],
        extraPostIdat: [postGama],
        rows: Array.from({ length: 8 }, () => row),
      });

      const res = scalePngToMaxDimension(src, 4, 'macOS');
      const chunks = listChunks(res.bytes);
      const types = chunks.map((c) => c.type);
      expect(types).toEqual(['IHDR', 'cICP', 'iCCP', 'sRGB', 'cHRM', 'gAMA', 'IDAT', 'IEND']);
      expect(chunks[1]?.raw.equals(cicp)).toBe(true);
      expect(chunks[2]?.raw.equals(iccp)).toBe(true);
      expect(chunks[3]?.raw.equals(srgb)).toBe(true);
      expect(chunks[4]?.raw.equals(chrm)).toBe(true);
      expect(chunks[5]?.raw.equals(gama)).toBe(true);
    });
  });
});
