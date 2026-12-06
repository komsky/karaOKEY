/**
 * Small audio file encoder for recordings: Opus in WebM via WebCodecs (Chromium / WebView2), with a
 * 16-bit WAV fallback when WebCodecs Opus is unavailable. The WebM muxer is a minimal single-track
 * EBML writer (known sizes, ~5 s clusters, SimpleBlocks), enough for browsers and media players.
 */
import { encodeWav } from "./recorder";

export interface EncodedAudio {
  blob: Blob;
  mime: string;
  ext: "webm" | "wav";
}

/* ------------------------------------------------------------------ EBML */

type Bytes = Uint8Array<ArrayBuffer>;

function concat(parts: Uint8Array[]): Bytes {
  let n = 0;
  for (const p of parts) n += p.length;
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

function idBytes(id: number): Uint8Array {
  const b: number[] = [];
  for (let v = id; v > 0; v = Math.floor(v / 256)) b.unshift(v & 0xff);
  return Uint8Array.from(b);
}

/** 8-byte EBML size (0x01 marker + 7 bytes): always valid, avoids size bookkeeping */
function sizeBytes(n: number): Uint8Array {
  const b = new Uint8Array(8);
  b[0] = 0x01;
  for (let i = 7, v = n; i >= 1; i--, v = Math.floor(v / 256)) b[i] = v & 0xff;
  return b;
}

function el(id: number, ...body: Uint8Array[]): Bytes {
  const data = concat(body);
  return concat([idBytes(id), sizeBytes(data.length), data]);
}

function uint(id: number, v: number): Bytes {
  const b: number[] = [];
  let x = Math.max(0, Math.floor(v));
  do {
    b.unshift(x & 0xff);
    x = Math.floor(x / 256);
  } while (x > 0);
  return el(id, Uint8Array.from(b));
}

function float(id: number, v: number): Bytes {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setFloat64(0, v);
  return el(id, b);
}

function str(id: number, s: string): Bytes {
  return el(id, new TextEncoder().encode(s));
}

/** OpusHead (RFC 7845) for when the encoder gives no description */
export function opusHead(channels: number, sampleRate: number, preSkip = 312): Uint8Array {
  const b = new Uint8Array(19);
  b.set(new TextEncoder().encode("OpusHead"), 0);
  const v = new DataView(b.buffer);
  v.setUint8(8, 1);
  v.setUint8(9, channels);
  v.setUint16(10, preSkip, true);
  v.setUint32(12, sampleRate, true);
  v.setInt16(16, 0, true);
  v.setUint8(18, 0);
  return b;
}

export interface OpusPacket {
  /** microseconds */
  timestamp: number;
  data: Uint8Array;
}

/** Mux Opus packets into a WebM file. `head` = OpusHead (CodecPrivate). */
export function muxWebmOpus(packets: OpusPacket[], o: { channels: number; sampleRate: number; head?: Uint8Array; durationSec?: number }): Bytes {
  const head = o.head && o.head.length >= 19 ? o.head : opusHead(o.channels, o.sampleRate);
  const preSkip = new DataView(head.buffer, head.byteOffset, head.byteLength).getUint16(10, true);
  const ebml = el(
    0x1a45dfa3,
    uint(0x4286, 1),
    uint(0x42f7, 1),
    uint(0x42f2, 4),
    uint(0x42f3, 8),
    str(0x4282, "webm"),
    uint(0x4287, 4),
    uint(0x4285, 2),
  );
  const lastMs = packets.length ? packets[packets.length - 1].timestamp / 1000 + 20 : 0;
  const info = el(0x1549a966, uint(0x2ad7b1, 1_000_000), str(0x4d80, "KaraOKEY"), str(0x5741, "KaraOKEY"), float(0x4489, o.durationSec ? o.durationSec * 1000 : lastMs));
  const tracks = el(
    0x1654ae6b,
    el(
      0xae,
      uint(0xd7, 1),
      uint(0x73c5, 1),
      uint(0x83, 2),
      str(0x86, "A_OPUS"),
      el(0x63a2, head),
      uint(0x56aa, Math.round((preSkip / 48000) * 1e9)),
      uint(0x56bb, 80_000_000),
      el(0xe1, float(0xb5, o.sampleRate), uint(0x9f, o.channels)),
    ),
  );
  const clusters: Uint8Array[] = [];
  let i = 0;
  while (i < packets.length) {
    const cMs = Math.round(packets[i].timestamp / 1000);
    const blocks: Uint8Array[] = [uint(0xe7, cMs)];
    while (i < packets.length) {
      const rel = Math.round(packets[i].timestamp / 1000) - cMs;
      if (rel > 5000 && blocks.length > 1) break;
      const hdr = new Uint8Array(4);
      hdr[0] = 0x81; // track 1
      new DataView(hdr.buffer).setInt16(1, rel);
      hdr[3] = 0x80; // keyframe
      blocks.push(el(0xa3, hdr, packets[i].data));
      i++;
    }
    clusters.push(el(0x1f43b675, ...blocks));
  }
  const segment = el(0x18538067, info, tracks, ...clusters);
  return concat([ebml, segment]);
}

/* ------------------------------------------------------------------ WebCodecs */

const opusConfig = (channels: number, sampleRate: number, bitrate: number) => ({ codec: "opus", sampleRate, numberOfChannels: channels, bitrate });

export async function canEncodeOpus(channels = 1, sampleRate = 48000): Promise<boolean> {
  const AE = (globalThis as { AudioEncoder?: typeof AudioEncoder }).AudioEncoder;
  if (!AE || typeof (globalThis as { AudioData?: unknown }).AudioData === "undefined") return false;
  try {
    return !!(await AE.isConfigSupported(opusConfig(channels, sampleRate, 96000))).supported;
  } catch {
    return false;
  }
}

async function encodeOpus(channels: Float32Array[], sampleRate: number, bitrate: number): Promise<Bytes> {
  const nc = channels.length;
  const n = channels[0].length;
  const packets: OpusPacket[] = [];
  let head: Uint8Array | undefined;
  let failure: unknown = null;
  const enc = new AudioEncoder({
    output: (chunk, meta) => {
      const d = new Uint8Array(chunk.byteLength);
      chunk.copyTo(d);
      packets.push({ timestamp: chunk.timestamp, data: d });
      const desc = meta?.decoderConfig?.description;
      if (desc && !head) head = desc instanceof ArrayBuffer ? new Uint8Array(desc.slice(0)) : new Uint8Array((desc as ArrayBufferView).buffer.slice(0));
    },
    error: (e) => (failure = e),
  });
  enc.configure(opusConfig(nc, sampleRate, bitrate));
  const step = sampleRate; // 1 s per AudioData
  for (let o = 0; o < n && !failure; o += step) {
    const len = Math.min(step, n - o);
    const planar = new Float32Array(len * nc);
    for (let c = 0; c < nc; c++) planar.set(channels[c].subarray(o, o + len), c * len);
    const ad = new AudioData({ format: "f32-planar", sampleRate, numberOfFrames: len, numberOfChannels: nc, timestamp: Math.round((o / sampleRate) * 1e6), data: planar });
    enc.encode(ad);
    ad.close();
    while (enc.encodeQueueSize > 6) await new Promise((r) => setTimeout(r, 4));
  }
  await enc.flush();
  enc.close();
  if (failure) throw failure;
  packets.sort((a, b) => a.timestamp - b.timestamp);
  // OpusHead from the encoder is only valid when it really is an OpusHead
  const validHead = head && head.length >= 19 && new TextDecoder().decode(head.subarray(0, 8)) === "OpusHead" ? head : undefined;
  return muxWebmOpus(packets, { channels: nc, sampleRate, head: validHead, durationSec: n / sampleRate });
}

/** Encode PCM (one Float32Array per channel) to WebM/Opus, or WAV when that is not possible. */
export async function encodeAudio(channels: Float32Array[], sampleRate: number, o: { bitrate?: number; preferWav?: boolean } = {}): Promise<EncodedAudio> {
  if (!o.preferWav && channels.length && channels[0].length && (await canEncodeOpus(channels.length, sampleRate))) {
    try {
      const data = await encodeOpus(channels, sampleRate, o.bitrate ?? (channels.length > 1 ? 160000 : 96000));
      return { blob: new Blob([data], { type: "audio/webm" }), mime: "audio/webm", ext: "webm" };
    } catch (e) {
      console.warn("[audio] Opus encode failed, writing WAV", e);
    }
  }
  return { blob: new Blob([encodeWav(channels, sampleRate)], { type: "audio/wav" }), mime: "audio/wav", ext: "wav" };
}
