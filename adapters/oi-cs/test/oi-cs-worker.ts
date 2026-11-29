import { type Cursor, HARNESS_USER_AGENT, memoryWriter, parseTcpRecording, replayConnect } from "@domains/adapter";
import { loadPsl } from "@domains/names";
import { run } from "../src/index.ts";

export default {
  async fetch(request: Request): Promise<Response> {
    const data = (await request.json()) as { psl: string; recording: unknown; now: string; cursor: Cursor };
    const recordings = [parseTcpRecording(data.recording, "fixture")];
    const replay = replayConnect(recordings);
    const writer = memoryWriter();
    const result = await run(data.cursor, { now: data.now, psl: await loadPsl(data.psl), userAgent: HARNESS_USER_AGENT, connect: replay.connect, fetch, writer });
    return Response.json({ result, misses: replay.misses });
  },
};
