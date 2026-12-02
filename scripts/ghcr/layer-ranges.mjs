import { GhcrError } from '@domains/ghcr';
import { readPaused } from './rate.mjs';

const RANGE_BYTES = 1024 * 1024;

// The shared reader checks the range body and its Content-Range endpoints.
// Recovery also needs the full blob length to agree with the OCI descriptor.
export async function* layerRanges(reader, repo, { digest, size }, title) {
  for (let start = 0; start < size; start += RANGE_BYTES) {
    const end = Math.min(start + RANGE_BYTES, size);
    const range = await readPaused(`layer ${title} bytes ${start} to ${end - 1}`, () => reader.readRange(repo, digest, start, end));
    if (range.size !== size) throw new GhcrError('integrity', `layer ${title} reports a different total length`);
    yield range.bytes;
  }
}
