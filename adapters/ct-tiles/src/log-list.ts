import { isIsoUtc } from "@domains/adapter";
import { Sha256 } from "@domains/pack";

export const LOG_LIST_MAX_BYTES = 4 * 1024 * 1024;
export const SOURCE_BITS = Object.freeze({ "ct-le": 5, "ct-geomys": 6, "ct-ipng": 7 });
export type TileSource = keyof typeof SOURCE_BITS;

const OPERATOR_POLICY = {
  "Let's Encrypt": { source: "ct-le", host: /^mon\.[a-z0-9-]+\.ct\.letsencrypt\.org$/, path: /^\/20\d{2}h[12]\/$/ },
  Geomys: { source: "ct-geomys", host: /^[a-z0-9-]+\.skylight\.geomys\.org$/, path: /^\/$/ },
  "IPng Networks": { source: "ct-ipng", host: /^[a-z0-9-]+\.mon\.ct\.ipng\.ch$/, path: /^\/$/ },
} as const;
const KNOWN_STATES = new Set(["pending", "qualified", "usable", "readonly", "retired", "rejected"]);

type Policy = (typeof OPERATOR_POLICY)[keyof typeof OPERATOR_POLICY];
type Dict = Readonly<Record<string, unknown>>;
const isObject = (value: unknown): value is Dict => typeof value === "object" && value !== null && !Array.isArray(value);

interface Log {
  readonly id: string;
  readonly source: TileSource;
  readonly monitoringUrl: string;
  readonly checkpointKey?: Readonly<{ submissionUrl: string; spki: string }>;
}

export interface LogList {
  readonly sha256: string;
  select(logId: string): Log;
}

function isSha256Base64(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9+/]{43}=$/.test(value) && btoa(atob(value)) === value;
}

function stateOf(state: unknown): string {
  if (!isObject(state) || Object.keys(state).length !== 1) throw new Error("CT tiled log must have one Chrome state");
  const [name, change] = Object.entries(state)[0]!;
  if (!KNOWN_STATES.has(name)) throw new Error("CT tiled log has an unknown Chrome state");
  if (!isObject(change) || !isIsoUtc(change.timestamp)) throw new Error(`CT ${name} state requires a valid UTC timestamp`);
  if (name === "readonly") {
    const head = change.final_tree_head;
    if (!isObject(head) || typeof head.tree_size !== "number" || !Number.isSafeInteger(head.tree_size) || head.tree_size < 0 || !isSha256Base64(head.sha256_root_hash))
      throw new Error("CT readonly state requires a valid final tree head");
  }
  return name;
}

function monitoringUrl(value: unknown, policy: Policy): string {
  if (typeof value !== "string" || !value.startsWith("https://")) throw new Error("CT monitoring URL must use HTTPS");
  const url = new URL(value);
  if (!policy.host.test(url.hostname) || !policy.path.test(url.pathname) || value !== `https://${url.hostname}${url.pathname}`)
    throw new Error(`CT monitoring URL is outside the ${policy.source} policy`);
  return url.href;
}

export function verifyLogList(bytes: Uint8Array, expectedSha256: string): LogList {
  if (!/^[0-9a-f]{64}$/.test(expectedSha256)) throw new Error("CT list requires a full lowercase SHA-256 pin");
  if (bytes.byteLength === 0 || bytes.byteLength > LOG_LIST_MAX_BYTES) throw new Error("CT list has an invalid byte length");
  const hash = new Sha256();
  hash.update(bytes);
  if (hash.hex() !== expectedSha256) throw new Error("CT list bytes do not match the SHA-256 pin");
  const list: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes));
  if (!isObject(list) || typeof list.version !== "string" || !Array.isArray(list.operators)) throw new Error("CT list is missing its Chrome v3 metadata");
  const seen = new Set<string>();
  const logs = new Map<string, Log>();
  const endpoints = new Set<string>();
  for (const operator of list.operators) {
    if (!isObject(operator) || typeof operator.name !== "string") throw new Error("CT list has an invalid operator");
    const policy = Object.hasOwn(OPERATOR_POLICY, operator.name) ? OPERATOR_POLICY[operator.name as keyof typeof OPERATOR_POLICY] : undefined;
    const tiled = operator.tiled_logs ?? [];
    if (!Array.isArray(tiled)) throw new Error("CT list has an invalid tiled log list");
    for (const log of tiled) {
      if (!isObject(log) || !isSha256Base64(log.log_id) || seen.has(log.log_id)) throw new Error("CT list has an invalid or repeated tiled log ID");
      seen.add(log.log_id);
      if (policy === undefined) continue;
      const state = stateOf(log.state);
      if (state !== "usable" && state !== "qualified") continue;
      const url = monitoringUrl(log.monitoring_url, policy);
      if (endpoints.has(url)) throw new Error("CT list repeats an eligible monitoring endpoint");
      endpoints.add(url);
      // Chrome's temporal_interval describes certificate expiry. Names tiles
      // carry the log event time and the two intervals have different uses.
      const checkpointKey = typeof log.submission_url === "string" && typeof log.key === "string" ? Object.freeze({ submissionUrl: log.submission_url, spki: log.key }) : undefined;
      logs.set(log.log_id, Object.freeze({ id: log.log_id, source: policy.source, monitoringUrl: url, ...(checkpointKey === undefined ? {} : { checkpointKey }) }));
    }
  }
  return Object.freeze({
    sha256: expectedSha256,
    select(logId: string): Log {
      if (!isSha256Base64(logId)) throw new Error("CT log ID must be canonical base64 for 32 bytes");
      const log = logs.get(logId);
      if (log === undefined) throw new Error("CT log ID is absent or ineligible in the pinned list");
      return log;
    },
  });
}
