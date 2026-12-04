// Offline DOM-032 reference validation, independent of root readers and writers.
import { artifactType, DIGEST, GhcrError, MANIFEST_MAX_BYTES, parseManifest, repoOf, sha256Digest, TITLE } from "@domains/ghcr";
import { RootError } from "./errors.ts";
import type { Blob, RootJson } from "./root.ts";

export const QUERY_EVIDENCE_FORMAT = "domains.query-evidence-ref.v1";
export const QUERY_EVIDENCE_REPO = repoOf("ref");
export const QUERY_EVIDENCE_TITLE = "query-evidence.json";
export const QUERY_EVIDENCE_MEDIA_TYPE = "application/json";
export const QUERY_EVIDENCE_MAX_BYTES = 2 * 1024 * 1024;

const OCI_MANIFEST = "application/vnd.oci.image.manifest.v1+json";
const SHA256_ANNOTATION = "dev.pkgforge.domains.sha256";

interface QueryEvidenceReference {
  readonly format: typeof QUERY_EVIDENCE_FORMAT;
  readonly manifest: string;
  readonly blob: Blob;
}

function refuse(message: string): never {
  throw new RootError("schema", `query_evidence: ${message}`);
}

function fields(value: unknown, keys: readonly string[], at: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) refuse(`${at} is not an object`);
  if (Object.keys(value).length !== keys.length || keys.some((key) => !Object.hasOwn(value, key))) refuse(`${at} has missing or unknown fields`);
  return value as Record<string, unknown>;
}

function isDigest(value: unknown): value is string {
  return typeof value === "string" && value.length === 71 && DIGEST.test(value);
}

// GHCR has already validated UTF-8 and JSON syntax. Only a member name can
// be followed by a colon. Braces outside strings delimit the name sets, even
// when the objects nest inside arrays. The manifest cap bounds the scan.
function checkUniqueNames(bytes: Uint8Array): void {
  const text = new TextDecoder().decode(bytes);
  const objects: Set<string>[] = [];
  for (let i = 0; i < text.length; i += 1) {
    const token = text[i];
    if (token === "{") objects.push(new Set());
    if (token === "}") objects.pop();
    if (token !== '"') continue;

    const start = i;
    for (i += 1; text[i] !== '"'; i += 1) {
      if (text[i] === "\\") i += 1;
    }
    let next = i + 1;
    while (/[ \t\r\n]/.test(text.charAt(next))) next += 1;
    if (text[next] !== ":") continue;
    const names = objects[objects.length - 1];
    const name: string = JSON.parse(text.slice(start, i + 1));
    if (names.has(name)) refuse("the manifest repeats an object member");
    names.add(name);
  }
}

// The root already passed validateRoot. A writer may only adopt this field
// together with validation of its evidence against the prospective root.
export function queryEvidenceReference(root: RootJson): QueryEvidenceReference | null {
  const field = Object.getOwnPropertyDescriptor(root, "query_evidence");
  if (field === undefined) return null;
  const value: unknown = field.value;
  const { format, manifest, blob } = fields(value, ["format", "manifest", "blob"], "reference");
  if (format !== QUERY_EVIDENCE_FORMAT || !isDigest(manifest)) refuse("the reference needs the supported format and an immutable manifest digest");
  const { digest, size } = fields(blob, ["digest", "size"], "blob descriptor");
  if (!isDigest(digest) || typeof size !== "number" || !Number.isSafeInteger(size) || size < 1 || size > QUERY_EVIDENCE_MAX_BYTES) {
    refuse(`the blob needs a digest and a size of 1 to ${QUERY_EVIDENCE_MAX_BYTES} B`);
  }
  return Object.freeze({ format, manifest, blob: Object.freeze({ digest, size }) });
}

export async function checkQueryEvidenceManifest(reference: QueryEvidenceReference, repo: string, bytes: Uint8Array): Promise<void> {
  if (repo !== QUERY_EVIDENCE_REPO) refuse("the manifest must come from ref");
  if (bytes.byteLength === 0 || bytes.byteLength > MANIFEST_MAX_BYTES) refuse(`the manifest needs 1 to ${MANIFEST_MAX_BYTES} B`);
  const held = new Uint8Array(bytes);
  if ((await sha256Digest(held)) !== reference.manifest) refuse("the manifest digest disagrees with the reference");
  let manifest: ReturnType<typeof parseManifest>;
  try {
    manifest = parseManifest(held, "the query evidence manifest");
  } catch (error) {
    if (error instanceof GhcrError) refuse(error.message);
    throw error;
  }
  checkUniqueNames(held);
  if (manifest.mediaType !== OCI_MANIFEST || manifest.artifactType !== artifactType("ref") || manifest.config === undefined || manifest.manifests !== undefined) {
    refuse("the manifest is not a ref OCI image manifest");
  }
  if (manifest.layers?.length !== 1) refuse("the manifest must have one layer");
  const [layer] = manifest.layers;
  const { digest, size } = reference.blob;
  if (layer.annotations?.[TITLE] !== QUERY_EVIDENCE_TITLE || layer.mediaType !== QUERY_EVIDENCE_MEDIA_TYPE || layer.digest !== digest || layer.size !== size) {
    refuse("the layer title, media type, digest or size disagrees with the reference");
  }
  if (manifest.annotations?.[SHA256_ANNOTATION] !== digest.slice("sha256:".length)) refuse("the manifest SHA-256 annotation disagrees with the layer");
}
