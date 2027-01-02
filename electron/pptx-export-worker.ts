import { parentPort } from 'node:worker_threads';
import * as zlib from 'node:zlib';

// Dedicated worker thread for CPU-heavy PPTX export work:
// 1) Dual-background PNG alpha matting (inflate + scanline unfilter + pixel matte + deflate)
// 2) PPTX ZIP archive assembly + deflateRaw (level 6)
// Keeps the Electron main event loop responsive during multi-slide exports.

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf: Buffer): number {
  const nativeCrc32 = (zlib as unknown as { crc32?: (data: Uint8Array) => number }).crc32;
  if (typeof nativeCrc32 === 'function') return nativeCrc32(buf) >>> 0;
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

class NeedsNativePngFallbackError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NeedsNativePngFallbackError';
  }
}

interface DecodedPng {
  w: number;
  h: number;
  bpp: number;
  px: Buffer;
}

function decodePngStrict(buf: Buffer): DecodedPng {
  if (!Buffer.isBuffer(buf) || buf.length < 33 || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error('invalid PNG signature');
  }
  let pos = 8;
  let w = 0;
  let h = 0;
  let type = 0;
  let seenIhdr = false;
  const idat: Buffer[] = [];
  while (pos < buf.length) {
    if (pos + 12 > buf.length) {
      throw new Error('truncated PNG chunk header');
    }
    const len = buf.readUInt32BE(pos);
    if (len > buf.length - pos - 12) {
      throw new Error('truncated PNG chunk body');
    }
    const tag = buf.toString('latin1', pos + 4, pos + 8);
    const body = buf.subarray(pos + 8, pos + 8 + len);
    pos += 12 + len;
    if (tag === 'IHDR') {
      if (body.length < 13) {
        throw new Error('invalid PNG IHDR chunk');
      }
      seenIhdr = true;
      w = body.readUInt32BE(0);
      h = body.readUInt32BE(4);
      if (!(w > 0 && h > 0) || w > 32768 || h > 32768) {
        throw new Error('invalid PNG dimensions');
      }
      type = body[9];
      if (body[8] !== 8 || (type !== 2 && type !== 6) || body[12] !== 0) {
        throw new NeedsNativePngFallbackError('unexpected screenshot PNG format');
      }
    } else if (tag === 'IDAT') {
      idat.push(body);
    } else if (tag === 'IEND') {
      break;
    }
  }
  if (!seenIhdr || !(w > 0 && h > 0) || idat.length === 0) {
    throw new NeedsNativePngFallbackError('incomplete PNG data');
  }
  const bpp = type === 6 ? 4 : 3;
  const stride = w * bpp;
  const raw = zlib.inflateSync(Buffer.concat(idat));
  if (raw.length < (stride + 1) * h) {
    throw new Error('truncated PNG scanline data');
  }
  const px = Buffer.alloc(w * h * bpp);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)];
    if (f > 4) {
      throw new Error(`invalid PNG filter type: ${f}`);
    }
    const src = y * (stride + 1) + 1;
    const dst = y * stride;
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? px[dst + x - bpp] : 0;
      const b = y ? px[dst + x - stride] : 0;
      const c = x >= bpp && y ? px[dst + x - stride - bpp] : 0;
      let v = raw[src + x];
      if (f === 1) v += a;
      else if (f === 2) v += b;
      else if (f === 3) v += (a + b) >> 1;
      else if (f === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      px[dst + x] = v & 255;
    }
  }
  return { w, h, bpp, px };
}

function encodePng(w: number, h: number, rgba: Buffer): Buffer {
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) {
    rgba.copy(raw, y * (w * 4 + 1) + 1, y * w * 4, (y + 1) * w * 4);
  }
  const chunk = (tag: string, body: Buffer): Buffer => {
    const b = Buffer.alloc(12 + body.length);
    b.writeUInt32BE(body.length, 0);
    b.write(tag, 4, 'latin1');
    body.copy(b, 8);
    b.writeUInt32BE(crc32(b.subarray(4, 8 + body.length)), 8 + body.length);
    return b;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    PNG_SIGNATURE,
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 6 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function runMatte(onBlack: Buffer, onWhite: Buffer, requireClearEdges: boolean): Buffer | null {
  const B = decodePngStrict(onBlack);
  const W = decodePngStrict(onWhite);
  if (B.w !== W.w || B.h !== W.h || B.w <= 0 || B.h <= 0) return null;
  const n = B.w * B.h;
  const out = Buffer.alloc(n * 4);
  let any = false;
  for (let i = 0; i < n; i++) {
    const b = i * B.bpp;
    const w = i * W.bpp;
    const a =
      255 -
      Math.max(
        W.px[w] - B.px[b],
        W.px[w + 1] - B.px[b + 1],
        W.px[w + 2] - B.px[b + 2],
        0,
      );
    if (a <= 0) continue;
    if (requireClearEdges && (i < B.w || i >= n - B.w || i % B.w === 0 || i % B.w === B.w - 1)) return null;
    any = true;
    out[i * 4] = Math.min(255, Math.round((B.px[b] * 255) / a));
    out[i * 4 + 1] = Math.min(255, Math.round((B.px[b + 1] * 255) / a));
    out[i * 4 + 2] = Math.min(255, Math.round((B.px[b + 2] * 255) / a));
    out[i * 4 + 3] = a;
  }
  return any ? encodePng(B.w, B.h, out) : null;
}

interface WorkerZipEntry {
  name: string;
  data: Uint8Array;
  store?: boolean;
}

function runZipEntries(entries: WorkerZipEntry[], level = 6): Buffer {
  const chunks: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name, 'utf8');
    const raw = Buffer.isBuffer(e.data)
      ? e.data
      : Buffer.from(e.data.buffer, e.data.byteOffset, e.data.byteLength);
    const body = e.store ? raw : zlib.deflateRawSync(raw, { level });
    const method = e.store ? 0 : 8;
    const crc = crc32(raw);

    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0);
    head.writeUInt16LE(20, 4);
    head.writeUInt16LE(0x0800, 6);
    head.writeUInt16LE(method, 8);
    head.writeUInt16LE(0, 10);
    head.writeUInt16LE(0x21, 12); // fixed timestamp 1980-01-01: deterministic output
    head.writeUInt32LE(crc, 14);
    head.writeUInt32LE(body.length, 18);
    head.writeUInt32LE(raw.length, 22);
    head.writeUInt16LE(name.length, 26);
    head.writeUInt16LE(0, 28);
    chunks.push(head, name, body);

    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0);
    cen.writeUInt16LE(20, 4);
    cen.writeUInt16LE(20, 6);
    cen.writeUInt16LE(0x0800, 8);
    cen.writeUInt16LE(method, 10);
    cen.writeUInt16LE(0, 12);
    cen.writeUInt16LE(0x21, 14);
    cen.writeUInt32LE(crc, 16);
    cen.writeUInt32LE(body.length, 20);
    cen.writeUInt32LE(raw.length, 24);
    cen.writeUInt16LE(name.length, 28);
    cen.writeUInt32LE(offset, 42);
    central.push(cen, name);

    offset += head.length + name.length + body.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...chunks, cd, end]);
}

function toExactUint8Array(buf: Buffer): Uint8Array<ArrayBuffer> {
  if (buf.buffer instanceof ArrayBuffer && buf.byteOffset === 0 && buf.byteLength === buf.buffer.byteLength) {
    return new Uint8Array(buf.buffer);
  }
  const ab = new ArrayBuffer(buf.byteLength);
  const copy = new Uint8Array(ab);
  copy.set(buf);
  return copy;
}

export type PptxWorkerRequest =
  | {
      id: number;
      op: 'matte';
      onBlack: Uint8Array;
      onWhite: Uint8Array;
      requireClearEdges: boolean;
    }
  | {
      id: number;
      op: 'zip';
      entries: WorkerZipEntry[];
      level?: number;
    };

export type PptxWorkerResponse =
  | { id: number; ok: true; data: Uint8Array | null }
  | { id: number; ok: false; error: string; fallbackToMain?: boolean };

if (parentPort) {
  const port = parentPort;
  port.on('message', (msg: PptxWorkerRequest) => {
    try {
      if (msg.op === 'matte') {
        const blackBuf = Buffer.from(msg.onBlack.buffer, msg.onBlack.byteOffset, msg.onBlack.byteLength);
        const whiteBuf = Buffer.from(msg.onWhite.buffer, msg.onWhite.byteOffset, msg.onWhite.byteLength);
        const result = runMatte(blackBuf, whiteBuf, Boolean(msg.requireClearEdges));
        if (!result) {
          port.postMessage({ id: msg.id, ok: true, data: null } satisfies PptxWorkerResponse);
          return;
        }
        const out = toExactUint8Array(result);
        port.postMessage({ id: msg.id, ok: true, data: out } satisfies PptxWorkerResponse, [out.buffer]);
        return;
      }
      if (msg.op === 'zip') {
        const result = runZipEntries(msg.entries, msg.level ?? 6);
        const out = toExactUint8Array(result);
        port.postMessage({ id: msg.id, ok: true, data: out } satisfies PptxWorkerResponse, [out.buffer]);
        return;
      }
      port.postMessage({
        id: (msg as { id: number }).id,
        ok: false,
        error: 'Unknown worker operation',
      } satisfies PptxWorkerResponse);
    } catch (err) {
      const fallbackToMain = err instanceof NeedsNativePngFallbackError;
      port.postMessage({
        id: msg.id,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
        ...(fallbackToMain ? { fallbackToMain: true } : {}),
      } satisfies PptxWorkerResponse);
    }
  });
}
