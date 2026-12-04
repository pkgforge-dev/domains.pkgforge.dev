// Inspect the DOM-029 October bridge through Week 48 repair against saved
// immutable metadata. A matching snapshot and proposals leave body evidence due.
import { createHash } from 'node:crypto';
import { readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { dayOf, QUARANTINED_INPUTS_ANNOTATION } from '@domains/compact';
import { DIGEST, MANIFEST_LIMIT_BYTES, parseTierTag } from '@domains/ghcr';
import { validatePack, validateRoot } from '@domains/root';
import { parseArgs, repeatedFlag } from '../lib/args.mjs';
import { Fault, LAYER_MAX_BYTES, readRootJson, UsageError } from '../root/lib.mjs';
import { checkedArchiveManifest } from './history-collect.mjs';
import { auditFeedScope, replayOverlays } from './history-plan.mjs';

const DATASETS = ['domains', 'feed'];
const WEEKS = ['2026-11-02', '2026-11-09', '2026-11-16', '2026-11-23', '2026-11-30'].map((date) => `${date}T00:00:00Z`);
const BRIDGE = { start: '2026-10-27T00:00:00Z', end: WEEKS[0] };
const GAPS = ['2026-10-04', '2026-10-09', '2026-11-18'];
const QUARANTINED = 'sha256:9080288d595236704b3936ce25e1ecf64e30a453e38a21c4d19147a34b835c90';
const overlaps = (a, b) => a.start < b.end && b.start < a.end;
const inside = (a, b) => a.start >= b.start && a.end <= b.end;
const same = (a, b) => isDeepStrictEqual(a, b);
const need = (ok, message) => {
  if (!ok) throw new Fault(message);
};
const identity = ({ repo, tag, manifest, tier, span }) => ({ repo, tag, manifest, tier, span });
const digestOf = (bytes) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;

function* days({ start, end }) {
  for (let day = dayOf(start.slice(0, 10)); day.start < end; day = dayOf(day.end.slice(0, 10))) yield { start: day.start, end: day.end };
}
const datesOf = (span) => [...days(span)].map(({ start }) => start.slice(0, 10));

async function pinnedRoot({ digest, manifestBytes, rootBytes }) {
  // This reader can only return the supplied bytes. readRootJson rehashes the
  // immutable OCI manifest and checks the root.json layer against it.
  const { root } = await readRootJson({ getManifest: () => ({ bytes: manifestBytes }) }, digest, {}, { localBytes: rootBytes });
  return { digest, root: validateRoot(root) };
}

function original(packs, tier, span, label) {
  const found = packs.filter((pack) => pack.tier !== 'seg' && overlaps(pack.span, span));
  need(found.length === 1 && found[0].tier === tier && same(found[0].span, span), `${label}: expected the complete live ${tier} original`);
  return found[0];
}

function scopeOf(basis, parent) {
  const prefix = (root) => root.datasets.domains.filter((pack) => pack.span.end <= WEEKS[3]);
  need(
    [basis, parent].every((root) => DATASETS.every((dataset) => Array.isArray(root.datasets[dataset]))),
    'expected both domains and feed in each pinned root',
  );
  need(parent.root_seq > basis.root_seq && parent.created >= basis.created, 'the retained parent must follow the build basis');
  need(parent.psl === basis.psl && same(parent.corpus_since, basis.corpus_since), 'the PSL or corpus start changed since the build basis');
  need(same(parent.gaps, basis.gaps) && GAPS.every((date) => parent.gaps['thc-ct']?.includes(date)), 'the named THC gaps changed or are missing');
  const quarantine = parent.datasets.domains.find((pack) => pack.manifest === QUARANTINED);
  const quarantineDay = dayOf('2026-11-19');
  need(
    quarantine?.quarantine === true && quarantine.span.start === quarantineDay.start && quarantine.span.end === quarantineDay.end && quarantine.sources.includes('thc-ct'),
    'the original November 19 quarantine is missing or changed',
  );
  need(same(prefix(parent), prefix(basis)), 'the earlier domains prefix or a Week 45–47 original or overlay changed');

  const { allFeed, span, downstream } = auditFeedScope(parent);
  const overlaysByDay = replayOverlays(parent.datasets.domains, { start: BRIDGE.start, end: span.end });
  function unit(dataset, pack) {
    const overlays = dataset === 'domains' ? datesOf(pack.span).flatMap((date) => overlaysByDay.get(date) ?? []) : [];
    return { dataset, old: [pack, ...overlays] };
  }
  function targets(tier, span, label, unchanged) {
    return DATASETS.map((dataset) => {
      const old = original(parent.datasets[dataset], tier, span, `${label} ${dataset}`);
      if (unchanged || dataset === 'domains') {
        need(same(original(basis.datasets[dataset], tier, span, `${label} basis ${dataset}`), old), `${label} ${dataset}: the frozen original changed`);
      }
      return unit(dataset, old);
    });
  }

  const bridge = [...days(BRIDGE)].flatMap((day) => targets('d', day, 'October bridge', true));
  const weeks = WEEKS.slice(0, -1).map((start, i) => targets('w', { start, end: WEEKS[i + 1] }, `Week ${45 + i}`, i !== 3));
  const week48 = weeks[3][1].old[0].span;
  const week48Carries = [...days(week48)].map((day) => original(basis.datasets.feed, 'd', day, 'Week 48 frozen daily carry'));
  const tail = { start: WEEKS[4], end: span.end };
  const exactTail = DATASETS.flatMap((dataset) => {
    const exact = dataset === 'feed' ? allFeed.slice(0, allFeed.length - downstream.length) : parent.datasets.domains.filter((p) => p.tier !== 'seg' && p.tier !== 'h');
    return exact
      .filter((pack) => overlaps(pack.span, tail))
      .map((pack) => {
        need(inside(pack.span, tail), `${pack.tag}: the exact tail needs a wider original-span replay`);
        return unit(dataset, pack);
      });
  });
  const unresolved = [...days(tail)].flatMap((day) =>
    DATASETS.filter((dataset) => !exactTail.some(({ dataset: found, old: [original] }) => found === dataset && inside(day, original.span))).map((dataset) => ({
      dataset,
      span: day,
      reason: 'no live canonical original covers the exact replay day',
      segments: dataset === 'domains' ? (overlaysByDay.get(day.start.slice(0, 10)) ?? []).map(identity) : [],
    })),
  );
  const hours = downstream.map((pack) => ({
    ...unit('feed', pack),
    interveningExactDays: datesOf({ start: span.end, end: dayOf(pack.span.start.slice(0, 10)).start }),
  }));
  return { bridge, weeks, week48Carries, exactTail, unresolved, hours, exactThrough: span.end };
}

function checkReport(report, basis, parent, scope, manifests) {
  need(DIGEST.test(report.digest ?? '') && digestOf(report.bytes) === report.digest, 'the report bytes do not match their immutable digest');
  let saved;
  try {
    saved = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(report.bytes));
  } catch (error) {
    throw new Fault(`the report is not UTF-8 JSON: ${error.message}`);
  }
  need(saved?.format === 'domains.compact-history-build.v1' && saved.publicationReady === false && Array.isArray(saved.replacements), 'expected an unpublished exact history build report');
  const isDayStart = (value) => typeof value === 'string' && dayOf(value.slice(0, 10)).start === value;
  need(isDayStart(saved.span?.start) && isDayStart(saved.span?.end) && saved.span.start < saved.span.end, 'the report span must use ordered UTC day boundaries');
  need(saved.span.start >= BRIDGE.start && saved.span.end <= scope.exactThrough, 'the report span is outside the pinned exact repair');
  const dates = datesOf(saved.span);
  need(
    Array.isArray(saved.reconciled) &&
      same(
        saved.reconciled.map((row) => row?.date),
        dates,
      ),
    'the report does not list every replay date in chronological order',
  );
  const matchesRoot = ({ digest, root }) => same(saved.root, { digest, seq: root.root_seq, psl: root.psl });
  need(matchesRoot(basis) || matchesRoot(parent), 'the report is bound to neither verified root');
  const targets = [...scope.bridge, ...scope.weeks.flat(), ...scope.exactTail];
  const byOld = new Map(targets.map((unit) => [unit.old[0].manifest, unit]));
  const live = Object.values(parent.root.datasets).flat();
  const revisions = new Set();
  const consumed = new Set();
  const results = saved.replacements.map((replacement) => {
    const target = byOld.get(replacement?.old?.[0]?.manifest);
    const tag = replacement?.new?.tag;
    need(target !== undefined && target.dataset === replacement.dataset && same(target.old, replacement.old), `${tag}: the OLD list is not the complete live original and its overlays`);
    for (const old of target.old) {
      need(!consumed.has(old.manifest), `${tag}: original digest ${old.manifest} is used twice`);
      consumed.add(old.manifest);
    }
    const {
      dataset,
      old: [original, ...overlays],
    } = target;
    const proposed = validatePack(dataset, replacement.new, 'history replacement');
    need(saved.span?.start <= original.span.start && saved.span?.end >= original.span.end, `${tag}: the report does not cover its proposed original`);
    need(proposed.tier === original.tier && same(proposed.span, original.span) && proposed.psl === parent.root.psl, `${tag}: the replacement changes the original tier, bounds or PSL`);
    need(parseTierTag(tag).rebuild > parseTierTag(original.tag).rebuild, `${tag}: expected a later write-once revision of ${original.tag}`);
    need(!revisions.has(tag) && !revisions.has(proposed.manifest), `${tag}: a replacement revision or digest is used twice`);
    need(
      !live.some((pack) => pack.manifest === proposed.manifest || (pack.repo === proposed.repo && pack.tag === tag)) && !parent.root.withdrawn.some((p) => p.manifest === proposed.manifest),
      `${tag}: the replacement is already live or withdrawn`,
    );
    revisions.add(tag);
    revisions.add(proposed.manifest);
    need(
      target.old.every((pack) => pack.sources.every((source) => proposed.sources.includes(source))),
      `${tag}: the replacement omits an original source`,
    );

    const bytes = manifests.get(proposed.manifest);
    if (bytes !== undefined) {
      need(bytes.length <= MANIFEST_LIMIT_BYTES && digestOf(bytes) === proposed.manifest, `${tag}: candidate manifest bytes do not match ${proposed.manifest}`);
      const { json } = checkedArchiveManifest(bytes, dataset, proposed);
      const marked = json.annotations[QUARANTINED_INPUTS_ANNOTATION];
      if (marked !== undefined) {
        const quarantinedSources = [...new Set(overlays.filter((pack) => pack.quarantine).flatMap((pack) => pack.sources))].sort();
        need(same(marked.split(' '), quarantinedSources), `${tag}: the manifest reports incorrect quarantined sources`);
      }
    }
    return { dataset, old: identity(original), revision: identity(proposed), manifestChecked: bytes !== undefined };
  });
  const week45 = scope.weeks[0];
  if (week45.some(({ old }) => consumed.has(old[0].manifest))) {
    need(
      week45.every(({ old }) => consumed.has(old[0].manifest)),
      'Week 45: the report supplies only one of the two known changed targets',
    );
  }
  return results;
}

export async function inspectHistoryRepair({ basis: frozen, parent: retained, expectedParent, report, manifests = new Map() }) {
  need(DIGEST.test(expectedParent ?? '') && retained.digest === expectedParent, 'the retained parent differs from the expected immutable parent');
  const basis = await pinnedRoot(frozen);
  const parent = await pinnedRoot(retained);
  const scope = scopeOf(basis.root, parent.root);
  const proposals = report === undefined ? [] : checkReport(report, basis, parent, scope, manifests);
  const units = (items) => items.map(({ old, ...item }) => ({ ...item, old: old.map(identity), quarantined: old.filter((pack) => pack.quarantine).map((pack) => pack.manifest) }));
  const week45ManifestsChecked = scope.weeks[0].every(({ old }) => proposals.some((proposal) => proposal.old.manifest === old[0].manifest && proposal.manifestChecked));
  const waiting = [
    {
      scope: 'Week 45',
      evidence: 'successful run terminals bound to the same build and spill receipts',
      terminalEvidence: 'unchecked',
      manifestBindingsComplete: week45ManifestsChecked,
      targets: units(scope.weeks[0]),
    },
    { scope: 'Week 46', evidence: 'successful resumed generation bound to zero child and supervisor terminals and the build and spill receipts', targets: units(scope.weeks[1]) },
    { scope: 'October bridge', evidence: 'twelve independently verified exact dispositions, including equivalent outcomes', targets: units(scope.bridge) },
    { scope: 'Week 47', evidence: 'current-basis replay or proved prefix equivalence at all seven cuts, including the November 19 quarantine', targets: units(scope.weeks[2]) },
    {
      scope: 'Week 48',
      evidence: 'verified compaction edge and original daily blocks, exact daily replays, complete live weekly feed assembly and independent domains week proof',
      targets: units(scope.weeks[3]),
      frozenDailyCarryPins: scope.week48Carries.map(identity),
    },
    { scope: 'exact tail', evidence: 'chronological coverage through the pinned exact cutoff, including equivalent outputs', targets: units(scope.exactTail), unresolved: scope.unresolved },
    { scope: 'provisional tail', evidence: 'original hourly inputs, corrected filter and delta basis, intervening exact days where needed, and complete replay', targets: units(scope.hours) },
  ];
  return { verdict: 'waiting', publicationReady: false, basis: basis.digest, parent: parent.digest, exactThrough: scope.exactThrough, namedGaps: parent.root.gaps, proposals, waiting };
}

async function metadata(path, max) {
  need((await stat(path)).size <= max, `${path}: metadata exceeds ${max} bytes`);
  return readFile(path);
}

async function main(argv) {
  try {
    const args = parseArgs(argv);
    const required = ['basis', 'basis-manifest', 'basis-root', 'parent', 'parent-manifest', 'parent-root', 'expect-parent'];
    const optional = ['report', 'report-digest', 'manifest-dir'];
    if (
      repeatedFlag(args) !== null ||
      args._.length !== 0 ||
      required.some((k) => !args[k]) ||
      Object.keys(args).some((k) => k !== '_' && (!required.concat(optional).includes(k) || typeof args[k] !== 'string' || args[k] === ''))
    ) {
      throw new UsageError(`provide ${required.map((k) => `--${k} VALUE`).join(' ')} and optionally --report FILE --report-digest DIGEST [--manifest-dir DIR]`);
    }
    if ((args.report === undefined) !== (args['report-digest'] === undefined)) throw new UsageError('--report and --report-digest are required together');
    if (args['manifest-dir'] !== undefined && args.report === undefined) throw new UsageError('--manifest-dir requires a report');
    const pin = async (name) => ({
      digest: args[name],
      manifestBytes: await metadata(args[`${name}-manifest`], MANIFEST_LIMIT_BYTES),
      rootBytes: await metadata(args[`${name}-root`], LAYER_MAX_BYTES),
    });
    const report = args.report === undefined ? undefined : { digest: args['report-digest'], bytes: await metadata(args.report, LAYER_MAX_BYTES) };
    const manifests = new Map();
    if (args['manifest-dir'] !== undefined) {
      for (const name of await readdir(args['manifest-dir'])) {
        const digest = /^([0-9a-f]{64})\.json$/.exec(name)?.[1];
        if (digest !== undefined) manifests.set(`sha256:${digest}`, await metadata(join(args['manifest-dir'], name), MANIFEST_LIMIT_BYTES));
      }
    }
    console.log(JSON.stringify(await inspectHistoryRepair({ basis: await pin('basis'), parent: await pin('parent'), expectedParent: args['expect-parent'], report, manifests })));
    return 1;
  } catch (error) {
    console.error(`history repair check: ${error.message}`);
    return error instanceof UsageError ? 2 : 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main(process.argv.slice(2));
