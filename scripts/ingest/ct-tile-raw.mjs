// Bind the reusable raw capture verifier to named CT tiles. The caller holds the
// list pin, coordinates, entry intervals and original wire identities.
import { readPinnedTile, resolvePinnedTile, TILE_WIRE_BYTES } from '../../adapters/ct-tiles/src/index.ts';
import { LOG_LIST_URL } from '../ghcr/ref-inputs.mjs';
import { RAW_MEMBER_LIMITS, verifyRawMembers, verifyRawMembersOci, writeRawMembers } from './raw-members.mjs';

function byLog(a, b) {
  if (a.log_id === b.log_id) return 0;
  return a.log_id < b.log_id ? -1 : 1;
}

function byTile(a, b) {
  return byLog(a, b) || a.tile - b.tile || a.width - b.width;
}

function capture({ directory, source, window, list, psl, tiles, limits }) {
  if (typeof list?.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(list.sha256)) throw new Error('CT raw capture requires a full Chrome list SHA-256');
  if (!Array.isArray(tiles) || tiles.length === 0 || tiles.length > RAW_MEMBER_LIMITS.maxMembers) throw new Error('CT raw capture has an invalid tile count');
  const members = tiles.map(({ logId, tile, width, usedStart, usedEnd, length, sha256 }) => {
    const request = { logId, tile, width };
    const { log, url, entryStart, entryEnd } = resolvePinnedTile(list, request);
    if (log.source !== source) throw new Error('CT raw member operator differs from the capture source');
    if (!Number.isSafeInteger(usedStart) || !Number.isSafeInteger(usedEnd) || usedStart < entryStart || usedEnd > entryEnd || usedStart >= usedEnd)
      throw new Error('CT raw member consumed interval lies outside its tile');
    return {
      length,
      sha256,
      fields: {
        log_id: log.id,
        tile,
        width,
        url,
        encoding: 'gzip',
        ct_list_sha256: list.sha256,
        entry_start: entryStart,
        entry_end: entryEnd,
        used_start: usedStart,
        used_end: usedEnd,
      },
    };
  });
  // Each log, tile and width identifies one wire representation.
  members.sort((a, b) => byTile(a.fields, b.fields));
  for (let i = 1; i < members.length; i += 1) {
    if (byTile(members[i - 1].fields, members[i].fields) === 0) throw new Error('CT raw capture repeats a tile member');
  }
  // Different widths can cover disjoint clips of the same tile in either order.
  const consumed = members.map(({ fields }) => fields).sort((a, b) => byLog(a, b) || a.used_start - b.used_start);
  for (let i = 1; i < consumed.length; i += 1) {
    const before = consumed[i - 1];
    const after = consumed[i];
    if (before.log_id === after.log_id && before.used_end > after.used_start) throw new Error('CT raw capture repeats a consumed log entry');
  }

  const requestOf = ({ log_id, tile, width }) => ({ logId: log_id, tile, width });
  const read = (member, get) => readPinnedTile(list, requestOf(member), psl, get, member.sha256);
  return {
    directory,
    source,
    window,
    members,
    limits: { ...limits, maxMemberBytes: Math.min(limits?.maxMemberBytes ?? TILE_WIRE_BYTES, TILE_WIRE_BYTES) },
    async inspectMember(member, bytes) {
      await read(member, async () => new Response(bytes, { headers: { 'content-type': 'application/jsonl', 'content-encoding': 'gzip', 'content-length': String(bytes.length) } }));
    },
    async openMember(member, get) {
      const { raw } = await read(member, get);
      return raw.chunks;
    },
  };
}

export async function writeCtTileRaw({ get, ...options }) {
  if (typeof get !== 'function') throw new Error('CT raw capture requires an explicit wire reader');
  const { openMember, ...spec } = capture(options);
  return writeRawMembers({ ...spec, openMember: (member) => openMember(member, get) });
}

export async function verifyCtTileRaw(options) {
  return verifyRawMembers(capture(options));
}

export async function verifyCtTileRawOci({ digest, ...options }) {
  const { directory, openMember, ...spec } = capture(options);
  return verifyRawMembersOci({ ...spec, digest, adapter: 'ct-tiles', parser: 'ct-tiles/1', url: LOG_LIST_URL });
}
