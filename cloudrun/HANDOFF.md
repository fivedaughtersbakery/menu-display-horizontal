# Cloud Run migration — handoff (2026-11-05)

Handed over from a claude.ai session. That session couldn't push to GitHub, couldn't reach the npm registry, and couldn't reach the Mac mini. So everything below that needs one of those is still open.

## Where things stand

**Done, merged to `main`** (PR #1, 2026-11-05):
- Two Cloud Run Jobs from one image: `menu-build` (10 min) and `inventory-sync` (2 min). Entrypoint `src/jobs/run.js`; publishing in `src/jobs/publish.js` + `targets.js`.
- Secrets from env vars (Secret Manager: `square-access-token`, `mysql-password`, `github-menu-token`), falling back to the Mac mini's files. Cloud SQL through `MYSQL_SOCKET`. Bev config from `BEV_CONFIG_URL=gs://analytics-link-370416-menu/bev-items-config.json`.
- Fixes:
  - Single-size items carry `variation_id`, so the 2-min sync can match them.
  - The 2-min sync patches `gh-pages` too.
  - The 2-min sync honors `skipInventory` (no store uses it since Medley's inventory went live, see C4).
  - Writes happen only when a `sold_out` flag changes.
  - Inventory is fetched only for the menu's own items.
  - The beverages repo gets both `public/data` and `output/data`.
- `Dockerfile`, `cloudrun/deploy-menu-jobs.sh`, `cloudrun/README.md`, tests (`npm test`, 12 passing, with SDKs stubbed).
- **Cut over on 2026-11-11 at about 09:10 CT.** Cloud Run is the live pipeline. The Mac mini's `menu-refresh` job is stopped (rollback can restore it, see B). Verified on GitHub: only `[cloud-run]` commits since 09:16, no `menu-refresh[bot]` commit after 09:06, and all Pages deploys green.

**The 2-min sold-out sync went live for the first time at cutover.** Before that, the Mac mini only had `com.fivedaughters.menu-refresh` loaded (`com.fivedaughters.inventory-sync` wasn't, and there were no "update sold_out flags" commits back to at least Oct 11), so `sold_out` changed only on the 10-min build. Now items can flip to sold out within about 2 minutes, and screens change more often during the day. That's expected, not a bug.

Mac mini findings from 2026-11-05 (still true after cutover):
- **`com.fivedaughters.menu-display-portrait` was a leftover local web server (stopped 2026-11-12, see C6). No action at cutover.** The portrait Fire Sticks load from GitHub Pages, not from the Mac mini, and the job doesn't publish menu data, so there's no double-publishing risk. Cutover and rollback don't touch it. Stop it when the Mac mini is retired (see C6).
- **Node.** The launchd jobs use `/opt/homebrew/opt/node@22/bin`. Run any manual checks with that Node and as `openclaw-user`. Under `jwal`, Homebrew's `node@22` won't start (permission denied on `openssl@3/libcrypto`). The jobs no longer need it, so it can be fixed any time.
- **Rollback.** `cutover` records which launchd jobs were loaded (`~/.openclaw/menu-cutover-launchd.txt`), and `rollback` reloads only those, so it won't switch on `inventory-sync`.

**Decisions already made:**
- `bev-items-config.json` moves to GCS bucket `analytics-link-370416-menu`. It isn't kept in a repo.
- The jobs use the existing GitHub token, stored as Secret Manager secret `github-menu-token`.
- `menu-deploy-bot@analytics-link-370416.iam.gserviceaccount.com` is both deployer and runtime identity.
- The Mac mini runs the deploy script, the same way as `deploy-carousel.sh`.
- The horizontal site is served from `gh-pages`. The main-branch Pages workflow stays disabled.

## Tasks

Work in order, and confirm with the user before every push, GCP change or cutover.

### A. Land the branch
1. ✅ Pushed `cloud-run-jobs`; PR #1 against `main`.
2. ✅ `npm install` and `npm test` (12 passing).
3. ✅ **Square SDK pagination.** square@44.2.0 follows `cursor` across pages and maps fields to camelCase (checked with a stubbed `fetch`). Live Gulch counts read through the Square connector match the published `sold_out` flags. The API also returns `RETURNED_BY_CUSTOMER` / `WASTE` counts, and the code correctly keeps only `IN_STOCK`.
4. ⏭ `docker build .` skipped: Cloud Build builds the image at deploy time (user's call).
5. **Before merging:** run the branch for real on the Mac mini in a throwaway clone (`npm ci`, `build-menu-db`, `build-bev`, then diff against the live `output/data`, ignoring `generated_at` / `inventory_patched_at`). Expected difference: the new `variation_id`. Run it as `openclaw-user` with `NODE_DIR=/opt/homebrew/opt/node@22/bin`. The first attempt ran as `jwal` and stopped at `npm ci` (see Node above).
6. Merge after the user approves the diff. It's safe to merge before cutover: the Mac mini scripts work unchanged on this code.

### B. Deploy (✅ cut over 2026-11-11, about 09:10 CT)
Prerequisites: Jonathan re-authenticates, and grants `menu-deploy-bot` `roles/cloudscheduler.admin`, `roles/secretmanager.admin` and `roles/cloudsql.client`. Run `preflight` first. It may also flag Cloud Build / Artifact Registry access and storage access on the bucket. It doesn't check `iam.serviceAccountUser` on itself: if that's missing, `jobs` fails with an `iam.serviceaccounts.actAs` error.

The sequence that was run, on the Mac mini from `square-digital-menu-poc` after `git pull` (kept for reference):
```
cloudrun/deploy-menu-jobs.sh preflight
cloudrun/deploy-menu-jobs.sh secrets
cloudrun/deploy-menu-jobs.sh bev-config
cloudrun/deploy-menu-jobs.sh jobs          # dry-run
cloudrun/deploy-menu-jobs.sh run menu-build
cloudrun/deploy-menu-jobs.sh run inventory-sync
cloudrun/deploy-menu-jobs.sh compare
cloudrun/deploy-menu-jobs.sh schedule && cloudrun/deploy-menu-jobs.sh resume   # optional 1-day soak, still dry-run
cloudrun/deploy-menu-jobs.sh cutover
```
**Reaching the Mac mini (since 2026-11-12):** `ssh openclaw-user@100.111.170.29` over Tailscale works from Gabriel's iMac with his key. Do Mac mini work over SSH yourself instead of writing commands for Jonathan. Rules:
- Read-only checks (git log/status, logs, `launchctl list`, `preflight`, `compare`) are fine without asking.
- **Ask Gabriel before any command that deploys, changes GCP or touches launchd.** That includes `git pull` right before a deploy, `jobs`, `secrets`, `bev-config`, `schedule`, `resume`, `pause`, `run`, and any `launchctl load`/`unload`/`bootout`/`bootstrap`.
- **`cutover` and `rollback` still go through Jonathan,** at the desktop or over Screen Sharing, never over SSH.
- **Run the deploy script through a login shell.** A non-interactive SSH session gets only `/usr/bin:/bin:/usr/sbin:/sbin`, so `gcloud` (Homebrew) isn't found and the script fails with "Could not activate menu-deploy-bot…" before changing anything. Use `ssh openclaw-user@100.111.170.29 "zsh -lc 'cd ~/.openclaw/workspace/square-digital-menu-poc && cloudrun/deploy-menu-jobs.sh <command>'"`. For ad-hoc read-only `gcloud` calls, also set `CLOUDSDK_CONFIG=~/.openclaw/gcloud-menu-deploy` and `CLOUDSDK_CORE_PROJECT=analytics-link-370416`.

**First dry-run deploy (2026-11-06), what we found:**
- **`jobs` stopped at the image build.** `gcloud builds submit` exited non-zero because `menu-deploy-bot` can't stream logs from the default Cloud Build logs bucket, and `set -e` stopped the script before either job was deployed. `--suppress-logs` didn't help: gcloud still tried to stream and failed the same way. Fixed: `jobs` submits with `--async --format='value(id)'`, prints the build's Cloud Console link, and polls `gcloud builds describe` every 5 s. It continues on `SUCCESS`, stops on `FAILURE` / `TIMEOUT` / `CANCELLED` / `INTERNAL_ERROR` / `EXPIRED`, and gives up after 20 min. Rerun `jobs` after `git pull`.
- **`preflight` misreported the bucket as DENIED.** `gcloud storage ls` has no `--limit` flag. Fixed: it does a plain listing now. Failed probes also print gcloud's first error line, so a bad flag no longer looks like a denial. The actAs line is informational only.
- **`square-access-token` already existed** before our `secrets` run. `secrets` added **version 2** with the Mac mini's token. `put_secret` only adds a version when `latest` doesn't match that token, so either version 1 held a different value, or `menu-deploy-bot` couldn't read it. ✅ Closed 2026-11-12: Jonathan confirmed only the menu pipeline reads `square-access-token`. Nothing else uses it, and version 1 can be disabled.
- **`gs://analytics-link-370416-menu/bev-items-config.json` already existed** before our first `bev-config` upload, so it predates the migration. The jobs read this object, so:
  - confirm it matches the Mac mini's `output/bev-items-config.json`. `compare` after `run menu-build` shows any bev differences. ✅ 2026-11-09: 0 differences.
  - find out what wrote the earlier copy. ✅ Closed 2026-11-12: Jonathan confirmed it was a one-time manual upload, and nothing writes the object.

**Dry-run results (2026-11-09):**
- `jobs` built the image (async build + polling) and deployed both jobs in dry-run.
- `run menu-build` and `run inventory-sync` both completed in Cloud Run. `inventory-sync` ran with `square-access-token` version 2, so that version is a working token.
- `compare`: **0 differences** against what's live on GitHub. The only "?" was the beverages repo's `output/data/bev-medley.json`, which doesn't exist there yet. That's expected: the new code writes bev files to both `public/data` and `output/data`, so cutover creates it.
- Jonathan started the one-day scheduled soak (`schedule` + `resume`, still dry-run) on 2026-11-09.

**Soak: `inventory-sync` timing (2026-11-10).** All executions succeeded, but they took 55 s to 2 min 15 s end to end, so some overlapped the next 2-min trigger. Changes (deployed 2026-11-12, see "Deploys on 2026-11-12" below):
- **Task timeout 110 s → 300 s.** Overlapping runs are tolerated, and a timeout would just lose the run. Cloud Run's end-to-end time also includes its own container startup, which isn't counted against the task timeout.
- **Startup trimmed.** `run.js` imports only the job it runs, and the publisher loads `gcs.js` only for dry-run uploads. A live `inventory-sync` now loads only `square`, not `googleapis` + auth libraries + `mysql2`. Locally, start-up to first work went from 4.2–10.9 s to 1.6–4.9 s.
- **Timing in the logs.** `⏱ … modules loaded at Ns`, `⏱ … finished at Ns`, and `[publish] <target>: Ns` per target. Compare these with the execution's total time in Cloud Run: whatever's left over is Cloud Run's own container startup, which the code can't change.

Not done yet, depending on what the timing logs show:
- **Overlap caveat.** A push that loses a race re-clones and re-applies the Square counts fetched at the *start* of that run. If a slow run pushes after a newer one, it can briefly write older `sold_out` flags; the next run corrects them within 2 min. Fix if it matters: refetch counts on a retry, or when they're older than ~30 s.
- **Drop the Square SDK from `inventory-sync`.** It's the remaining slow import (2.7–7.5 s cold here). Its one endpoint (batch-retrieve inventory counts, with cursor paging) could be a plain `fetch`.
- **Publish the three targets in parallel.** About 1–3 s per clone today; the counts cache would need to become promise-based so the Gulch counts are still fetched once.

**Rollback check (2026-11-09).** I ran `cutover` → `rollback` end to end on today's `main`, with a fake `launchctl` and `gcloud`, starting from today's Mac mini state: `menu-refresh` and `menu-display-portrait` loaded, `inventory-sync` not loaded.
- Cutover recorded only `com.fivedaughters.menu-refresh` and stopped only that job.
- Rollback reloaded only `menu-refresh`, then printed "inventory-sync wasn't loaded at cutover — left off". `inventory-sync` was never loaded, and `menu-display-portrait` was never touched.

Two failure cases to know about:
- **Cutover can't see the jobs.** For example, it's run as the wrong user (`jwal` instead of `openclaw-user`). Before the guard, it recorded `(none)`, stopped nothing, and still switched Cloud Run to live. **Now guarded:** before the CUTOVER prompt, `cutover` checks that `com.fivedaughters.menu-refresh` is loaded. If it isn't, it stops and says to run as `openclaw-user`, and nothing is changed. A rerun after a partial cutover still works, because the record shows the earlier run stopped the job. If it somehow happens anyway, run `rollback` right away.
- **The Scheduler pause fails during rollback** (GCP error, or the key won't authenticate). Rollback stops before reaching launchd, so `menu-refresh` isn't reloaded. The record is kept, so rerun `rollback` once GCP answers. Cloud Run is still publishing in that case, so the screens stay current. If Cloud Run is also publishing bad data, run `launchctl load ~/Library/LaunchAgents/com.fivedaughters.menu-refresh.plist` as `openclaw-user`, and stop the Cloud Run triggers some other way, so you don't have two writers.

**Cutover (2026-11-11, about 09:10 CT).** ✅ Verified on GitHub: only `[cloud-run]` commits (`menu-build[bot]`, `inventory-sync[bot]`) since 09:16, no `menu-refresh[bot]` commit after 09:06, and all Pages deploys green. If a `menu-refresh[bot]` commit, or a data commit without `[cloud-run]`, ever shows up again, the Mac mini is publishing too: check launchd, or roll back.

**Incident: no publishing from 2026-11-11 16:01 CT to 2026-11-12 about 09:57 CT.**
- **What happened:** at about 16:04 CT on 2026-11-11, `jobs` was run from a Mac mini checkout older than the mode fix below. That version deployed in dry-run unless told otherwise, so it put both live jobs back in dry-run. The Mac mini's own job had been stopped at cutover, so nothing published and nothing reported an error. The last data commit before it is `menu-build[bot]` at 16:01 CT. The screens kept showing the 16:01 menus and sold-out flags overnight and into the morning.
- **Restore:** Jonathan ran `DRY_RUN=0 cloudrun/deploy-menu-jobs.sh jobs` at about 09:57 CT on 2026-11-12, **without `git pull` first**. Publishing resumed right away (first data commit: `inventory-sync[bot]` at 09:58 CT, then `menu-build[bot]` at 10:01 CT, on `main` and `gh-pages`). The jobs were live again, but on image `9fd491688`: the pre-fix code, with the old deploy settings (110 s `inventory-sync` timeout), until the 12:28 CT deploy below.
- **Fix:** the mode fix below, on `main` since 2026-11-12 (`9655984d2`). Longer term, auto-deploy (`cloudrun/AUTO-DEPLOY.md`) removes manual deploys from stale checkouts.
- **Lesson:** always `git pull` before `jobs`, and check that the deploy prints the mode you expect.

**Deploys on 2026-11-12.** The jobs now run the fixed code, live. Images by commit, from Artifact Registry and the `inventory-sync` execution history (times CT):
- **about 09:57** `9fd491688` (image built 09:55): Jonathan's restore after the incident (`DRY_RUN=0`, pre-fix code, 110 s timeout).
- **12:28** `c75b24ae3`: a manual `git pull` + `cloudrun/deploy-menu-jobs.sh jobs` in an `openclaw-user` session on the Mac mini (desktop or Screen Sharing; who isn't recorded). Evidence: the checkout's reflog shows `pull: Fast-forward` to `c75b24ae3` at 12:27:53, the image tagged `c75b24ae3` was created at 12:28:42, and the shell history ends with `git pull` then `jobs`. It wasn't a scheduled run: Cloud Run's scheduled executions never build images, the `com.fivedaughters.menu-refresh` job is still stopped since cutover, and `com.fivedaughters.refresh` is a separate job (`~/fdb-qbo/refresh.sh`) that doesn't touch the menu checkout. `c75b24ae3` is just the `menu-build[bot]` data commit the checkout was on at the time. This is the first deploy with the mode fix, the 300 s timeout and lighter startup, and Medley tracking. Medley's first sold-out flags followed at 12:31 (`inventory-sync[bot]`, `52aec78f0`); 14 of 38 Medley items showed sold out.
- **13:07** `1efd249c5`: Claude over SSH, after `git pull`, with Gabriel's OK. Same code as 12:28 plus docs. `jobs` printed `menu-build is currently: live`, `inventory-sync is currently: live`, `keeping DRY_RUN=0 (LIVE …)`. Build `9398baae-210f-4873-aaeb-536c70394a07` took 66 s. Checked after: `inventory-sync` runs with a 300 s timeout, the 13:10 `menu-build` and `inventory-sync` executions succeeded, and `menu-build[bot]` published at 13:11 (`dec95a2a9`).
- **13:33** `3bb781387`: Claude over SSH, after `git pull`, with Gabriel's OK: C5 (skip timestamp-only `menu-build` pushes, 60-min heartbeat). `jobs` kept both jobs live; build `dbc3d667-efdf-4fed-bb3c-06492d9399bd` took 78 s. First run on it (13:40 CT) succeeded: horizontal pushed (`d44ab49de`, a real change in `the-factory.json`, with all six files refreshed together), and portrait and beverages were skipped (no real change).
- **14:43** `263525459`: Claude over SSH, after `git pull`, with Gabriel's OK: C7 (keep admin.html's item lists current). `jobs` kept both jobs live; build `fe3ab4a4-35c5-4c9e-9c7d-6ee1b243114b` took 61 s. First run on it (14:51 CT, `088c0160e`) refreshed the staff app's pastry lists (see C7).

**Redeploying from now on.** On the Mac mini, as `openclaw-user`: `git pull`, then `cloudrun/deploy-menu-jobs.sh jobs` (over SSH: through `zsh -lc`, see "Reaching the Mac mini"). It should print `keeping DRY_RUN=0 (LIVE …)`. Every `jobs` deploy goes straight to the live screens.

**Fixed 2026-11-11: `jobs` used to switch live jobs back to dry-run.** It defaulted to `DRY_RUN=1`, so a plain `jobs` after cutover would have stopped all publishing without an error: the Mac mini is off, and the screens would have gone stale. Now `jobs` reads each deployed job's `DRY_RUN` and keeps it: live after cutover, dry-run after rollback, dry-run for a first deploy. If the two jobs disagree, or their mode can't be read, it stops before building and asks for `DRY_RUN=0` or `DRY_RUN=1`. Setting `DRY_RUN` explicitly still forces a mode. **Don't run `jobs` from a checkout older than this fix.**

**Deploy questions, closed 2026-11-12** (confirmed by Jonathan):
- **`square-access-token`:** only the menu pipeline reads it. Version 1 can be disabled; version 2 is the one in use.
- **`bev-items-config.json` in GCS:** the earlier copy was a one-time manual upload, and nothing else writes the object. The curated config in GCS is the only copy that matters.

### C. Loose ends
1. **Sync horizontal `main` `public/` with `gh-pages`.** ✅ Done 2026-11-05: `menu.js` and `styles.css` were copied from `gh-pages` ("Build Your Own Boxes" highlight, "Five Daughters Bakery:" title prefix). Rechecked 2026-11-11: `menu.js`, `styles.css` and `index.html` are byte-identical on both. The only file differences are intended: `.nojekyll` exists only on `gh-pages`, and `public/pastry-overrides-*.json` only on `main` (`admin.html` writes there). Display code changes still land on `gh-pages` first; copy them to `main` in the same change.
2. **Retire the legacy bev overrides.** ✅ The read is removed from `buildBeverageMenu.js`. On 2026-11-05, `gs://analytics-link-370416-menu/bev-overrides.json` held `"unavailable": []` (`updated_at: null`, last modified 2026-09-29), so nothing was in effect, and old vs new builds give identical bev output. Staff overrides now come only from `admin.html` → `overrides-{slug}.json`. ✅ Closed 2026-11-12: Jonathan confirmed the `fdb-bev-override` Cloud Run service is unused, and it will be deleted. Nothing reads `bev-overrides.json` any more either, so it can go with the service.
3. **Update the context notes.** ✅ Done 2026-11-12.
   - ✅ **Saved context** (`~/.openclaw/workspace/main/memory/fdb-digital-menu-context.md` on the Mac mini, read by the OpenClaw agent): rewritten for Cloud Run. It now covers the two jobs, the Mac mini's remaining role, the bev config in GCS, deploying with `git pull` + `jobs`, the ~70-min footer rule, and Medley tracking. The old version is in `~/.openclaw/backups/fdb-digital-menu-context.md.pre-cloudrun-2026-11-12`. It was kept out of `memory/` so the agent doesn't read it. The file isn't under version control.
   - ✅ **Repo docs** already said GCS (`cloudrun/README.md` → "Day to day", `CLAUDE.md`).
   - ✅ **Staff:** nothing to update. There are no staff instructions for the bev config (confirmed by Gabriel 2026-11-12). Staff change availability only through `admin.html`, which the migration didn't change. Only Gabriel and Jonathan edit `bev-items-config.json`, which now lives in GCS (`cloudrun/README.md` → "Day to day").
4. **Medley inventory.** ✅ Square inventory is live at Medley: on 2026-11-11 all 34 Medley menu variations had current `IN_STOCK` counts. `skipInventory` is removed from Medley in `src/lib/locations.js`. **Live since the 12:28 CT deploy on 2026-11-12**: Medley items with a count of 3 or less show as sold out, on both the 10-min build and the 2-min sync.
   - **Checked 2026-11-12, 14:51 CT build:** all 34 tracked Medley flags on `gh-pages` matched Square's `IN_STOCK` counts at Medley (read through the Square connector). 16 were at 3 or below, so 16 showed sold out. That's correct. The four box items (Mixed 6-Count, Mixed Dozen, Mini 4-Count, Mini Dozen) have no Square variation and always show available.
   - **For whoever manages Medley inventory in Square:**
     - **Six items had negative counts,** i.e. more sold than Square thought was on hand: Mini Cinnamon Cream Cheese −2, Roll – Cinnamon Cream Cheese −3, Roll – Apple Pie −1, Biscuit – Bacon Egg & Cheese −2, Cookie – Chocolate Chip −2, Cookie – My Sister's Sugar Cookie −1. They correctly show sold out. If they're actually still on the shelf, morning production isn't fully entered in Square.
     - **Three items showed sold out all day with no count change since a 22:16 CT batch the night before:** Roll – Vanilla Chai 3, Biscuit – Egg & Cheese 2, Cookie – Snowcap (GF) 2. If Medley has more on hand, the screen under-sells them until Square is updated.
5. **Skip timestamp-only `menu-build` pushes.** ✅ Built 2026-11-12 (`src/jobs/targets.js`, `3bb781387`) and **live since the 13:33 CT deploy** (see "Deploys on 2026-11-12").
   - **Why:** `menu-build` committed every 10 min to every repo because `generated_at` changes, which meant up to ~430 commits and Pages deploys a day. Of 62 `menu-build` commits on 2026-11-11/12, only 34 changed anything besides timestamps; overnight, almost none do.
   - **The catch:** all three displays show "Last updated <generated_at>" in their footer (horizontal and portrait `menu.js`, beverages `bev.js`). That footer is the only staleness signal visible in the stores; it's what would have shown the 2026-11-11 dry-run incident. So timestamp-only pushes aren't skipped forever.
   - **Rule:** per repo, skip the push when every file differs from the published copy only in `generated_at` / `inventory_patched_at` **and** the published copy is less than 60 min old (`HEARTBEAT_MS`). Otherwise publish every file for that repo, so all files in a repo share one timestamp and the heartbeat costs at most one commit per repo per hour. Anything unreadable or new is published.
   - **What changes on screen:** the footer shows the time of the last real change or hourly refresh, so it can be up to ~70 min old (60-min heartbeat + one 10-min run). **Older than ~70 min means publishing has stopped.** Tell Jonathan and the store leads, since the footer used to be at most ~10 min old.
   - **Expected effect:** replaying today's history (09:55–13:30 CT), 22 `menu-build` runs → 10 horizontal pushes. Overnight, 6 pushes an hour → 1. Portrait and beverages get a commit only when their own files change, or hourly.
   - `inventory-sync` is unchanged: it already commits only when a `sold_out` flag changes.
6. **Stop `com.fivedaughters.menu-display-portrait`.** ✅ Stopped 2026-11-12, about 15:20 CT, by Claude over SSH, with Gabriel's OK. That was earlier than planned (it was going to wait for the Mac mini's retirement), because nothing used it.
   - **What it was:** `serve-portrait.sh` ran a static file server (`serve`) on port 4000, serving the local `square-digital-menu-poc-portrait` folder, with `KeepAlive`.
   - **Why it was safe to stop:** every request in its log since 2026-08-18 came from the Mac mini itself (578 from `::1`, last 2026-08-20; 4 from `127.0.0.1`, last 2026-11-05). No Fire Stick ever loaded from it; they load from GitHub Pages.
   - **Done:** `launchctl bootout gui/$(id -u)/com.fivedaughters.menu-display-portrait`, then the plist was moved to `~/Library/LaunchAgents.disabled/` so it doesn't come back at login. Checked after: not loaded, the process gone, nothing listening on 4000, other `fivedaughters` jobs unchanged. Cutover and rollback never touched it.
   - **To undo:** move the plist back to `~/Library/LaunchAgents/` and `launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.fivedaughters.menu-display-portrait.plist`.
7. **`admin.html` (staff override app) shows stale item lists.** Found 2026-11-12 while doing C3. ✅ **Fixed and live since the 14:43 CT deploy on 2026-11-12** (`263525459`, see "Fix" below and "Deploys on 2026-11-12"). The live app is `menu-display-beverages` `main:public/admin.html`.
   - **Pastry tab, broken now:** it loads the item list from `menu-display-horizontal` `main:public/data/{loc}.json`. Nothing has written that since 2026-10-14 (`menu-refresh[bot]`): the Mac mini, and now the jobs, write `main:output/data/` and `gh-pages:data/`. For The Gulch on 2026-11-12, 6 items on the live menu were missing from the staff list (e.g. Huckleberry Glaze, Cinnamon Cream Cheese), so staff couldn't mark them sold out, and 8 items no longer on the menu still showed.
   - **Bev tab, breaks on the first GCS edit:** it loads the drink list from `menu-display-beverages` `main:output/bev-items-config.json`, last written 2026-09-25. That's identical to the GCS config today, but edits made in GCS won't reach it.
   - **Fix (no change to the staff app):** `menu-build` now also writes the two files admin.html reads.
     - All four pastry menus go to horizontal `main:public/data/{slug}.json`, alongside `output/data/`. Bev menus aren't added there.
     - The bev config the build used goes to beverages `main:output/bev-items-config.json`, byte for byte as it is in GCS (`buildBeverageMenu` leaves a copy in its output folder).
     - The C5 skip rule covers both. A config with no change never forces a commit, so a GCS edit reaches the staff app within one run (≤ 10 min).
     - The first run after the deploy (14:51 CT, `088c0160e`) committed the four `public/data` files, which had been stale since 2026-10-14. After it, The Gulch's staff list had exactly the same items as the live Gulch menu, Huckleberry Glaze included. The beverages repo got no commit, which is correct: its config copy already matched GCS.
     - `inventory-sync` doesn't patch `public/data`. That's fine: admin.html uses only the item names and sections.

8. **Portrait Pages deploys fail a few times a day → move portrait to a `gh-pages` branch.** ✅ **Done.** Steps 1–3 done 2026-11-23 (CT); step 4, the Pages switch, done 2026-11-29. Checked 2026-12-09: Pages source is `gh-pages` / root, the "Deploy to GitHub Pages" workflow is disabled, and "pages build and deployment" runs go green. Rollback: point Pages back at the Actions workflow and re-enable it (`main` is still kept current).
   - **Symptom:** Jonathan gets "Run failed" emails for `menu-display-portrait` → Deploy to GitHub Pages (e.g. `41efcaf`, inventory-sync, 12:05 CT 11/23). The failing step is `actions/deploy-pages`: `Fetching artifact metadata failed ... Please re-run the deployment at a later time` / `No artifacts named "github-pages" were found for this workflow run`. The upload step succeeded; GitHub's artifact API didn't return the artifact to the deploy step. Nothing is wrong with the data, and the next push redeploys within minutes, so screens weren't affected.
   - **Why so many:** since the cutover, every `inventory-sync` change starts a deploy: 91 pushes to portrait `main` on 11/22–23 (66 inventory-sync, 25 menu-build), 1–3 min apart in the afternoon. A rare GitHub-side failure becomes a few emails a day. The actions were also bumped to `upload-pages-artifact@v5` / `deploy-pages@v5` on 11-16 (`31d90f7`); not ruled out as a factor, but (a) removes the artifact step either way.
   - **Why a branch:** horizontal takes the same push rate on `gh-pages` with GitHub's own branch build: 59 of 60 builds green on 11/23, the other one superseded (cancelled, no email). Considered instead: having the display read sold-out flags from raw.githubusercontent. Rejected: menu-build would still deploy ~25×/day with the same failure, raw has a ~5-min cache, and it means display code changes in v1 and v2.
   - **Code (this repo):** `menu-build` and `inventory-sync` publish portrait data to `gh-pages:data/` (promo images to `gh-pages:promos/`) **as well as** `main:output/data` and `main:public/promos`. Keeping `main` current is what makes the rollback a settings change. `npm test` covers both branches.
   - **The branch:** `cloudrun/seed-portrait-gh-pages.sh <portrait clone>` builds it locally from `main`: `public/` at the root, `output/data/*.json` → `data/`, plus `.nojekyll`. Built and rendered 2026-11-24 from `main@bfab487` (v1 at both stores and v2 Factory load all data, fonts and promo images; no 404s). Rebuild it right before pushing so the data is current.
   - **Rollout, in this order (each step needs the go-ahead):**
     1. Seed and push portrait `gh-pages` (`git push origin gh-pages`). Harmless: Pages still serves the Actions deploy.
        **Done 23:08 CT 11/23:** `gh-pages@f681f69`, seeded from `main@945f2ce`. Every file was byte-identical to `main:public/` + `main:output/data` and to the live site (both pages, all of `v2/`, data and promo JSON).
     2. Push this change to horizontal `main`, then `cloudrun/deploy-menu-jobs.sh jobs` on the Mac mini. Don't deploy before step 1: without the branch, the `portrait gh-pages` target fails every run.
        **Done ~23:30 CT 11/23:** pushed as `dc0e01c83`. The Mac mini checkout was 382 commits behind, and `jobs` builds the image from that working tree, so it was fast-forwarded first (`git pull --ff-only`). Then plain `jobs`: both jobs were live and kept `DRY_RUN=0`, image `menu-jobs:dc0e01c83` (not `-dirty`), exit 0.
     3. Check that `inventory-sync[bot]` / `menu-build[bot]` commits appear on portrait `gh-pages`.
        **Done 23:41 CT 11/23:** the first menu-build run after the deploy committed to both portrait `main` (`ee6e427`) and `gh-pages` (`7c2a672`). Afterwards `gh-pages:data/` matched `main:output/data` file for file. inventory-sync confirmed too: by 09:39 CT 11/24, both bots had committed equally to both branches (12 inventory-sync + 10 menu-build each, every pair within ~2 s).
     4. Portrait repo → Settings → Pages → Source: **Deploy from a branch**, `gh-pages` / root. Then disable the "Deploy to GitHub Pages" workflow (Actions → workflow → Disable), like horizontal. Check that both stores' pages and `v2/?loc=the-factory` load and that a "pages build and deployment" run goes green.
   - **Rollback:** set the Pages source back to GitHub Actions and re-enable the workflow; `main` has the same data.
   - **Now:** display code for portrait lands on `gh-pages` (copy to `main:public/` in the same change). First change done that way: v2 `?rotate=90|270` (2026-12-09, `gh-pages` `1fd14236`, `main` `5ab33cf7`). The hand-made `{slug}-promo.json` files (v1 promo panel) are read from `gh-pages:data/` too.

## Display changes

**2026-11-12: horizontal screens bold and 12% larger** (The Gulch, Medley). They were hard to read from a distance.
- **Where:** `gh-pages:styles.css` (`a351567e8`, live after the Pages build), with the identical copy in `main:public/styles.css` (`7edd3c064`). Only `styles.css` changed.
- **What:**
  - every `font-weight` is 700, and `body` defaults to 700, so text without its own weight is bold too;
  - every font size (the `vh` value and the `rem` clamp bounds) is scaled by 1.12;
  - layout and spacing are unchanged.
- **The bold is mostly an outline.** The site only has a Medium cut of Neutraface (`fonts/Neutra2Display-Medium.otf`), and Chrome barely synthesizes bold from it. So `body` also has `-webkit-text-stroke: var(--text-stroke, 0.03em) currentColor`, a thin outline in the text's own color that scales with the font size. 0.02em and 0.03em were compared, and 0.03em reads clearly bold. To change it, set `--text-stroke`. A real Neutraface Bold file would make the outline unnecessary.
- **Previewed** with live data in headless Chrome at 1920×1080 (the layout is all `vh`/`vw`, so that matches the TV). Not yet seen on a Fire Stick; Android WebView supports `-webkit-text-stroke`.
- **Watch:**
  - Medley's first column (Hundred Layer Donuts + Build Your Own Boxes) now ends about 40 px above the footer, down from about 95. That's about one row, and overflow is hidden, so a couple more items there would clip the last rows. If that happens, drop the scale to 1.08.
  - Portrait screens got the same change separately (below).
**2026-11-12: portrait screens bold, with the menu fitting the screen** (The Factory, 5th & Broadway). This is in `menu-display-portrait` `main:public/` (`c8c4189`), deployed by its Pages workflow.
- **Same type change as horizontal:** everything is weight 700, sizes ×1.12, with the 0.03em outline.
- **Font fixed:** `styles.css` loaded `url('/fonts/…')`, which on Pages resolves to `fivedaughtersbakery.github.io/fonts/` and returns 404. So the portrait screens had always fallen back to Playfair Display. It's now `url('fonts/…')`, and Neutraface loads.
- **Menu was cut off:** the page can't scroll on a TV, and about 460 px of menu sat below the footer at both stores: the last two cinnamon rolls, all of Breakfast, all of Cookies. Two fixes:
  - **Packed columns:** `.sections-grid` uses `column-count: 2` instead of grid rows, which left big gaps under the shorter column. Sections now read down the left column, then the right.
  - **Fit-to-screen:** `menu.js` wraps the grid in `.fit-box`. If the menu is still taller than the space above the footer or promo panel, it scales the box down just enough (`transform: scale` with the width widened by the same factor). It re-fits on resize, on promo show/hide and when fonts load. It never goes below 0.6, and the scale used is recorded in `body[data-fit]`.
- **Result** (1080×1920, live data): fit 0.898 at both stores, nothing hidden. Text ends up about today's size (1.12 × 0.898) but bold. With the grid layout alone, the fit would have been 0.744, smaller than before.
- **Promo panel:** off at both stores. A simulated promo re-fits the menu to 0.63; everything stays visible, but the text is small.
- **Verified live:** both live pages render 8 sections with `data-fit="0.898"`. Not yet seen on a Fire Stick; check the bold, the strikethroughs, and that Breakfast/Cookies are visible.
- **Preview note:** that day, desktop Chrome's headless mode hung after a background update (installed version newer than the running one). The previews used Google's standalone `chrome-headless-shell` (`npx @puppeteer/browsers install chrome-headless-shell@stable`). It renders text slightly lighter and drops `text-decoration` lines, so judge layout with it, not type weight.

**2026-11-16: portrait v2 built, pilot at The Factory** (not live until the Fire Stick's start URL changes).
- **Page:** `menu-display-portrait` `public/v2/` → `https://fivedaughtersbakery.github.io/menu-display-portrait/v2/?loc=the-factory`. The original page (`public/`) is untouched. v2 has the pastry menu on top (same data, same 30 s refresh, tighter rows, logo and store name on one line) and a panel rotating every 20 s: drinks, seasonal promos, staff picks. A view with nothing to show is skipped; with none, the pastry gets the whole screen.
- **Fixes portrait v1 lacks:** v2 applies staff pastry overrides (`pastry-overrides-{slug}.json`) and marks Breakfast sold out from noon, like the horizontal display.
- **Data:**
  - Drinks: `bev-the-factory.json` (`hasBeverages` on The Factory in `locations.js`), published to the portrait repo as well; staff drink overrides from `menu-display-beverages` `public/overrides-the-factory.json`.
  - Promos: Dropbox, via `src/buildPromos.js` in `menu-build` (setup in `cloudrun/README.md`, "Dropbox promos"). Off until the `dropbox-credentials` secret exists.
  - Staff picks: new Staff picks tab in `admin.html` (Factory only), saved to this repo's `main:public/staff-picks-the-factory.json`.
- **admin.html** lists The Factory now. 5th & Broadway is left out on purpose: its screen is still v1, which ignores overrides, so staff taps there would do nothing.
- **Pastry text size:** with tighter rows the menu keeps about 98% of v1's text size on a 34-item day (measured from screenshots); with v1 spacing and the panel it would drop to about 70%. Busier days shrink it via fit-to-screen (floor 0.6).

**2026-11-17: carousel page for the Gulch and Medley** (not live until each store's carousel Fire Stick start URL changes).
- **Page:** `gh-pages` `carousel/` → `https://fivedaughtersbakery.github.io/menu-display-horizontal/carousel/?loc=the-gulch` (or `medley`). 1920×1080, sized in vw so the Fire Stick's 960×540 CSS pixels look the same. Photos 25 s; after every two, one feature for 20 s, taking turns: each current promo, then the staff picks. The position is kept in localStorage, so Fully Kiosk's 10-minute reload doesn't restart the cycle (21 photos + features ≈ 12 min).
- **Data:** `menu-build` → `src/buildPromos.js` now also builds promos for `hasCarousel` stores (`locations.js`) and `data/carousel.json` from `/Digital Media/FDB Screen Carousel`, including the `hw (horizontal)` subfolder the old service never showed (it doesn't recurse). Published to `gh-pages` (`data/`, `promos/`, `carousel-photos/`); the portrait repo only gets its own stores' promo JSON.
- **admin.html:** Staff picks tab for the Gulch and Medley too.
- **Old carousel:** `fdb-carousel` (Cloud Run service; code only on the Mac mini at `~/.openclaw/workspace/fdb-cloudrun/carousel/`, not in git) is unchanged and stays up for rollback. It reads the same Dropbox folder with its own app and serves Dropbox shared links. Retire it once both sticks have run the new page for a while.
- **Not done:** Dropbox promo folders `The Gulch` and `Medley` (and `All Stores`) don't exist yet; until someone creates them, the carousels show photos and staff picks only.

- **Preview tip:** if headless Chrome hangs on a Mac and logs `CVDisplayLinkCreateWithCGDisplay failed`, the display is asleep. `caffeinate -u -t 1` wakes it.

## Known context from 2026-11-05

- Jonathan was getting a flood of GitHub "Run failed" emails. Cause: on every refresh, the main-branch Actions deploy and the gh-pages branch build raced each other for the horizontal Pages site, and the two published different code. Fixed by disabling the "Deploy to GitHub Pages" workflow in menu-display-horizontal.
- Portrait and beverages had a few GitHub-side Pages failures (500s, timeouts) the same morning, and they recovered on their own.
