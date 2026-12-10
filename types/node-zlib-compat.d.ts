// gbrain v0.60.818.0+ calls `zlib.crc32` (Node 22.2+, Bun 1.4), which the hoisted
// @types/node 18 lacks.
import type { BinaryLike } from 'crypto';

declare module 'zlib' {
  export function crc32(data: BinaryLike | Uint8Array, value?: number): number;
}

declare module 'node:zlib' {
  export function crc32(data: BinaryLike | Uint8Array, value?: number): number;
}
