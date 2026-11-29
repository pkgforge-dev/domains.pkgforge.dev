// The sandbox allows the module's directory and its replay inputs. This
// witness keeps the parent's read permissions and exercises the tile reader
// through the HTTP replay door. It is not an ingest entry point.
import { readFileSync } from "node:fs";
import type { AdapterContext, Cursor } from "@domains/adapter";
import { readPinnedTile, tileHeaders, verifyLogList } from "./src/index.ts";

export async function run(cursor: Cursor, ctx: AdapterContext) {
  const bytes = readFileSync(new URL("./test/fixtures/chrome-v3-98.9.json", import.meta.url));
  const list = verifyLogList(bytes, "073e0f144677b7a65bb05788b0d6f29a70c10d23b9b42dec5dcf410a7dc293ad");
  const request = { logId: "jspHC6zeavOiBrCkeoS3Rv4fxr+VPiXmm07kAkjzxug=", tile: 5972163, width: 256 };
  const get = (url: string) => ctx.fetch(url, { headers: tileHeaders(ctx.userAgent), redirect: "manual" });
  const tile = await readPinnedTile(list, request, ctx.psl, get, "9406221817ff793dcc1d6995844c1278bc777b7b934b21ea9079e7d7aeda736f");
  return {
    cursor,
    segments: [],
    errors: [],
    stats: { entries: tile.entries, names: tile.names.length, domains: tile.domains.length, wire_bytes: tile.raw.length },
  };
}
