// gbrain v0.60.818.0+ calls `zlib.crc32` (Node 22.2+, Bun 1.4), which the hoisted
// @types/node 18 lacks, and v0.60.883.0+ calls `zlib.zstdDecompressSync` (Node 22.15+, Bun 1.4).
import type { BinaryLike } from 'crypto';

declare module 'zlib' {
  export function crc32(data: BinaryLike | Uint8Array, value?: number): number;
  export function zstdDecompressSync(data: BinaryLike | Uint8Array, options?: { maxOutputLength?: number }): Buffer;
}

declare module 'node:zlib' {
  export function crc32(data: BinaryLike | Uint8Array, value?: number): number;
  export function zstdDecompressSync(data: BinaryLike | Uint8Array, options?: { maxOutputLength?: number }): Buffer;
}
