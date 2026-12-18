/**
 * Zero-dependency IEEE 802.3 CRC-32 implementation compatible with ISO/IEC 15948 PNG chunks.
 */

// Precomputed IEEE 802.3 CRC-32 lookup table (reversed polynomial 0xEDB88320).
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

/**
 * Initial running state for chunked/streaming IEEE 802.3 CRC-32 updates
 * (`crc32Update` -> `crc32Finalize`).
 */
export const CRC32_INITIAL_STATE = 0xffffffff;

/**
 * Updates a running IEEE 802.3 CRC-32 state over `bytes` with zero allocations.
 */
export function crc32Update(state: number, bytes: Uint8Array): number {
  let crc = state >>> 0;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return crc >>> 0;
}

/**
 * Finalizes a running IEEE 802.3 CRC-32 state into its unsigned 32-bit checksum.
 */
export function crc32Finalize(state: number): number {
  return ((state >>> 0) ^ 0xffffffff) >>> 0;
}

/**
 * Computes the standard unsigned 32-bit IEEE 802.3 CRC-32 checksum over `bytes`.
 */
export function crc32(bytes: Uint8Array): number {
  return crc32Finalize(crc32Update(CRC32_INITIAL_STATE, bytes));
}
