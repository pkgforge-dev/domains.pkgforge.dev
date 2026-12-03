import { Sha256 } from "@domains/pack";
import type { LogList, TileSource } from "./log-list.ts";

// C2SP Static CT RFC6962 checkpoints use a Signed Tree Head inside a
// signed-note envelope. The RFC6962 signature excludes the origin line.
const MAX_NOTE_BYTES = 128 * 1024;
const MAX_SIGNATURES = 16;
const MAX_TIME_MS = 8_640_000_000_000_000n;
const SIGNATURE_TYPE = 0x05;
const HASH_SHA256 = 4;
const SIGNATURE_ECDSA = 3;
const TREE_HASH = 1;
const EMPTY_ROOT = "47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=";
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
const SIGNATURE_LINE = /^— ([^\p{White_Space}+]+) ([A-Za-z0-9+/]+={0,2})$/u;
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

interface Profile {
  readonly origin: string;
  readonly source: TileSource;
  readonly monitoringUrl: string;
  readonly keyId: string;
}

// The same origin string is used as the expected note key name. A new log
// needs an explicit identity, independent of its standing in the list.
const PROFILES: ReadonlyMap<string, Profile> = new Map([
  [
    "jspHC6zeavOiBrCkeoS3Rv4fxr+VPiXmm07kAkjzxug=",
    { origin: "log.sycamore.ct.letsencrypt.org/2027h1", source: "ct-le", monitoringUrl: "https://mon.sycamore.ct.letsencrypt.org/2027h1/", keyId: "99b1d7d2" },
  ],
  [
    "WW5sM4aUsllyolbIoOjdkEp26Ag92oc7AQg4KBQ87lk=",
    { origin: "tuscolo2027h1.sunlight.geomys.org", source: "ct-geomys", monitoringUrl: "https://tuscolo2027h1.skylight.geomys.org/", keyId: "72e2536d" },
  ],
  ["Gouda43XkdHNBUnttgNV1ga2T60w23H+eI8Px8j7xLE=", { origin: "gouda2027h1.log.ct.ipng.ch", source: "ct-ipng", monitoringUrl: "https://gouda2027h1.mon.ct.ipng.ch/", keyId: "4624c84c" }],
]);

export interface SignedCheckpoint {
  readonly logId: string;
  readonly origin: string;
  readonly keyId: string;
  readonly treeSize: number;
  readonly rootHash: string;
  readonly timestampMs: number;
  readonly timestamp: string;
}

function decodeBase64(value: string, what: string) {
  if (!BASE64.test(value) || value.length % 4 !== 0) throw new Error(`checkpoint ${what} is not canonical base64`);
  const decoded = atob(value);
  if (btoa(decoded) !== value) throw new Error(`checkpoint ${what} is not canonical base64`);
  return Uint8Array.from(decoded, (char) => char.charCodeAt(0));
}

function keyOf(list: LogList, logId: string, profile: Profile) {
  const log = list.select(logId);
  const key = log.checkpointKey;
  if (log.source !== profile.source || log.monitoringUrl !== profile.monitoringUrl || key?.submissionUrl !== `https://${profile.origin}/`) {
    throw new Error("checkpoint log endpoints differ from the pinned identity");
  }
  // A P-256 SPKI has 91 bytes, represented by 124 base64 characters.
  if (key.spki.length !== 124) throw new Error("checkpoint key must be a P-256 SPKI");
  const spki = decodeBase64(key.spki, "public key");
  const hash = new Sha256();
  hash.update(spki);
  const idBytes = hash.digest();
  if (btoa(String.fromCharCode(...idBytes)) !== logId) throw new Error("checkpoint public key does not match the pinned log ID");
  const id = new Sha256();
  id.update(encoder.encode(`${profile.origin}\n`));
  id.update(Uint8Array.of(SIGNATURE_TYPE));
  id.update(idBytes);
  if (id.hex().slice(0, 8) !== profile.keyId) throw new Error("checkpoint key ID does not match the pinned log identity");
  return crypto.subtle.importKey("spki", spki, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
}

function parseNote(bytes: Uint8Array, profile: Profile) {
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_NOTE_BYTES) throw new Error("checkpoint has an invalid byte length");
  const text = decoder.decode(bytes);
  if (/[\u0000-\u0009\u000b-\u001f]/u.test(text)) throw new Error("checkpoint contains an ASCII control character");
  const lines = text.split("\n");
  const [origin, size, rootHash, blank] = lines;
  if (origin !== profile.origin) throw new Error("checkpoint origin differs from the pinned origin");
  if (blank !== "" || lines.at(-1) !== "" || lines.length < 6 || lines.length > 5 + MAX_SIGNATURES) throw new Error("checkpoint has an invalid signed-note envelope");
  if (size === undefined || !/^(0|[1-9][0-9]{0,15})$/.test(size) || !Number.isSafeInteger(Number(size))) throw new Error("checkpoint tree size is not a safe canonical integer");
  const treeSize = Number(size);
  if (rootHash === undefined || rootHash.length !== 44 || (treeSize === 0 && rootHash !== EMPTY_ROOT)) throw new Error("checkpoint has an invalid SHA-256 root");
  const root = decodeBase64(rootHash, "root");
  if (root.byteLength !== 32) throw new Error("checkpoint has an invalid SHA-256 root");
  const seen = new Set<string>();
  let matching: Uint8Array | undefined;
  for (const line of lines.slice(4, -1)) {
    const match = SIGNATURE_LINE.exec(line);
    if (match === null) throw new Error("checkpoint has an invalid signature line");
    const name = match[1]!;
    const signature = decodeBase64(match[2]!, "signature");
    if (signature.length < 5) throw new Error("checkpoint signature has no key ID or signature body");
    const id = new DataView(signature.buffer).getUint32(0).toString(16).padStart(8, "0");
    // A space cannot occur in a signer name. Uniqueness applies to the
    // entire checkpoint, including signatures for keys we do not verify.
    const tuple = `${name} ${id}`;
    if (seen.has(tuple)) throw new Error("checkpoint repeats a signature key name and ID");
    seen.add(tuple);
    if (name === profile.origin && id === profile.keyId) matching = signature;
  }
  if (matching === undefined) throw new Error("checkpoint has no signature for the pinned origin and key ID");
  return { treeSize, rootHash, root, signature: matching };
}

// TLS encodes ECDSA signatures as DER. Web Crypto expects fixed-width r || s.
function p256Signature(der: Uint8Array) {
  const fault = () => new Error("checkpoint has an invalid DER ECDSA signature");
  if (der.length < 8 || der.length > 72 || der[0] !== 0x30 || der[1] !== der.length - 2) throw fault();
  const raw = new Uint8Array(64);
  let at = 2;
  for (const start of [0, 32]) {
    const length = der[at + 1] ?? 0;
    if (der[at] !== 0x02 || length < 1 || length > 33 || at + 2 + length > der.length) throw fault();
    const value = der.subarray(at + 2, at + 2 + length);
    if (value[0]! >= 0x80 || (value[0] === 0 && (length === 1 || value[1]! < 0x80))) throw fault();
    const unsigned = value[0] === 0 ? value.subarray(1) : value;
    if (unsigned.length > 32) throw fault();
    raw.set(unsigned, start + 32 - unsigned.length);
    at += 2 + length;
  }
  if (at !== der.length) throw fault();
  return raw;
}

async function verifyTreeHead(signature: Uint8Array, key: CryptoKey, treeSize: number, root: Uint8Array) {
  if (signature.length < 16) throw new Error("checkpoint has a truncated RFC6962 signature");
  const envelope = new DataView(signature.buffer, signature.byteOffset, signature.byteLength);
  const time = envelope.getBigUint64(4);
  if (time > MAX_TIME_MS) throw new Error("checkpoint timestamp is outside the representable UTC range");
  if (signature[12] !== HASH_SHA256 || signature[13] !== SIGNATURE_ECDSA || envelope.getUint16(14) !== signature.length - 16) {
    throw new Error("checkpoint has an invalid TLS signature algorithm or length");
  }
  const signed = new Uint8Array(50);
  const input = new DataView(signed.buffer);
  // Byte zero is RFC6962 v1. The other fields use network byte order.
  signed[1] = TREE_HASH;
  input.setBigUint64(2, time);
  input.setBigUint64(10, BigInt(treeSize));
  signed.set(root, 18);
  const raw = p256Signature(signature.subarray(16));
  if (!(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, raw, signed))) throw new Error("checkpoint tree head signature does not verify");
  return Number(time);
}

export async function verifyCheckpoint(list: LogList, logId: string, bytes: Uint8Array): Promise<SignedCheckpoint> {
  const profile = PROFILES.get(logId);
  if (profile === undefined) throw new Error("checkpoint log identity is outside the supported catalog");
  const note = parseNote(bytes, profile);
  const key = await keyOf(list, logId, profile);
  const timestampMs = await verifyTreeHead(note.signature, key, note.treeSize, note.root);
  return { logId, origin: profile.origin, keyId: profile.keyId, treeSize: note.treeSize, rootHash: note.rootHash, timestampMs, timestamp: new Date(timestampMs).toISOString() };
}
