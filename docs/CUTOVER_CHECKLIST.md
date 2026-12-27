# Stint beta, general availability and rollback

Release status remains **pending** until a release operator records the commit, Worker UUID, R2 revision, test reports and reviewer for every gate. Preserve the previous working pair. A missing device run, skipped dataset or unavailable provider leaves the corresponding gate open.

## Before beta

- [ ] Run `bun install --frozen-lockfile`, `bun run web:check`, `bun run web:test`, `bun tools/web-export/notices.ts --check`, `bun run web:build` and `bun run web:worker`. Review third-party distribution rights and the approved pack inventory. Confirm no private library, credentials or unapproved radio is staged.
- [ ] Complete [#48](https://github.com/joeblau/stint/issues/48) with `STINT_PRODUCTION=1 bun run web:e2e` across Chromium WebGPU, Chromium WebGL2 and Canvas2D fallback, WebKit and Firefox. Inspect visual diffs, keyboard navigation, reduced motion, offline settings and full license text.
- [ ] Run [#24](https://github.com/joeblau/stint/issues/24) with `--motion-audit --strict-zero` against the approved historical packs for all 23 season venues. Archive 60 Hz continuous collision reports for both pipelines. Require zero car overlaps and native pose errors within 10 cm and 1° on continuous playback and cold reverse seeks. The short Monza fixture covers only a subset.
- [ ] Verify 40 maps, 23 venue surveys and camera films, app and provider login flows, live sync, offline replays, custom music, radio and fallback behavior. Record failures and missing source data.
- [ ] Enforce [#49](https://github.com/joeblau/stint/issues/49) on an M-series Mac and physical iPad using the [benchmark guide](../tools/bench/README.md). At 20 Mbps and 50 ms RTT require a controllable map in 4 s, Chase in 8 s and under 5 MiB initial transfer. In a five-minute 22-driver run require p95 frame interval ≤18 ms on Mac and ≤34 ms on iPad, p95 cached seek under 100 ms, no GPU growth over ten venue changes and no audio glitches. Attach reports, traces and the device pass log.
- [ ] Confirm the staging Worker, origin allowlist, R2 bucket and credentials belong to the intended environment. Verify the previous version and locally staged new revision before publication.

## Publish beta in two phases

Follow [#46](https://github.com/joeblau/stint/issues/46) and the [runbook](WEB_RUNBOOK.md#stage-a-release) for credentials and staging. Use the release operator’s authenticated environment. Choose a staging deployment target before running any publishing command.

1. [ ] Run `bun run web:bundle`. Record the 24-hex directory name as `REVISION`. Validate and then publish the reviewed bundle. The uploader writes `stint-assets-public/v/<revision>/release.json` last. Never overwrite a published revision.

   ```sh
   bun run web:deploy:r2 --revision "$REVISION"
   bun run web:deploy:r2 --revision "$REVISION" --publish
   ```

2. [ ] Confirm CDN hashes and headers. Require the exact app origin for CORS, expected MIME types, nosniff, byte ranges with HTTP 206 and valid Content-Range, immutable revision content and revalidation for mutable indexes. Stop before Worker deployment if verification fails.
3. [ ] Build the Worker against that version, preview locally, run the smoke checks and deploy only after staging approval. Verify the configured Wrangler account and Worker name before deployment.

   ```sh
   export NEXT_PUBLIC_STINT_DATA_URL="$STINT_CDN_ORIGIN/v/$REVISION"
   export STINT_DATA_URL="$NEXT_PUBLIC_STINT_DATA_URL"
   bun run web:worker
   (cd workers && bun x --no-install wrangler deploy --var "STINT_DATA_URL:$STINT_DATA_URL")
   ```

4. [ ] Record the deployed UUID, revision, previous pair and deployment time. Verify `/stint/shell.json` reports the same data root. Test a new profile and an upgraded profile with saved data. Confirm `/stint/mac` still offers the signed-off Mac download and a route back to the viewer.
5. [ ] Run the emergency procedure in staging, time it and restore the candidate. Archive times and evidence. Block promotion if recovery takes five minutes or longer, if old assets cannot be read or if offline data is damaged.

## Promote to general availability

- [ ] Resolve beta regressions and repeat every gate on the production candidate. Make **Open Stint** the primary action in the README and landing flows using the confirmed public origin. Retain the visible Mac download at `/stint/mac` and the previous Worker and R2 revision for at least 30 days.
- [ ] Test interrupted shell install, atomic upgrade from beta, saved pack playback offline and a second restart. Keep old content-addressed assets available for returning clients.
- [ ] Monitor WebGPU and WebGL2 fallback counts, device loss, API errors and OpenF1 throttling, download failures, service-worker installs, CDN errors and frame pacing. Check consent and redaction before collecting diagnostics. Escalate persistent failures to the release owner.

## Emergency rollback

1. Freeze deployment, start a timer and select the previously verified Worker UUID and matching revision. Confirm both HTTPS origins and the target Wrangler account. Validate the pair in advance with `bun run web:rollback --to "$PREVIOUS_WORKER" --revision "$PREVIOUS_REVISION"`.
2. Run the single rollback command. It verifies the version binding and CDN revision before invoking `wrangler rollback <worker-version> --yes`. If verification fails, stop and select another known-good pair. Keep both asset prefixes intact.

   ```sh
   bun run web:rollback --to "$PREVIOUS_WORKER" --revision "$PREVIOUS_REVISION" --apply
   ```

3. Confirm the shell points to the prior immutable prefix and the release marker names that revision.

   ```sh
   curl -fsS "$STINT_APP_ORIGIN/stint/shell.json" | jq -e --arg root "$STINT_CDN_ORIGIN/v/$PREVIOUS_REVISION" '.dataRoot == $root'
   curl -fsS "$STINT_CDN_ORIGIN/v/$PREVIOUS_REVISION/release.json" | jq -e --arg id "$PREVIOUS_REVISION" '.revision == $id'
   ```

4. Open calendar, Monza, a saved replay and the Mac page in fresh and upgraded profiles. Confirm the service worker activates the previous shell without clearing imported data. Record elapsed time, observed impact, error recovery and the follow-up incident owner.

| Drill | Worker and R2 revision | Duration | Offline integrity | Reviewer |
| --- | --- | --- | --- | --- |
| Staging | Pending | Pending | Pending | Pending |
