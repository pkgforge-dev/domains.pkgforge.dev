export function isNonnegativeSafeInteger(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

// Compaction can leave holes, including a missing head or tail, inside the
// original envelope. Both decoders check bounds and strict order.
export function lastBatchOffset(base: number, delta: number): number | null {
  const last = base + delta;
  return isNonnegativeSafeInteger(base) && isNonnegativeSafeInteger(delta) && Number.isSafeInteger(last) ? last : null;
}

export function validBatchRecordOffset(offset: number, previous: number, last: number): boolean {
  return isNonnegativeSafeInteger(offset) && offset > previous && offset <= last;
}
