// One HTTP request per tag attempt. ORAS can retry a tag PUT internally,
// bypassing the caller's authenticated preflight between attempts.
import { createHash } from 'node:crypto';
import { request as httpsRequest } from 'node:https';
import { NAMESPACE, REGISTRY_HOST, repoOf } from '../../packages/ghcr/src/layout.ts';
import { DIGEST, MANIFEST_LIMIT_BYTES, TOKEN_MAX_BYTES } from '../../packages/ghcr/src/reader.ts';
import { PushFault, READ_TIMEOUT_S } from '../ghcr/push.mjs';
import { USER_AGENT } from '../lib/user-agent.mjs';

const REPOSITORY = repoOf('obs');
const REGISTRY = `https://${REGISTRY_HOST}`;
const TAG = /^thc-rdns\.\d{4}(?:0[1-9]|1[0-2])(?:\.[0-9a-f]{12})?(?:\.c\d{2})?$/;
const BEARER = /^[A-Za-z0-9._~+/-]+=*$/;
const MEDIA_TYPE = 'application/vnd.oci.image.manifest.v1+json';
const WORKFLOW = `${NAMESPACE}/.github/workflows/rev-monthly.yml@refs/heads/main`;

export function checkMonthlyWriter(env) {
  if (env.GITHUB_ACTIONS !== 'true' || env.GITHUB_REPOSITORY !== NAMESPACE || env.GITHUB_REF !== 'refs/heads/main' || env.GITHUB_WORKFLOW_REF !== WORKFLOW) {
    throw new PushFault('monthly writes require rev-monthly.yml on this repository’s main branch');
  }
  if (!env.GITHUB_ACTOR || !env.REGISTRY_TOKEN) throw new PushFault('monthly writes need the workflow actor and its registry credential');
}

async function responseOf(response, maxBytes) {
  const { statusCode: status, headers } = response;
  if (status !== 200 || maxBytes === 0) {
    // Status and digest are all a PUT needs. Never retain an error body or
    // follow any Location, including one in the authorization response.
    response.destroy();
    return { status, digest: headers['docker-content-digest'] };
  }
  let size = 0;
  const parts = [];
  for await (const bytes of response) {
    size += bytes.length;
    if (size > maxBytes) return { status };
    parts.push(bytes);
  }
  return { status, body: Buffer.concat(parts, size) };
}

function requestOnce(url, { method, authorization, body, signal, maxBytes = 0, request }) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(READ_TIMEOUT_S * 1000)]);
  const headers = { authorization, 'user-agent': USER_AGENT };
  if (body) {
    headers['content-type'] = MEDIA_TYPE;
    headers['content-length'] = String(body.length);
  }
  return new Promise((resolve, reject) => {
    const outgoing = request(url, { method, headers, signal: deadline, agent: false }, (response) => {
      responseOf(response, maxBytes).then(resolve, reject);
    });
    outgoing.once('error', reject);
    outgoing.end(body);
  });
}

function bearerOf(body) {
  let payload;
  try {
    payload = JSON.parse(body?.toString('utf8'));
  } catch {
    throw new PushFault('monthly registry authorization returned invalid JSON');
  }
  const token = payload?.token ?? payload?.access_token;
  if (typeof token !== 'string' || !BEARER.test(token) || (payload.token != null && payload.access_token != null && payload.token !== payload.access_token)) {
    throw new PushFault('monthly registry authorization returned an invalid bearer credential');
  }
  return token;
}

// Exchange only the workflow's own credential and only at the fixed GHCR
// realm, for the monthly repository scope. The returned closure seals the
// scoped bearer and performs exactly one request when the caller's guard passes.
export async function authorizeMonthlyBind({ env, signal, request = httpsRequest }) {
  checkMonthlyWriter(env);
  const endpoint = new URL('/token', REGISTRY);
  endpoint.searchParams.set('service', REGISTRY_HOST);
  endpoint.searchParams.set('scope', `repository:${REPOSITORY}:pull,push`);
  const authorization = `Basic ${Buffer.from(`${env.GITHUB_ACTOR}:${env.REGISTRY_TOKEN}`).toString('base64')}`;
  let auth;
  signal.throwIfAborted();
  try {
    auth = await requestOnce(endpoint, { method: 'GET', authorization, signal, maxBytes: TOKEN_MAX_BYTES, request });
  } catch {
    signal.throwIfAborted();
    throw new PushFault('monthly registry authorization request failed');
  }
  signal.throwIfAborted();
  if (auth.status === 429) return null;
  if (auth.status !== 200) throw new PushFault(`monthly registry authorization returned HTTP ${auth.status}`);
  const bearer = bearerOf(auth.body);
  let used = false;
  return async (tag, { bytes, digest }) => {
    if (used) throw new PushFault('monthly bind authorization has already been used');
    if (!TAG.test(tag) || !DIGEST.test(digest) || !(bytes instanceof Uint8Array) || bytes.length === 0 || bytes.length > MANIFEST_LIMIT_BYTES) {
      throw new PushFault('invalid monthly manifest bind target or body');
    }
    if (digest !== `sha256:${createHash('sha256').update(bytes).digest('hex')}`) throw new PushFault('monthly manifest bind bytes differ from the expected digest');
    const endpoint = new URL(`/v2/${REPOSITORY}/manifests/${tag}`, REGISTRY);
    signal.throwIfAborted();
    used = true;
    let result;
    try {
      result = await requestOnce(endpoint, { method: 'PUT', authorization: `Bearer ${bearer}`, body: bytes, signal, request });
    } catch {
      signal.throwIfAborted();
      return { uncertain: 'request failed' };
    }
    signal.throwIfAborted();
    const { status } = result;
    if (status === 429) return { limited: true };
    if (status === 408 || (status >= 500 && status <= 599)) return { uncertain: `HTTP ${status}` };
    if (status !== 201) throw new PushFault(`monthly registry bind returned HTTP ${status}`);
    if (result.digest !== digest) throw new PushFault('monthly registry bind returned an unexpected manifest digest');
    return { bound: true };
  };
}
