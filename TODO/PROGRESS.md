# Progress

The record: where the work stands and what is next. The work order below is
the only one.

## State

- **Tree:** `866d3b6` released the indexed ISC bridge and digest-pinned root additions. `8f11660` added the exact July 18 receipt. `6907a89` released the `expected_root` guard used by the ISC promotion. `43280f9` released the R2 root fallback change.
- **Session:** started 2026-11-27T07:59:17Z. This record includes the ISC raw archive and indexed prefix promotion, the two THC backfill windows and the R2 closure.
- **Deployed:** Worker `domains-pkgforge-dev` version `f00944ae`, build `43280f97307b`, deployed 2026-11-28T13:07:13Z at 100% with Wrangler 4.156.1 and the existing private `CACHE` binding (DOM-031). The probe Worker and bucket remain for DOM-056. The `root`, `obs`, `state`, `names`, `feed`, `ref` and `probe` GHCR packages are public. THC run 46007734746 published the November 26 names and domains segments in root 1259. The September 12 canary published both OBS manifests. The first THC backfill window admitted both in root 1302. The manual ISC archive workflow registered on November 27 at 13:55:57Z and published 67 verified 2025 raw artifacts. The indexed ISC `feeds` lane has verified cursor state for activation.
- **CI:** `ci.yml` runs the gate on each push to `main` (DOM-013). Hosted run [46124940846](https://github.com/pkgforge-dev/domains.pkgforge.dev/actions/runs/46124940846) passed on `43280f9`, tree `3aaea018313d`, with 2,322 Linux tests in 210 files and zero skips.

## Baseline

| measure | reading |
| --- | --- |
| opening gate | Node v26.7.0, exit 1, 2,173 passing tests, 16 skips and two failing THC monthly tests. Windows awk stdout emitted CRLF. The parser now handles LF and CRLF and preserves literal payload CR. |
| pinned toolchain | Node v26.13.0 and npm 12.2.1 |
| deployed Worker and anonymous root | 2026-11-27T08:32:27Z, `/healthz` HTTP 200, build `9f4da663dc5a`. Anonymous GHCR read of the reported digest `sha256:9a57c30e0db7e5d7d36aee83f3e0f69f56f141ddc293173d6bea48013cbc8bec` validated root sequence 1248. |
| deployed metadata recheck | 2026-11-27T20:45:28–29Z, `curl.exe -fsS` against `/healthz` and `/v1/index/latest` returned HTTP 200, build `9f4da663dc5a`. Anonymous GHCR read verified root sequence 1271 at `sha256:8274a616cabc1b2e0a97bfc1edfe83aaccb93185c0dc2a3729f51fd98ba9526f`. |
| candidate gate | 2026-11-27T08:41:43Z, exit 0 on `61ae27216cc4`, 2,226 tests passed, 3 Windows skips, 199 files |
| reconciled gate | `npm run gate`, with Node v26.13.0 and the rebased lockfile. The exact passing tree is in `.tmp/gate-passes.jsonl`. |

**63 items. 26 open, 7 partial, 0 blocked, 30 done.**

## What this session did

- Reviewed and repaired DOM-029's adapter, ingest workflow, state, promotion, ledger, compaction and record. The fixes bound malformed lines, distinguish host faults, protect gap repair across compaction and keep eligible late domains inputs available for daily exact-feed rebuilds. The daily holds incomplete publication pairs and their filters. DOM-029 records the independent gate part (c) evidence.
- Verified both THC backfill promotions, roots 1302 and 1309. Anonymous reads matched 168 OBS manifests on 84 dates, including the September 12 canary and the November 26 replacement lineage. Root 1309 lists October 4, October 9 and November 18 in `gaps.thc-ct`. Both window plans exited 0 on replay with `legs 0 adopted 0 gaps 0`. Public `/healthz` reported the same root 1309 that the independent anonymous read verified. [First window](https://github.com/pkgforge-dev/domains.pkgforge.dev/actions/runs/46122189896/attempts/1) and [second window](https://github.com/pkgforge-dev/domains.pkgforge.dev/actions/runs/46148129165/attempts/1).
- Verified the October 26 THC names and domains packs and October 15 quarantined names pack with anonymous body reads. All three passed the required checks and decoded every block. The verifier read 399,450,086 B by range from key-pack layers. Those blocks inflated to 859,338,683 B. Wider exact feed replay remains due (DOM-029).
- Recovered DOM-012's 32 hosted poll artifacts. The committed-evidence replay passed with seven observed days for all four feeds, 1,037 polls from 31 runs in the sample and an 11.1-minute maximum gap. The deployed Worker and anonymous root were checked separately. The hosted proof, offline replay and both review and mechanical gate evidence close DOM-012.
- Corrected the README's description of public metadata and OCI artifacts and kept consumer route documentation in DOM-059, under ruling 26. Recorded the 60-run ingest sample under DOM-034. Three runs had state or root move failures with no common cause established by their public logs.
- Archived 2025-10-26 through 2025-12-31 in 11 successful ISC windows. Public OBS enumeration matched one raw tag per UTC date, and independent manifest, gzip and member verification passed for October 26, November 16 and December 31. Ruling 28 starts indexed evidence on 2026-01-01. The indexed runner passed the production CLI fixture under `--no-push`. The independent admission exercise on root 1271 found that a continuous bridge to October 22 was needed for an oldest-first rollout. The indexed bridge candidate adds verified staging, full digest pins for the existing promotion workflow and guarded cursor adoption. The registry double exercised all three together. The hosted stage canary independently verified seven OBS tags, immutable manifests and full gzip hashes for October 22–28. It staged 2,455,440 records across seven packs. [Canary 46090343664](https://github.com/pkgforge-dev/domains.pkgforge.dev/actions/runs/46090343664/attempts/1)
- Promoted all 323 verified ISC indexed dates from January 1 through November 19 inclusive, using the exact digests from 47 stage windows. Anonymous root 1334 matched each OBS manifest and the exact July 18 zero-record receipt. The deployed Worker returned HTTP 200 for that root. Anonymous state readback verified the adopted ISC cursor at November 20 and owner run 46209197612. [Promotion 46208951590](https://github.com/pkgforge-dev/domains.pkgforge.dev/actions/runs/46208951590/attempts/1)
- Verified the original November 2–22 archive lineage for 21 days and 63 manifest digests. The history plan against root 1248 covers six domains and feed weeks and leaves 12 downstream feed packs unresolved. `history.mjs collect --preflight` verified 174 public manifests and counted 357 layer files holding 511,653,054 blob bytes across 434 logical ranges. Collection and candidate building were exercised with local inputs. Production blob verification, full historical replay and guarded publication remain open (DOM-029).
- Collected the pinned exact-feed input archive for root 1335. Its 1,807 verified files include 595 manifests and total 10,728,078,419 B. The exact preflight covered 34 replay dates and 32 original targets. Hourly reconciliation and candidate publication remain due. [Root 1335 proof and commands](../docs/history-repair.md#post-backfill-preflight-at-root-1335)
- Verified the first two ordinary ISC runs, which admitted November 20–24 in roots 1337 and 1338. Anonymous state and root checks tied each move to its run. The deployed Worker reported root 1345, which retained all five admitted manifests. The guarded ledger repair is verified. Affected exact feeds remain due (DOM-027 and DOM-029).
- Verified the scheduled November 28 domains and feed pair in anonymous root 1342. The daily state publisher missed the flattened singleton artifact. The first repair subsequently refused a basis that changed during the build. The second repair passed its guard, published the November 28 filter and rebased the live delta. Independent anonymous reads matched the immutable pair and its headers. DOM-023 records the artifact digests and the newer live pair. [Daily run](https://github.com/pkgforge-dev/domains.pkgforge.dev/actions/runs/46213736703/attempts/1), [refused repair](https://github.com/pkgforge-dev/domains.pkgforge.dev/actions/runs/46234634006/attempts/1) and [successful repair](https://github.com/pkgforge-dev/domains.pkgforge.dev/actions/runs/46255367613/attempts/1).
- Verified the hosted October 25 and 26 isolated day replacements against the separately built exact feed replay. Both dates matched the local domains and feed layer digests. Anonymous reads verified both feed copies, and the deployed index named a root carrying both dates. Wider exact replay and the provisional tail remain due (DOM-029). [October 25](https://github.com/pkgforge-dev/domains.pkgforge.dev/actions/runs/46829493886) and [October 26](https://github.com/pkgforge-dev/domains.pkgforge.dev/actions/runs/46875980670).
- Completed the guarded local Week 47 replay. Corrected the changed-domains callback's archive evidence for the original manifest. The November 18 gap and November 19 quarantine stock replays matched byte for byte. The exact audit verified both unpublished weekly candidates and matched the 12 later feed pins. The deployed root still carried the original weekly pair at the check (DOM-029).
- Completed the guarded local Week 45 replay on frozen root 1507. Independent verification matched both sealed reports, all six candidate layers and all 36 downstream feed descriptors. Downstream replay and guarded publication remain due (DOM-029).
- Pinned the current historical metadata at root 1491, including the live Week 45–47 originals and the November names month that consumed the original names weeks. The current archive still needs 34 slots, and the historical publication guard remains due. Replacement outputs accept an exact manifest pin.
- Verified the ordinary Week 48 feed retry on `535cfeb`. The hosted sort verified 22,076,806 rows and the weekly manifest reached deployed roots 1509 and 1518. Independent anonymous reads verified the published key and time copies and the seven replaced daily manifests (DOM-023). [Weekly run](https://github.com/pkgforge-dev/domains.pkgforge.dev/actions/runs/47015302687)
- The ordinary December 2 daily stopped on a GHCR body timeout while rebuilding the ledger. The daily CLI now replays that buffered digest and range once. Local compaction and loopback proof passed. Hosted proof is still due (DOM-023). [Day job](https://github.com/pkgforge-dev/domains.pkgforge.dev/actions/runs/47016195416/job/143950161967)
- Corrected daily backstop matching so a manual historical `day` dispatch cannot satisfy the ordinary seven-day lookback (DOM-023). The December 2 ordinary backstop and October 25 dispatch both used `c360995` and the original title. The October 26 dispatch on `c49dd51` used `Compact the days (isolated day)`. The live chain's consumption of that title remains due. [Ordinary backstop](https://github.com/pkgforge-dev/domains.pkgforge.dev/actions/runs/46829252004) and [October 26 daily](https://github.com/pkgforge-dev/domains.pkgforge.dev/actions/runs/46875980670).
- Closed DOM-031 after public GHCR fallback for root 1280, an independently verified R2 fill and public R2 acceptance for root 1307. The fixed first-day bucket window spans both cache builds and administrative calls. It recorded 19 estimated Class A and 25 estimated Class B requests, with 1,494,366 bytes across four objects at the latest storage point.
- Rechecked the zone's version 24 rate-limit ruleset and confirmed the operator's host exclusion. DOM-062's public warm proof returned 6,000 healthy HTTP 200s at 100 requests per second, zero 429s or missed slots, and p95 latency of 15 ms. The read-only preflight verified Worker root 1281 against anonymous GHCR.
- Corrected DOM-062's 100 rps pacing fixture after a local gate run expired one slot and correctly failed with 99 healthy responses. Controlled-clock cases now verify the rolling cap and expired-slot failure. The loopback CLI still exercises real timers.
- Built the dormant `oi-cs` adapter and verified its original 214-message Snappy replay in Node and workerd. The ordinary runner verified both indexed segments and prepared their shared raw lane object. Its `--no-push` summary reports raw preparation separately from segment verification. Independent regressions verify the bootstrap offset and broker-proven quiet windows. Sustained drain, recovery and coverage proof remain due (DOM-036).
- Verified the hosted read-only certstream sample across ten UTC cuts. It selected 50,000 offsets and exposed a burst of 116 payload timestamps immediately before their Kafka-selected window. Live boundary handling remains due before lane activation (DOM-036). [Measurement](https://github.com/pkgforge-dev/domains.pkgforge.dev/actions/runs/46876178308)
- Replayed the 116-offset certstream boundary in the ordinary runner. Two fixture runs kept the same cursor and wrote no raw object, pack or proposal. The dormant adapter now reports cut bounds for the offsets it verified, with decode budgets and checks on each batch's offsets. Live event-time ownership remains due (DOM-036).
- Verified the read-only hosted certstream drain. It parsed 150,000 contiguous offsets at 8,408 offsets/s and recorded the separate broker index rates and 20-hour bootstrap offset margin. The probe supplies one read rate and retention snapshot. Sustained capacity and the full lane proof remain due (DOM-036). [Drain run](https://github.com/pkgforge-dev/domains.pkgforge.dev/actions/runs/47011487120/attempts/1)
- Published the November 26 WhoisDS path capture and its payload anchor on `fa95240`. A same-digest hosted resume skipped the source stage and returned the same receipt. Independent anonymous reads verified both manifests, the 588,935 B ZIP and the decoded payload identity (DOM-028). [Capture](https://github.com/pkgforge-dev/domains.pkgforge.dev/actions/runs/46233331044/attempts/1) and [resume](https://github.com/pkgforge-dev/domains.pkgforge.dev/actions/runs/46233486211/attempts/1).
- Added a digest-pinned WhoisDS attribution inspection. The local fixture exercises a second ZIP wrapper with the same decoded member on an earlier path. The archived capture and anchor establish custody. Publisher evidence tying a list day to the verified payload remains due (DOM-028).
- Verified the November 26 WhoisDS attribution receipt anonymously with both immutable manifest pins. It reported 70,000 rows and `archive-only` with `source-day-unverified` (DOM-028).
- Verified hosted exact raw custody for Cenk's ten-day list and both HaGeZi bands. Anonymous GHCR reads matched all three hosted receipts, and same-pin hosted reruns returned the original receipts. Both HaGeZi bands had already passed publisher expiry. Unexpired freshness and indexed rolling evidence remain due (DOM-028).
- Built the dormant names-tile diagnostic and replayed three original gzip captures under Chrome v3 list 98.9 in Node and workerd. The source registry records all three operators. Tile coverage and root admission await the cursor, publication and hosted proofs in DOM-037.
- Verified the dormant tile raw reader against a sealed registry and an ORAS local layout. A local recovery command read both exact OBS partners and emitted a cursor-preserving proposal only when both linked to the verified raw manifest and index (DOM-037).
- Verified three recorded CT tree heads against explicit Chrome log IDs, expected origins and RFC 6962 keys in Node and workerd. Tree consistency and source-window ownership remain open (DOM-037).
- Prepared and checked a correction to the shared CLI parser. DOM-013 records the local tests. Release verification remains due.
- Restored the main checkout's local `core.worktree` after inherited Git settings redirected three test fixtures. The fixtures now isolate their Git subprocesses. DOM-013 records the three disposable-parent failures before the fix and the passing Windows runs after it.
- Built the read-only first pass for the THC monthly archive. Loopback and independent fixtures verified the pinned read, resume, gzip and CSV checks and exact chunk planning. A September metadata check established the current primary CDN and release validators (DOM-042).
- Verified the THC monthly archive's serial second pass with loopback ranges and a local registry fixture. Resume bound each chunk to its approved OCI target, and the upload callback read verified bytes from the original staging handle (DOM-042).
- Exercised the THC monthly publication core with ORAS 1.3.4 and the anonymous GHCR reader against a loopback registry. The sample reconstructed exactly and replay made zero writes (DOM-042).
- Wired the manual THC monthly source probe, canonical plan, and exact-artifact publication workflow. The local CLI matched both independently measured 1 MiB source hashes (DOM-042).
- Published the August THC rDNS archive to OBS and rehashed all 36,029,717,282 B anonymously against nine planned chunk digests. The same-plan rerun returned a byte-identical receipt and all ten tags matched their immutable manifests (DOM-042). [Publication](https://github.com/pkgforge-dev/domains.pkgforge.dev/actions/runs/47011747771/attempts/1) and [rerun](https://github.com/pkgforge-dev/domains.pkgforge.dev/actions/runs/47011747771/attempts/2).

## What is in progress

| entry | waits for |
| --- | --- |
| DOM-029 | Week 45 and Week 47 downstream feed reconciliation, historical range publication, higher-tier checks, and wider exact and hourly feed reconciliation |
| DOM-023 | the remaining live compaction Prove after the October 26 feed artifact and Week 48 feed verification, and hosted chain matching of isolated dispatches |
| DOM-027 | exact feed reconciliation for the admitted ISC inputs |
| DOM-028 | publisher day evidence tied to the exact WhoisDS payload, an unexpired HaGeZi release, and rolling indexed evidence |
| DOM-036 | source-backed event-time ownership or verified late repair, sustained hosted drain, verify and upload costs, recovery, and root and public provenance proof before lane activation |
| DOM-037 | checkpoint consistency, closed source windows and cursor ownership, partner generation and restart, hosted drain, and root and public proof before lane activation |
| DOM-042 | the September hosted and anonymous archive proofs, release discovery and guarded root admission |

DOM-046 is open and waits on DOM-047 and DOM-058 (ruling 10).

## Start here next session

1. Close the partial entries as each Waiting line comes due. Each Waiting line names the run or the reading that closes it.
2. THC: both windows through L, November 26, passed the anonymous admission, no-work and pack body checks. The October 25 and 26 isolated day pairs are verified. Use the verified archives to check each historical range plan. Verify original-span replacements for November weeks 45–47. The local Week 47 audit verified the November 19 quarantine exclusion. Replay the downstream exact feeds. Verify feed changes against corrected as-of-day domains history and account for every pinned provisional digest. Verify the needed September day-tier inputs before building the September weeks (September 7, 14 and 21) and the September and October months.
3. Compaction: DOM-023 is partial, built and gated. The chain's step `due` and DOM-026's dispatched day built its first day packs (runs 41266798719 and 41275690155), and its live Prove waits on DOM-029's THC backfill and range compaction (item 2). Its Waiting line names what closes it. The cron's late run 41287131429 built the days 2026-10-29 to 2026-10-31, so the live `feed` has no hole (DOM-026's Correction of 2026-11-01T10:40Z).
4. For DOM-027, root 1334 admitted the exact index prefix, and the first two ordinary runs proved the cursor and public admission through November 24. The current-basis ledger repair included the admitted ISC lineage. Reconcile the affected exact feeds with DOM-029. The DOM-028 raw archive and same-digest resume passed. Continue with indexed day attribution and rolling-source evidence. DOM-012 supplies the publication measurements.
5. The Worker and the first routes: DOM-030 and DOM-031 are done. DOM-032 and DOM-033 follow. Then the watchdogs and the coverage table: DOM-034, DOM-035. Then run the operator checkpoint (`.com.np`, `.com` and `co.uk` windows from 1 h to 7 d through `https://domains.pkgforge.dev/v1/new`), record it in DOM-032 and continue (ruling 16).
6. Names: DOM-036, DOM-037, DOM-038, DOM-039, DOM-040, DOM-041.
7. THC's monthly database and the reverse routes: DOM-042, DOM-043, DOM-044, DOM-045.
8. Authority sources and validation: DOM-047, DOM-048, DOM-049, DOM-050, DOM-051, DOM-052.
9. Hardening: DOM-053, DOM-054, DOM-055, DOM-056, DOM-057, DOM-058. Then DOM-046, the CNAME source, from what DOM-047 and DOM-058 found (ruling 10).
10. The root documents and the consumer contract: DOM-059, DOM-060. They stay last (ruling 26).

`node scripts/todo/next.mjs` derives the same waves from the `Depends on` lines.

Known limits:
- Current Worker routes expose metadata. Named-hole dataset readers need the DOM-029 validator before deployment.
- Root 1248 establishes pre-backfill lineage for November weeks 45 through 47. The root 1335 exact archive has passed production input verification. An audit through the pinned feed tail, full hourly source and ledger reconciliation, and original-span promotion under `root-writer` remain due. [Offline history commands](../docs/history-repair.md)
- Daily pairing establishes co-publication of a domains and feed day. The pinned workflow's exact join and artifact verification establish their contents. A same-span reference from a manual promotion alone gives no exact-join evidence.
- The September canary and the November 28 daily measured wall time. GitHub's logs supplied no peak RSS or peak spool-disk measurement for either.
- Name-level newness is censored for about 200 days (DOM-041).

## Open questions

No operator action is pending. Historical feed repair remains work in DOM-029,
with the verified input inventory before any promotion.

## Settled

The durable list is `TODO/RULES.md` §5. This file keeps the pointer.
