import { type Recording, replayFetch } from "@domains/adapter";
import type { Psl } from "@domains/names";
import type { LogList } from "./log-list.ts";
import { readNamesTile, TILE_WIDTH, type WireReply } from "./names-tile.ts";

export { type SignedCheckpoint, verifyCheckpoint } from "./checkpoint.ts";
export { LOG_LIST_MAX_BYTES, SOURCE_BITS, verifyLogList } from "./log-list.ts";
export { NamesTileError } from "./names-tile.ts";

export const TILE_WIRE_BYTES = 64 * 1024;
export const TILE_DECODED_BYTES = 1024 * 1024;

export interface TileRequest {
  readonly logId: string;
  readonly tile: number;
  readonly width: number;
}

export type WireGet = (url: string) => Promise<WireReply>;

export const tileHeaders = (userAgent: string) => ({ "user-agent": userAgent, "accept-encoding": "gzip" });

export function replayTileWire(recording: Recording, userAgent: string): WireGet {
  if (recording.request.headers["user-agent"] !== userAgent || recording.request.headers["accept-encoding"] !== "gzip")
    throw new Error("names tile recording must pin the contact User-Agent and gzip request");
  const replay = replayFetch([recording]);
  return (url) => replay.fetch(url, { redirect: "manual", headers: tileHeaders(userAgent) });
}

function tilePath(tile: number, width: number): string {
  if (!Number.isSafeInteger(tile) || tile < 0 || tile > Math.floor((Number.MAX_SAFE_INTEGER - TILE_WIDTH) / TILE_WIDTH)) throw new Error("CT tile index is outside the safe entry range");
  if (!Number.isInteger(width) || width < 1 || width > TILE_WIDTH) throw new Error("CT tile width must be 1 to 256");
  const text = String(tile);
  const digits = text.padStart(Math.ceil(text.length / 3) * 3, "0");
  const groups = digits.match(/\d{3}/g)!;
  const index = groups.map((g, i) => (i === groups.length - 1 ? g : `x${g}`)).join("/");
  return `tile/names/${index}${width === TILE_WIDTH ? "" : `.p/${width}`}`;
}

export function resolvePinnedTile(list: LogList, request: TileRequest) {
  const log = list.select(request.logId);
  const url = new URL(tilePath(request.tile, request.width), log.monitoringUrl).href;
  const entryStart = request.tile * TILE_WIDTH;
  return { log, url, entryStart, entryEnd: entryStart + request.width };
}

// One explicit coordinate under a verified list. Checkpoint ownership and
// deciding which entries belong to a source window are callers' work.
export async function readPinnedTile(list: LogList, request: TileRequest, psl: Psl, get: WireGet, expectedWireSha256?: string) {
  if (expectedWireSha256 !== undefined && !/^[0-9a-f]{64}$/.test(expectedWireSha256)) throw new Error("invalid pinned wire SHA-256");
  const { log, url } = resolvePinnedTile(list, request);
  const reply = await get(url);
  const tile = await readNamesTile(reply, {
    source: log.source,
    width: request.width,
    psl,
    maxWireBytes: TILE_WIRE_BYTES,
    maxDecodedBytes: TILE_DECODED_BYTES,
    ...(expectedWireSha256 === undefined ? {} : { expectedWireSha256 }),
  });
  return { ...tile, log, url, ctListSha256: list.sha256 };
}
