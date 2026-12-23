import type { RawData } from "ws";

/** A WebSocket frame as text, whichever of its three shapes `ws` hands over. */
export function rawText(raw: RawData): string {
  if (Array.isArray(raw)) return Buffer.concat(raw).toString();
  return (Buffer.isBuffer(raw) ? raw : Buffer.from(raw)).toString();
}
