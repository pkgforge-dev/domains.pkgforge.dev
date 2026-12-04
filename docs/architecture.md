# Architecture

The design in force for `domains.pkgforge.dev`. This file wins over every other document.
When another document disagrees, that document is the defect.

Evidence tags. MEASURED names the command and the UTC time. READ names the URL or the file.
[E] is an estimate and says what would replace it. "Design A" is
`docs/research/2026-10-27-design-a.md`. "Design B" is `docs/research/2026-10-27-design-b.md`.
Both keep their raw results beside them. `mirror@669ac72:<path>` names a file of `https://github.com/pkgforge-dev/mirror-archlinux` at commit `669ac725f8081445c164113f2ed092533de112e2`; read it at `https://raw.githubusercontent.com/pkgforge-dev/mirror-archlinux/669ac725f8081445c164113f2ed092533de112e2/<path>`. The rulings of the operator are in `TODO/RULES.md` §5.
This file never asks a ruled question again.

## 1. What it is

The design covers certificate transparency (CT) names, newly seen and newly registered
domains, and reverse IP lookups from a mirror of THC's database. The deployed Worker
serves public service and index metadata. [Implementation status](../TODO/PROGRESS.md)

The repository is `pkgforge-dev/domains.pkgforge.dev`. It is public and licensed 0BSD.
Every output is 0BSD. Domain names are public data.

GitHub Actions writes the data into GHCR. Cloudflare Workers read it and answer HTTP.
R2 is a cache. A reader that does not trust the Worker reads GHCR directly.

### Goals

1. Publish CT names and new domains from many feeds, with a reading of our own beside them.
2. Lose any one source and keep answering from the others. Every answer names the sources used and the sources that failed.
3. Be accurate by definition. `seen`, `claimed_new` and `registered` are separate words (§2).
4. Answer every query type that THC offers: reverse IP to names, subdomains, CNAME targets, bulk downloads and daily CT dumps.
5. Answer finer queries of our own. A window is 1 h, 6 h, 12 h, 1 d or N days. A query takes any suffix or parent domain. Every name has first and last seen per source.
6. Keep the data in GHCR, nothing in R2 but a cache of at most 5 GB, and serve from Workers.
7. Accept a VPS ingester as one more source, if a core source shuts down or a need appears.

### Non-goals

- No consumer key, account, quota or rate limit. Cost is bounded by caps on window, page and work, never by refusing a caller (§7.6).
- No VPS that reads whole CT logs. All CT logs hold about 510 GB a day (READ `docs/research/web-pkgforge-2026-10-27/ct.md` §4).
- No heavy regular expressions. Normalisation is a byte scan and a Public Suffix List (PSL) trie.
- No active DNS resolution. Forward and reverse DNS data come from mirrored sources only.
- No call to THC's live API from any route (§6).
- No legal or terms analysis. A document says what a source returns, how often, and how it fails.

### The operator's rulings, as constraints

| Constraint | Where it holds |
| --- | --- |
| Most data lives in GHCR. R2 holds at most 5 GB as a cache. Workers serve. | §4, §4.9 |
| Nothing is ever deleted from GHCR. Raw feeds are kept always, and raw segments stay beside every compacted tier. | §3.4, §4.7 |
| Actions writes with its own `GITHUB_TOKEN`. The first push of each package comes from a workflow. The operator deploys the Worker with a local wrangler login. No credential crosses between GitHub and Cloudflare. | §5.9, §12 |
| Reverse IP and CNAME answers come from THC's data mirrored in this project's GHCR. | §6 |
| The freshness clock is measured. GitHub Actions is the default. | §5.2 |
| The chain runs every 30 minutes. A live tier faster than the chain comes later, from the operator (ruling 27). | §5.2 |
| No consumer is gated. | §7.6 |
| Outputs carry no licence field. Provenance is publisher, URL and fetch time. | §3.7 |

## 2. Definitions

| Term | Meaning |
| --- | --- |
| name | A host name. Lowercase, punycode, no trailing dot, letters, digits, hyphen, underscore and dots. A wildcard `*.x` is the name `x` with the flag `wild`. |
| suffix | The ICANN public suffix of a name, from the pinned PSL (`np`, `com.np`, `co.uk`, `xyz`). |
| registrable domain (`reg`) | The suffix plus one label. |
| site | The registrable domain computed with the PSL private section too. `x.github.io` has the site `x.github.io`. |
| key | The labels of a name in reverse order, joined with dots. `api.example.com.np` has the key `np.com.example.api`. Keys compare bytewise. |
| source | One producer of observations, with an id, a bit number (0 to 63), a family and a precision (§3.5). |
| family | What a source derives from: `ct`, `registry+ct`, `isc`, `whoisds`, `stamus`, `registry`, `nsec-walk`, `dns` (`FAMILIES` of `packages/adapter/src/types.ts`). `registry+ct` is a CT event that its publisher matched to a registry date, from a publisher whose CT events no other source of the registry carries. `oi-nrd-confirmed` is `ct`, not `registry+ct`: each of its events is an event of `oi-nrd`, OpenINTEL's own CT stream (`docs/sources.md`), so the two corroborate nothing between them. `nsec-walk` is a walk of a zone's NSEC records (`zone-walks`). Two sources of one family are not independent evidence. |
| observation | `(name, source, t_first, t_last)` with the source's precision. A merge takes the minimum of `t_first` and the maximum of `t_last`, so a merge is idempotent. |
| precision | `second` or `day`. It belongs to the source id. A day value is never shown as a time of day. |
| `seen` | The earliest evidence a source shows for a name or domain. CT sources use the certificate log time. The OpenINTEL NRD sources (`oi-nrd`, `oi-nrd-fqdn`, `oi-nrd-confirmed`) use the Kafka record time of the message, the moment OpenINTEL published the claim, not the certificate's log time: the verifier holds every time of a record inside its segment's window, and a certificate weeks old cannot lie in a 10-minute window. A dump uses its UTC date. A list uses its own date, never the file date. |
| `first_seen`, `last_seen` | The minimum and maximum of `seen` over the segments we hold, per source and over all sources. `last_seen` is not a liveness claim. |
| `claimed_new` | A source says the domain is new. The claim keeps the source's own meaning. ISC says "new to us". |
| `registered` | A claim about a registry. It is stated only on zone, RDAP or OpenINTEL-confirmed evidence. CT evidence never makes it. |
| `new` (registrable) | The global `first_seen` of the domain falls inside the window. The corpus must show no earlier observation from any source. |
| `new` (name) | The same rule for a name. It is censored until the corpus holds one certificate renewal cycle (§9). |
| `corpus_since` | The first day the corpus covers, per dataset. Every answer states it. |
| `confidence` | `warming` while the corpus is younger than 90 days, else `full`. |
| `suspect` | An `oi-nrd` event whose certificate is older than 7 days, or a domain whose RDAP creation date is before 2026-01-01 (ruling 19). The default feed hides suspect events. |
| `provisional` | A newness verdict made by the hourly filter. The daily job makes it exact (§5.8). |
| `corroborated` | Two sources of different families first saw the domain within 48 h of each other. A day value stands for its whole day: two first sightings count when the two farthest instants of their intervals are at most 48 h apart. |
| segment | The pack one adapter writes for one window. A segment is immutable. |

The OpenINTEL newly registered stream means "first seen in a certificate", not a registration date.
In design B's RDAP check, 25 of 25 events with a fresh certificate were registered within a day.
In the same check, 0 of 25 events with a certificate older than 30 days were new (design B §2.4 item 5).
Of the events in a 180 s sample, 38% carried a certificate older than 30 days.

## 3. Data model

### 3.1 Normalisation

Every adapter runs the same function of the names package (entry DOM-015).

1. Lowercase ASCII. Convert IDN labels to punycode. The PSL's own IDN rules are converted the same way when the list is loaded, so a name under `公司.cn` splits under `xn--55qx5d.cn`.
2. Remove one trailing dot. Remove a leading `*.` and set `wild`.
3. Refuse a name with a byte outside `[a-z0-9_.-]`, a label over 63 bytes, a name over 253 bytes, an empty label, no dot, or a top-level label of digits only (`numeric-tld`: an address literal such as `192.0.2.1`; RFC 1123 section 2.1 makes the highest-level label alphabetic).
4. Refuse a name that is itself a public suffix.
5. Compute `suffix`, `reg` and `site` from the pinned PSL. The `ref` package holds the pinned list under the tag `psl-<sha12>`, the first 12 hex digits of its sha256 (DOM-019, `refTag` of `packages/ghcr/src/layout.ts`). That manifest's `dev.pkgforge.domains.sha256` annotation holds the whole sha256. A root names it in its `psl` field (§4.6), and a pack in its `dev.pkgforge.domains.psl` annotation (§4.2). `sources.json` holds no PSL field.

THC's dump of 2026-10-26 held 38,474,309 lines. Design A counted 0 refused lines under rule 3 as it then read and 4 refused lines under rule 4. DOM-009 counted distinct names of the same dump: 1,516 whose top-level label is all digits, under 256 distinct such labels, now refused under rule 3, and 2 that are themselves a suffix once the list's IDN rules are converted (MEASURED 2026-10-28T11:19Z, `docs/research/measure/DOM-009/local-2026-10-26.stat.json`). The dump is not bytewise sorted.
0.57% of its lines carry upper case (MEASURED 2026-10-27, design B §2.4 item 1, design A M5).
The ingester normalises and sorts the dump itself.

### 3.2 Keys

All sorted datasets sort by `key` (reversed labels). A suffix, a parent domain or a whole TLD is then one contiguous key range.
`np.com` is one range. `com.example` is one range. `np` is one range.
This holds for names and for the new-domain feed. Hash partitioning cannot answer "every name under `.np`" without reading every partition.

### 3.3 Datasets

| Dataset | Package | Key | Record | Size order |
| --- | --- | --- | --- | --- |
| `names` | `names` | reversed name | source mask, then per set bit `(first, last)`. Flag `wild`. | 10 B a name [E] |
| `domains` | `names` | reversed registrable domain | source mask, per set bit `(first, last)`, evidence list | 14 B a domain [E] |
| `feed` | `feed` | reversed registrable domain, one record a key | `first_seen`, source mask, basis bits, confidence, flags | about 2 to 7 MB a day [E] for the key copy, and about 4 to 14 MB with its time copy: 0.3 to 0.7 million rows a day (design B section 6.3, from its measurements M4 and M6) at the 6.1 to 9.3 B a row of a day pack's key copy, and a pack with its time copy 1.982 to 2.104 times its key copy (both MEASURED 2026-10-29 on bench packs, `docs/format.md` section 14.6). |
| `new-name` | `feed` | reversed name, one record a key | the same shape, name level | 250 MB a day [E], the key copy alone; about twice that with its time copy, as for `feed` |
| `rev` | `rev` | IP address (4 or 16 bytes, big endian) | the names that resolve to the address | measured by DOM-043 |

`first` and `last` are varints. The unit is the source's precision. Days since 2026-01-01 for a day source.
Seconds since 2026-01-01T00:00:00Z for a second source. A record never stores a count, so merges stay idempotent.

The `domains` dataset is the ledger. It holds one record per registrable domain, with per-source first and last seen.
It decides whether a domain is new. The `feed` dataset is a view of it, sorted for window queries.
A `feed` or `new-name` pack holds one record a key, and `first_seen` is a field of it, not part of the key. The same rows in `first_seen` order are the pack's optional time copy: a DPK1 pack of its own (dataset 6 for `feed`, 7 for `new-name`), keyed by `first_seen` and then the key, in the layers `time.idx` and `time.part.NNN` of the same manifest (`docs/format.md` section 14, DOM-022). A page in time order reads the time copy from the bound of its window until the page is full, so no Worker sorts a day pack.
A `feed` row stores `first_seen` in seconds and no precision. A reader reads the precision back from the row's sources (`rowPrecision` of `packages/feed`): the row is day-precision when one of its sources is a day source and `first_seen` is the start of a day, and its `first_seen` then stands for that whole day (§7.4). A row whose every source is a day source and whose `first_seen` is not the start of a day is refused.

An evidence entry is `(tier, basis, source, at, confidence)`.

| Tier | Basis | Meaning |
| --- | --- | --- |
| T1 | `zone`, `rdap` | A registry zone adds the domain, a zone diff adds it, or an RDAP registration event says so. A time is unsigned from 2026-01-01, so an RDAP creation date before it is not evidence: it sets `suspect` (ruling 19). |
| T2 | `nrd-list`, `nrd-ct+rdap` | A third party claims it. OpenINTEL's confirmed topic passes its own `confidence` (1 to 10) through unchanged. |
| T3 | `ct-first` | The first certificate in our corpus. It is a proxy. |

T1 `zone` is a zone, or a diff of a zone, that this project reads itself (the zone adapters). A zone row that OpenINTEL publishes in its NRD topics (`ct_name` `zone_data`, `cert_index` -1) is OpenINTEL's claim and holds no registration date, so it is T2 `nrd-list` in both domain topics (DOM-026). In the confirmed topic it keeps the confidence it states, which the format passes through, and the feed reads a confidence only for `nrd-ct+rdap` (`classOf` of `packages/feed`). A confirmed row with a certificate is `nrd-ct+rdap`.

### 3.4 Observations and segments

An adapter emits one segment per window. A segment is a pack (§4.4) with one source and the observation fields.
Its OCI annotations name the source, the window, the cursors before and after, the count and the precision.
Raw data is kept always (ruling 5). Every source's bytes, as fetched, stay in GHCR beside the segment derived from them.

**The raw lane.** Where a source is a file (THC's daily dump, ISC, WhoisDS, the NRD lists), the segment's manifest keeps the file as fetched in its `raw` layer: one layer of at most 2 GiB (`FILE_RAW_BYTES` of `scripts/ingest/writer.mjs`). The largest THC file so far is 985,750,694 B, and at the push rates of §4.3, 63.5 to 121.4 MB/s, 2 GiB takes 18 to 34 s against the 600 s of one upload attempt. THC writes two segments a day, `names` and `domains`, and both keep the file as their layer `raw`: one blob, since the `-d` tag names the same sha12.
Two sources are streams, and their raw bytes go to the raw lane of the `obs` package, the tags `raw-<source>.<window start>.<window end>`, written before the segment that names them:

- **Kafka.** The whole record batches that hold a window's records, in offset order, exactly as the broker returned them, with any control batch between them. A batch whose records fall in two windows goes into both objects, and a window with no message has no raw object. `members.json` holds one member a window: `topic`, `partition`, `base_offset`, `last_offset` and `batches`, which the adapter passes as the draft's `rawMember`, beside the writer's byte offset, length and sha256 (`docs/format.md` section 18). The batches of `certstream_domains` are snappy compressed. In every window read of the three NRD topics, a batch has codec none and one record. A raw object of a 10-minute window of `oi-nrd` is about 0.2 to 0.6 MB, and of a burst hour up to about 41 MB [E]. `docs/sources.md`, "The Zonestream broker", names each window and its command. The batches are not stored as JSON: the decoded JSON of `certstream_domains` is 24 GB a day (MEASURED 2026-10-27, design A §3.1), and its compressed batches are a fraction of it.
- **Names tiles.** The gzip body of each tile as the log's host sent it (`Accept-Encoding: gzip`), with a members index of log, tile number, byte offset, length and sha256.

A raw lane object uses the manifest kind `raw` (§4.2). It preserves publisher bytes for later extraction, including after a stream expires. The standalone 2025 ISC archive also uses this lane. Each object holds one original gzip with its UTC observation day and an exclusive next-day end. It has no indexed segment or root entry. The Worker does not read raw lane objects.
The size is in §4.8, from DOM-004's reading of the bytes a day as the broker sends them.

### 3.5 The source registry

`sources.json` lives in the `ref` package and in every root. One entry per source id.

| Field | Meaning |
| --- | --- |
| `id`, `bit` | The id and its bit number, or `null` for a source used only by unmasked datasets. A bit is never reused. At most 64 sources carry a bit. |
| `family` | See §2. |
| `datasets` | Which datasets the source feeds. |
| `precision` | `second` or `day`. A source whose precision changes gets a new id. |
| `kind` | `ct_name`, `claimed_new`, `registered_claim`, `zone_add`, `list`, `dns`. |
| `basis` | The evidence bases it writes, each one of the five of §3.3. A source that writes no newness evidence (`oi-measure`) lists none. |
| `cadence`, `band` | How often it runs, and the expected volume band for the volume check (§5.8). |
| `urls`, `fetched` | The publisher URLs and the fetch time. This is the provenance. |
| `status`, `through` | `through` is the time through which the source is complete, written by the promotion job from the segments it lists. `status` is `ok`, `late` or `down`: the Worker derives it at read time from `through`, the source's `cadence` and the clock, so it never goes stale in the root. The hourly status workflow reads the same numbers through the Worker (§5.3). |

### 3.6 Per-source granularity

CT names tiles are one source per log operator: `ct-le`, `ct-geomys`, `ct-ipng`. The log is a field of the segment's statistics, not of a record.
This keeps the source bits under 64 and lets the coverage table compare logs.

### 3.7 Provenance

A record's provenance is the source id and the segment tag. A segment's annotations carry the publisher, the URL and the fetch time.
No record carries a licence field. No document states a source's terms.

## 4. Storage

GHCR is the only copy of the truth. Every pack is write-once. The root moves forward only.
R2 is a cache. Everything in R2 can be rebuilt from GHCR.

### 4.1 Packages

The namespace is `ghcr.io/pkgforge-dev/domains.pkgforge.dev/`. This is the repository's own name, as `mirror-archlinux` does it.
Packages are created by the first push of a workflow. They need no manual step (§4.7, ruling 6).

| Package | Holds | Tags |
| --- | --- | --- |
| `root` | The root manifest | `latest` (moves forward), `r-<UTC timestamp>` (write-once history) |
| `obs` | Segments, the raw bytes they came from, and standalone archival data. Includes the Kafka and names-tile raw lane (§3.4), the 2025 ISC gzip archive (DOM-027), the standalone WhoisDS, Cenk and HaGeZi archives (DOM-028), and THC monthly chunks. | `<source>.<window start>.<window end>` and `<source>.<date>.<sha12>` for files, each with `-d` after it for a segment of `domains` (`segTag` and `fileTag` of `packages/ghcr`); `raw-<source>.<window start>.<window end>` for the raw lane, `raw-<target>-<commit>-<raw-sha256>` for Cenk and HaGeZi text |
| `names` | Tiers of `names` and `domains` | `<dataset>-<tier>-<span>`, for example `names-d-20261026`; a rebuild of the span adds `-rN`, N from 2, for example `names-d-20261026-r2` (§4.7 rule 2) |
| `feed` | Tiers of `feed` and `new-name` | `feed-h-2026102608`, `feed-d-20261026`, and `-rN` after it for a rebuild (§4.7 rule 2) |
| `rev` | Packs of the reverse IP index | `rev-m-202609`, and `-rN` after it for a rebuild (§4.7 rule 2) |
| `dumps` | Bulk downloads for people and scripts | `names-20261026`, `new-20261026` |
| `state` | The cursors, the volume history and the packs owed to the root (`state.json`, `docs/format.md` section 17), and the provisional filter with its delta (`docs/format.md` section 15) | `latest` (moves, under the `state` guard of §5.4), `state-YYYYMMDDtHHMMSSz` (write-once: the state of one move, its time the state's `updated`; `stateRunTag` of `packages/ghcr`), `state-YYYYMMDD` (write-once: the first state moved in that UTC day), `ledger-filter-YYYYMMDD` (write-once: the filter through the end of that day; `ledgerFilterTag` of `packages/ghcr`), `ledger-delta` (moves, under the `state` guard; `LEDGER_DELTA_TAG` of `packages/ghcr`), `ledger-delta-YYYYMMDDtHHMMSSz` (write-once: the delta of one move; `ledgerDeltaRunTag` of `packages/ghcr`) |
| `ref` | The PSL, the CT log list, `sources.json` | `psl-<sha12>`, `ctlogs-<sha12>`, `sources-<sha12>` |

GHCR tags match `[A-Za-z0-9_][A-Za-z0-9._-]{0,127}` and resolve without regard to case. Every tag is lowercase.
A read of a pinned object uses a digest, never a tag. Only `root:latest`, `state:latest`, `state:ledger-delta` and the dated tags are read by tag.
A tag that moves (`root:latest`, `state:latest`, `state:ledger-delta`) moves to an object that is first pushed under a write-once tag of its own: the dated root, or a run tag of `state`. `oras tag` needs the manifest in the repository first, and `scripts/ghcr/push.mjs` refuses a tag that holds another manifest (§4.7 rule 1). The package `state` gains one run tag for each move: about 48 `state-` tags a day if the state moves on every run of the chain, one run every 30 minutes (§5.2), and about 25 `ledger-delta-` tags, one for each closed hour and one for the day [E]. An unreferenced run tag is harmless, as an unreferenced dated root is.

### 4.2 Manifests

Every artifact is an OCI manifest with an `artifactType` of the form `application/vnd.pkgforge.domains.<kind>.v1`. `ARTIFACT_KINDS` of `packages/ghcr/src/layout.ts` lists the seven kinds, and `artifactType` builds the type.

| Kind | Layers (by title) |
| --- | --- |
| `pack` | `part.000`, `part.001`, and so on (blocks, at most 1 GiB each), `idx` (the sparse index), optional `txt.gz` (a plain sorted bulk file). A pack of `feed` or `new-name` may carry its time copy, `time.idx` and `time.part.000` and up (the same rows in `first_seen` order, `docs/format.md` section 14), and day packs of `feed` carry `summary.json` (new registrable domains per suffix and source). A day pack of `domains` carries `facts.json` when one of its segment inputs does: the merge of their layers (`docs/format.md` section 19). |
| `segment` | the same as `pack`, optional `raw` (the file as fetched, one layer of at most 2 GiB; THC's two segments of a day carry the same blob), and optional `facts.json`, the certificate facts of its keys (`docs/format.md` section 19), which `oi-nrd` writes and the hour and day builds read |
| `root` | `root.json`, `sources.json`, `coverage.json` |
| `state` | one layer: `state.json` (`state:latest` and its run tags, `docs/format.md` section 17), `filter.dlbf` (a `ledger-filter-` tag) or `delta.dlbd` (`ledger-delta` and its run tags, `docs/format.md` section 15) |
| `rawchunk` | `chunk.000` and up, each at most 4 GiB, for the THC monthly CSV |
| `raw` | the raw lane (§3.4): `raw.000` and up, each at most 1 GiB (`RAW_PART_BYTES`), the bytes as received (Kafka record batches or gzip tile bodies, concatenated), and `members.json`, one entry per member with its offset, length and sha256 and the fields of its source (`docs/format.md` section 18) |
| `ref` | one object of the `ref` package (§4.1): one layer, the file as fetched or as committed, titled `public_suffix_list.dat`, `log_list.json` or `sources.json` (`KINDS` of `scripts/ghcr/ref-inputs.mjs`) |

Each layer carries `org.opencontainers.image.title`, its file name. The push tool `scripts/ghcr/push.mjs` sets `org.opencontainers.image.source` and `org.opencontainers.image.created` on every manifest.
`created` is the end of the window, or a `ref` file's own time, never the push time. The caller passes every other annotation, each a key under `dev.pkgforge.domains.`.

- Every manifest carries `run`, the id of the workflow run that pushed it.
- A `pack` or `segment` manifest also carries `schema`, `dataset`, `tier`, `span.start`, `span.end`, `count`, `bytes`, `psl`, `source`, `writer` and `sha256`. `source` is one id, or several separated by commas. When it names one id, the manifest also carries `precision`, `day` or `second` (`VERIFY_ANNOTATIONS` of `packages/pack/src/verify.ts`). `docs/format.md` section 8 states the values of `dataset`, `count`, `bytes`, `sha256` and `writer`.
- A segment also carries `adapter` (the adapter's directory name), `parser` (the source's registry `parser`), `cursor.before` and `cursor.after` (the adapter's cursors as canonical JSON, each at most 1024 characters), `url` (the URL the raw bytes came from when the draft names one, as `adapters/thc-ct` does; else the source's registry `urls`, joined by one space) and `fetched` (the time of the adapter run). A segment of a stream source that has a raw lane object also carries `raw`, that object's tag. A value of 1 to 1024 characters with no control character is the one rule of an annotation value (`annotationProblem` of `packages/ghcr/src/layout.ts`), which `scripts/ghcr/push.mjs` and `packManifest` apply. The writer of `scripts/ingest/run.mjs` refuses a cursor that breaks it before it writes the segment (`WriteFault` `cursor`), and `run.mjs` refuses a returned cursor that breaks it before it proposes it, so a stream adapter keeps its cursor within it. The cursor of `oi-nrd`, three topics of one partition, is 312 characters at the offsets of 2026-10-31 (MEASURED, DOM-026), and a recorded test of `adapters/oi-nrd` holds it within 1024. A segment's cursors are its topic's slice of that cursor. DOM-036 measures the cursor of `oi-cs`. `run` and `fetched` differ between two runs of one window, and `scripts/ghcr/push.mjs` still finds the second `present` by the same `sha256`, artifact type and layers (`docs/format.md` section 8), and names the digest the tag holds, which the proposal then carries.
- A quarantined segment also carries `quarantine`, with the value `1` (§5.8). `packFromManifest` of `packages/root` reads it into the root's pack entry as `quarantine: true`, and refuses any other value (§4.6).
- A `domains` pack of tier `d` to `y` built with a quarantined input also carries `quarantined-inputs`, the source ids of those inputs, sorted, one space apart (§5.3, "Quarantined inputs"; `docs/format.md` section 8).
- A raw lane object (§3.4) carries `source`, `span.start`, `span.end`, `bytes` (all its raw bytes), `sha256` (of all its raw bytes in member order), `members` (their count), `adapter`, `parser`, `url`, `fetched` and `run`. Its `created` is the end of the window. Stream raw objects are pushed before their segments. The standalone ISC archive uses the same layout.
- A `state` manifest carries `sha256` (of its one layer) and `run`. A delta's manifest also carries `filter`, the `ledger-filter-YYYYMMDD` tag that the delta pairs with. The `created` of a `state.json` object is the state's `updated`, of a delta the time of its move, and of a filter the end of its day.
- A `ref` manifest carries `sha256`, `bytes` and `url` (`.github/workflows/ref-refresh.yml`). `sha256` is the sha256 of the file, which is also the digest of its one layer. `url` names where the bytes came from.

A blob is scoped to its repository, so the root records the repository next to every digest.

### 4.3 Reading GHCR

A reader sends `Authorization: Bearer QQ==` first. GHCR accepts that token for a public package.
If GHCR answers 401 or 403, the reader asks the anonymous token endpoint for a pull token and tries once more.
A blob request answers 307 to a signed URL on `pkg-containers.githubusercontent.com`. That URL needs no credential and supports `Range`.
READ `docs/research/reference/ghcr.ts` and `mirror@669ac72:docs/worker.md` ("GHCR tokens").

| Measurement | Value |
| --- | --- |
| Manifest GET, 300 of 300 at concurrency 50 | median 0.45 s, p95 0.53 s (MEASURED 2026-10-27, design B M7) |
| Signed URL life | about 7 to 8.7 minutes (design A M11, design B M7) |
| Range read of 64 KB from 25 MB | 0.94 s from Nepal, 206 (design A M11) |
| Range read through an unoptimised Worker route | 1.5 to 3.0 s (design A M11, design B M7) |
| Pushes | 2,000 requests a minute per token, 10 GB a layer, 10 minutes an upload (READ `mirror@669ac72:docs/measurements.md`) |
| Push speed from a runner | 63.5 to 121.4 MB/s, MB being 10^6 B: four pushes of one layer of random bytes, 1,536 MiB or 4,096 MiB (MEASURED 2026-10-28, DOM-006, runs 40714201294 and 40716636421, `docs/research/measure/DOM-006/`) |

Reads through a Worker are MEASURED 2026-10-30T19:26Z to 19:36Z (DOM-007, `docs/research/measure/DOM-007/result.json`). The probe Worker's route `/range` (`probes/worker/src/range.ts`) reads a manifest by digest, follows the blob's 307, and reads 25,600 B of the signed URL with `Range`. A cold read makes those 3 subrequests. A warm read finds the block in the Cache API and makes none. The client was the operator's machine in Nepal, and the colo KTM answered every request. Latency is the client's, from the start of a request to its last byte.

| Read | Requests a second, for 60 s | Requests | 206 | 429 | 5xx | p50 ms | p95 ms | max ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Cold | 20 | 1,200 | 1,200 | 0 | 0 | 716 | 1,741 | 4,322 |
| Cold | 50 | 3,000 | 3,000 | 0 | 0 | 703 | 1,103 | 4,022 |
| Cold | 100 | 6,000 | 6,000 | 0 | 0 | 699 | 728 | 1,872 |
| Warm | 20 | 1,200 | 1,200 | 0 | 0 | 23 | 32 | 62 |
| Warm | 50 | 3,000 | 3,000 | 0 | 0 | 19 | 32 | 323 |
| Warm | 100 | 6,000 | 6,000 | 0 | 0 | 17 | 27 | 324 |

- At 100 requests a second, each cold read made a manifest GET and a blob GET to GHCR and one range read to the blob store. That is 12,000 GHCR requests and 6,000 range reads in 60 s, and none answered 429 or a 5xx.
- A cold read one at a time is slower than a cold read under load. 30 cold reads of each size from 1 KiB to 1 MiB, one at a time, had a p50 of 1,384 to 1,578 ms and a p95 of 2,256 to 2,914 ms. The route's own time is within 20 ms of the client's, so the time is in the subrequests. The cause is not measured.
- On 2026-10-29, 2 of 30 cold reads of 1 MiB passed the route's cap of 10 s on one subrequest, at the blob store. On 2026-10-30, 0 of 30 did.
- The numbers are of one colo. A GitHub runner's colo is not measured.

### 4.4 The pack format

A pack stores sorted records in blocks. It has a sparse index. Its identifier is `DPK1`. `docs/format.md` is created by DOM-017 and states every byte.

| Part | Content |
| --- | --- |
| Records | Sorted by key. Each record stores the shared-prefix length with the previous key, the suffix length with flags, the suffix bytes, then the dataset's fields. |
| Block | 4,096 records by default. The index header states the number, so a reader never assumes it. A block is compressed with `deflate-raw`. The part header names the codec (`deflate-raw` is codec 1, `gzip` codec 2), so a measurement that prefers another block size or codec changes a default of the writer and no byte of the layout. |
| Part | A run of blocks, at most 1 GiB. Parts are disjoint and ordered by key. A pack has one part or many. |
| `idx` layer | Two levels. The top level holds the first key of every 64th index page. The second level holds, per block, the first key, the part, the offset and the lengths. |

Why these choices.

- Reversed keys: §3.2.
- `deflate-raw`: Workers decode it natively with `DecompressionStream`. The measured density is 6.04 bytes a name at 4,096 names a block. Brotli level 9 and zstd level 12 are within 1.5% of it (design B §2.4 item 3, MEASURED 2026-10-27 06:27Z).
  Front coding alone costs 12.0 bytes a name.
- Decode CPU in a Worker: one block of 4,096 names costs at most 2 ms of CPU at p99, and an answer of 1,000 rows at most 5 ms. Both are under DOM-008's lines of 3 ms and 15 ms, so `deflate-raw` at 4,096 names a block stays the default. The table below is MEASURED 2026-10-30T18:44Z to 19:18Z (DOM-008, `docs/research/measure/DOM-008/result.json`).
  Each row is 200 invocations of the probe Worker on workers.dev, sent one a second. Each invocation makes two ranged R2 reads, inflates the blocks with `DecompressionStream("deflate-raw")`, checks their CRC-32, scans every record and answers JSON. The CPU time is the platform's count of the whole invocation, in whole milliseconds, read from `wrangler tail`.

  | Read | Names | CPU p50 ms | CPU p99 ms | CPU per 1,000 names, p50 and p99 ms |
  | --- | --- | --- | --- | --- |
  | 1 block of 1,024 | 1,024 | 1 | 1 | 0.977, 0.977 |
  | 1 block of 4,096 | 4,096 | 1 | 2 | 0.244, 0.488 |
  | 1 block of 16,384 | 16,384 | 3 | 8 | 0.183, 0.488 |
  | 16 blocks of 4,096 | 65,536 | 12 | 17 | 0.183, 0.259 |
  | 16 blocks of 16,384 | 262,144 | 44 | 54 | 0.168, 0.206 |
  | 1,000 rows from 1 block of 4,096 | 4,096 | 3 | 5 | 0.732, 1.221 |

  An answer that decodes about 262,000 names in one invocation passes 50 ms of CPU at p99. The sample's blocks hold about 0.84 times the raw bytes of a mean block of a whole day. The CPU time under concurrent requests in one isolate is not measured.
- 4,096 names a block: 6.04 B a name, 7,948 blocks for 32.5 million names. 1,024 names cost 6.26 B and 31,792 blocks. 16,384 names cost 5.93 B and 1,987 blocks.

A lookup reads the cached top index, one index page, and one block. A cold lookup costs at most two small range reads per pack.
A merge reads packs sequentially, merges by key with minimum and maximum, and writes a new pack. The same inputs give the same bytes. Compression parameters are fixed.

### 4.5 Tiers and the live set

A tier is a merge level. A pack of a higher tier covers the spans of the packs it replaces.

| Tier | Span | Built from | Built by |
| --- | --- | --- | --- |
| `seg` | one adapter window, 10 minutes or more | the source | the adapter |
| `h` | one UTC hour | the segments of the hour | the first live run after the hour closes |
| `d` | one UTC day | the 24 hour packs, and the THC day | the daily compaction |
| `w` | one ISO week inside one calendar month | the 7 day packs | the weekly compaction |
| `m` | one calendar month | the week packs, and the day packs of the weeks that cross its first or its last day | the monthly compaction |
| `y` | one year | the month packs | the yearly compaction |

The live set is the smallest set of packs that covers `[corpus_since, as_of]` with disjoint spans. The root lists the live set.
The one exception is in `names`, `domains` and `rev`: a segment may overlap a pack of other sources, as the THC day segment lies beside the hour packs of the live lanes until the daily compaction. `feed` and `new-name` have no exception. A window is read over disjoint packs (`planWindow` of `packages/feed`), and a source that arrives as one day segment enters them through the day pack.
A root whose live set leaves a hole is refused (§4.6). The live ingest adds the packs that `state` owes with `--partial`: the packs that keep the live set are promoted, and each other one waits, still owed, until a pack covers the hole or the item expires (§4.7 rule 2, §5.4).
A query reads the live set. A week that crosses the first of a month is never compacted, so the days of a month before its first Monday and the days of its last week stay day packs until the monthly compaction. The worst fan-out is then 6 segments, 24 hours, 12 days, 4 weeks, 11 months and the years: about 57 packs and one a year for the `names` dataset, by the rule of the table. The year 2026 of `names` is never built (the verdict `wait` below), so its four month packs stay live beside them: about 61 packs, and one a year from 2027.
Each pack costs at most two range reads. The `feed` dataset is small, so its fan-out is cheap.
Compaction replaces packs in the live set. It never deletes a pack from GHCR.

**The unit.** `packages/compact` (DOM-023) builds the tiers `d`, `w`, `m` and `y`. `planTier(root, dataset, tier, start, options)` reads the root's live set and gives one verdict for one unit. Its options are `now` (ISO 8601 to the second; with it the rule of expected sources runs), `expected` (default `EXPECTED`) and `absorb`. The plan also names `late`, the expected sources a day goes on without, and `absorb`, true when the unit takes late segments into a live day pack:

| Verdict | When |
| --- | --- |
| `skip` | The unit is a week that crosses the first of a month. Or every day of the unit is a day the root's `gaps` names: no empty pack is written (ruling 24). Or every pack of a unit of `feed` or `new-name` is quarantined: no empty pack is written either, and the unit of the tier above replaces those packs. Or the unit lies wholly before the dataset's `corpus_since`: no pack covers it, and no pack of it is ever built (**Before `corpus_since`**, below). |
| `present` | A live pack of the tier, or of a higher tier, covers the unit. Under the option `absorb`, a live day pack with live segments inside its day is `ready` instead (§5.3, "Absorb"). |
| `wait` | The packs of the tier below (`SLOT_TIERS`: `h` and segments for a day, `d` for a week, `w` and `d` for a month, `m` for a year) do not cover the unit. A span on a day that `gaps` names for any source is no missing span, whether no pack covers the day or some pack covers it in part, since the root accepts a hole that `gaps` names (ruling 24, §4.6). For a day of `names` or `domains`, a source of `EXPECTED` with no live pack in the day and no gap day there is a missing span until its instant, when `planTier` gets `now` (§5.3, "Late sources"). A quarantined pack of `feed` or `new-name` covers its span as a pack of the tier below does. It is no input of any tier, and the output replaces it. So a week replaces the hour packs of a day whose every pack is quarantined, and does not wait on them. For a day, a source of its packs whose live packs end before the day ends is missing too: the hour packs it has yet to add would overlap the day pack. Only the days `gaps` names for that source excuse its tail. A gap of another source says nothing of this lane's clock. A span before the dataset's `corpus_since` is missing too, named as such, and a unit that starts before `corpus_since` and ends after it is never built (**Before `corpus_since`**, below). The verdict names each missing span and the packs of other tiers found there. |
| `ready` | The inputs, in the root's order, and every manifest the output replaces. |

**Before `corpus_since`.** A unit that starts before its dataset's `corpus_since` is never built (the Decision of DOM-023, ruling 20). The root derives `corpus_since` from the first span start of the dataset's packs (§4.6). So a pack that spanned the whole unit would move `corpus_since` back to the unit's start, a coverage no source gives (`AGENTS.md` absolute 11). A pack from `corpus_since` alone would not span its tier unit, and the live-set rule refuses it (§4.6). Such a unit that ends after `corpus_since` keeps the verdict `wait`, and its reason says that it is never built because it starts before `corpus_since`. A unit that lies wholly before `corpus_since` is `skip`.

The cost is bounded: the first partial unit of each tier stays at the tier below. For `names`, whose corpus starts at 2026-09-01, the year 2026 stays four month packs. The day 2026-09-01 and the month 2026-09 start at `corpus_since` and are built. The week from 2026-08-31 crosses the first of September, so it is `skip`, and the month 2026-09 takes its days 2026-09-01 to 2026-09-06. MEASURED 2026-10-30T04:11:42Z, `planTier` called by `node` on a synthetic root of the four month packs of `names` from 2026-09: the year 2026 is `wait`, with the reason that it is never built, and the year 2025 and that week are `skip`. The two tests of `packages/compact/test/plan.test.ts` whose names hold `corpus_since` hold both verdicts.

The exact join writes the day pack of `feed` (`buildFeedDay` of `packages/feed`, DOM-022). A merge of its hour packs does not, because the verdicts of the hour packs are provisional (section 5.8 step 5). The daily job takes from `planTier` the verdict and the manifests that the day pack replaces. `new-name` has no hour pack. It enters only through the exact day pack of DOM-041, whose Decision rules out a filter of names (the Decision of DOM-023, ruling 20), and `scripts/compact/hour.mjs` writes the hour pack of `feed` alone (READ its header).

Both builds of `feed` read the certificate facts of their segment inputs, the `facts.json` layers (`docs/format.md` section 19), so a row of a domain whose `oi-nrd` certificate is older than 7 days is `suspect`, and a fresh event of the same domain clears it. `hour.mjs` prints `facts SEGMENTS KEYS`. `day.mjs` writes the merged layer onto the `domains` day pack, and a `feed` day built from a live `domains` day pack reads that pack's layer and prints `facts names:TAG KEYS`. The carry of the hour packs' suspect verdicts stays: a row suspect in an hour stays suspect in its day.

`mergeSpan` builds every other unit. A live pack that crosses an edge of the unit is refused (`straddle`): no pack of the unit can replace it. A pack marked quarantined (its entry's `quarantine` field, ruling 23) is no input of `feed` or `new-name`, and the output still replaces it. In `names`, `domains` and `rev` it is an input.

**The merge.** `mergeSpan` is a streaming k-way merge (`mergeRecords` of `packages/pack`, with the rules of `docs/format.md` section 5.6). It holds one block of each input and one output block. A second pass, `checkMerged`, walks the output beside one cursor on each input: the output holds exactly the distinct keys of the inputs, and each record is the merge of the inputs' records of its key. It shares no code with `mergeRecords`. It calls the dataset codec's `codec.merge` and `codec.key`, which `mergeRecords` calls too, and compares two records by their bytes from `codec.encodeRecord`, which the writer calls (READ `packages/compact/src/check.ts` and `packages/pack/src/merge.ts`). So a defect in the codec's record rule passes both. The record rule is held by its own tests (READ `packages/pack/test/codec.test.ts`: per source the earliest first and the latest last, the flags ORed, and every merge idempotent, commutative and associative). Any difference refuses the output (`count`), with both counts and the first key that differs. A range job runs the same pass over its own part (`checkRange`). The pass reads the inputs' keys up to the key after the part's last. It starts at the part's first key, or at the start of the key space for part 0. Assembly holds each part's first key to the key after the last record of the part before it. So the checks of all parts cover the key space, with no key in two. A key that the merge drops before the first part, or between two parts, fails the check of one part.

**Ranges.** A large merge runs as an Actions matrix. `planRanges` cuts the key space at index page keys into ranges of about equal input bytes, the bytes before a cut being the compressed bytes of the input blocks whose first key is below it: the shards of mirror-archlinux, whose `SHARD_BYTES` is 536,870,912 (READ in the Premise of DOM-023, `TODO/storage.md`, from that repository's docs/design.md, "Shards"). The target is `DEFAULT_RANGE_BYTES`, 536,870,912 B, and a merge has at most `MAX_RANGES`, 256, ranges (section 5.1). The pack must also fit one manifest. A range owns at most one part, so a pack holds a part a key range and its `idx`, and with a time copy a part a time range and `time.idx`. `scripts/ghcr/push.mjs` pushes at most `MAX_LAYERS`, 256, layers, the largest count both push runs of DOM-006 accepted (READ its comment), and `packages/compact` holds the same number, which a test of `scripts/compact` holds equal to the push tool's. So `rangeCeiling` caps the ranges at 255, or 127 for a `feed` or `new-name` pack of tier `d` to `y`. The time copy is cut into no more ranges than the key copy, though by bytes it may want one more, since it is 0.982 to 1.104 of the key copy's bytes (`docs/format.md` section 14.6). `planFile`, the plan read back, and `packManifest` each refuse a pack of more layers. The ranged layout keeps the blocks of one writer byte for byte, because the format allows a short block only at the end of a pack (`docs/format.md` sections 2 and 6.5). A range owns the blocks whose first record falls in it, and writes them as one part of at most 1 GiB. The ranges that own a block take the part numbers 0, 1, 2 in key order. A range cannot know where its first block starts until the ranges before it are counted, since the merge folds the keys that two inputs share. So a matrix runs in two stages. Stage 1 counts the distinct keys of each range (`countRange`), and stage 2 writes each range's part from every range's count (`windowOf`, `writeRange`). `assembleRanges` builds the index of all parts. It refuses a range that is missing or given twice, parts out of order, a count that is not the count of its index, and two ranges that do not meet: each part's first key is the key after the last record of the part before it. `hashParts` reads every block back, holds it to its CRC-32, and computes the identity of `docs/format.md` section 8.

**The time copy.** A tier pack of `feed` or `new-name` carries its time copy (`docs/format.md` section 14). When every input has a time copy and no key is in two inputs, the time copy is the k-way merge of the inputs' time copies by time key, by range like the key copy. The key merge's record count equals the sum of the input counts exactly when no key is shared. Otherwise assembly sorts the canonical key rows in runs of at most 500,000 rows and merges their time packs in `(first_seen, key)` order. It permits up to 128 runs, with one 512-row block held per run during the merge, and at most 4 GiB each of run files and staged time output. Assembly compares the full row sums before publishing the sorted artifact and checks the index bind for both modes. The workflow's pre-push verifier reads both copies and compares them again.

**The manifest and the tag.** `packManifest` builds the OCI manifest: its layers `part.NNN`, `idx`, for a time copy `time.part.NNN` and `time.idx`, then its `extra` layers, such as `summary.json` of a `feed` day pack, and the annotations of section 4.2. It builds the manifest of an hour pack too (tier `h`). It reads the manifest back through `packFromManifest` of `packages/root`, so the promotion's refusals happen before any push. `tagDecision` reads the tags of the package. A tag of the unit that is there means the unit is present, and a re-run writes nothing. A rebuild takes the next tag of the span, `-r2` and up (ruling 25), from `nextTierTag` of `packages/ghcr`.

**A re-run of a rebuild.** A re-run of a rebuild whose push landed first finds the build that holds its bytes, and writes nothing. The caller gives `tagDecision` the `dev.pkgforge.domains.sha256` it is about to write, and the same annotation of each build of the span. A build whose annotation equals it answers `present`, with that build's tag, the latest such build when two match. Only when no build matches does the rebuild write, under `nextTierTag`. A build that the tags list and the map of annotations lacks is a `usage` fault, so a caller cannot skip the read. MEASURED 2026-10-30T04:11:42Z, `tagDecision` called by `node` with the builds `names-d-20261026` and `names-d-20261026-r2`: a rebuild of the bytes of `-r2` answers `present` at `-r2`, and a rebuild of other bytes answers `write` at `-r3`. The test of `packages/compact/test/manifest.test.ts` whose name starts `tag: a rebuild whose sha256 a build already holds` holds this.

When a rebuild is asked and the span has builds, `assemble.mjs`, `hour.mjs` and `day.mjs` read each build's manifest with no credential, through the one helper `decideRebuild` of `scripts/compact/plan.mjs` (READ its `buildSha256s`). A build whose manifest GHCR does not give, or whose `dev.pkgforge.domains.sha256` is not 64 lowercase hex digits, is exit 1, never 4: the package lists the build, so the build is lost, or its package went private since. The tests of `scripts/compact/assemble.test.mjs`, `scripts/compact/hour.test.mjs` and `scripts/compact/day.test.mjs` whose names hold `rebuild` and `exit 1` plant a manifest GHCR does not give and one with no annotation, and the one of `assemble.test.mjs` plants an annotation in capitals too.

**The scripts.** `scripts/compact/plan.mjs` plans a unit from `root:latest` or a `root.json` file, and writes the plan and the matrix `{ "include": [{ "range": I }] }`. It exits 3 for `wait`. `scripts/compact/range.mjs` runs stage 1 (`count`), stage 2 (`write`), or both for every range in one process (`all`). It reads the inputs from files or from GHCR with no credential, writes each part to a new file with its digest and size, and checks each part with `checkRange`. `scripts/compact/assemble.mjs` assembles the parts, sorts the time copy when it must, and writes the index, `manifest.json` and `blobs.json`. With `--inputs`, it also runs `checkMerged` over the whole pack, which reads every input again. Without `--inputs`, the checks of the ranges hold the pack. If the package holds a build of the unit, it prints `present PACKAGE:TAG`, writes nothing and exits 0. Each script pushes nothing, and their headers state their exit codes. The job `assemble` pushes the layers that `blobs.json` names with `scripts/ghcr/push.mjs`, which builds the pushed manifest itself from those layers and the annotations of `manifest.json` (§5.3). Each checks its output paths before it reads anything: an output that is a directory where a file goes, a file where a directory goes, or under a directory that is not there, exits 2. A blob that the validated root, or the plan made from it, names and that GHCR does not give with no credential exits 1, never 4: the root was promoted only after each package read publicly (section 4.7 rule 7), so the pack is lost or its package went private since. Exit 4 is left to the root's own read. A test gives `range.mjs` a merge that drops the smallest key, and `range.mjs` exits 1 with `FAIL count`. A test gives `assemble.mjs --inputs` a part written again without one key, and it exits 1 the same way. Without `--inputs`, `assemble.mjs` holds the count both ways: a pack of exactly the inputs' records when a range says a key is in two inputs, or of more records than the inputs when none says so, exits 1 (READ `scripts/compact/range.test.mjs` and `scripts/compact/assemble.test.mjs`, the tests whose names hold `FAIL count`, `drops one input key` and `held both ways`). MEASURED 2026-10-30T09:30:53Z by `measure-compact.yml` (run 41032308505, `docs/research/measure/DOM-023/result.json`): one range of a `names` week, 7 synthetic day packs of 92,402,051 records in 577,765,791 B read from local files, took 82.71 s to `count` and 382.11 s to `write` on an `ubuntu-24.04` runner of 4 CPUs, at a peak RSS of 300,572 KiB and about 1.2 CPUs, and used 522,960,896 B of disk. The read from GHCR by range, a time copy and the sort of `sortTimeCopy` are not in it.

### 4.6 The root manifest

`root:latest` is an OCI manifest of kind `root`, at most 64 KiB, the Worker's cap. Its layers are `root.json`, `sources.json` and `coverage.json`, each `application/json`. Its layer `root.json` is the machine contract (§11). `validateRoot` of `packages/root` (DOM-020) holds its schema, and refuses a `format` it does not know. It holds:

- `format` (`domains.root.v1`), `root_seq` (a whole number from 1 that only grows), `as_of` (the latest span end of a live pack, or null when the root names none), `created` (when the promotion built it, to the second; the dated tag `r-<created>` of `rootTag` names it), and `previous` (the manifest digest of the root it replaced; null for the first root alone, `root_seq` 1).
- `psl`: the sha256 of the list pinned at promotion, the `dev.pkgforge.domains.sha256` annotation of the `ref` package's `psl-<sha12>` (held equal to that tag's one layer).
- `psl_live`: the sorted sha256 of every list a live pack was built under, read from each pack's `dev.pkgforge.domains.psl` (ruling 22). `psl` is in `psl_live` only once a pack is built under it. No compaction recomputes a pack under a new list: the plan steps of the compaction workflows hold a ready unit whose keys depend on the list and whose inputs carry more than one PSL hash (§5.3, "PSL lists"). So `psl_live` keeps naming the older lists. The recompute under one list is an open duty of DOM-023.
- `corpus_since` per dataset (the first span start of its packs), `gaps` per source (the days it is known to lack, carried forward, for example the THC days 2026-10-04 and 2026-10-09; a promotion adds days with `--gap` and drops a day that an added segment of the source spans whole, §4.7 rule 2), `through` per source (the latest span end of a live pack that carries it), and `counts` per dataset (packs and records).
- `datasets`, with the live packs of each, in span order. Each pack has `repo`, `tag`, `tier` (`seg` for a segment, or `h` to `y`), `span` (`start`, `end`), `manifest` (digest), `pack` (`sha256`, the decoded identity, and `bytes`, from its annotations), `idx` and each of `parts` (digest and size), `count`, `key_min` and `key_max` (from its index head; null for a pack of no record), `sources` and `psl`. A pack of `feed` or `new-name` that carries a time copy (`docs/format.md` section 14) also has `time`: `{ "idx": { digest, size }, "parts": [{ digest, size }, ...] }`, its layers `time.idx` and `time.part.000` and up. A pack with no time copy has no `time` field, never a null one, and no pack of another dataset has one. `packFromManifest` takes the two layers both or neither, and holds the time index head to the pack: its dataset byte (6 for `feed`, 7 for `new-name`), its record count (the key index's), each part's size (the layer's), and the first `first_seen` of its key bounds no earlier than the span's start and the last before its end, the half of the bind `readFeed` holds before it reads a block of the copy. `validateRoot` holds the shape, each blob at least the header of its kind (64 B for the index, 16 B for a part), and `planWindow` of `packages/feed` reads it. A writer's `validateRoot` also refuses a pack of `feed` or `new-name` of tier `d`, `w`, `m` or `y` that holds records and lists no time copy, since `readFeed` would refuse every page over it; a reader's leaves that to `readFeed`, so one bad pack fails the pages over it and not the whole root. `pack.bytes` counts the key copy alone, as the annotations do. A quarantined segment has `quarantine: true` (ruling 23; `QUARANTINE_FIELD` of `packages/root/src/root.ts`, which `packages/compact` re-exports). Every other pack has no `quarantine` field: `validatePack` refuses another value and the field on a pack of a tier above `seg`, whose quarantined inputs its annotation `quarantined-inputs` names (§4.2). `packFromManifest` sets it from the annotation `dev.pkgforge.domains.quarantine` of value `1`, and refuses any other value of that annotation.
- `withdrawn`: the manifests a rollback took out of the live set, each `{ "manifest": "sha256:...", "at": ... }`, where `at` is the `created` of the root that withdrew it, sorted by manifest, and `[]` in the first root. A rollback's new root lists the live root's entries, each with its own `at`, plus each manifest that the live root or a root between it and the target names and the target does not (at its own `created`), minus each manifest the target names. So a pack a compaction replaced after the target was live, which no live root names any more, is listed too. A root of that chain created more than 31 days before the rollback adds nothing: the run that first added a pack it names started before that root, past GitHub's 30 days of re-runs, and a newer root that names the pack adds it. Every root drops the entries whose `at` is more than 31 days before its `created`: GitHub re-runs a workflow run up to 30 days after its initial run (READ 2026-10-29T11:19:40Z, https://docs.github.com/en/actions/how-tos/manage-workflow-runs/re-run-workflows-and-jobs), and the day more is a margin. `validateRoot` holds its shape and order, each `at` no later than `created` and at most 31 days before it, and no manifest it lists among the live packs. A writer refuses a root without it.

- `dumps.rdns` (DOM-042) lists admitted raw THC monthly archives in tag order. Each entry holds `tag`, the immutable OBS `manifest` digest and the whole compressed archive's `sha256`. The initial tag is `thc-rdns.YYYYMM`. Corrected bytes take `thc-rdns.YYYYMM.<archive-sha12>` and keep the initial artifact. The pinned manifest holds the ordered chunk descriptors. The field is optional and has no effect on derived values, source coverage or the DPK epoch. Ordinary promotions carry it forward. Rollback takes the target's catalog and lists the removed manifest digests in `withdrawn`. Before any dated push, the writer checks the public existence of the pinned manifests and applies the reader's 8 MiB limit to each root layer.

Every derived field (`as_of`, `psl_live`, `corpus_since`, `through`, `counts`) is computed again from the packs by `validateRoot` and must be equal. A writer refuses a field or a dataset it does not know. A reader ignores them (§11), and then holds only the per-dataset fields of the datasets it knows.

Jobs that read as writers refuse fields their commit does not know. Queued jobs and re-runs keep their original code. DOM-029 writes `quarantine` only on a quarantined segment and `state.gaps` only while a gap is pending. The tests in `packages/root/test/root.test.ts` and `packages/state/test/guard.test.ts` pin the old field lists. The first THC-bearing root is already incompatible with an earlier writer: `sourcesLayer` refuses a live source absent from its registry. A failed promotion leaves the root in place and its owed additions available to a later run on the new commit. Compare queued and running workflow SHAs before the first THC promotion.

The earlier live-set validator also refuses a hole that is accepted only by the new gap rule, including in reader mode. The current deployed head-only routes do not call `datasets()`. Deploy routes that do from code that understands the new rule. For a code rollback, stop the new promotions, use the new tooling to roll the root back to a root before the first THC promotion, and verify the live state is readable by the target writer before putting that writer back. A root rollback does not rewrite `state:latest`; pending gaps and owed THC additions must be resolved on the compatible tooling. See DOM-029 for the rollout proof.

The live-set rule of §4.5, as `validateRoot` holds it for each dataset. A compacted pack (`h` to `y`) spans exactly its tier unit, aligned, under the tag `tierTag` gives it, or that tag with `-rN` for a rebuild of the span (§4.7 rule 2, ruling 25). Two compacted packs never overlap. Two packs that share a source never overlap, so a merge that left a pack it replaced in the set is refused. In `names`, `domains` and `rev` a segment may overlap a pack of other sources: the THC day segment lies beside the hour packs of the live lanes until the daily compaction. That is the one exception to the disjoint spans of §4.5. In `feed` and `new-name` no two packs overlap, a segment neither (`SEGMENT_OVERLAP` of `packages/root`). The union of the spans is one interval from `corpus_since`, except for a hole that `gaps` names, and no empty pack is written for such a day (ruling 24). `checkLiveSet(dataset, packs, gaps)` accepts a hole when one source lists every UTC day the hole touches in `gaps`, and that source is carried both by a pack that ends where the hole starts and by a pack that starts where it ends. So THC's hole of 2026-10-04 has a THC segment on each side, and an outage of a stream lane on that day still shows, because the hour pack before it does not carry `thc-ct`. Any other hole is refused as a missed promotion, with a message that starts `a hole from A to B: no pack covers it` and names the days a candidate source does not list, or says that no source is carried on both sides. `validateRoot`, `keepLiveSet` of `scripts/root/promote.mjs` and `buildRoot` pass the root's `gaps`. No manifest digest appears twice in a root.

`sources.json` (format `domains.root-sources.v1`) is the registry, `config/sources.json`, with each source's `through`, held equal to `root.json`, and its `fetched` time, given or carried from the previous root (§3.5). A live pack may carry only a source the registry holds. `coverage.json` is the coverage table of DOM-035. Until DOM-035 writes it, the layer holds the table's shape with nothing measured: `as_of` and `day` null, no pair, no gap.

The first promotion finds no `root:latest`: the root is `root_seq` 1, `previous` null, `as_of` null, with no dataset unless it adds packs, and `psl` the list it is given to pin. `layerBytes` writes each layer as compact JSON with one final newline: machines read it, whatever its spacing. `root.json` then holds about 0.73 KB for each pack entry of one part and three sources, about 97 B for each further part and about 115 B for each withdrawn entry: about 37 KB (36,742 B) for 50 packs of one dataset, fewer than the worst fan-out §4.5 gives for `names`, and about 182 KB (181,552 B) for 50 packs in each of the five datasets [E]. A time copy of one part adds 218 B to its pack's entry [E] (50 `feed` hour packs with one, less 50 without). Each is measured on synthetic entries with `node scripts/root/size.mjs` at 2026-10-29T14:34:49Z, and its test holds these figures; the first real roots replace them. The 64 KiB cap is the manifest's, not the layer's: `scripts/root/lib.mjs` reads a layer of up to 8 MiB. A Worker reads it once, then reads blobs by digest.

### 4.7 Write rules

⛔ Nothing is ever deleted from GHCR (ruling 5). No script calls the packages DELETE API, `oras manifest delete` or `crane delete`.
A static check refuses them (entry DOM-014).

1. **Write-once tags.** A tag that exists is never written again. A script reads the tag first. The same digest means skip. Another digest is a fault that stops the job.
   A file source that republishes other bytes gets a new tag with a new `sha12`.
2. **Forward-only root.** `root:latest` moves only after everything it names exists on GHCR, by an anonymous HEAD of each pack's manifest by digest. Verification (§5.8) is the duty of the job that wrote each pack, before it calls the promotion; `scripts/root/promote.mjs` holds each pack's manifest and index head to each other and does not check that the verification ran. A segment whose manifest carries `dev.pkgforge.domains.quarantine` joins the root with `quarantine: true` in its pack entry: it is served, and the planners of `new` leave it out (ruling 23). `--gap SOURCE=YYYY-MM-DD`, the input `gap` of `root-promote.yml`, adds a day to the root's `gaps`, so the live-set rule takes the hole there (§4.6). After the live-set rule kept the additions, a gap day of a source is dropped when a kept segment of that source spans the whole day and the root still builds without the day, and the promotion prints `gap dropped SOURCE DAY: REF spans it` or `gap kept SOURCE DAY: ...`. A compacted pack never drops a gap, since a month pack that carries `thc-ct` still lacks 2026-10-04. It builds the next root with `root_seq` the live one plus 1 and `previous` the live digest, and each replacement spans every pack it replaces and carries each of their sources.
   A delayed report for a gap absent from the live root can also be suppressed if a same-source segment spans the entire day and the resulting root still validates. If the segment has been compacted, `scripts/root/gaps.mjs` follows its replacement lineage within one dataset. One walk examines up to 366 candidate days and starts at most 96 previous-root reads. The 120-second budget bounds new reads and rate-limit waits. An in-flight read has its own timeout. For changed manifests the proof checks the withdrawal horizon. An unconfirmed report is kept. A gap already in the live root still requires a newly added full-day segment for removal.
   An ordinary promotion can supply `--expect-root sha256:<64 lowercase hex digits>` through the `expected_root` input of `root-promote.yml`. Under `root-writer`, a changed or absent live root causes exit 1 before candidate packs are read. The caller can then re-read the live root and model the request again. A rollback still takes its dated target through `rollback_to` alone.
   It reads `latest` with the job's token just before it pushes the root under its dated tag `r-<created>` (write-once, with `scripts/ghcr/push.mjs`), and again just before it moves `latest` with `oras tag`. Either read refuses the move, exit 1, when `latest` is not the root the run planned on, when the new `root_seq` is not above the live one, when the new root was created no later than the live one, or, outside a rollback, when the new root shrinks the live one: an `as_of` below it, a dataset's `corpus_since` later or gone, or a source's `through` earlier or gone.
   `as_of` may stay equal: a compaction replaces packs and does not extend the corpus. A rollback (`scripts/root/rollback.mjs`) is a new root with a higher `root_seq` that names the packs of an older root, so it may shrink the root, never lower `root_seq`. Its target must have been live once: it is on the chain of `previous` from `latest`, so a dated root that never became `latest` is refused.
   A rollback lists in `withdrawn` each pack it takes out, and each pack a root since the target named and a compaction replaced (§4.6), and every later root refuses an addition or a replacement whose manifest `withdrawn` lists, so a re-run of the promotion that first added such a pack cannot put it back. A withdrawn pack comes back through a rollback to a root that names it, or under its own digest once its entry leaves the list (§4.6). `buildRoot` does not refuse a pack of the same span under another manifest digest. The withdrawn pack keeps the tag its span gives, write-once (rule 1). So a rebuild of the span takes that tag with the suffix `-rN`, such as `names-d-20261026-r2`, then `-r3` (ruling 25). The first build carries no suffix. N is a whole number from 2 to 2^53 - 1 (`Number.MAX_SAFE_INTEGER`), with no leading zero. The same holds for any tier pack found bad after its push. In `packages/ghcr/src/layout.ts`, `tierTag` builds the suffix, `parseTierTag` reads it back, and `nextTierTag` gives the next free tag of a span from the package's tags. `checkTag` refuses a value that is not a string, and the suffix on a tag that is not a tier tag. `validatePack` of `packages/root` accepts a tier pack's tag only as its span's tag or that tag with `-rN`. `nextTierTag` names a tag for bytes that no build of the span holds. So a re-run of a rebuild whose push landed first finds the build that holds its bytes, by its annotation `dev.pkgforge.domains.sha256`, and writes nothing: `tagDecision` of `packages/compact` compares that annotation of each build with the value the run is about to write (§4.5, "A re-run of a rebuild"). A test of `packages/root/test/build.test.ts` withdraws `names-d-20261026` by a rollback, and a later promotion adds `names-d-20261026-r2` for the same span (MEASURED 2026-10-30T04:46:24Z, `node scripts/test.mjs packages/root` exits 0 with 55 tests).
   A refusal after the dated push leaves that dated root unreferenced, which is harmless. Then `latest` is read back as a consumer reads it, with no credential: its digest is the pushed one, and its `root.json` is the root built.
   A root that the live-set rule refuses (§4.6) is refused whole, exit 1, unless the promotion runs with `--partial`, the input `partial` of `root-promote.yml`. The job `promote` of `ingest-live.yml` passes it (§5.3, the Decision of DOM-024). With it, `promote.mjs` builds the replacements first, whole, and then adds the additions that the rule allows. It tries each addition with those kept so far, in passes until a pass keeps none, since one pack can close the hole another needs. No addition left out can join the kept ones. It prints each other addition as `waiting PKG:TAG: <the rule's message>`. When every addition waits and nothing else changes, it ends `unchanged` and writes nothing. Only the rule's refusal of an addition waits: a replacement the rule refuses, a missing or withdrawn pack, the guard and every other fault exit as without it. A quarantined segment is added as any other. A test of `scripts/root/promote.test.mjs` whose name starts `promote: --partial adds` holds this.
3. **One writer.** Every move of `root:latest` runs in `.github/workflows/root-promote.yml`, whose concurrency group is `root-writer` with `queue: max` and no cancel (ruling 18). A workflow whose job only calls it holds no group of its own, since a caller in `root-writer` would wait on the workflow it calls. That is assumed: no page read states it, and nothing has measured it. That two calls queue in the called file's group is MEASURED (2026-10-29T15:50Z, DOM-020): a caller of it with no group, dispatched twice, made runs 40905625954 and 40905643334, created 6 s apart, and the second call's promote job started at 15:50:58Z, 2 s after the first's ended at 15:50:56Z. Both ended `unchanged`. The caller was removed when DOM-020 closed. Rule 13 of `scripts/check-workflows.mjs` holds both. Every other job that moves `state` runs in `root-writer` itself. Rule 13 reads a run of `scripts/state/move.mjs` or `scripts/state/hours.mjs` as a move of `state`, since each pushes and tags inside its own process.
   The job reads the live root, applies its additions and replacements, and pushes. Two writers never move the root at once.
   Jobs that run in parallel, such as the ingest lanes, write segments and cursor proposals only. In `ingest-live.yml` the job `push` advances the cursors, builds the hour packs and moves `state:latest`, in `root-writer`. The job `promote` after it only calls `root-promote.yml` with the packs that `state` owes, and `partial: true` (rule 2, §5.3, §5.4). In `compact-daily.yml` the job `push` pushes the day's filter and moves `state:ledger-delta`, in `root-writer`.
4. **Re-run guard.** A re-run of an older run (`GITHUB_RUN_ATTEMPT` above 1) reads the live root first. It drops every addition and replacement that the live root already names, or supersedes with a pack of a higher tier whose span and sources cover it. It writes nothing when nothing is left to change.
   A re-run of a rollback writes nothing: it ends `unchanged` when the live root already names the target's datasets and gaps, and is refused otherwise, since promotions may have landed after the first attempt. A rollback is dispatched again, never re-run.
   A re-run after a rollback is refused by `withdrawn` (rule 2): a re-run whose addition or replacement a rollback took out exits 1 and writes nothing. A `GITHUB_RUN_ATTEMPT` that is not a whole number from 1, in digits alone, is exit 2 before anything is read.
5. **Rate limits.** A 429 from GHCR costs no attempt. The script pauses 20 to 60 seconds, with a total cap, then tries again.
6. **First push from a workflow.** A package first pushed from outside is not linked to the repository, and the workflow token can never write to it.
   Each package's first push comes from a workflow (READ `mirror@669ac72:docs/design.md`, "Running outside GitHub Actions").
7. **Anonymous-read check.** After each push of a new package, a job reads its manifest with no credential. A 401, 403 or 404 opens the issue `visibility-<package>`.
   `mirror-archlinux` has no `visibility-` issue in its whole history (MEASURED 2026-10-27, `gh issue list --repo pkgforge-dev/mirror-archlinux --state all --search visibility` returned none).
   A package created by `GITHUB_TOKEN` from a public repository reads anonymously (READ `mirror@669ac72:docs/measurements.md`, GHCR, 2026-10-14).

### 4.8 Sizes

| Item | Value |
| --- | --- |
| THC daily raw file | 319.9 MB for 2026-10-26 (MEASURED 2026-10-27, design A M3); 342,987,129 B for 2026-11-01; 843 to 986 MB a day in September. One layer is at most 2 GiB (§3.4). |
| THC daily names pack | 208,992,124 B for 2026-10-26, 6.42 B a name for 32,553,184 names, and 217,816,617 B for 2026-11-01, 6.05 B a name for 36,004,233 names: the part and the `idx` of `adapters/thc-ct`'s segment, written on a desktop with no push (MEASURED 2026-11-02, DOM-029, `docs/research/2026-11-01-thc-ct.md`). About 650 MB for a September-size day [E], from DOM-009's whole-day packs of 5.08 to 6.56 B a name. |
| THC daily domains pack | 60,273,248 B for 2026-10-26 (11,161,126 domains, 5.40 B a domain) and 64,018,424 B for 2026-11-01 (11,769,212 domains, 5.44 B), the same runs. About 0.21 GB for a September-size day [E]. |
| GHCR, THC's historical backfill | About 69 GB [E] for the 59 or 60 observed days through 2026-10-31 or 2026-11-01. The listings total 37.47 or 37.82 GB of raw bytes, the names packs are estimated at 23 GB and the domains packs at about 8.1 GB. Both segments reference the day's single raw blob. The two built days total 589 MB and 625 MB including their two packs and one raw blob. |
| The ledger filter | The unmerged backfill is estimated at 1.5 billion input records and about 300 million distinct keys. The first draft's 64-bit rounding gives 1,881,225,864 B for 1,504,980,665 input records (2026-11-01, `16-bench-filter-8.out`). The built code rounds partitions to 4,096 bits, folds against actual distinct keys, and refuses a serialized result above 1 GiB. About 470 MB after two folds remains [E]. The first eligible daily measures its cost, and each daily rebuilds from the live domains packs. |
| THC monthly CSV, September | 37,046,639,482 B (MEASURED 2026-10-27T08:21:52Z, HEAD of the Hugging Face URL) |
| THC monthly CSV, August | 36,029,717,282 B (MEASURED 2026-10-27T08:25:12Z, bucket listing) |
| Raw lane, Kafka `certstream_domains` | 10.6 GB a day on the wire, 28.3 GB once decoded, a snappy ratio of 2.68 (MEASURED 2026-10-28T15:16Z, DOM-004, run 40714194235: 64,001,338 B for 536,533 messages, scaled to the 88,461,905 messages of the 24 hours before the run; `docs/research/measure/DOM-004/result.json`). The figure moves with the topic's 24-hour count. |
| Raw lane, the three NRD topics | 0.19 GB a day on the wire: 82.5 MB, 71.5 MB and 37.8 MB for `newly_registered_domain`, `newly_registered_fqdn` and `confirmed_newly_registered_domain`, one record a batch (MEASURED 2026-10-28T15:16Z, DOM-004, run 40714194235). |
| Raw lane, names tiles | about 1.4 GB a day (MEASURED, design A M10: 26.4 B an entry for 51.7 million entries a day) |
| `facts.json` of `oi-nrd` | about 14.2 MB a day [E], at 35.4 B a message merged by day (MEASURED 2026-10-31 over 37,863 messages, DOM-026); a segment at 200,000 messages about 9.1 MB [E]. The cap of a layer and its measured cost a key are in `docs/format.md` section 19. |
| GHCR growth a year | derived tiers with every tier kept: 1 to 2 TB [E]. The raw lane adds about 4.4 TB [E]: its two measured parts, 10.7 GB a day of Kafka batches (DOM-004) and 1.4 GB a day of names tiles (design A M10), are 12.1 GB a day, and the file sources add less than 1 GB a day. DOM-023 measures the derived growth. Raw data is kept always (ruling 5), so the total is about 5.4 to 6.4 TB a year [E]. |
| mirror-archlinux, for scale | 368.5 GiB on one organisation (READ `mirror@669ac72:docs/measurements.md`) |

### 4.9 R2

`apps/api/src/r2cache.ts` gives the private `domains-pkgforge-cache` bucket a finite set of slots. The API Worker is its sole writer. Each slot holds one verified immutable root body, pack index or compressed block range. Roots and indexes have a read age limit of 365 days. The block limit is 14 days. `root:latest` is selected through GHCR or its Cache API manifest entry (§7.5).

| Prefix | Slots | Max body bytes per slot | Max total body bytes |
| --- | ---: | ---: | ---: |
| `root/` | 5 | 8,388,608 | 41,943,040 |
| `idx/` | 476 | 1,048,576 | 499,122,176 |
| `hot/` (reserved) | 760 | 1,048,576 | 796,917,760 |
| `blk/s/` | 65,536 | 32,768 | 2,147,483,648 |
| `blk/m/` | 4,096 | 131,072 | 536,870,912 |
| `blk/l/` | 14 | 1,048,576 | 14,680,064 |
| **Total** | **70,887** | | **4,037,017,600** |

The slot address is a hash of the versioned kind, repository, digest and exclusive byte range. The complete identity travels with the object's bytes. A slot collision replaces one object and an identity mismatch on read is a miss. From an empty dedicated bucket, every single-object put either replaces a slot with a size-checked object or leaves the committed state as it was. Concurrent writes and retries have the same ceiling. Allowing the provider's full 1,024 key bytes and 8,192 metadata bytes per slot gives 4,690,312,192 bytes with the reserved pool, 3,886,390,272 bytes for the active write paths, below 5,000,000,000 bytes. A layout change must check the union of old and new slot keys and their larger per-key caps, or drain the old layout before admitting the new one. [R2 limits](https://developers.cloudflare.com/r2/platform/limits/), [R2 consistency](https://developers.cloudflare.com/r2/reference/consistency/)

The lifecycle rules expire `blk/` after 14 days and reserve a 7-day rule for `hot/` (`docs/resources.md`). Expiration can lag. The slot table enforces the storage bound at every committed write. The Worker writes through the binding only after a verified GHCR read. `hot/` has no writer. A warmer requires a separate measured benefit and bounded work plan. Class A and B operation volume is measured separately from capacity. Actions holds no Cloudflare credential. [R2 lifecycles](https://developers.cloudflare.com/r2/buckets/object-lifecycles/)

## 5. Ingestion

### 5.1 Where each step runs

| Step | Runs on | Why |
| --- | --- | --- |
| Adapters: THC dump, Kafka, tiles, feeds | GitHub Actions | Free for public repositories. A runner has 4 vCPU, 16 GB RAM and a real network. Kafka needs a client with offsets. |
| Compaction and verification | Actions, with a matrix when a pack is large | A job lasts up to 6 h. A matrix has up to 256 jobs and 20 run at once for the organisation. |
| Root and state promotion | Actions: the job `push` moves `state`, in the group `root-writer`; the job `promote` calls `root-promote.yml`, which holds the group | One writer moves the root forward (§4.7). |
| Serving and read-through caching | Workers | They read GHCR anonymously and write verified cache bytes through the private R2 binding. They hold no secret. |
| Watchdog, status, keepalive | Actions, then the Worker shows the age | A Worker cannot dispatch a workflow without a token, and no credential crosses (ruling 6). |

READ for the Actions limits: standard runners are free on public repositories with 4 vCPU, 16 GB RAM and 14 GB SSD.
A job lasts at most 6 h and a matrix has at most 256 jobs. The free plan runs 20 jobs at once for the whole organisation.
`GITHUB_TOKEN` is limited to 1,000 REST requests an hour for each repository (design A §2.2, design B §2.2).
A runner holds about 87 GB free in practice and 120 GB after the mirror's `debloat-runner` script (READ `mirror@669ac72:docs/measurements.md`).

### 5.2 The clock

The clock is the thing that starts an ingest run. Ruling 8 requires a measurement. The design has three candidates.

| Clock | How it works | Evidence so far |
| --- | --- | --- |
| A. `schedule` | A cron line in a workflow. | GitHub delays and drops scheduled runs (READ events documentation). On `mirror-archlinux`, the `*/15` workflow ran 40 times in its last 300 runs, with a median gap of 233 min (p90 318, max 377). A re-measurement at 2026-10-27T09:14Z gave 67 runs, median 229 min, p90 314, max 443. The `17 */3` workflow had a median gap of 274 min with 10 dispatches among 37 runs. The hourly status workflow reached a 53 min median only with 90 dispatches. MEASURED 2026-10-27T06:33Z by the operator's agent. Design B measured the same: 66 scheduled runs in 10.1 days against about 970 expected, median 227 min, max 443 min (design B M8). On this repository, the `*/5` workflow `measure-clock-schedule.yml` fails the rule over 48 hours (DOM-001; the numbers are in `docs/clock.md`). |
| B. Self-dispatch chain | Each run starts the next with `gh workflow run`, using `GITHUB_TOKEN`. A concurrency group makes the next run wait until this one ends. | Once a run exists, its runner starts fast: median 2 s, p90 3 s, max 7 s over 250 jobs (design B M8). Dispatch runs queue like scheduled runs. On this repository, a chain of 5 minutes passes the rule over 48 hours (DOM-001; the numbers are in `docs/clock.md`). |
| C. Cloudflare cron Worker | A Worker with a cron trigger reads the sources, writes a 72 h hot tier to R2, and the Actions jobs write the durable tiers. | The probe Worker of DOM-061 ran a minute cron for 48 hours and passes the rule (DOM-002; the numbers are in `docs/clock.md`). A tick records no colo. |

The decision rule (DOM-003) reads 48 hours of gaps from each clock. The two thresholds below, a p90 of 15 minutes and a maximum of 60, were proposed from the freshness target, and the operator confirmed them on 2026-10-28 (ruling 17).

- Take the first of A, then B, then C whose p90 gap is at most 15 minutes and whose maximum gap is at most 60 minutes. If all three fail, the verdict is `none`: no clock is written, and the operator is asked.
- A verdict of C builds C (entry DOM-025). Actions then carries only the durable work: the THC daily job, compaction, verification and the root.
- If B passes, the watchdog (DOM-034) still restarts a broken chain, as `mirror-archlinux` does (§5.9).

`scripts/measure/clock-verdict.mjs` (DOM-003) applies the rule to the three results, `config/clock.json` records the verdict, and `docs/clock.md` gives it with the numbers it rests on.

The chain is the job `chain` of `ingest-live.yml`. It needs no other job, so it starts with the run, and its first step that runs a script runs `scripts/ingest/chain.mjs start`. That script is the one reader of `config/clock.json`, which DOM-003 writes. Under the clock `actions-chain`, on `main` and on the first attempt of a run, it dispatches the next run with `gh workflow run ingest-live.yml --ref main` and the job's token (`actions: write`), at most 3 tries 15 s apart. It dispatches none when another run of the workflow waits, so a live chain keeps one waiting successor and the cron backstop never starts a second chain. The successor waits in the group `ingest-live` until this run ends. The last step, `chain.mjs sleep`, sleeps to the next boundary of the interval: the optional whole number `interval_min` of the file, 1 to 30, default 30; `config/clock.json` sets 30 (ruling 27). It runs when the start succeeded, also after a failed step between them. With no file, or with another clock, each of the three steps prints `chain off` and exits 0: only the cron `7,37 * * * *` and the dispatches start runs.

Ruling 27 sets the interval to 30 minutes. The p90 bound of 15 minutes judged the three clocks above and does not bound the chain, whose gaps are about 30 minutes by design [E]. The largest gap of 60 minutes stays the bound the chain is held to, the agent's reading under ruling 20, and DOM-034 measures whether the chain meets it; no document states a measured bound before then. One gap is measured: on 2026-11-01 no ingest leg started for 293 minutes while the organisation's runners were held (DOM-034's Found of 2026-11-02T01:35Z). Just before a run promotes its windows, the newest window a caller reads ended about 30 minutes and a run earlier [E], so a 1 h window lacks up to that much of its end. A live tier faster than the chain, on a machine of the project's own (DOM-057) or on Cloudflare, comes later, from the operator (ruling 27).

A stream adapter cuts windows of 10 minutes whatever the interval (`windowS` of `adapters/oi-nrd/src/index.ts`, DOM-026's Decision of 2026-11-01), so a run of the chain closes about three a topic in steady state, and the segments, the raw lane objects and the records of a day do not depend on the interval. The moves of `state` and the promotions follow the runs: about 48 `state-` tags and at most 48 promotions a day. The cron backstop has one slot an interval, at 7 and 37 minutes past the hour, and GitHub started its schedule runs hours apart on this repository (DOM-024), so a broken chain waits hours for its restart until DOM-034's watchdog. A run that the cron starts ingests too and sleeps to the next boundary as every run does, and the run ahead of it holds its dispatch, so it takes the successor's place; a cron more often than the interval would queue runs faster than the group `ingest-live` runs them. A run that outlasts the interval leaves one more run waiting until GitHub drops a slot.

The chain is also the clock of the scheduled workflows. GitHub started the crons of `compact-daily.yml` and `ref-refresh.yml` hours late in each run read, and the weekly, monthly and yearly crons have not fired yet (DOM-023's Found of 2026-11-01T00:39Z). So the step between the start and the sleep, `chain.mjs due`, holds the table `DUE` of `scripts/ingest/chain.mjs`: `compact-daily.yml` at `35 1 * * *`, `compact-daily.yml` at `35 6 * * *`, `compact-weekly.yml` at `50 3 * * 1`, `compact-monthly.yml` at `50 4 1 * *`, `compact-yearly.yml` at `50 5 1 1 *`, `ref-refresh.yml` at `13 5 * * *` and `ingest-thc.yml` at `5 * * * *`, one row for each cron of a file. The crons of a workflow file are the crons of its rows, in the order of `DUE`, and a test of `scripts/ingest/chain.test.mjs` holds them equal. `lastInstant` reads an hour of `*` as every hour and steps back hour by hour, so the row of `ingest-thc.yml` comes due at 25 past each hour. A step or a list of hours stays refused. Each row is met alone, by a run created at or after its own instant, and a due row prints its own line `due FILE: ...`, so the two rows of `compact-daily.yml` give two lines. A row is due 20 minutes after its cron's last instant (`DUE_GRACE_S`) when no qualifying run of the workflow on `main` was created at or after that instant. The daily workflow names a manual dispatch with `day` set `Compact the days (isolated day)`. That run plans only the requested day and cannot meet either daily row. Scheduled, default and range runs plan the seven-day lookback and meet the row. The chain counts qualifying runs of any status, including failures and daily runs whose plans found their days waiting. The second daily row gives the expected sources another chance (DOM-029's Found F14). The step runs right after the start, which dispatched the successor 13 s to 237 s after the boundary of the interval, and 23 s or less in 9 of 10, over 136 runs of the chain at `interval_min` 10 (READ 2026-11-01T02:08Z, `gh run list --workflow ingest-live.yml --limit 300`, its `workflow_dispatch` runs from 2026-10-31T02:40Z), so a row is dispatched by the first run of the chain after its grace, at most one interval after it. A due row is dispatched with `gh workflow run FILE --ref main`, one try a run of the chain. A row whose listing fails is not dispatched. A row whose listing or dispatch fails prints a warning, and the next run of the chain tries it again. An instant before `DUE_SINCE`, 2026-11-01T00:00:00Z, is never due. The step keeps the guards of the start, so a run of another ref, a re-run, or another clock dispatches nothing. The crons stay, and start those workflows when the chain is off or broken. `DUE` is a constant: the job's token dispatches `ingest-live.yml` and those six workflows, and no other.

GitHub Actions is the default. C is the alternative a design built only on Actions would not need. A hot tier written by a Worker lets a 1 h window stay fresh when Actions is late.
Under C, the hot tier carries what needs no ledger: OpenINTEL claims, ISC rows, and CT names with their log times. Newness verdicts stay `provisional` until the daily job (§5.8).
Kafka over a Worker `connect()` passed DOM-005 on 2026-10-30 from colo KTM, the colo that answered its HTTP requests: a call holds 16 MiB of `max_bytes` under a 30 s cap. The read rate of a cron Worker, from the colo its invocations run in, is not measured. DOM-025 is closed on ruling 8 with no code, because an Actions clock passes the rule first at the interval measured, 5 minutes (DOM-003), so the Kafka lane runs on Actions; a live tier on Cloudflare from the operator (ruling 27) takes it up again.

### 5.3 Schedules

All times are UTC. Minutes are off the top of the hour because GitHub delays the start of every hour. Durations are [E] until DOM-001 to DOM-012 replace them.

| Workflow | Trigger | Does | Run time [E] |
| --- | --- | --- | --- |
| `ingest-live.yml` | the chain (§5.2) under the clock `actions-chain`, a backstop cron `7,37 * * * *` with one slot an interval, and dispatch with `sources`, `from` and `to` | Runs the adapters assigned in `config/lanes.json`. The Kafka lane is active. Tiles and feeds are reserved for later adapters, including live ISC. Pushes segments and raw lane objects, moves cursors, builds hour packs and promotes owed packs. | 3 to 6 min of work; a run lasts about the interval, since the job `chain` sleeps to the boundary |
| `ingest-thc.yml` | `5 * * * *`, the chain when due (§5.2), and dispatch with `from` and `to` | THC's daily dump. The live run uses cs2 first. A backfill covers up to 62 days. It verifies and pushes a names and a domains segment per written day, owes them and any gap days, and promotes. | 11 to 22 min for an October-size day, 35 to 69 min for a September-size day, and 4 to 7.2 h for the 54 DOM-009 days at width 6 [E], `07-legs.rerun.out`. The September canary in DOM-029 measures the deployed leg. |
| `ingest-isc-archive.yml` | manual dispatch with `from` and `to`, one to seven consecutive UTC dates | Verify and retain the exact 2025 ISC gzip in the existing `obs` package. Each date is verified anonymously before the next. The first hosted run and public archive proof are pending (DOM-027). | 90-minute job cap. Runtime on a hosted runner remains unmeasured. |
| `ingest-whoisds-archive.yml` | manual dispatch for one requested WhoisDS path day, with `capture` or exact-digest `resume` | Retains exact accepted source ZIPs and their decoded identity in `obs`. The source stage runs for a capture. Resume reads the existing archive and can finish its payload anchor. The receipt requires anonymous immutable manifest and layer verification (DOM-028). | 45-minute job cap. The hosted capture job took 29 s and its same-digest resume took 11 s (DOM-028). |
| `ingest-rolling-nrd-archive.yml` | manual dispatch on `main` with one closed Cenk or HaGeZi path, full path commit, Git blob and byte length | Retains the exact verified text and a capture receipt in `obs`. The receipt binds the distinct path commit, publisher and transport clocks. Anonymous readback verifies the tag, immutable manifest and both layers (DOM-028). | 45-minute job cap. Hosted runtime remains unmeasured. |
| `compact-daily.yml` | `35 1 * * *` and `35 6 * * *`, the chain when due (§5.2), and dispatch with `day`, `from` and `to`, `rebuild` and `first-ledger` | Plan the dispatched day alone, the last 7 days by default, or the dispatched range alongside those 7 days. Every plan passes `--absorb` and applies the expected sources ("Late sources" below). Build and verify the names, domains and feed day packs and the ledger filter. The day step has 240 minutes and its job 270. The `new-name` day pack (DOM-041), dumps (DOM-040) and coverage table (DOM-035) come later. | 20 to 40 min [E]. The 39 to 90 min ledger projection [E] scales a bench that reused one pack, not a run over the full backfill. Each daily rebuilds from the live domains packs. Record the first hosted reading in DOM-029. |
| `compact-weekly.yml` | `50 3 * * 1`, the chain when due (§5.2), and dispatch with `span` and `rebuild` | Plan the week dispatched, or the last 5 weeks. Merge 7 day packs into `w` for `names`, `domains`, `feed` and `new-name`. Skip a week that crosses the first of a month. | matrix |
| `compact-monthly.yml` | `50 4 1 * *`, the chain when due (§5.2), and dispatch with `span` and `rebuild` | Plan the month dispatched, or the last 3 months. Merge the week packs, and the day packs of the weeks that cross the month's edges, into `m`. | matrix |
| `compact-yearly.yml` | `50 5 1 1 *`, the chain when due (§5.2), and dispatch with `span` and `rebuild` | Plan the year dispatched, or the last 2 years. Merge month packs into `y`. | matrix |
| `rev-monthly.yml` | `30 6 * * *` | Compare THC's release listing with the last month built. Build when a new month exists. | 2 to 6 h |
| `ref-refresh.yml` | `13 5 * * *`, the chain when due (§5.2), and dispatch | Refresh the PSL and the CT log list. Pin by sha256. | 1 min |
| `watchdog.yml` | `41 7 * * *` | Staleness, schedules, anomaly issues | 2 min |
| `status.yml` | `47 * * * *` | Start overdue workflows. Read the Worker's status and the sources' upstreams, and raise or clear `status-down` and `worker-down`. It publishes no file and pushes no branch: the Worker computes the status from the root. | 2 min |
| `ci.yml` | push, pull request | The gate | 5 min |
| `worker.yml` | push to `main` that changes the Worker | The Worker's tests. It never deploys. | 3 min |

Total runner time is about 1,440 minutes a day for the job `chain` [E], which holds its runner while it sleeps to each boundary (the measured chain used 171,180 s in 48 hours, `docs/clock.md`), and 100 to 420 minutes a day for the other jobs [E] (design B §10: 105 min; design A §5.2: 6 to 7 h).
It is free on a public repository. It shares the organisation's 20 concurrent jobs with `mirror-archlinux` and every other repository.

**The live ingest** (DOM-024). READ `.github/workflows/ingest-live.yml`, whose header names each job. Every run waits in the group `ingest-live`, with `queue: max` and no cancel.

| Job | Does | Grants |
| --- | --- | --- |
| `plan` | Runs on `main` alone. `scripts/ingest/plan.mjs` reads `config/lanes.json` and the registry, and writes one leg for each lane that holds an adapter: with `sources`, the lanes' adapters that hold one of those sources; with `from` and `to`, a backfill window, which needs `sources`. When no lane holds an adapter, only `plan` and `chain` run, and the run ends green. | `contents: read` |
| `ingest` | One leg a lane, `kafka`, `tiles` and `feeds`, on `main` alone, at most 3 at once, with `fail-fast: false`. Runs `scripts/ingest/run.mjs` for each adapter of its lane: reads the adapter's cursor and the list the root pins with no credential, verifies every segment before it pushes any, pushes the raw lane objects and then the segments to `obs`, and writes a cursor proposal. A failed adapter fails the leg after the other adapters of the lane ran. Uploads the proposals as the artifact `proposals-<lane>`. Never writes `state`. | `contents: read`, `packages: write` |
| `push` | After the legs, also after a failed one, on `main` alone, in the group `root-writer`. Advances the cursors (`scripts/state/advance.mjs`), builds the closed hours (`scripts/state/hours.mjs`: each `feed-h-HOUR`, then the move of `state:ledger-delta`), and last moves `state:latest` (`scripts/state/move.mjs`). Its output is the first 500 packs that the moved state owes, in the state's order, and it prints how many stay owed for a later run, with a warning when any stay. The output reaches the step of `root-promote.yml` as one environment string, which Linux refuses over 128 KiB (E2BIG): about 2,550 refs of 51.3 B, so an output of 2,500 refs is the bound that would fail. The step checks every ref, those past 500 too. Its second output, `gap`, is every gap day the moved state holds pending, as words `SOURCE=YYYY-MM-DD` read from `gaps` of `next.json`, each held to that form (exit 1 otherwise). | `contents: read`, `packages: write` |
| `promote` | Only calls `root-promote.yml` with the owed packs as additions, the pending gap days as `gap`, and `partial: true`, when the job `push` succeeded and `add` or `gap` holds a word. The packs that keep the root's live set are promoted, and each other one prints `waiting` and stays owed (§4.7 rule 2). Holds no group (ruling 18). | `contents: read`, `packages: write` |
| `chain` | Needs no job, on `main` alone: dispatches the successor at the start of the run, then each scheduled workflow of `DUE` that is due, and sleeps to the next boundary (§5.2). | `actions: write`, `contents: read` |

A failed source fails its own leg. The other legs, `push` and `promote` still run, and promote what exists. Owed segments whose spans leave a hole, such as a day source's last day and a stream's first window hours later, hold back no other pack: each prints `waiting`, the state keeps it owed, and every later run adds it again, until a pack covers the hole or the item expires after 7 days. An hour pack waits (`hours.mjs` exit 3) when a source of the hour is behind its clock: the hours before it are built, and the run stays green. With no `ledger-filter-` tag in `state`, no hour pack is built: `hour.mjs` needs a filter, and the first filter comes from `compact-daily.yml`. No job reads a Cloudflare credential. `issues: write` joins the legs with the issue script of DOM-034, for `anomaly-<source>` and `visibility-<package>`.

The configured lanes are `kafka` with `oi-nrd` (DOM-026), `feeds` with `isc-new` (DOM-027), and an empty `tiles` lane. The first Kafka leg is run 41257033038 (created 2026-11-01T00:30:19Z), which read every topic from its earliest retained offset. The backlog drained in 21 runs: from run 41270746595 (created 03:50:25Z) on, `behind_s` of each source was under 1200 (DOM-026).

⚠ What is not done or not measured:
- The chain runs on GitHub. The schedule run 41160409848 (2026-10-31T02:31:44Z) dispatched run 41160422799 at 02:31:55Z. The chain held: from 02:40Z to 11:10Z every gap between two runs was 6.9 to 11.9 minutes, and the backstop schedule run 41186136011 (08:49:09Z) fell between two dispatched runs; after the schedule run 41212056090 (14:51:17Z) the next run came 19.15 minutes later (READ 2026-10-31T16:04Z, `gh run list --workflow ingest-live.yml`; DOM-024's Found). Those readings are of the chain at `interval_min` 10. Ruling 27 sets 30, and the gaps of the chain at 30 minutes over 48 hours are not measured (DOM-034). One burst of the organisation's jobs is: no ingest leg started for 293 minutes on 2026-11-01 (DOM-034's Found of 2026-11-02T01:35Z).
- The nested job-level group `root-writer` is still a hosted-workflow assumption for this path. READ the [pinned artifact action](https://github.com/actions/download-artifact/blob/9000827ccba6bdab643e8b6fd33ac0654aef8333/src/download-artifact.ts#L157-L246): a pattern matching zero artifacts returns success. Local calls to `advance.mjs` with missing and empty proposal directories independently exited 0 with no owed additions. The first quiet THC run is the hosted proof.
- The steps of the four jobs that have steps run under bash in `scripts/workflows/ingest-live.test.mjs`, with doubles of the scripts they call. `scripts/workflows/ingest-live-scripts.test.mjs` runs the steps of `plan`, `ingest` and `push` over the real scripts, with the step "Move root:latest" of `root-promote.yml` (`partial` true) and the two ledger steps of the job `push` of `compact-daily.yml`, against the GHCR double of `scripts/root/fixture.mjs` and the fixture adapters of `scripts/ingest/fixtures/`: three runs, each reading what the run before it pushed. In the second and third runs both owed days of the file fixture print `waiting` across the hole before the stream's first window, the promotion ends `unchanged`, and the state still owes them. No run of that test promotes some owed packs while others wait; the tests of `scripts/root/promote.test.mjs` whose names start `promote: --partial` do.

**The THC ingest** (DOM-029). READ `.github/workflows/ingest-thc.yml`, whose header names each job. THC's file of a day is one gzip file of up to 2 GiB, and a September-size day takes a leg 35 to 69 minutes [E], above the 25-minute step of a lane of `ingest-live.yml`, so THC has a workflow of its own. Every run, live or backfill, waits in the group `ingest-thc-ct`, the `ingest-<source>` group of §5.9, with `queue: max` and no cancel: one run at a time moves the cursor of `thc-ct`, so a backfill's proposals, which keep that cursor, are never `stale-before`.

| Job | Does | Grants |
| --- | --- | --- |
| `plan` | Runs on `main` alone, 20 minutes. With no input, the live run: one leg `live` under the list the root pins, planned in the step with no read. With `from` and `to`, both days or both empty (exit 2 otherwise), a backfill of at most 62 days (`MAX_DAYS` of `scripts/ingest/thc-plan.mjs`, equal to `MAX_RANGE_DAYS` of `compact-daily.yml`, so a window compacts in one range dispatch): `thc-plan.mjs` gives each day one action. `present`: the root or `state` holds the day in `names` and in `domains`, or no host lists it and a gap the root or `state` names covers it. `adopt`: both tags of the day are in `obs` and nobody holds them, so the plan writes the proposal from the two manifests. `run`: a host lists the file, one leg. `gap`: no host lists it past D+2 12:00Z, so the plan writes a proposal of that gap alone. A day no host lists before its gap instant, two files of one day, or one tag of a pair with no listed file is refused, exit 1. A backfill uploads the artifact `thc-plan`: `plan.json`, `matrix.json`, the legs' `state.json` and each list a leg builds under (`docs/format.md` section 20). The adopt and gap proposals are the artifact `proposals-thc-plan`. | `contents: read` |
| `ingest` | One leg a `run` day, or the one leg of the live run, on `main` alone, at most 6 at once, with `fail-fast: false`. Runs `scripts/ingest/run.mjs` with `NODE_OPTIONS=--max-old-space-size=8192`: the live run from the cursor of `thc-ct` in `state:latest`, cs2 first, and a backfill leg over its one day under the plan's `state.json` and list, the bucket first. It verifies both segments before it pushes either, pushes them to `obs`, and uploads its proposal as `proposals-thc-<day>`, or `proposals-thc-live`. The step has 150 minutes and the job 165. Its awk prints a warning for each `verdict quarantine` segment line, each `fault` line, a `stats` line with `bytes` of 900,000,000 or more, and `refused_share` of 0.01 or more. | `contents: read`, `packages: write` |
| `push` | After the legs, also after a failed one, on `main` alone, in the group `root-writer`, 30 minutes, when a leg ran or the plan wrote a proposal. Its steps "Advance the cursors" and "Move state:latest" are those of `ingest-live.yml`, the same text, which a test of `scripts/workflows/ingest-thc.test.mjs` holds equal. It builds no hour: a day segment lies in no hour (`segmentsOf` of `scripts/state/hours.mjs`). Its outputs are `add` and `gap`, as in `ingest-live.yml`. | `contents: read`, `packages: write` |
| `promote` | Only calls `root-promote.yml` with `add`, `gap` and `partial: true`, when `add` or `gap` holds a word. Holds no group (ruling 18). | `contents: read`, `packages: write` |

A failed leg makes the run red, and `push` and `promote` still apply the other legs. The live run is the chain's: the row `5 * * * *` of `DUE` comes due at 25 past each hour, and the chain's run at about half past dispatches it (§5.2). The cron `5 * * * *` of the file is the backstop. THC's file of a day lands at about 00:02 to 00:05 on the next day (§6), so the run of about 00:30 reads it, and each later hour tries a day not yet written again. The cursor and its instants are in §5.5.

Dispatch backfill after the morning compaction matrices end. Starting by 12:00 UTC leaves time before the following daily. A compaction can use 12 jobs when its range and day matrices overlap, and THC can use six, with more slots used by the live chain and other repositories (§5.1). Their overlap can queue jobs beyond the organisation's 20 slots. Avoid manual compaction during a bulk backfill. Re-run a failed leg alone with `-f from=D -f to=D`; a later plan can also adopt its two already-written tags.

⚠ What is not done or not measured:

- No run of `ingest-thc.yml` has run on GitHub. Its steps run under bash in `scripts/workflows/ingest-thc.test.mjs` with doubles, and `scripts/workflows/ingest-thc-scripts.test.mjs` runs `plan`, `ingest`, `push` and the step "Move root:latest" of `root-promote.yml` over the real scripts against the GHCR double of `scripts/root/fixture.mjs`, with recordings of THC's hosts built by the test.
- A leg's time on a runner is [E]. The two no-push legs in `docs/research/2026-11-01-thc-ct.md` measured 1,052 and 1,126 s of user CPU and peak RSS of 1.10 and 1.13 GiB on a shared desktop. The September canary supplies a hosted reading before the bulk run.

**The compaction workflows** (DOM-023). The four files run the same jobs (READ `.github/workflows/compact-daily.yml` and `compact-weekly.yml`, whose headers name each job).

| Job | Does | Grants |
| --- | --- | --- |
| `plan` | Runs on `main` alone. Reads `root:latest` once with no credential, and pins its digest and its PSL. Runs `scripts/compact/plan.mjs` for each dataset and each unit. Holds a ready unit of `domains` or `feed` whose inputs were built under more than one PSL list (in `compact-daily.yml`, a `domains` day with the `feed` of the day): it prints `held` and a warning, and gives the unit no leg. Writes the matrices: one leg per range, at most 256 legs in a run. | `contents: read` |
| `count`, `compact` | Run the two stages of `scripts/compact/range.mjs`, at most 6 jobs at once. Read the inputs from GHCR with no credential. Push nothing. | `contents: read` |
| `day` (daily) | For each day whose `domains` unit is ready, or live with a `feed` unit to build: reads the live ledger of the package `state` with no credential, then runs `scripts/compact/day.mjs --day DAY` on the pinned root. A `state` that reads and holds no `ledger-filter-` tag is the first ledger. A newest filter with no `ledger-delta` beside it fails the leg: the first job `push` of `ingest-live.yml` that builds an hour writes the delta (`scripts/state/hours.mjs`), and no such job builds an hour before the first `ledger-filter-` tag exists. A `state` that does not read with no credential fails the leg, unless the run was dispatched with `first-ledger`. Pushes nothing. | `contents: read` |
| `assemble` | One job a unit, on `main` alone. Builds the pack (`scripts/compact/assemble.mjs`), or takes the day pack that `day.mjs` wrote. A `names` or `new-name` unit whose inputs were built under several PSL lists takes the list the root pins (`--psl`). Verifies the local files with `scripts/verify-pack.mjs --require dataset,length,count,sha256,psl,sources,precision`, and `time` for a `feed` or `new-name` pack that holds records. Pushes the pack with `scripts/ghcr/push.mjs` under its write-once tag. Writes the replacement, each replaced pack named in its own package. | `contents: read`, `packages: write` |
| `push` (daily) | Runs after `assemble`, in the group `root-writer`, on `main` alone. Pushes a day's `ledger-filter-YYYYMMDD` to `state`, written once, when the day's `domains` pack verified and pushed in the run or was live before it. Then moves `state:ledger-delta` under the guard (`scripts/state/move.mjs ledger-delta --onto`): it reads the live delta inside `root-writer` and rebases it onto the newest filter it pushed, so the hours that `ingest-live.yml` added to the delta after the day leg read it stay in it. A refusal keeps the live delta and fails the job. | `contents: read`, `packages: write` |
| `promote` | Only calls `root-promote.yml` with the replacements and additions of the units that pushed or were found present. Holds no group (ruling 18). | `contents: read`, `packages: write` |

**The clock of the compactions.** GitHub started the crons of `compact-daily.yml` and `ref-refresh.yml` 5 h 42 min to 6 h 27 min late in the 4 runs of 2026-10-30 to 2026-11-01, the last by its log (DOM-023's Found of 2026-11-01T00:39Z and its Correction of 2026-11-01T10:46Z). The crons of the weekly, monthly and yearly compactions have not fired yet. So under the clock `actions-chain` the job `chain` of `ingest-live.yml` dispatches each compaction at its first run 20 minutes or more after the cron's instant, when no qualifying run of the compaction exists since that instant (§5.2). The cron's late run then plans the same units and finds each unit that the dispatched run built `present`, so it cannot add a source whose pack arrived after the dispatch: a day pack is written once. It builds a day that became ready after the dispatch, as run 41287131429 built 2026-10-29 to 2026-10-31. So under the chain the first daily runs at about 02:00 and the second at about 07:00, each dispatched at its first run 20 minutes or more after its row's instant. The live run of `ingest-thc.yml` at about 00:30 puts a THC day of October's size in the root before the first. A day whose file is later waits on the rule of expected sources ("Late sources" below), and the second daily builds it. When the chain is off, the crons alone start the runs, hours late.

A scheduled run plans the last units of its tier that have closed, so a unit of a dropped run is taken by a later run. A unit that is not whole waits, and the run stays green. On the empty corpus every unit waits or is skipped. MEASURED on the operator's machine, each `plan` step of the tree run alone under bash in its scheduled form, with the real scripts, against `root:latest` `sha256:bd69a39c1810eaa1c3b21dfa9de4c097a806a2372cb21ad648e9ef34a80eaeac` (`root_seq` 1, no pack, pinned PSL `1f96bae40adfc22ca2474d7c0099bbcfcb25aefd3e2547b5c2147c0dd2e3ebd9`). The step of `compact-weekly.yml`, 2026-10-30T02:45:46Z to 02:46:39Z, printed 16 `wait` and 4 `skip`. The step of `compact-daily.yml`, 02:46:47Z to 02:47:47Z, printed 21 `wait`. The step of `compact-monthly.yml`, 02:47:47Z to 02:48:23Z, printed 12 `wait`. The step of `compact-yearly.yml`, 02:48:23Z to 02:48:51Z, printed 8 `wait`. Each then printed `nothing to compact: no unit is ready` and exited 0.

**Late sources.** A day waits on a source of its own packs whose live packs end before the day ends. `planTier` cannot see a source that has no pack in the day, so a day whose every hour pack comes from one lane would be `ready` before its THC segment is promoted (MEASURED 2026-10-30T04:02:48Z with `planTier` called by `node` on a synthetic root of the 24 hour packs of one day of `names` from `ct-le` alone: the day is `ready`, with 24 inputs). So a day also waits on each source of `EXPECTED` of `packages/compact/src/plan.ts`: `thc-ct`, in `names` and `domains`, until `untilS` 108,000 s after the day's start, D+1 06:00Z, the instant from which the adapter's cursor holds the day open and reads the next days (`lateAfterS` of `adapters/thc-ct/src/index.ts`). Before that instant, a day unit with no live pack of the source inside the day and no gap day of that source there has a missing span, and its verdict is `wait` with a reason that names the source and the instant. Past it the day is built without the source, the plan names the source in `late`, and `compact-daily.yml` prints a warning for each kept unit. The rule runs only when `planTier` gets `now`: `scripts/compact/plan.mjs` always passes it (`--now`, default the clock), and `scripts/compact/day.mjs`, which builds what the plan job decided, never does.

**Absorb.** A THC segment promoted after its day pack is taken into that day pack by the next daily. Every plan of `compact-daily.yml` passes `--absorb`. Under it, a live day pack of `names` or `domains` with live segments inside its day is `ready`, not `present`: its inputs are the day pack and those segments, the plan replaces all of them, its reason starts `absorb:`, and the output takes the next `-rN` of the day (ruling 25). The `feed` day follows its `domains` day (`ABSORB_FOLLOWS`): it is kept for a rebuild by the exact join, with the live `feed` day as its carry input, when the `domains` day takes in a segment that is not quarantined. A pack of a tier above `seg` inside the day of a live day pack is refused (`CompactError` `plan`), since the live-set rule lets only segments overlap. An absorb's names leg passes `assemble.mjs --rebuild`, and its day leg `day.mjs --rebuild domains`, or `domains,feed` when its `feed` unit is kept: the matrix of days carries the list. A segment that lands after the daily's `LOOKBACK` of 7 days is taken by a range dispatch of its days, or by the week, or the month for a week that crosses the first of a month (MEASURED 2026-10-30T02:44:50Z with `planTier` on synthetic roots: the week takes a later THC segment as an input, and so does the month of October 2026 for a segment of 2026-10-27).

**Quarantined inputs** (ruling 23). A `domains` day pack built with a quarantined input carries the annotation `dev.pkgforge.domains.quarantined-inputs`: the source ids of those inputs, sorted, one space apart (`QUARANTINED_INPUTS_ANNOTATION` of `packages/compact/src/manifest.ts`, tiers `d` to `y`). A rebuild of the day carries the union forward. When the day's records come from a live `domains` day pack that carries it and the `feed` day needs a build, `day.mjs` prints `keep feed:TAG: ...` and writes no `feed` pack, so the exact join never takes those records as new. The job `assemble` then pushes nothing for that unit and writes no replacement, and the live `feed` day stays. A `feed` plan of `skip` writes no `feed` pack: `day.mjs` prints `skip feed DAY: REASON`.

**PSL lists** (ruling 22). The keys of `names` and `new-name` do not depend on the PSL, so a unit of them whose inputs were built under several lists takes the list the root pins. The keys of `domains` and `feed` do depend on it, so `assemble.mjs` and `day.mjs` refuse their inputs built under two lists with exit 1 (`CompactError` `psl`): the recompute under one list is not built. So the plan step of the weekly, monthly and yearly workflows holds a ready unit of `domains` or `feed` whose inputs carry more than one PSL hash: it prints `held TAG` and a warning, gives the unit no leg, and exits 0 when no other unit faulted. The plan step of `compact-daily.yml` holds such a `domains` day, and the `feed` of the day with it, since `day.mjs` builds the `feed` day pack by the join under the one list of the `domains` inputs. Every unit above a held unit waits, as a week waits on a missing day pack. MEASURED 2026-10-30T02:44:51Z: `planTier` called by `node` on 7 synthetic day packs of `names`, three built under one list and four under another, gives `ready` with two lists in `psl`.

The four workflows share one concurrency group, `compact`, with `queue: max` and no cancel. So a monthly run plans against the root that the weekly run of the same morning promoted, and never replaces day packs that a week pack has replaced.

⚠ What is not done or not measured:

- `scripts/compact/day.mjs` writes `ledger/delta.dlbd`, and no workflow pushes it: the job `push` rebases the live delta instead.
- The recompute of `domains` and `feed` under one PSL list is an open duty of DOM-023. Until it is built, a move of the pinned list holds each `domains` and `feed` unit whose inputs mix two lists, and every unit above it (§4.6, §5.4).
- `scripts/ghcr/push.mjs` builds the manifest it pushes from the same layers and annotations. So the pushed digest is not the digest that `assemble.mjs` prints.
- `scripts/ghcr/push.mjs` reads each pushed pack back with no credential and exits 4 when it does not read, which fails the leg (§4.7 rule 7). Nothing raises the issue `visibility-<package>` until DOM-034.
- A year pack is read from the disk of one runner, and `scripts/ghcr/push.mjs` pushes all its layers in one copy of at most 600 s an attempt, 3 attempts in all (`ATTEMPT_S` of `scripts/ghcr/rate.mjs`; READ the header of `scripts/ghcr/push.mjs`). At the 63.5 to 121.4 MB/s that DOM-006 measured (§4.3), 600 s moves about 38 to 73 GB. The first yearly run, on 2027-01-01, builds nothing: the year 2026 of each dataset that has a corpus starts before its `corpus_since` (§4.5, "Before `corpus_since`"), and a dataset with no pack, such as `new-name` until DOM-041 builds it, has no `corpus_since` and waits on its month packs. The first year pack is 2027's, built on 2028-01-01. A year of THC names alone is about 72 to 84 GB at 6 to 7 GB a month [E] (design B section 6.4, in the Premise of DOM-023), above what the slowest push measured moves in one attempt. Whether a later attempt skips the blobs an earlier one uploaded is not measured.
- `measure-compact.yml` measured one range of about 0.58 GB of input from local files: about 7.8 minutes and under 300 MiB (§4.5, "The scripts"). At that rate a year of THC names, 72 to 84 GB [E], is about 125 to 145 ranges, 16 to 19 runner-hours, about 3 hours at a `max-parallel` of 6 [E]. The read from GHCR by range and the time copy are not measured.
- The guards of the four workflows' shell run under bash in `scripts/compact/workflows.test.mjs`, with doubles for `node` and `oras`. On GitHub, `compact-daily.yml` built its first day packs in run 41266798719 (2026-10-25 to 2026-10-27), run 41275690155 (2026-10-28) and its cron's run 41287131429 (2026-10-29 to 2026-10-31), and `compact-monthly.yml` ran once, run 41275876366, with no unit ready (DOM-026, DOM-023). `compact-weekly.yml` and `compact-yearly.yml` have no run (READ 2026-11-01T07:48:19Z, `gh run list --workflow <file>`).

### 5.4 Idempotence, cursors and dedupe

- **Segment identity** is `(source, window, cursor_before, cursor_after)`. A re-run with the same inputs writes the same bytes, because records are sorted and compression is fixed.
  The tag exists, with that digest or, from another run, with a manifest of the same `sha256` whose `run` and `fetched` differ: the push is a no-op and names the digest the tag holds, so the proposal names what a reader of the tag finds.
- **Cursors** live in `state:latest` (`state.json`, `docs/format.md` section 17), one for each adapter, keyed by the adapter's directory name, since one `run()` of a module returns one cursor and one directory may hold several sources (§5.6): the Kafka offset of each topic, the next tile index of each log with the tree size at the last read, the last THC day, and the ETags.
  The lanes of one run (Kafka, tiles, feeds) run in parallel, as the legs of the job `ingest` of `ingest-live.yml`. A leg pushes its segments and raw lane objects, then writes one cursor proposal for each adapter run: the cursor it read, the cursor it reached, and the tags it pushed with their digests. It never writes `state`.
  One job, `push`, in the concurrency group `root-writer` (§4.7 rule 3), advances the cursors with `scripts/state/advance.mjs`. It keeps a proposal only if each tag it names holds the digest it names, and its `before` is the live cursor. It drops any other with a warning. Two or more proposals of one adapter are all dropped `duplicate`, unless every one keeps the cursor (`before` equal to `after`) and no ref and no history day of a source is in two of them: then all are accepted, as the legs of a backfill write them. The detail of a `duplicate` names the run that moves the cursor, or the ref or the history day that is in two. It builds the closed hours with `scripts/state/hours.mjs`. Last in the job, before the job `promote`, it pushes `state` once with `scripts/state/move.mjs`, and only when the live `state` is the one it read.
  If the `state` push fails, or a proposal is dropped, the next run reads the old cursor, regenerates the same segment, skips the existing tag, and advances.
- **The guard.** Every move of `state:latest` and `state:ledger-delta` reads the tag with the job's token and compares its digest with the one the run read. It then pushes the new object under its write-once run tag (§4.1), reads the tag again, and only then moves it with `oras tag`. A digest that changed refuses the move, exit 1: the live object is kept, and the step warns and fails its job. The tag is then read back with no credential.
- **Owed packs.** `state.json` lists in `owed` each segment and hour pack that the moved state is past and the root does not hold yet. The job `promote` adds every owed pack, the earlier runs' among them, so a promotion that fails after the state moved loses no segment: the next run adds it again. It adds them with `partial: true`, so an owed pack that the root's live-set rule refuses waits, still owed, and the others are promoted (§4.7 rule 2). Before a run advances, it settles the list against the live root: an owed pack that the root names (`held`), an owed hour pack that a live `feed` pack of a higher tier spans (`covered`), one whose digest the root withdrew (`withdrawn`), and one owed for more than 7 days (`expired`) leave the list. A quarantined segment is owed like any other, and the root lists it with `quarantine: true` (ruling 23, §4.6).
- **Gap days.** A run result may declare `gaps`, `{ source, day }` items of `day` sources of the adapter, and `run.mjs` copies them into the proposal and prints `gap SOURCE DAY` lines. A run that writes no segment, keeps its cursor and declares gaps still writes a proposal. `advance` merges the accepted gaps into the optional `gaps` of `state.json`, the days pending a promotion (`docs/format.md` section 17), and keeps the newest `GAP_DAYS` (366) a source. `scripts/state/advance.mjs` prints `gap SOURCE DAY pending` for each. The job `push` outputs them as `gap`, and the job `promote` passes them to `root-promote.yml`, whose input `gap` passes `--gap SOURCE=DAY` to `promote.mjs` (§4.7 rule 2). Before a state moves, `settle` drops a pending gap day that the live root's `gaps` lists, or that a live segment of that source spans whole (`gapHeldBy` of `scripts/state/lib.mjs`), and `advance.mjs` prints `settled gap SOURCE DAY DETAIL`. A state with no pending gap holds no `gaps` field, so a reader of an earlier commit reads it (§4.6).
- **Proposals a plan writes.** The backfill plan of `ingest-thc.yml` writes two kinds of proposal itself, with no leg (`scripts/ingest/adopt.mjs`). `adoptProposal` owes the two segments of a day whose tags are in `obs` and that neither the root nor `state` holds, from their manifests: a cancelled backfill, a failed `push` or `promote`, or owed items that expired. `gapProposal` declares a day that no host lists past its gap instant. Both keep the live cursor, so `advance` accepts them beside the legs' proposals. A day the root or `state` holds in both datasets is `present`; a pair with only one dataset held is adopted again, and the held one settles at once.

  A segment that a compaction replaced before the next run settled it is `held` too (DOM-063). The live root does not name it, so `scripts/state/advance.mjs` reads back along the chain of `previous`, a manifest and its `root.json` a root (`replacedOnChain` of `scripts/state/lib.mjs`). It reads only for an owed segment that the live root neither names nor withdrew, spanned by a live pack of a higher tier of its dataset and source. It reads nothing when no owed segment is such, and nothing for a segment owed more than 7 days, which expires. A segment is `held` at the first older root that names it with its digest: the next root replaced it, and the live pack holds its records. A pack of a higher tier built while the segment was owed and not in the root never holds its records, so no segment is `covered`.

  The walk leaves a segment owed at the first root with no such pack, since no compaction took the segment in before that root. It also stops for the segment at a root created before the segment was owed. So a segment owed a second time, as a backfill window dispatched again owes it, stays owed until it expires, though a root of its first owing named it. A walk reads at most 96 roots and 120 seconds, its pauses for GHCR's 429 among them, and stops at a read that fails. A segment it does not decide stays owed. A root reads in about 1 s from the operator's machine, so 96 roots fit in 120 seconds (DOM-063's MEASURED lines).
- **Stream windows** (`adapters/oi-nrd/src/window.ts` and `index.ts`). A stream adapter cuts its windows on the Kafka record time, which never steps back with the offset (`docs/sources.md`, "The Zonestream broker"). A window is 10 minutes, or the rest of its hour when that hour ended at least an hour before the run's `now` (a catch-up window), and never crosses an hour edge. A topic's windows are contiguous: the first starts at the cursor's `through`, or at the second of the first message read, and each next window starts at the end of the one before. A window with no message between two messages is written as an empty segment, because its offsets prove the topic was quiet and an hour pack needs a source's segments to cover its hour. A window that holds 200,000 messages closes early at the first later message whose second is above every second it holds, so a registry burst splits at a second. A run closes at most 12 windows and 300,000 messages of closed windows a topic; the caps are read at a close, so a run reads at most 500,000 messages a topic, about 0.33 GB for three topics, plus the messages that join a full window before its early close: those of the second it closes at (6,597 in the busiest second of the largest minute measured) and any late ones. A backlog drains at about 12 hours of stream a run. The rule reads the run's `now`, so two runs with one `now` cut the same windows. A segment's `cursor.before` and `cursor.after` are its topic's slice of the adapter's cursor: the window's first offset and start, then the first offset after it and the next window's start.
- **The cursor of a stream** is `{topics: {T: {"0": offset}}, through: {T: ISO}}`: the first offset of each topic's open window and its start. The first run starts at the earliest retained offset. A cursor below the earliest is the fault `retention-gap`, and the read resumes at the earliest with a fresh window. A cursor above the latest is `offset-ahead`, and a first record more than an hour before `through` is `cursor-mismatch`: both relocate the read to the first offset whose record time is at or after `through`, and keep `through`, so the windows stay contiguous and nothing waits on a counter across runs. A record time more than 300 s after the run's `now` is the fault `clock`, and its topic stops before that record until the clock passes it. A record time before 2026-01-01, which no record stores, is the fault `clock-low` and stops nothing: the record joins its window at the window's start, counted late, and a fresh topic's first window takes the records of that kind read before it.
- **A backfill** is a dispatch with `from` and `to`: of `ingest-live.yml` with `sources`, or of `ingest-thc.yml` (§5.3). `run.mjs` calls the adapter's `backfill` export for that window in place of `run`, and the proposal keeps the live cursor before and after. So a backfill moves no cursor, and its segments are owed and promoted. The proposal's file name carries the window's start (`proposalFile` of `packages/state`, `docs/format.md` section 17.3), so the proposals of the legs of one adapter merge into one directory. The band history that `run.mjs` passes to the volume check is the source's days strictly before the day checked, so a backfill day is never judged against later days (§5.8).
- **Dedupe** is a property of the merge: minimum of first, maximum of last, union of sources. Order and retries do not change the result.
- **Within a source**, a name appears once per segment. A 5-minute Kafka window held 194,303 messages and 239,171 distinct names (MEASURED 2026-10-27, design A M8).
  Tiles hold about 1.3 names an entry (design A M10). Segment size follows distinct names.
- **Reference data** is pinned by sha256. A pack keeps the PSL it was built under, in its `dev.pkgforge.domains.psl`, and no code recomputes `suffix`, `reg` and `site` under a new list. The plan steps of the compaction workflows hold a ready unit whose keys depend on the list and whose inputs carry more than one PSL hash, and exit 0 when no other unit faulted (§5.3, "PSL lists"). The recompute under one list is an open duty of DOM-023.

### 5.5 Backfill

| Source | Reach |
| --- | --- |
| THC daily | Every day from 2026-09-01 in the Hugging Face bucket `IP-THC-ORG/Daily-Cerstream-Dumps`: 60 files, 37,815,817,542 B, 2026-09-01 to 2026-11-01 (MEASURED 2026-11-02T04:29:18Z, the listing recorded in `adapters/thc-ct/fixtures/recorded/`). cs2 lists from 2026-10-01. The days 2026-10-04 and 2026-10-09 are missing. A file's directory is the month the file was uploaded, not the month of its date: 2026-10-31 sits at `2026/11/2026-10-31.txt.gz` (MEASURED 2026-11-01T07:45:37Z). So the adapter takes each path from the listing and never builds it from the date. A backfill is a dispatch of `ingest-thc.yml` with `from` and `to`, at most 62 days a window, one leg a day to read (§5.3). |
| THC monthly | August and September 2026 (DOM-042) |
| Kafka `certstream_domains` | about 25 to 27 hours (design A M6, design B M4) |
| Kafka NRD topics | between R and R + 7 days, so more than 6.08 days and at most 15.67 days: the broker deletes whole segments of about 7 days, and R lies in (6.08 d, 8.67 d] (READ from two offset readings, `docs/sources.md`, "The Zonestream broker"). The declared floor is 6 days (`retention` `P6D`). `oi-nrd` replays from its stored offset and has no `backfill` export, so a gap past the retention is not repaired. |
| Names tiles | any time since a shard began, by binary search on entry timestamps. 21 probes found a 5-minute window (design A M10). The first backfill is 7 days. |
| ISC | 2025-10-26 through 2025-12-31 is the planned verified raw archive. Indexed eligibility begins 2026-01-01. Measure actual indexed coverage separately (DOM-027 and DOM-051). |
| WhoisDS archive | requested path and UTC transport completion. An indexed day remains open |
| `cenk-nrd`, `hagezi-nrd` | the publisher window of each snapshot. First appearance requires retained presence evidence |

The corpus horizon is the earliest backfilled day, 2026-09-01. Answers carry `confidence: warming` for 90 days after it.

**The THC adapter** (`adapters/thc-ct`, DOM-029). One directory, one source, `thc-ct`, bit 0. Its constants are `LIMITS` and `HOSTS` of `src/index.ts`.

- **The cursor** is `{ "next": "YYYY-MM-DD", "open": ["YYYY-MM-DD", ...] }`: `next` is the first day not yet decided, and `open` holds the days past their late instant that are not written, sorted, at most 8 (`maxOpen`). A null cursor, the first run, starts at the day before the run's own day. A run tries the `open` days, oldest first, then `next` and the days after it while each is before the run's own day. It writes at most one day (`maxFilesPerRun`) and downloads at most two bodies (`maxGetsPerRun`).
- **Late and gap.** At D+1 06:00Z (`lateAfterS`, 21,600 s after D ends), an unwritten day moves from `next` to `open`. An open day can spend both GETs on host faults and delay later days. At D+2 12:00Z (`gapAfterS`, 129,600 s after D ends), an unwritten day becomes a gap. Its fault line records whether the last attempt found it absent or found a host fault. A `next` day that faults everywhere before the late instant stops that run. A later backfill can repair a gap while its segments can join the live set. A gap under a THC-bearing week, month or year needs rebuilt overlapping packs.
- **The read.** The hosts are candidates in order: for the live run cs2 (`HEAD`, then `GET`), then the bucket; for a backfill the bucket, then cs2. The bucket's path comes from its listing, read once a run and followed through `Link: rel="next"`, at most 20 pages. A listing that fails is a fault, never an absence: a day is absent only when every host answered absent. Each candidate goes through its whole integrity pass before anything is written: a located size at most 2 GiB (`maxFileBytes`, equal to `FILE_RAW_BYTES` of `scripts/ingest/writer.mjs`), a `GET` with `Accept-Encoding: identity` under a deadline of 900 s, status 200, no `Content-Encoding` but `identity`, and `Content-Length`, the located size and the bytes read equal. The body is held as a list of chunks, then gunzipped, split, normalised and sorted into sealed runs. A fault of one candidate moves to the next; a day written from the second host is no fault, and the stats count the first host's fault (`host_faults`, `host_fault_<code>`).
- **The pass.** Each line goes through `normalise` and `key` of `@domains/names` (§3.1). It strips one trailing CR, counts empty lines, and refuses a line longer than 4,096 UTF-16 code units without retaining the rest of the line. The pass faults `format` when more than half of the non-empty lines are refused, before checking the `empty` fault. Each written day reports `refused_share`; the workflow warns from 1%.
- **The sort.** `RunSorter` of `src/sorter.ts` gathers up to 500,000 distinct keys a run (`runKeys`) in a map with their flags ORed, sorts them, front-codes them and compresses the run with `CompressionStream('deflate-raw')`. A binary heap merges the runs. The registrable domain of each distinct name is computed once, in the names merge, and fed to a second sorter for the domains segment.
- **The output.** Two segments a day, `thc-ct.<YYYYMMDD>.<sha12>` of `names` and `...-d` of `domains`, each with the file as its layer `raw` (the same blob). A names record has the flag exact for a plain line and wildcard for a `*.` line, ORed per key. A domains record is keyed by the ICANN registrable domain and carries one evidence `ct-first` at the day. Both have `sources` `[{ bit: 0, first: d, last: d }]`, d the day's index since 2026-01-01. The annotation `url` is the URL the bytes came from: cs2's file or the bucket's `resolve` URL, never the signed CDN URL (§4.2). `cursorBefore` is `{ "day": D }` and `cursorAfter` `{ "day": D+1 }` in both a live run and a backfill.
- **Faults and stats.** A fault line exits 1 after the proposal: a day faulted on every host (one line a host, with the code `cs2`, `hf`, `timeout`, `length`, `encoding`, `gzip`, `empty`, `format` or `size`), a declared `gap`, a backfill day not published (`unpublished`), and the guard `open-full`. `late` and `open` are stats, and DOM-034's watchdog reads lateness from `through`. The stats line holds the counts of a written day: `files`, `bytes`, `lines`, `names`, `domains`, `wild_lines`, `upper_lines`, `crlf_lines`, `empty_lines`, `refused_<code>`, `refused_share`, `from_cs2`, `from_hf`, `runs`, `run_keys`, `gets` and `host_faults`, with `lag_s` for the live run (the run's time less the file's `Last-Modified`) and `days` for a backfill.
- **The backfill plan.** `scripts/ingest/thc-plan.mjs` replays `checkBand` in day order over the history of `state` before `from`, then each listed day of the window, so the verdict it prints for a run day is the one its leg gives. The legs read that history through `--state`. A leg builds under the list of the day's existing `thc-ct` tag when one exists, else the one list of the day's live `domains` packs when they share one, else the list `root:latest` pins.

### 5.6 The adapter contract

An adapter is a directory `adapters/<dir>/`. The ingest entries create the tree, one directory each (`AGENTS.md` section 6). `packages/adapter` (DOM-016) holds the contract.
A directory may hold several sources: DOM-026 puts three in `adapters/oi-nrd/`. The directory's name keeps the id grammar and need not be a source id. The directory holds:

1. `source.json`: `{ "format": "domains.source.v1", "sources": [...] }`, a list of one or more sources. Each source holds exactly `id`, `bit`, `family`, `datasets`, `precision`, `kind`, `basis`, `cadence`, `band`, `urls`, `retention`, `parser` and `failure_modes` (`SOURCE_FIELDS` of `packages/adapter/src/validate.ts`). `validateSourceFile` refuses any other field. It refuses `fetched`, `status` and `through` with the code `runtime-field`: a run writes them, or a reader derives them (§3.5).
2. A module `src/index.ts` with `run(cursor, ctx)`, which returns `{segments, cursor, stats, errors}` and an optional `gaps`, the `{ source, day }` days that a `day` source of the adapter declares lacking: sorted by source then day, one each, at most 366 (`checkGaps` of `packages/adapter/src/validate.ts`). A live run that declares a day moves its cursor past it, and the harness's runs compare the gaps and refuse a day declared twice. The module may also export `backfill(window, ctx)`, which `run.mjs` calls for a backfill window and which returns the cursor null (§5.4). A segment draft may name `url`, the URL its raw bytes came from: it must lie under one of its row's `urls` at a boundary, keep the registry's URL rules and hold no space or control character, and the writer writes it as the annotation `url`. `ctx` holds `fetch`, `connect`, `psl`, `now`, `userAgent` and `writer` (`AdapterContext` of `packages/adapter/src/types.ts`). `connect(address, options)` returns what `connect()` of `cloudflare:sockets` returns, an object with `readable`, `writable`, `opened` and `close`, so the same adapter code can run in workerd. `psl` is the loaded list that the run's segments are written under, the one the root pins (§3.1). `tsconfig.worker.json` type-checks `adapters/*/src` as Worker code.
3. Fixtures of recorded answers and a test that runs the module against them: `*.http.json` for HTTP, and `*.tcp.json` for TCP (`domains.tcp-recording.v1`, `packages/adapter/src/connect.ts`). A TCP recording names an address and a list of exchanges, each the exact bytes of one client write and the bytes the server answered. The replay knows no protocol: it answers a write whose bytes equal a recorded request. So a client writes each request in one `write()`, and a write or a connection that no recording answers fails the run as `unrecorded`, even when the adapter catches the error. So does a read that waits 10 s (`REPLAY_IDLE_MS`) past every recorded byte with no write since, which a recording cut short gives, and an exchange whose answer holds no byte is refused when the file is read. `tapConnect` records a live conversation.

Rules.

- An adapter's contract test runs in a sandbox: `runSandboxed` of `@domains/adapter/node` runs the harness in a Node child with `--permission`, an environment of `PATH` and `SystemRoot` alone, and read access to the module's directory, its recordings, the list, its `source.json` and the checkout's `packages/`, `node_modules/`, `package.json` and `config/source-bits.json` alone (`readPaths`), so no `.dev.vars` or `.env` file of the checkout is in its reach. There a `fetch` captured at import, `node:net`, `node:tls`, `node:dns`, a write of a file, a child process and a worker thread all refuse with `ERR_ACCESS_DENIED` (MEASURED 2026-10-31 on Node 26.7.0, DOM-026), which the in-process trap of `runAdapter` cannot catch. The child refuses to run unless the four permissions net, child, worker and fs.write are each denied, and its answer follows a line of a random marker that the module cannot know, so what the module prints is not read as the answer. Its runs come back in the shape `runAdapter` answers. A test of `packages/adapter` requires a `runSandboxed` test for all adapter directories except metadata-only definitions. Linux and CI's Node 26.13.0 are first measured by the first CI run of these tests.
- In production, `scripts/ingest/run.mjs` runs the module in its own process with `liveConnect()` of `@domains/adapter/node`: plain TCP only, 10 s to open, 60 s idle, 15 minutes a socket and 1 GiB read a socket, each bound a `SocketError`. With `--recordings DIR` it replays the directory's recordings instead. It prints one line `stats ADAPTER <canonical JSON>` a run, after the faults, so the job log holds each source's lag and age.
- The Kafka client of the adapters is `KafkaConnection` of `@domains/adapter/kafka` (`packages/adapter/src/kafka.ts`): ApiVersions v0, Metadata v0, ListOffsets v1 and Fetch v4, one request in flight, codecs none and snappy, each answer held to its asks and to a frame cap. It reads no clock: the bounds of time belong to the `connect` it is given. The protocol and snappy decoders are `packages/adapter/src/kafka-protocol.ts` and `snappy.ts`, held equal to `scripts/measure/kafka-protocol.mjs` and `scripts/measure/snappy.mjs` by `packages/adapter/test/kafka-protocol.test.ts`.
- An adapter writes segments. It never writes the root, `state` or another source's tag.
- A segment is deterministic and passes the verifier (§5.8) before it counts.
- A failed adapter fails alone. It never blocks another source or the root.
- Register each source and its failure modes in `source.json` and `docs/sources.md`. A test compares the generated registry with the source catalogue. Allocate a bit and supply an adapter module for a source that feeds a masked dataset. A directory with runtime files, a masked source or an adapter assigned to a configured lane requires a `runSandboxed` contract test.
- A metadata-only directory such as `thc-rdns` (DOM-042) contains only its regular `source.json`. Every row has `bit: null` and the directory appears in no configured lane.

### 5.7 A VPS later

A VPS ingester is one more adapter, for example `vps-ct`. It runs the same encoder and verifier and pushes segments.
GHCR accepts only classic tokens for pushes from outside Actions, and such a token can write every package of its owner (READ `mirror@669ac72:docs/design.md`, "Running outside GitHub Actions").
This project holds no token (ruling 6), so the VPS does not push. It is a pull model:

1. The VPS writes its segments to its own disk and serves them over HTTPS: a static directory with an `index.json` of tags, sizes and sha256, and no credential in either direction.
2. An Actions job fetches the segments it does not hold, checks every sha256, runs the verifier (§5.8), and pushes them with its own `GITHUB_TOKEN`, as it pushes a segment of any other source.
3. The first push of each package comes from a workflow, so each package is linked to the repository. The `promote` job lists the pulled segments in the root, and validates them again before they count.

The VPS therefore holds nothing that can write GHCR, and a compromised VPS can offer a segment that the verifier refuses and cannot move the root or `state`. Nothing in this project holds a secret (entry DOM-057).

### 5.8 Verification before promotion

This step adapts the mirror's verify step. A job fails when any check fails.

1. Decode the whole pack. Check bytewise key order, uniqueness, charset, label length, no upper case, and that counts match the annotations. The verifier (DOM-018) prints SKIP for a check with nothing to compare, so the job that writes a pack names the checks it needs with `--require` (with `time` for a pack that carries a time copy) before it calls the promotion, which does not check that it ran (section 4.7, rule 2).
2. Re-find 1,000 random keys with the reader module the Worker uses. One TypeScript module runs in Node and in workerd.
3. Compare volume with the median of the last 7 days that were not quarantined, before the day checked. The band of `thc-ct` is 0.4 to 4 times that median (`band` of `adapters/thc-ct/source.json`). A day of a `day` source outside its band, on either side and for a relative or an absolute band, is quarantined: it is pushed with the annotation `dev.pkgforge.domains.quarantine` set to `1`, joins the root with `quarantine: true` (§4.6), is excluded from `new` computations, and its names are still served in `names`, `domains` and `rev` (ruling 23). The issue `anomaly-<source>` waits on DOM-034's issue script; until then `ingest-thc.yml` prints a warning for each quarantined segment. A `second` source holds a day outside its band on either side, with no step change.
   THC's volume fell to about a third in early October with no stated reason: 843 to 986 MB a day in September, 984 and 957 MB on 10-01 and 10-02, 445 MB on 10-03, and 77 to 340 MB a day from 10-05 (MEASURED 2026-10-27T09:34:52Z, `curl -sS 'https://huggingface.co/api/buckets/IP-THC-ORG/Daily-Cerstream-Dumps/tree?recursive=true'`, sizes summed per file).
   A baseline that never moves would quarantine every day after a lasting drop: all 21 observed days from 10-05 sit below the floor of 379 MB (40% of 947 MB).
   So the rule has a step change, both ways: 3 consecutive observed days outside the band on the same side reset the baseline to the median of those 3 days, and the third is accepted (`step-change`). A missing day neither counts nor breaks the run, and a day on the other side starts a new run. A median of zero quarantines a non-zero day of a `day` source, and the same reset applies. An absolute band has no baseline, so it never resets.
   The backfill, run in date order, quarantines 10-05 and 10-06, accepts 10-07 with a baseline of 294 MB, and quarantines 10-15 (77 MB against a median of 276 MB), and quarantines no other day of 2026-09-01 to 2026-10-31 (MEASURED 2026-11-02T07:44:00Z, the plan of `scripts/ingest/thc-plan.mjs` over the live listing, DOM-029). A return to September's volume, 986 MB over a median of 331 MB, is 2.98 times the median and is accepted. `checkBand` of `packages/adapter/src/band.ts` (entry DOM-016) holds the rule.
4. Check the PSL hash and the source's `precision`.
5. For the hourly filter's `provisional` verdicts, the daily job recomputes `first_seen` exactly against the `domains` table and writes the corrections.
   Hot answers carry `provisional: true` until then.

A verification uses fixed charset and length rules. It uses no content regular expressions.

### 5.9 Workflow rules

Each rule is checked by DOM-014.

- Every workflow starts with `permissions: {}`. Each job grants the least it needs. A job that writes GHCR has `packages: write`. A job that opens an issue has `issues: write`. A job that dispatches or enables a workflow has `actions: write`. Only the jobs named in one table of the workflow check may hold one of the three (`scripts/check-workflows.mjs`, created by entry DOM-014, which lists the names). No job has `contents: write`: no workflow pushes a branch, so there is no status branch, and status is read through the Worker.
- A job that holds `packages: write` runs on `main` alone: its `if:` holds `github.ref == 'refs/heads/main'` as one operand of a top-level `&&`, with no top-level `||` (rule 3 of `scripts/check-workflows.mjs`, `onMainOnly`). A job that only calls `root-promote.yml` is exempt, since the called file's own job holds the grant and that test.
- Every `uses:` pins a commit. The runner is `ubuntu-24.04`.
- No workflow holds a Cloudflare credential. No workflow calls the packages DELETE API.
- Concurrency groups: `root-writer` (queue `max`, no cancel) for any job that moves the root or `state`; `ingest-live`, the one group of `ingest-live.yml` (queue `max`, no cancel, §5.3); `ingest-<source>`; `compact`, the one group of the four compaction workflows (§5.3); `ci-` with a pull request's number, or the run id for any other event (READ `.github/workflows/ci.yml`).
- The workflows start each other when a run is overdue, with `dispatch-overdue`, and re-enable disabled workflows, with `keep-schedules-enabled`.
  Both are copied from `mirror-archlinux`. GitHub disables schedules after 60 days with no activity (READ events documentation).
- A watchdog raises `schedules-stopped` when a schedule stops, and `stale-<source>` when a source is late.

## 6. THC's data, mirrored

THC publishes two things. Both are mirrored. No route calls THC's live API.

- The daily CT dumps. `cs2.ip.thc.org` lists `<date>.txt.gz` from 2026-10-01. A file appears about 00:04 UTC the next day. The 2026-10-26 file was 319,917,410 B.
  The Hugging Face listing extends the archive to September. In the 2026-11-01 listing, `uploadedAt` followed `mtime` by about 8 to 34 s over the 23 live uploads from 2026-10-08 through 10-31. The report records the host comparisons by sample and method. The adapter reads cs2 first for the live day and the bucket first for backfill (§5.5).
- The monthly database. THC publishes it at each month's end. September's was released 2026-10-04 with 6.36 billion records (READ `https://ip.thc.org/docs/bulk-data-access`, 2026-10-27; the page answers only a request with a browser User-Agent: `curl` with its default one got 404, MEASURED 2026-10-27T09:38:43Z).
  Gzipped Parquet needs full decompression before its footer can be read. Gzipped CSV streams on a runner. This project mirrors the CSV.

Where the monthly files live (READ the page above, MEASURED 2026-10-27).

| Host | URL | Notes |
| --- | --- | --- |
| Hugging Face (fast) | `https://huggingface.co/buckets/IP-THC-ORG/Datasets/resolve/2026/10/rdns-sept.csv.gz?download=true` | 302 to a signed CDN URL. 206 on Range. First 1 MiB in 2.96 s. |
| `dns.team-teso.net` (slow) | `https://dns.team-teso.net/2026/rdns-sept.csv.gz` | A 1 MB Range read did not answer within 120 s at 2026-10-27T08:03Z. |

Measured columns, from the first 1,048,576 compressed bytes of the September CSV (MEASURED 2026-10-27T08:21:59Z, `curl -r 0-1048575` then `gzip -dc`):

- 72,834 lines, every line with exactly two comma-separated fields: `ip,name`. There is no header.
- Both IPv4 and IPv6 addresses appear. The file is not sorted by address. One address carries several names (41,973 distinct addresses in 72,834 lines).
- No line has a third column, a record type or a CNAME target. Names that contain the text `cname` are host names that resolve to an address.
- The sample's average is 41.2 bytes a line. The page's 252 GB for 6.36 billion records gives 39.6 bytes a record, so the whole file has the same two-column shape.

So the monthly database holds reverse IP to names and holds no CNAME targets. DOM-010 confirmed it over the whole stream: all 6,364,111,723 records of the September file have exactly two fields and an address first (MEASURED 2026-10-28T15:53Z on a runner, run 40714223764, `docs/research/measure/DOM-010/result.json`).
Until a mirrored source holds CNAME targets, `GET /v1/cnames/{target}` answers 501 with the reason `unsupported-by-source` (§7.2). DOM-046 takes the first of them that DOM-058 (OpenINTEL's measurement topic) or DOM-047 (its zone Parquet) shows to carry CNAME records (ruling 10, `TODO/RULES.md` §5).

The mirror keeps the CSV as fetched: chunks of at most 4 GiB in package `obs`, each with a sha256, written once per month.
Manual release discovery uses `node scripts/rdns/discover.mjs` (DOM-042). It reads a single complete Hugging Face bucket listing with a 64 KiB limit and a 20 s deadline. It derives the data month from the listed CSV path, retains the modification and upload times separately and refuses an ambiguous listing or more than one CSV for a data month. The mirror stages still require independent exact pins. The registry's nominal `P30D` and absolute 1 B to 400 GiB transport band describe that source. The scheduled watcher belongs to DOM-045.
A job builds the `rev` packs from it (DOM-043): the keys are the address bytes, the values are the names. A query reads the newest month by default.

## 7. The API

One Worker serves `domains.pkgforge.dev`, its custom domain. The edge serves the certificate of an advanced certificate pack of the `pkgforge.dev` zone for the host, which the custom domain made (`docs/resources.md`).
The Worker reads and never writes GHCR. Its name is `domains-pkgforge-dev`. Its code is `apps/api/` (DOM-030), and `docs/worker.md` is its operator's document: its paths, caching, limits, deploy and rollback.

### 7.1 Common rules

- Every route is `GET` unless it says otherwise. `HEAD` answers like `GET` with no body.
- JSON is the default. List routes accept `format=ndjson|csv|txt`.
- Every JSON answer has the shape below. Every error is `application/problem+json` with `status`, `title`, `detail`, `reason` and `see`.
- CORS: `access-control-allow-origin: *`. No credentials are ever allowed.

```json
{
  "data": [
    {
      "domain": "example.com.np",
      "first_seen": "2026-10-27T04:12:09Z",
      "first_seen_precision": "second",
      "last_seen": "2026-10-27T05:30:00Z",
      "registered": { "basis": "nrd-ct+rdap", "confidence": 3, "sources": ["oi-nrd-confirmed"] },
      "sources": {
        "oi-nrd": { "first": "2026-10-27T04:12:09Z", "last": "2026-10-27T05:30:00Z" },
        "thc-ct": { "first": "2026-10-27", "last": "2026-10-27" }
      },
      "flags": ["provisional"]
    }
  ],
  "meta": {
    "as_of": "2026-10-27T05:50:00Z",
    "root": "sha256:<digest>",
    "corpus_since": "2026-09-01",
    "confidence": "warming",
    "sources_used": ["oi-nrd", "thc-ct"],
    "sources_failed": [{ "source": "ct-geomys", "since": "2026-10-27T04:00:00Z", "error": "429" }],
    "tiers_read": ["h-2026102705", "d-20261026", "w-2026w43"],
    "partial": false,
    "next_cursor": null
  }
}
```

A day-precision value prints as a date. A second-precision value prints as a time.

`corpus_since` and `confidence` belong to an answer that reads a dataset. An answer from the root alone, such as `/v1/index/latest`, carries neither, and its `tiers_read` is empty.

Provenance headers say what answered, and nothing the path did not use.

| Header | Value |
| --- | --- |
| `x-domains-root` | the digest of the root the answer was computed from |
| `x-domains-as-of` | the root's `as_of`; absent when the root names no pack and has none |
| `x-domains-tiers-read` | the number of packs read, which is the length of `meta.tiers_read`. The root is not a pack, so an answer from the root alone says `0` |
| `x-domains-sources-used` | the source ids that contributed |
| `x-domains-sources-failed` | the source ids that failed; absent when none |
| `x-domains-cache` | `hit` (Cache API), `r2`, `ghcr` or `mixed`, from reads that served the answer, the root's among them. Absent on a stale answer that no read of its request served, such as a root kept in the isolate while GHCR fails |
| `x-domains-cache-tiers` | Distinct accepted read tiers in lexical order, comma-separated, from `cache`, `ghcr`, `r2`. Emitted by the root metadata routes, and absent when no read served the answer. |
| `x-domains-root-tier` | `cache`, `ghcr` or `r2` when a successful metadata request read and validated `root.json`. A request that reused the parsed isolate copy omits this header. |
| `x-domains-body` | `derived`, or `verbatim` for a dump served as stored |
| `x-domains-degraded` | `1`, only when an answer used stale data or lacked a source |

### 7.2 Routes

THC parity.

| Route | THC counterpart | Source |
| --- | --- | --- |
| `GET /v1/ip/{ip-or-cidr}` | `POST /lookup` | `rev` packs. Rows `{domain, apex_domain, tld}`. No organisation, country or ASN. |
| `GET /v1/subdomains/{domain}` | `POST /lookup/subdomains` | `names` tiers. Rows `{subdomain, last_seen_on, first_seen_on, sources}`. |
| `GET /v1/cnames/{target}` | `POST /lookup/cnames` | none yet. Answers 501 `unsupported-by-source` with the list of mirrored sources it checked. |
| `GET /v1/ip/...`, `/v1/subdomains/...` with `format=csv` | `GET /download`, `/subdomains/download` | the same, streamed. THC caps a file at 50,000 rows. Ours caps at 5,000,000. |
| `GET /v1/dumps/names/{date}.txt.gz` | `cs2.ip.thc.org/<date>.txt.gz` | the `dumps` package. 302 to the signed blob URL. Sorted, lowercase, wildcards kept. |
| `GET /v1/dumps/rdns/{month}` | the monthly files | 302 to the mirrored raw chunks' listing. |

Our own routes.

| Route | Purpose |
| --- | --- |
| `GET /v1/new` | New or newly registered registrable domains, or names |
| `GET /v1/names` | Names under a suffix or parent with first and last seen in a window |
| `GET /v1/domain/{reg}` | The dossier: first and last per source, evidence, recent names |
| `GET /v1/name/{fqdn}` | First and last per source |
| `POST /v1/lookup` | Up to 500 names or domains in one call |
| `GET /v1/dumps`, `/v1/dumps/{dataset}/{date}` | List and fetch bulk files |
| `GET /v1/suffixes?since=` | Counts per suffix for a window, from the daily summaries |
| `GET /v1/sources`, `/v1/status`, `/v1/coverage` | Source health, freshness, `corpus_since` and the cross-source table |
| `GET /v1/index/latest` | The root digest and the GHCR references, so a client can read with no Worker |
| `GET /healthz` | `{ok, version, root_age_s}`. `503` with `ok: false` when the root is older than 6 h. |
| `GET /`, `/llms.txt`, `/llms-full.txt`, `/openapi.json`, `/SKILL.md` | Generated documents (§7.7). Until DOM-059, `/` is a plain text stub that names no route, and `/llms-full.txt` a stub that holds the marker of each reason an error answer's `see` names (DOM-030) |

### 7.3 `GET /v1/new`

| Parameter | Meaning |
| --- | --- |
| `since` | `1h`, `6h`, `12h`, `1d`, `Nd` (N at most 31), or an ISO 8601 time. Default `1d`. |
| `until` | An ISO 8601 time. Default: now. |
| `kind` | `registrable` (default) or `fqdn` |
| `suffix` | A public suffix such as `com`, `com.np`, `co.uk` or `xyz`. One contiguous key range. For `kind=registrable` it keeps domains with that exact suffix, one label below it. `suffix=com` keeps `example.com` and excludes `example.co.uk`, whose suffix is `co.uk`. For `kind=fqdn` it keeps every name under it, and DOM-041 narrows that by the PSL. |
| `under` | Any parent: a TLD, a suffix, a registrable domain or a name. One contiguous key range. |
| `basis` | `any` (default), `seen`, `claimed`, `registered`, `zone`, `rdap`, `nrd-list`, `ct`. `any` and `seen` keep every row: each row of the feed is newly seen. `claimed` keeps a row with a basis of tier 1 or 2 (`zone`, `rdap`, `nrd-list`, `nrd-ct+rdap`), and `registered` one with a registry claim (`zone`, `rdap`, `nrd-ct+rdap`). `zone`, `rdap` and `nrd-list` keep a row with that basis, and `ct` one with `ct-first`. |
| `source` | One or more source ids. A row is kept when at least one of them carries it. |
| `min_confidence` | 1 to 10. It keeps the rows that a registry claim backs at least that strongly: a `zone` or `rdap` basis, which outranks every OpenINTEL level, or an `nrd-ct+rdap` basis whose stored OpenINTEL level is 1 to the value, level 1 being the closest to the RDAP date. Every other row is left out, a row of no stated level (0) among them. |
| `suspect` | `exclude` (default), `include`, `only` |
| `provisional` | `include` (default) or `exclude` |
| `order` | `first_seen.desc` (default) or `first_seen.asc` |
| `limit`, `cursor` | `limit` defaults to 1,000 and is at most 10,000. The cursor is opaque. |

A window is read from the live set. A window of 1 h to 12 h reads segments and hour packs.
A window of N days reads day packs, and week packs where a week is whole. `meta.tiers_read` lists them.
A pack of tier `d`, `w`, `m` or `y` is read through its time copy, from the bound of the window in `order`, and one without a time copy is refused; a segment or an hour pack may have none and is read from its key copy and a sort (`docs/format.md` section 14.4).
A page of 1,000 rows with no filter read 1 or 2 blocks of a day pack of 500,000 synthetic rows. A filter that drops most of the rows read costs their blocks too: `source=oi-nrd` on a window from 12:00, ascending, read the 49 blocks of the day's day-precision rows (§7.4) before its first row, 50 in all (MEASURED 2026-10-29T14:42:47Z, `docs/format.md` section 14.6). The block budget of §7.6 bounds such a page.

### 7.4 Time

`since` and `until` are UTC and form a half-open interval. A row matches when its recorded second or UTC day overlaps that interval.
The Worker keeps the exact bounds in milliseconds and passes whole seconds to the feed planner, rounding `since` down and `until` up.
`meta.as_of` is the root's time. Each source's `through` time is in `/v1/sources`. A window that overlaps a `gap` of a source says so in `meta`.

### 7.5 Caching

| Object | Cache time |
| --- | --- |
| Blocks, indexes and pack manifests by digest | 1 year, immutable |
| `root:latest` | 30 s |
| Hour and segment packs of the current day | 60 s |
| Closed day, week and month packs | 1 year, immutable |
| Signed blob URLs | until the URL's `se` minus 120 s, at most 600 s |
| Query answers | the minimum of the cache times of their inputs |

The Cache API is per data centre. An immutable body read checks it first. Pack indexes and blocks then try an eligible R2 slot before falling through to anonymous GHCR. A missing or rejected R2 root body starts GHCR immediately. A pending R2 root lookup starts GHCR at the soft deadline and stays eligible through the hard deadline in `docs/worker.md`. The first root body to pass SHA-256 and the root head checks supplies the accepted tier. A verified R2 hit can fill the Cache API. Verified GHCR bytes can fill both tiers. The accepted GHCR root read can also keep its signed URL in the Cache API. An index must pass SHA-256 and parse before acceptance. A compressed block must pass the range length, inflate and CRC checks before it contributes a tier. [Workers R2 API](https://developers.cloudflare.com/r2/api/workers/workers-api-reference/)

Inside one isolate the Worker keeps the parsed root by its digest. No promise is shared between two requests, so two requests that meet a new root at once each read and parse it, and one request's reads never wait on the I/O of another (DOM-030's Decision). One query fans out over at most 6 concurrent subrequests. `docs/worker.md` records the metadata path's R2 budgets. Dataset query limits are set with the routes that use them (§7.6).

### 7.6 Limits, and no gating

No route asks for a key, an account or a quota. No route limits a caller's rate. The limits below bound the work of one request.
They are design values. DOM-054 measures them and may change them.

| Limit | Value |
| --- | --- |
| Window by the API | at most 31 days. Longer ranges use dumps. |
| Rows in a JSON page | at most 10,000 |
| Rows in a streamed `csv`, `ndjson` or `txt` answer | at most 5,000,000 |
| Batch lookup | at most 500 keys |
| Packs read in one request | at most 60 |
| Blocks read in one request | at most 2,000. A broader query returns `partial: true` and a cursor. |

Cloudflare's own abuse controls still apply. The Worker never refuses a caller on the caller's identity.

### 7.7 Root documents

Every service of this family answers its root with generated documents. The Worker does the same. A registry of routes lives in one typed file beside the handlers.
A generator renders `llms.txt`, `llms-full.txt`, `openapi.json` and `SKILL.md` from that registry at build time.
The gate regenerates them and fails on a difference. A test fails when a handled route has no registry entry (entry DOM-059).
`/` answers a browser with a small HTML index and any other client with `llms.txt`.

## 8. Redundancy and failure

No source is complete. On the same 5 minutes of 2026-10-26, THC's day dump held 39.8% of the names in OpenINTEL's Kafka window.
That stream carried no Let's Encrypt, Geomys or IPng log. THC held 97.7% and 98.1% of the names of two Let's Encrypt shards (MEASURED 2026-10-27, design A M8, M9).
ISC's new domains of 2026-10-26 were in THC's 2026-10-26 dump at 25.5% and in its 2026-10-25 dump at 54.8% (design B M6).
The service answers from the union and publishes the coverage table daily.

| What fails | Detection | The service then | Recovery |
| --- | --- | --- | --- |
| THC cs2 | a fault of its `HEAD`, `GET` or integrity pass, or a 404 | reads the Hugging Face bucket in the same run (§5.5). If every host fails, one fault line a host and the cursor kept; a day not written by D+1 06:00Z is open, and the compaction stops waiting for it; other sources answer. | The hourly retry. A day still not written at D+2 12:00Z is a gap of the root; a later backfill that finds it adds it and drops the gap. Issue `stale-thc-ct` is DOM-034's. |
| THC volume shifts | outside 0.4 to 4 times the 7-day median of accepted days, on either side | quarantines the day: served, never as new (ruling 23). Three such days on one side reset the baseline (§5.8). | the step change; issue `anomaly-thc-ct` waits on DOM-034's issue script |
| OpenINTEL Kafka | no new offsets in 30 min; the fault `broker` of each source on every run | marks `oi-*` `late`; other sources answer | replay from the stored offset: at least the declared 6 days for the NRD topics (§5.5), 25 to 27 hours for `certstream_domains`. No WebSocket path is read: a WebSocket has no offsets and no replay, so a window read from it cannot prove its coverage. The alarm `stale-<source>`, once `behind_s` of the `stats` line passes 24 hours, is DOM-034's and is not built. |
| A Kafka cursor past the retention | the fault `retention-gap` names the lost offsets and times | the read resumes at the earliest retained offset; the root's live-set rule refuses the hole, so the source's later packs wait in `owed` | the lost days become a gap of the root only through `--gap` of `scripts/root/promote.mjs`, the input `gap` of `root-promote.yml`, and `oi-nrd` declares no gap (DOM-034's step). An owed pack expires after 7 days (`OWED_DAYS`) and is then added by hand. |
| A Kafka batch that does not decode | the fault `decode` | its topic stops before the batch on every run, and the kafka leg is red every run; the other topics are read | a code change that reads the codec, or the retention deletes the batch. Skipping it cannot help: the likely cause is a producer that changed its compression, and the broker checks a batch's CRC when it is produced. |
| A names-tile log | 404 or 429 | other logs continue; the cursor holds | per-run availability probe; the log list refreshes daily |
| ISC | no new file for 6 h | marks the source `late` | 5 days of ISC are re-readable |
| WhoisDS | missing new identity by 15:30 UTC, candidate from DOM-012 | alert pending | the manual archive retains accepted responses by exact identity |
| GHCR slow or down | a subrequest over 10 s | serves Cache API and R2; `x-domains-degraded: 1` | retry with the 429 rule |
| R2 down | R2 errors | reads GHCR | none |
| Cloudflare down | no answer | clients read GHCR through `root:latest` (§11) | none |
| Actions stops | the root's age; `watchdog` | the Worker serves the last root and shows its age. The Worker cannot dispatch a workflow. | `dispatch-overdue`, `keep-schedules-enabled`, issue `schedules-stopped` |
| A bad segment | the verifier | the segment is excluded and the tier is rebuilt without it | The root's `previous` digest allows rollback. |

A merge never removes a record from a promoted tier. A rollback is a new root that names older packs.

## 9. Accuracy

- CT-derived rows say `seen`, never `registered`.
- Feed rows keep the date their source can establish. Two WhoisDS paths overlapped ISC D−1 at 79.8% and 66.2% (MEASURED 2026-10-27, design B M6). The November table independently labelled links with their path day and showed a separate creation column. DOM-012 observed reused ZIP entry fingerprints across two dates. The raw archive binds the path, source URL, UTC transport completion and separate raw and decoded digests. The member's DOS timestamp is a civil value without a timezone. A WhoisDS indexed observation-day rule remains open (DOM-028).
- An `oi-nrd` event with a certificate older than 7 days is `suspect`. So is a domain whose RDAP creation date is before 2026-01-01 (ruling 19).
- Name-level newness is censored. A daily THC dump holds the names of certificates issued that day. 86.6% of 2026-10-26's names were absent from the union of four earlier days (design B M2). Against every earlier day of THC's 54 daily dumps, each day from 2026-10-16 to 10-26 still carries 25% to 31% names never seen before (MEASURED 2026-10-28, DOM-009's novelty curve, `docs/research/measure/DOM-009/result.json`).
  A name recurs only at a renewal. Until the corpus holds one validity period (about 200 days [E]), `new` for names carries `censored: true`.
  Domain-level newness from feeds with their own history is not censored.
- `corroborated` needs two families. Lists derived from one another (hagezi from Stamus) count as one family.
- Machine-generated spaces hold many names: 25 registrable domains hold 35% of THC's names (design B M2). They stay in the index. A query pages through them.
- CT sees only domains that obtained a certificate. A domain registered and never certified is invisible to every CT-derived source.
- A validation sample runs daily. DOM-050 checks 200 random `claimed_new` rows against RDAP for the TLDs that have it. 233 of 1,437 root-zone TLDs have no RDAP, including 175 of 248 ccTLDs (READ `docs/research/web-pkgforge-2026-10-27/landscape.md`).
  `.np` has no RDAP and no open zone, so `.com.np` rows are T2 or T3.
- The coverage table (DOM-035) publishes the share of each source's names found in each other source's same-day set.

## 10. Cost

| Item | Per day | Basis |
| --- | --- | --- |
| Actions | $0. About 1,440 runner-minutes of the job `chain` (§5.3) and 100 to 420 of the other jobs [E] | public repositories are free |
| GHCR storage and egress | $0. 1.2 to 2 GB net new of derived data [E] and about 12 GB of raw lane (§4.8) | "currently free", with at least a month's notice before a change (READ GitHub's packages billing page via design A §2.2). Raw data is kept always (ruling 5). |
| Workers | $0 over the $5 monthly plan at 100,000 requests a day [E] | 10 million requests and 30 million CPU-ms are included |
| R2 | at most 5 GB at $0.015 per GB-month, about $0.075 a month | the cap |
| Inbound network on runners | THC 0.32 GB, Kafka 10.7 GB on the wire (MEASURED, DOM-004; 28.4 GB once decoded), tiles 1.4 GB | not billed |

## 11. The consumer contract

`web.pkgforge.dev`'s `domain` and `ip` services read this project. They read three things: the names index, the new-domain feed and the reverse lookups.
The contract has four parts. It states nothing about the consumer's internals.

**1. HTTP.** The routes of §7.2 and the parameters of §7.3 are the contract. `docs/consumer.md` is created by DOM-060. It lists them with an example for each.
A route is stable once listed in `stable.json` (created by DOM-060). A removal or rename needs a new path version.

**2. The root.** `ghcr.io/pkgforge-dev/domains.pkgforge.dev/root:latest` is readable anonymously. `GET /v1/index/latest` answers its digest.
`root.json` (§4.6) names every live pack by digest. A client that reads the root and the packs needs no Worker.

**3. The pack format.** `DPK1` (§4.4). The format document, created by DOM-017, states every byte. DOM-017 publishes test vectors. DOM-060 publishes a reference reader module that runs in Node and in workerd.

**4. Versioning.**

- Within `domains.root.v1`, `DPK1` and `/v1`, changes are additive. A reader ignores unknown fields and unknown layers.
- A breaking change gets a new `format` id and a new path (`/v2`). The old one stays served for at least 90 days.
- A reader checks `format` and `schema` and refuses a value it does not know.
- One logical question reads one root digest. The answer carries it in `x-domains-root`.

The consumer must honour `meta.confidence`, `censored`, `provisional`, `suspect` and `sources_failed`. It must not read a day-precision value as a time of day.
It must not assume that `last_seen` means the domain is live.

## 12. Cloud resources

Each resource is created by the entry named. The undo of each goes in `docs/resources.md`, in the same change.

| Resource | Created by | Undo |
| --- | --- | --- |
| Probe Worker `domains-probe` (on workers.dev) and R2 bucket `domains-probe`, temporary | DOM-061 | `wrangler delete`; delete the bucket. DOM-056 deletes both when DOM-002, DOM-005, DOM-007 and DOM-008 have closed. |
| Drill Worker `domains-drill` (on workers.dev) and R2 bucket `domains-drill`, temporary | DOM-053 | `wrangler delete`; delete the bucket. The drill deletes both when it ends. |
| Worker `domains-pkgforge-dev` and custom domain `domains.pkgforge.dev` on the `pkgforge.dev` zone | DOM-030 | `wrangler delete`; remove the custom domain |
| Private R2 bucket `domains-pkgforge-cache`, `CACHE` binding and prefix lifecycle rules | DOM-031 | remove the binding and writer, then empty and delete the cache bucket (`docs/resources.md`) |
| GHCR packages of §4.1 | the first push of a workflow | none. Nothing is ever deleted (ruling 5). |

The `pkgforge.dev` zone's own Cloudflare account hosts the Worker, because a custom domain needs the zone in the same account.
`mirror-archlinux` deploys its Worker the same way, and its `worker/wrangler.toml` names that account in `account_id` (READ at commit `669ac725f8081445c164113f2ed092533de112e2`).
The operator deploys with a local wrangler login. CI deploys nothing.

## 13. Which entry builds what

| Part | Entries |
| --- | --- |
| Measurements | DOM-001 to DOM-012, and DOM-061 (the probe Worker they share) |
| Foundation: workspace, policy, names, adapter contract | DOM-013 to DOM-016 |
| Pack format, verification, GHCR, root, ledger, feed, compaction | DOM-017 to DOM-023 |
| The new-domain feed: adapters, Worker, routes, watchdogs | DOM-024 to DOM-035 |
| The shared Kafka client of the adapters (`packages/adapter/src/kafka.ts`), the TCP door and the sandbox of the harness, and the first adapter, `adapters/oi-nrd/` | DOM-026; DOM-036 reuses the client |
| Names | DOM-036 to DOM-041 |
| THC mirror and reverse routes | DOM-042 to DOM-046 |
| Authority sources and validation | DOM-047 to DOM-052 |
| Hardening | DOM-053 to DOM-058 |
| Root documents and the consumer contract | DOM-059, DOM-060 |
