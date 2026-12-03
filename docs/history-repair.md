# Rebuilding historical feed packs offline

`scripts/compact/history.mjs` plans from immutable GHCR roots, collects
verified inputs into a local archive, and builds replacement candidates.
It reconstructs each day's exact feed against observations available
before that day.
An earlier sighting can retract a later feed record even when the later
day has no usable THC input.

## Plan

Use the Node version in `.node-version`. Supply a pinned root manifest
digest and an inclusive UTC interval that contains every affected live
span in full.

```bash
node scripts/compact/history.mjs plan \
  --ref ROOT_DIGEST --inventory ARCHIVE_INVENTORY.json \
  --edges ROOT_EDGES.json --from 2026-11-02 --to 2026-11-22 \
  --out .tmp/history-plan
```

The inventory is a JSON array of manifest descriptors. Each entry has
`dataset`, `repo`, `tag`, `digest`, `annotations` and `layers`. Use the
digest and descriptors from an anonymous manifest read. `repo` is the
package name from the root. Include every original domains day and feed
day in each covered span, and the known tags needed when choosing new
revision names.

The edge file is a JSON array. Each entry supplies an immediate
`before.digest` and `after.digest`. Add `planAnchor.digest` when planning
used an earlier root. The CLI reads the roots anonymously, verifies their
immutable digests and adjacency, checks the original inputs against the
planning anchor, and binds the installed pack digest to the pinned target.
The anchor may precede the immediate predecessor by up to eight root
transitions. The edge comparison binds pack digests across those roots.
A read of the current root and three original publication edges does not
walk every intervening root.

The plan is written as `history-plan.json` in a new or empty output
directory. Earlier domains inputs establish membership before each day.
Each replay day uses the proved original domains day, an archived feed
day as carry, and any live domains segments that fall inside that day.
`downstream` lists later or provisional feed packs that still need
reconciliation.

## Collect the local archive

Run preflight against the intended archive directory to verify the
immutable manifests and count the missing layer bytes and logical Range
reads of up to 4 MiB. Preflight checks existing files in place, reads
missing manifests anonymously, and exits without fetching blobs or
creating the output directory.

```bash
node scripts/compact/history.mjs collect \
  --plan .tmp/history-plan/history-plan.json --out ARCHIVE_DIR --preflight
node scripts/compact/history.mjs collect \
  --plan .tmp/history-plan/history-plan.json --out ARCHIVE_DIR
```

Collection reads the same anonymous GHCR manifests by digest and
downloads the layers the builder uses. It hashes each file before
installing it under its final name. A retry reuses verified files and
downloads the missing inputs. If an existing file has the wrong digest,
collection stops with its path so the archive can be inspected. Use the
same archive directory for the build. Collection writes only local files.

The archive holds exact OCI manifest bytes at
`ARCHIVE_DIR/<tag>/manifest.json` and the used layers beside them under
their OCI titles. Collection installs the manifests of the original
targets for candidate comparison, and `idx` and key parts for replay
inputs, with `facts.json` where the join consumes it. Raw gzip, saved
time copies and saved summaries are unnecessary for the exact daily join.
A manually assembled archive uses the same layout and preserves the
received manifest bytes without reserializing the JSON.

## Build

The builder checks the manifest digest, then the length and digest of
every used layer. It checks that the archived manifest describes the
expected dataset, span, source set, quarantine status, PSL and layer
descriptors before opening the pack. It checks the dataset, record
count and part sizes of each index head it reads and compares key-copy
bounds with the expected pack. Decoded replay records must use that
pack's source bits.

```bash
node scripts/compact/history.mjs build \
  --plan .tmp/history-plan/history-plan.json \
  --inputs ARCHIVE_DIR --out .tmp/history-build --run RUN_ID
```

Use a numeric run identifier for candidate manifest annotations. The
default source registry is `config/sources.json`. Supply `--sources`
with the matching registry if the build needs a different one. A
historical registry may omit sources unused by the replay. Supplied
assignments are checked against the repository's append-only bit map,
and the precision of active sources is checked against the repository
registry. The report includes the local and repository registry byte
digests and the bit map digest.

The command regenerates the exact rows, both feed copies and the applicable
facts and summaries, then assembles local domains and feed candidates for
the original spans. Its NDJSON records changed keys. `history-build.json`
binds the plan digest to the candidates and the old live manifest
digests, including any live domains segments to consume. Keep these
outputs together. A failed build can leave partial files in its output
directory.

The current path covers complete day, week and month spans, with at most
366 replay days and 64 historical edges. It refuses ambiguous or
incomplete lineage, rollback edges offered as original compactions, mixed
PSL inputs and yearly reconstruction. If an
archived domains day has already mixed quarantined and eligible records,
recover its separate canonical inputs before attempting an exact replay.

An original live target manifest at `ARCHIVE_DIR/<tag>/manifest.json` is
optional. The builder accepts it only at the digest pinned by the plan.
It can then omit an unchanged candidate after comparing record identity,
sources, nonvolatile annotations and sidecar descriptors, including the
feed time copy. A required live domains segment consumption keeps the
replacement in the report even when the other properties match.

## Audit the pinned feed corpus

`audit` takes the first exact feed span from the pinned root's feed
corpus boundary and replays through the last exact span. Its report
accounts for every feed digest in that root, including the provisional
tail. After verifying the intended backfill admissions, save the digest
of that root as `POST_BACKFILL_ROOT_DIGEST`. Use the inventory, compaction
edges and local archive that belong to its full replay scope.

```bash
node scripts/root/show.mjs --ref latest
node scripts/root/show.mjs --ref POST_BACKFILL_ROOT_DIGEST --json
node scripts/compact/history.mjs audit \
  --ref POST_BACKFILL_ROOT_DIGEST --inventory ARCHIVE_INVENTORY.json \
  --edges ROOT_EDGES.json --inputs ARCHIVE_DIR \
  --out .tmp/history-audit --run RUN_ID
```

The audit records each original exact pack as equivalent, replaced by
a local candidate or awaiting its archived manifest. It continues past
equivalent packs. A named gap with no feed pack stays a gap. The audit
verifies any contained domains segments or standalone domains day and
uses them as retained membership inputs on later dates. A gap inside a
multi-day domains pack needs separate reconstruction evidence.

The original manifest comparison includes the feed time copy and
summary descriptors. When a caller requests target outcomes, the
builder checks the archived manifest for each domains and feed target,
including changed domains targets that consume late overlays. Each
target's `archiveEvidence` says which original files were checked.
`manifest-only` records descriptor comparison.
`manifest-and-key-index` records verified use of the original key copy
as replay input. `missing-manifest` leaves the original comparison
awaiting. `completeExactReplay` describes the exact day rebuild and
its target dispositions.

For provisional hours on the day immediately after the exact span, the
audit can verify the original hour's key copy and any time copy, then
test each row against earlier live domains packs. Supply the hour's
manifest and both copies when present, plus the manifest and key copy
of every live domains pack that ends by the start of that day. A
positive match can retract a provisional row. Surviving rows keep their
first-seen time, provenance and flags. The hour can be equivalent under
this check, recomputed with fewer rows, retracted to an empty local pack,
or awaiting evidence. Hours beyond that day await intervening exact
evidence. The check considers only existing provisional
positives. Full hourly reconciliation still needs evidence of the
original hourly inputs, the corrected filter and delta.

`history-audit.json` records the pinned root, input digests, gap
observations, each original feed digest and disposition, and the last
feed digest in scope and the last one checked. Keep the report with
the archive inventory, root edges and local candidates. The
operation reads roots and local archives and sets
`publicationReady: false`.

The existing compaction-edge checks apply. Mixed quarantine inputs and
domains packs crossing the first feed day require separate recovery.
`collect` materializes an ordinary exact replay plan. For gap
observations and additional live domains inputs, use the same archive
layout and verify each immutable manifest and the required layers.

### Collect the provisional copies

Save exact `root.json` bytes for the same post-backfill root. The
collector verifies the local file against the layer in the root's
immutable OCI manifest. Preserve UTF-8 and the final newline when
saving the file.

```bash
node scripts/root/show.mjs --ref POST_BACKFILL_ROOT_DIGEST --json > ROOT_JSON
node scripts/compact/history.mjs collect-hours \
  --ref POST_BACKFILL_ROOT_DIGEST --root ROOT_JSON --out ARCHIVE_DIR --preflight
node scripts/compact/history.mjs collect-hours \
  --ref POST_BACKFILL_ROOT_DIGEST --root ROOT_JSON --out ARCHIVE_DIR
```

`collect-hours` selects existing provisional feed packs on the UTC day
immediately after the last exact feed span. Its report records the
root digest and sequence, the selected hour manifests and any deferred
hours. Later dates await intervening exact evidence. The collection uses
the same archive installer. It verifies the immutable manifest,
ordinary hourly annotations, registered second precision and ordered
key and optional time layers with media type `application/octet-stream`.
Each installed layer is held to its digest. Use the same `--sources`
snapshot for collection and audit when supplying a historical registry.
The collector checks existing output ancestors before requests and
rechecks them before creating directories. Use real directories along
the archive path. Preflight checks the local root, pack manifests and
existing files. It reads no registry blobs and writes no files. The
hour archive supplies the original provisional rows. The audit still
needs the earlier live domains key copies and the exact daily archives.

## November reading and remaining proof

An anonymous plan against root sequence 1248, pinned at
`sha256:9a57c30e0db7e5d7d36aee83f3e0f69f56f141ddc293173d6bea48013cbc8bec`,
exited 0 on 2026-11-27. The verified original archive covers November 2
through November 22, with 63 daily manifest digests across names, domains
and feed. The replay plan targets six domains and feed weeks and lists
126 earlier domains inputs. It leaves 12 downstream feed packs unresolved:
the November 23–26 day packs and the November 27 hourly packs starting
at 00:00 through 07:00 UTC.

| Week | Planning root | Previous root | Publication root | Daily manifest digests |
| --- | ---: | ---: | --- | ---: |
| w45 | 419 | 420 | `r-20261109t043319z`, sequence 421 | 21 |
| w46 | 745 | 746 | `r-20261116t043338z`, sequence 747 | 21 |
| w47 | 1069 | 1069 | `r-20261123t043413z`, sequence 1070 | 21 |

The nine published week digests match the pinned root. The 63 archived
daily manifest digests match the original inputs read on the verified
edges. The independent `collect --preflight` of this pre-backfill plan
(`sha256:83c92d16cd6b8ab80f4ae304862939a8c9f9265cebfc3f9409a1dcfb7a9199f8`)
exited 0 and checked 174 public manifests totaling 371,710 B. It counted
531 total files holding 512,024,764 B, including 357 layer files holding
511,653,054 B across 434 logical ranges. The output directory remained
absent and the run read no pack blobs. Production pack blobs and the full
November replay remain unverified. Use the actual post-backfill root for
a new plan, then preflight, collect and build its inputs. The original
publication runs were
[w45](https://github.com/pkgforge-dev/domains.pkgforge.dev/actions/runs/42562197270),
[w46](https://github.com/pkgforge-dev/domains.pkgforge.dev/actions/runs/43804507102)
and [w47](https://github.com/pkgforge-dev/domains.pkgforge.dev/actions/runs/45112248539).

Keep the inventory and edge JSON with any plan. To regenerate the November
inputs, list the anonymous `names` and `feed` package tags using
`node scripts/ghcr/tags.mjs`. Read the daily `names-d-`, `domains-d-` and
`feed-d-` manifests for November 2–22 and the corresponding weekly
manifests. Save their descriptor rows in the inventory. Read each dated
publication root in the table with
`node scripts/root/show.mjs --ref DATED_ROOT` and follow its `previous`
digest for the predecessor. Use the start of the original planning job
in each linked run to identify the planning root. Preserve those immutable
digests as `before`, `after` and `planAnchor` in the edge file. A later
root or changed target span needs its own verified inputs.

`node --test scripts/compact/history.test.mjs scripts/compact/history-collect.test.mjs`
exercises the local fixture and CLI. It covers retained gap observations,
quarantine, suspect carry, matching feed copies and refusal of bad
lineage, altered archive bytes and conflicting pinned index heads.
A retraction can leave a candidate with two valid empty copies.

The post-backfill replay still needs verified archives from the actual
pinned root. The provisional check accounts for each pinned hour and can
retract stale positive rows. Full hourly reconciliation requires the
hour's source and ledger evidence before historical publication.

## Post-backfill preflight at root 1335

On 2026-11-29 at 01:07:20 UTC, the Worker returned HTTP 200 for
`/v1/index/latest` and named root sequence 1335,
`sha256:f2f79fb8f3dd9ce826ad3f9e833518ec9108ca5f8f114bfb1dc47dd6324ca3d6`.
An anonymous read reopened that digest. It follows both THC backfill
windows and the ISC prefix admission. The exact plan covers October 25
through November 27 inclusive, 34 dates and 32 original domains and
feed targets. Its 25 downstream feed digests include 24 hours on
November 28 and the first hour of November 29. The later hour awaits
exact November 28 evidence.

The exact plan digest is
`sha256:8d2787acba1281113faafe54d1f440631838c07d3c434896c092cdf6068580f3`.
Both archive preflights exited 0 on Node v26.13.0 with an empty archive.

| Preflight | Verified manifests | Manifest bytes | Advertised missing blob bytes | Logical ranges |
| --- | ---: | ---: | ---: | ---: |
| Exact plan | 595 | 1,242,378 | 10,726,836,041 | 3,521 |
| Immediate hours | 24 | 45,016 | 5,106,091 | 96 |

The exact archive estimate is 10,728,078,419 B across 1,807 files.
The hourly estimate is 5,151,107 B across 120 files. The counts use
the advertised immutable layer sizes and ranges of at most 4 MiB.
The preflights read manifests and installed zero files. Exact archive
verification and a production audit remain due. A later root needs
a fresh reconciliation of its input and tail digests.

The ordinary root promotion command refuses higher-tier domains and feed
replacements while their span contains an eligible live domains segment
that still needs an exact daily join. The offline report always sets
`publicationReady: false`. A future repair operation must verify the
archived inputs and exact joins, recheck the affected live digests and
write-once tags under `root-writer`, and promote the related replacements
and consumed inputs together. Names and ledger coverage require separate
proof. See
[DOM-029](../TODO/ingest.md#dom-029--thc-ct-thcs-daily-dumps-and-the-54-day-backfill).

The root promotion input `expected_root` pins the live root for old
references. A replacement can pin its new manifest with
`OLD[,OLD...]=PACKAGE:TAG@sha256:HEX64`. The new tag must resolve to
that digest before its index is read. Tag-only replacements continue
to use the same input field.
