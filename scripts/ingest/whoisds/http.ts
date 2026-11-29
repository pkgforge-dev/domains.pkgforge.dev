import { type AdapterContext, isIsoUtc, sha256Hex } from "@domains/adapter";

const DEADLINE_MS = 120_000;
const BLOCK_BYTES = 64 * 1024;

export class ListFault extends Error {
  readonly code: string;

  constructor(code: string, message: string, options?: ErrorOptions) {
    super(message, options);
    this.code = code;
    this.name = "ListFault";
  }
}

export const isDay = (value: unknown): value is string => typeof value === "string" && value.length === 10 && isIsoUtc(`${value}T00:00:00Z`);

export interface RawFile {
  readonly url: string;
  readonly raw: Uint8Array;
  readonly sha256: string;
  readonly fetchedAt: string;
  readonly capturedAt?: string;
}

export async function discardBody(body: ReadableStream<Uint8Array> | null): Promise<void> {
  await body?.cancel().catch(() => {
    // The status or integrity fault takes precedence over the cancellation.
  });
}

async function readBody(response: Response, url: string, limit: number): Promise<Uint8Array> {
  const encoding = response.headers.get("content-encoding");
  const declared = response.headers.get("content-length");
  const size = declared === null ? null : Number(declared);
  if ((encoding !== null && encoding.toLowerCase() !== "identity") || (size !== null && (!/^\d+$/.test(declared!) || !Number.isSafeInteger(size) || size > limit))) {
    await discardBody(response.body);
    throw new ListFault("length", `${url}: expected identity transfer and a Content-Length of at most ${limit} B`);
  }

  const reader = response.body?.getReader();
  const fixed = size === null ? null : new Uint8Array(size);
  const blocks: Uint8Array[] = [];
  let total = 0;
  if (reader !== undefined) {
    try {
      for (;;) {
        const part = await reader.read();
        if (part.done) break;
        const chunk = part.value;
        if (total + chunk.byteLength > (size ?? limit)) throw new ListFault("length", `${url}: response exceeds its declared or allowed size`);
        if (fixed !== null) fixed.set(chunk, total);
        else {
          for (let at = 0; at < chunk.byteLength; ) {
            const offset = (total + at) % BLOCK_BYTES;
            if (offset === 0) blocks.push(new Uint8Array(BLOCK_BYTES));
            const copied = Math.min(BLOCK_BYTES - offset, chunk.byteLength - at);
            blocks.at(-1)!.set(chunk.subarray(at, at + copied), offset);
            at += copied;
          }
        }
        total += chunk.byteLength;
      }
    } catch (error) {
      await reader.cancel().catch(() => {
        // Preserve the transport or size error.
      });
      throw error;
    } finally {
      reader.releaseLock();
    }
  }
  if (size !== null && total !== size) throw new ListFault("length", `${url}: received ${total} B, expected ${size} B`);
  if (fixed !== null) return fixed;
  const bytes = new Uint8Array(total);
  for (let offset = 0; offset < total; offset += BLOCK_BYTES) bytes.set(blocks[offset / BLOCK_BYTES]!.subarray(0, total - offset), offset);
  return bytes;
}

type HttpContext = Pick<AdapterContext, "fetch" | "now" | "userAgent"> & { readonly capturedAt?: (url: string) => string | null };

export async function fetchExact(ctx: HttpContext, url: string, limit: number): Promise<RawFile | null> {
  const signal = AbortSignal.timeout(DEADLINE_MS);
  try {
    const headers = { "user-agent": ctx.userAgent, "accept-encoding": "identity" };
    const response = await ctx.fetch(url, { headers, redirect: "manual", signal });
    if (response.status !== 200) {
      await discardBody(response.body);
      if (response.status === 404) return null;
      throw new ListFault("http", `${url}: expected HTTP 200, received ${response.status}`);
    }
    const raw = await readBody(response, url, limit);
    const capturedAt = ctx.capturedAt?.(url) ?? null;
    if (capturedAt !== null && !isIsoUtc(capturedAt)) throw new ListFault("date", `${url}: invalid response capture timestamp`);
    return { url, raw, sha256: await sha256Hex(raw), fetchedAt: ctx.now, ...(capturedAt === null ? {} : { capturedAt }) };
  } catch (error) {
    if (error instanceof ListFault) throw error;
    throw new ListFault(signal.aborted ? "timeout" : "http", `${url}: the file read did not finish`, { cause: error });
  }
}
