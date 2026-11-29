import { ListFault } from "./http.ts";

const MAX_LINE_BYTES = 1024;
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export function* listLines(raw: Uint8Array): Iterable<string> {
  let at = raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf ? 3 : 0;
  while (at < raw.length) {
    const lf = raw.indexOf(10, at);
    const next = lf === -1 ? raw.length : lf;
    const end = lf !== -1 && raw[next - 1] === 13 ? next - 1 : next;
    if (end - at > MAX_LINE_BYTES) throw new ListFault("line", `a feed line exceeds ${MAX_LINE_BYTES} B`);
    let text: string;
    try {
      text = decoder.decode(raw.subarray(at, end));
    } catch (error) {
      throw new ListFault("encoding", "a feed line is not valid UTF-8", { cause: error });
    }
    if (/[\u0000-\u001f\u007f\ufeff]/.test(text)) throw new ListFault("line", "a feed line contains a control character or misplaced BOM");
    yield text;
    at = next + 1;
  }
}
