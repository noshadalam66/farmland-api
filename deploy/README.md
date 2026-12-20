# Shared staging environment

Use a staging PostgreSQL instance reachable from the Docker host and a
matching Firebase project with Email/Password authentication enabled.
Apply the database repository's migrations through 000051 before starting
the services. Use the Firebase project's public web API key in client builds
and a dedicated staging service identity for the API.

Build or pull the image for the selected API revision. Copy
`.env.staging.example` to `.env.staging` and fill in the actual staging
values. Keep the environment file and service credential file outside
Git. The credential file must be readable by the container user, UID
1000, and restricted on the host. Prepare the terrain directory so the
same user can write to it. Mount the source data and its shapefile
sidecars read-only by keeping them together in the dataset directory.

From the API repository root, substitute the path to the real env file:

```sh
docker compose --env-file deploy/.env.staging -f deploy/compose.staging.yaml config --quiet
docker compose --env-file deploy/.env.staging -f deploy/compose.staging.yaml up -d --wait
curl -fsS http://127.0.0.1:8080/readyz
```

`/healthz` checks process liveness. `/readyz` checks that the API can
query the starter farm table and read the terrain directory when configured.
It does not validate Firebase credentials or wait for a terrain request.
The Phase 1 account playthrough and Phase 2 terrain check exercise those paths.

Place an HTTPS reverse proxy on the Docker host in front of the loopback
API port. Configure the Unity builds with that HTTPS API origin and the
same Firebase project. The configured web origin must match the site that
serves the Unity WebGL build. Confirm readiness at the public staging
origin before testing. Keep the database and terrain worker off the
public network.

## Terrain region catalog

For multiple datasets, copy `terrain-regions.example.json` into the host
dataset directory as `terrain-regions.json` and set
`TERRAIN_REGION_CATALOG=/datasets/terrain-regions.json` in the staging env file.
The API and worker read the same catalog from their shared read-only mount.
Relative dataset paths are resolved from the catalog directory. Prepare
the San Francisco and Lake Natoma datasets using the
[exporter guide](../workers/terrain/README.md), or remove entries whose
data you have not installed. Leave the catalog variable unset to use the
single-source settings.

Each region declares the coordinates of eligible boundary centers and the
elevation and optional water datasets. When bounds overlap, the first
matching region wins. South, north, and west edges are included, and the
east edge is excluded. The selected elevation dataset must cover the full
requested square. Restart the API and worker together after publishing catalog
changes and allow queued terrain jobs to finish before changing their coverage.

## Phase 20 performance and recovery checks

Use a staging deployment with representative terrain, farms, and database
size. Prepare disposable accounts with generated worlds before collecting
performance evidence. Record the deployment revisions and peak-rate estimate
used for the test.

- Set `FARM_API_ORIGIN` and `FARMLAND_STAGING_ORIGIN` to the same staging
  origin. Set `FARMLAND_LOAD_ID_TOKENS` to the comma-separated fixture account
  tokens via the local environment. Keep tokens out of the saved report.
- Set `FARMLAND_EXPECTED_PEAK_RPS`, `FARMLAND_LOAD_SECONDS`,
  `FARMLAND_LOAD_CONCURRENCY`, and `FARMLAND_LOAD_P95_MS`. Run
  `node test/phase-twenty-load.mjs`. The runner targets ten times the input
  peak across farm, world, parcel and leaderboard reads. Save the JSON
  and confirm it meets the configured latency limit and target rate.
- Exercise gameplay commands and world generation separately on staging
  fixture accounts. Use the integration suite for command replay and
  double-spending checks. On a migrated local fixture database, run
  `npm run build` and set `FARMLAND_TIMER_DRILL_DATABASE_URL` before running
  `node test/phase-twenty-timer-drill.mjs`. The drill exercises concurrent
  recovery and verifies that the future timer stays pending. Its duration
  covers the database batches. Measure elapsed time separately when pausing and
  restarting the staging timer worker.
- Check for the `farm_timer_backlog` warning while overdue timers remain
  after processing. The API samples at most once per minute and warns
  when the oldest pending timer is at least two minutes overdue. Configure
  Cloud Monitoring notification channels and verify the alert reaches them.
- Run the staging backup and restore drill below. Compare player state and
  terrain checksums from the restored stack, and record restore time.
- Record Unity frame rate, memory and terrain streaming behavior on the
  supported devices. Confirm alert delivery, review economy balance, and
  record the security, privacy and terrain data licensing sign-offs.

## Phase 18 staging acceptance

1. Apply the database revision pinned by the API integration workflow to staging.
2. Deploy the matching API and terrain worker. Configure the test Firebase project,
   providers, authorized Web and API domains, and native provider handoff.
3. Build Android and iOS with release signing and host WebGL on HTTPS. Record the
   client, API and database commit IDs used for the run.
4. On the three installed clients, sign in separately to the same staging account.
   Generate terrain, acquire a parcel, plant a crop or queue a factory batch, and
   verify the saved state after reopening each client.
5. Run the session comparison below. Keep the farm idle during the comparison
   and avoid a stock expiry or UTC rollover while capturing evidence.
6. Test live Google and Apple sign-in, background and resume, network interruption
   and retry, plus completed-world and account deletion on disposable accounts.
   Record the platform, build, provider, result and date for each check.

## Phase 8 acceptance and restore drill

Use the release builds with the same API and Firebase project. Prepare one
staging account with a ready world, some inventory, and a planted crop or
active production timer. Pause writes from the test devices during the
comparison. Set `FARM_API_ORIGIN` to the full API base URL, including any
mount path such as `https://gamenji.com/farmland/api`. Set `WEB_ORIGIN`
to the browser origin without a path. Provide three independently
issued tokens for the same account as `FARMLAND_WEB_ID_TOKEN`,
`FARMLAND_ANDROID_ID_TOKEN`, and `FARMLAND_IOS_ID_TOKEN`. Supply tokens
through environment variables and keep them out of output and shell history.

Run `node test/phase-eight-acceptance.mjs` from the API checkout. It reads
state and checks terrain bytes separately for each session. Pair this
with the installed-client playthrough in the client README.

The API integration workflow applies the pinned database revision from
scratch. Update that revision when an API change depends on a new migration.

For an offline staging drill, stop the API and terrain worker and keep them
stopped until the restore has been checked. With PostgreSQL client tools and
the standard libpq connection environment set, point `TERRAIN_ROOT` at the
terrain directory and run `deploy/backup-staging.sh NEW_BACKUP_DIRECTORY`.
Keep the backup outside the terrain directory and use a restricted location.

Use a fresh database, an unused terrain path, and a backup from a trusted
operator. Point the libpq connection and `TERRAIN_ROOT` at those targets
and run `deploy/restore-staging.sh BACKUP_DIRECTORY`. The script verifies
the payload digests, restores PostgreSQL in one transaction, then installs
the extracted terrain. If the run fails after the database restore, keep
the API stopped and repeat with a new target. Assign the restored terrain
to the service user before starting the stack against the restored targets.
Run the same acceptance script against the restored stack and compare it
with the source playthrough.

### Google Cloud deployment

The versioned [Terraform foundation](terraform/README.md) is included with
the API for review. It provides staging, load-test, and production
configuration. Cloud application and the installed-client acceptance
remain separate deployment steps.

### Geographic attribution in terrain packages

A terrain region may declare a `geography` object with a label and metadata
for its elevation and water inputs. Each declared layer lists attribution
and license text. `resolutionMeters` is optional and describes the nominal
source resolution, which differs from the game mesh's sample spacing.
The preview API and the generated world manifest expose the same configured
metadata. Older catalogs and saved manifests continue to load.

### Cancel an unfinished terrain request

Send an authenticated `POST /v1/world/cancel` with the current `requestId`.
Queued and generating requests can be cancelled and retried safely.
Cancellation clears the worker lease. A worker already exporting discards
its result when it can no longer publish against that lease. The same
request can be cancelled again safely. A ready world or a newer request
returns a conflict. Use a new request ID and `replaceFailedRequestId` to
choose an area after cancellation.

New terrain manifests also include elevation range, steep-land percentage,
and water coverage by tile. These are sampled terrain statistics. Older
manifests continue to use their world-wide elevation range for rendering.

### World land parcels

Apply migration 000027 first. The exporter lays out sixteen equal
parcels inside the selected boundary. Each is assessed for sampled
surface water and steep terrain. Purchases require a verified starter
site, an owned farm expansion, and an eligible parcel outside the
starter footprint. The server currently charges 10 coins per purchase.

The authenticated `GET /v1/world/parcels` returns parcel boundaries,
terrain estimates, and ownership. Submit a `buy_world_parcel` command
with the parcel code, revision, and command ID through the usual farm
command endpoint. Ownership and the wallet debit commit together.
Existing saved worlds without a parcel grid remain playable.

### Road and water proximity

A region may optionally include a `roads` object with a dataset path and
versioned `sourceId`. Use a single georeferenced line layer. If attribution
is available, add `geography.roads` with the same fields as
`geography.water`. For the US pilots, download the U.S. Census Bureau's
[TIGER/Line county roads](https://www2.census.gov/geo/tiger/TIGER2024/ROADS/)
for San Francisco (06075) or Sacramento (06067). Extract the shapefile
and its sidecars. For example, set `roads.source` to
`roads/tl_2024_06075_roads.shp` and `roads.sourceId` to
`TIGER2024/tl_2024_06075_roads`.

New manifests report road distance from each parcel center up to 1 km
where a road layer is configured. Water distance uses the nearest mapped
water sample inside the world boundary. These measurements are straight-line
estimates. They do not grant real-world access or affect parcel eligibility.

### ESA WorldCover

Optionally set `landCover.source` to a cropped, single-band ESA WorldCover
2021 v200 classification raster and `landCover.sourceId` to its versioned
identifier. Set `geography.landCover` to the provider attribution, license,
and nominal resolution of 10 m. For example, use attribution
`ESA WorldCover 2021 consortium. Contains modified Copernicus Sentinel data (2021)`
and license `CC BY 4.0`. Use the [WorldCover download and license information](https://esa-worldcover.org/en/data-access)
to prepare the input. Both California pilot regions are within the
`N36W123` source tile.

The exporter samples the input on the terrain grid using nearest-neighbor
resampling. Unknown and missing codes lower coverage without being counted
as land. The class percentages describe shares of grid samples. Coverage
describes how many samples were classified. Terrain eligibility continues
to use elevation and the separate surface-water layer.

### Pilot climate and soil reference profiles

A region may include a `geography.climate` profile from a nearby station
and a `geography.soil` reference with a source ID and coordinates. The example
catalog includes 1991–2020 annual temperature and precipitation normals
for the two pilots. The pilot soil descriptions are lookup results at the
reference coordinates. They describe the mapped unit at that reference
point. Parcel-specific soil properties and irrigation decisions require
separate inputs. The terrain preview and manifest retain the same source
identifiers and values.

Sources: [NOAA station normals](https://www.ncei.noaa.gov/data/normals-annualseasonal/1991-2020/access/)
and [USDA NRCS Soil Data Access](https://sdmdataaccess.sc.egov.usda.gov/).

### Parcel-level soil map units

To prepare USDA soil polygons independently of world generation, run the
following from the API checkout. Use a dated filename or release in the
source identifier so changes to the input remain traceable.

```sh
python3 workers/terrain/prepare_ssurgo.py sf-soil.geojson -122.53 37.73 -122.46 37.79
python3 workers/terrain/prepare_ssurgo.py lake-soil.geojson -121.21 38.60 -121.13 38.68
```

Put the file in the catalog dataset directory. Configure `parcelSoil.source`
with its relative path and `parcelSoil.sourceId` with the versioned dataset
identifier. The exporter stores the USDA map-unit key and name at the
parcel center alongside the source identifier. Conflicting or uncovered
centers are reported as unknown. Saved worlds retain their generated
results. Soil eligibility and gameplay effects are outside this lookup.

### Sacramento River pilot and region picker

To prepare the third pilot entry, run the following from the host dataset
directory after preparing Lake Natoma. Run the last command from the same
directory, with `API_CHECKOUT` pointing to the API source checkout.

```sh
mkdir -p sacramento-river/yolo
GDAL_DISABLE_READDIR_ON_OPEN=EMPTY_DIR GDAL_HTTP_TIMEOUT=25 gdal_translate \
  -projwin -121.55 38.59 -121.46 38.51 -co COMPRESS=DEFLATE \
  /vsicurl/https://prd-tnm.s3.amazonaws.com/StagedProducts/Elevation/13/TIFF/historical/n39w122/USGS_13_n39w122_20250520.tif \
  sacramento-river/elevation.tif
GDAL_DISABLE_READDIR_ON_OPEN=EMPTY_DIR GDAL_HTTP_TIMEOUT=25 gdal_translate \
  -projwin -121.55 38.59 -121.46 38.51 -co COMPRESS=DEFLATE \
  /vsicurl/https://esa-worldcover.s3.eu-central-1.amazonaws.com/v200/2021/map/ESA_WorldCover_10m_2021_v200_N36W123_Map.tif \
  sacramento-river/land-cover.tif
curl -fL https://www2.census.gov/geo/tiger/TIGER2024/AREAWATER/tl_2024_06113_areawater.zip \
  -o sacramento-river/yolo/water.zip
unzip sacramento-river/yolo/water.zip -d sacramento-river/yolo
ogr2ogr -nln water sacramento-river/water.gpkg lake-natoma/water/tl_2024_06067_areawater.shp
ogr2ogr -update -append -nln water sacramento-river/water.gpkg sacramento-river/yolo/tl_2024_06113_areawater.shp
python3 "$API_CHECKOUT/workers/terrain/prepare_ssurgo.py" sacramento-river/soil.geojson -121.55 38.51 -121.46 38.59
```

The region picker uses the authenticated `GET /v1/world/regions` listing.
A catalog entry can declare a `center` with latitude and longitude.
Otherwise the bounds midpoint is used. Preview the requested footprint to
confirm coverage. A single-source deployment can continue using manual
coordinates.

### Signed terrain downloads

Set `TERRAIN_SIGNING_KEY` to at least 32 cryptographically random bytes
encoded as base64url. Keep the value in the server's secret configuration
and use the same value across API replicas. With the key enabled, an
authenticated account can request `/v1/world/terrain-links` for its ready
world. Each link grants access to one asset for 120 seconds and carries
no account credentials. Treat issued links as credentials and omit their
paths from infrastructure access logs. Rotating the key invalidates
previously issued links.

Links stream through the API from the existing terrain directory. The
normal authenticated file route is available if the signer is disabled
or a link expires. The endpoint uses `Cache-Control: no-store`. Live
storage/CDN delivery requires a separate deployment integration.

### Tucson arid pilot

Prepare the Tucson entry from the host dataset directory. The NOAA climate
profile is based on Tucson International Airport's 1991–2020 normals.
Biome labels are regional catalog labels used for presentation.

```sh
mkdir -p tucson-desert/water
GDAL_DISABLE_READDIR_ON_OPEN=EMPTY_DIR GDAL_HTTP_TIMEOUT=25 gdal_translate \
  -projwin -110.98 32.18 -110.90 32.10 -co COMPRESS=DEFLATE \
  /vsicurl/https://prd-tnm.s3.amazonaws.com/StagedProducts/Elevation/13/TIFF/historical/n33w111/USGS_13_n33w111_20240401.tif \
  tucson-desert/elevation.tif
GDAL_DISABLE_READDIR_ON_OPEN=EMPTY_DIR GDAL_HTTP_TIMEOUT=25 gdal_translate \
  -projwin -110.98 32.18 -110.90 32.10 -co COMPRESS=DEFLATE \
  /vsicurl/https://esa-worldcover.s3.eu-central-1.amazonaws.com/v200/2021/map/ESA_WorldCover_10m_2021_v200_N30W111_Map.tif \
  tucson-desert/land-cover.tif
curl -fL https://www2.census.gov/geo/tiger/TIGER2024/AREAWATER/tl_2024_04019_areawater.zip \
  -o tucson-desert/water.zip
unzip tucson-desert/water.zip -d tucson-desert/water
python3 "$API_CHECKOUT/workers/terrain/prepare_ssurgo.py" tucson-desert/soil.geojson -110.98 32.10 -110.90 32.18
```

Set `TEST_TERRAIN_TUCSON_ROOT` to the prepared directory and
`TEST_TERRAIN_PILOT=tucson-desert` for the real-terrain integration case.

### Truckee highland and Hilo tropical pilots

Use the same crop and import steps as the Tucson pilot, substituting the
following dataset identifiers. The four bounds follow the order expected
by `gdal_translate -projwin`. Pass them as west, south, east, north to
`prepare_ssurgo.py`.

| Region directory | Crop bounds west north east south | USGS historical filename | WorldCover tile | TIGER county |
| --- | --- | --- | --- | --- |
| `truckee-highland` | `-120.21 39.37 -120.13 39.29` | `n40w121/USGS_13_n40w121_20250514.tif` | `N39W123` | `06057` |
| `hilo-tropical` | `-155.13 19.74 -155.05 19.66` | `n20w156/USGS_13_n20w156_20250611.tif` | `N18W156` | `15001` |

For local integration checks use `TEST_TERRAIN_TRUCKEE_ROOT` or
`TEST_TERRAIN_HILO_ROOT` and set `TEST_TERRAIN_PILOT` to the matching
region directory name. Remove any entries from the deployed catalog whose
datasets are still being prepared.

The Cloud Run API uses one minimum instance and instance-based CPU
allocation so the farm timer worker runs between requests. This setting
keeps compute allocated during idle periods.

Set `LEADERBOARD_WEIGHTS` in the API environment (or
`workload.leaderboard_weights` in Terraform) to five whole percentages
totaling 100. The order is farming, livestock, industry, city and
sustainability. The default gives each category 20 percent. The publisher
runs in the API process and retries on its next minute tick.


### Android and iOS provider sign-in

Set the Terraform workload's optional `native_sign_in` object with the Firebase
web API key and Auth domain. Add the API hostname to Firebase Authorized Domains
and enable Google and Apple in the same Firebase project. Set
`FARMLAND_FIREBASE_AUTH_DOMAIN` in the Unity build environment to expose the
provider buttons. Verify the browser and game handoff on both device platforms.
The runtime service account needs permission to verify revocation status and
mint custom tokens in the selected Firebase project.

## Pacifica Coast and regional gameplay

Add the Pacifica Coast entry from `terrain-regions.example.json` to the
deployed terrain catalog after preparing its files alongside the catalog:

```sh
mkdir -p pacifica-coast/water
GDAL_DISABLE_READDIR_ON_OPEN=EMPTY_DIR GDAL_HTTP_TIMEOUT=30 gdal_translate \
  -projwin -122.53 37.65 -122.45 37.58 -co COMPRESS=DEFLATE \
  /vsicurl/https://prd-tnm.s3.amazonaws.com/StagedProducts/Elevation/13/TIFF/historical/n38w123/USGS_13_n38w123_20220810.tif \
  pacifica-coast/elevation.tif
curl -fL https://www2.census.gov/geo/tiger/TIGER2024/AREAWATER/tl_2024_06081_areawater.zip \
  -o pacifica-water.zip
unzip pacifica-water.zip -d pacifica-coast/water
```

The catalog credits public-domain USGS 3DEP elevation and Census TIGER/Line
Area Water. Its SFO climate reference uses NOAA 1991–2020 regional normals.
The game forecast is simulated and advances on UTC days. Hazards slow the
next planting without rewriting active timers. A coastal storm blocks
fishing and seeding. Coastal farms sell one catch per UTC day and can grow
and sell shellfish in a separate server-timed production cycle.

Apply migration 000065 before deploying the API.

## Phase 25 usage and balance

The optional client events are counted by platform and event in the
`logging.googleapis.com/user/<deployment-name>-client-usage` metric.
The authenticated endpoint accepts only the fixed event and platform
values. Event logs carry no player ID, device identifier, location,
exception message, or stack trace. Counts are best effort and
installation-based. Day 1, 7, and 30 counts are from the first opted-in
farm load on that installation, with dates based on the server's UTC day.
Count `runtime_exception` as a managed exception signal. Native process
terminations and full crash-free-user metrics require platform validation
and a consent-aware crash reporting integration.

Repeated sales above market demand scale the glut discount to at most
three coins, subject to the existing crop-specific price floor. Business
and agricultural entrepreneur levels start at 56 and 30 XP. The weekly
harvest goal is 14. Existing currencies and saved XP require no migration.
Run the economy and progression integration suites before device playtests.

## Phase 28 town networks

Apply migration 000066 before deploying the API. Network settings are
saved with the farm revision. Farms without network edits retain the
existing shared capacity behavior. Once edited, a closed road isolates
its district, an east connection needs the west route and the bridge,
and interruption of the west route blocks wholesale and export delivery.
Utilities allocate connected supply to West and then East and show the
remaining housing shortfall. Education, healthcare, and jobs use the
same district allocation order against current residents.

## Phase 29 terrain coverage and regional balance

The example catalog adds Half Moon Bay and the west shore of Folsom Lake.
Prepare the source files alongside the deployed catalog. The elevations
are 1/3 arc-second USGS 3DEP and the water polygons are Census TIGER/Line
Area Water. Both sources are U.S. public domain. The catalog records the
source releases and credits.

```sh
mkdir -p half-moon-bay/water folsom-lake/water
dem=https://prd-tnm.s3.amazonaws.com/StagedProducts/Elevation/13/TIFF/historical
GDAL_DISABLE_READDIR_ON_OPEN=EMPTY_DIR GDAL_HTTP_TIMEOUT=30 gdal_translate \
  -projwin -122.49 37.51 -122.38 37.43 -co COMPRESS=DEFLATE \
  "/vsicurl/$dem/n38w123/USGS_13_n38w123_20220810.tif" half-moon-bay/elevation.tif
GDAL_DISABLE_READDIR_ON_OPEN=EMPTY_DIR GDAL_HTTP_TIMEOUT=30 gdal_translate \
  -projwin -121.19 38.75 -121.08 38.66 -co COMPRESS=DEFLATE \
  "/vsicurl/$dem/n39w122/USGS_13_n39w122_20250520.tif" folsom-lake/elevation.tif
water=https://www2.census.gov/geo/tiger/TIGER2024/AREAWATER
curl -fL "$water/tl_2024_06081_areawater.zip" -o half-moon-bay/water.zip
unzip half-moon-bay/water.zip -d half-moon-bay/water
curl -fL "$water/tl_2024_06067_areawater.zip" -o folsom-lake/water.zip
unzip folsom-lake/water.zip -d folsom-lake/water
```

Apply migration 000067 before deploying the Phase 29 API. Expanded farms
can buy one protective upgrade per supported biome. The upgrade removes
the simulated hazard's growth penalty for subsequent planting. Existing
timers, base biome and season effects, and coastal activity closures
continue to use their own rules. Regional specialty crops have two extra
units of daily market demand within existing crop price bounds.

The regional balance integration scenario runs crop harvest, livestock
feed and milk, dairy production, town growth, and a retail contract
against one wallet. It advances fixture timers in SQL to keep the scenario
repeatable. Live balance playtests should still measure actual waiting
times, cash flow, and progression on supported devices.

## Phase 30 release monitoring and diagnostics

The existing client-usage metric now includes registration, accepted world
requests, foreground session thresholds, first farm and terrain loads,
Unity memory bands, and Android and iOS crash flags. The API rejects
unknown events and extra fields, including crash timestamps and stacks.
Crash flags are best-effort observations from opted-in sessions. They
provide a count, with coverage limited to OS-supported crash delivery.

Phase 30 adds gameplay API duration distributions and server-error counts.
The notification policy opens an incident after five minutes of p95 latency
above 500 ms or at least 20 server errors per minute. Health and readiness
retain separate checks. Deploy with the intended notification channels.
Verify metric ingestion with staging traffic, exercise notification
delivery with a test policy, and record the incident and recovery times.
Use the built-in Cloud Run metrics for errors generated before the app.

Before final sign-off, verify environment-specific Firebase and Maps keys,
private database connectivity, token rejection, authorization for terrain
and account operations, log retention, and the downloadable privacy
disclosures. Verify crash delivery and consent on signed staging builds.
The local dependency scan and infrastructure plan cover the repository
baseline. Live delivery and the operator's security and privacy sign-offs
need staging.

## Launch Phase 2 automated staging checks

Run the acceptance suite against the staging release candidate using
the input variables for the Phase 18 session comparison and Phase 20 load
runner above. Also supply `FARMLAND_STAGING_WEB_ORIGIN` equal to
`WEB_ORIGIN` and the full deployed commits in
`FARMLAND_CLIENT_REVISION`, `FARMLAND_API_REVISION`, and
`FARMLAND_DB_REVISION`. Use the WebGL template committed in the client
repository and publish at the root of the staging Web origin. Confirm the
logged assumptions about launch peak and test accounts before running.

```sh
node test/launch-phase-two.mjs > launch-phase-two-evidence.json
```

The script checks the published WebGL page and its four assets, the
three authenticated snapshots and Web CORS, and then reads at the
configured load. It skips load if either preflight fails. The JSON
includes supplied revision IDs, check outcomes, and load summaries
without account state or credentials. The supplied IDs identify the
candidate under review and should be confirmed against the deployment
and signed build records. The asset smoke check validates HTTP headers
and does not run the browser player. Troubleshoot a failed step by
running the existing parity or load command separately in the test
environment.

Keep a separate staging acceptance record for checks that need people,
devices, or cloud access. For each check record the candidate revision,
platform and version, time, result, and evidence reference.

| Check | Required evidence |
| --- | --- |
| Signed device builds | Android internal track, iOS test distribution, and WebGL player on the staging host |
| Save handoff | Real sign-ins and changes from each platform, including reconnect, resume, and state comparison |
| Client performance and balance | FPS and memory on the device matrix, terrain streaming, and a first-session playthrough |
| Recovery and monitoring | Restore representative database and terrain, recover timers, and confirm notifications |
| Diagnostics and deletion | Consent on and off, native crash flag delivery, and world and account deletion |
| Sign-offs | Security, privacy, store and terrain licensing approval against the release candidate |

## Six-digit email verification

Apply migration 000068 before deploying the API. Test with the updated
client before enabling the email options for a public environment. With
verification enabled, an unverified password account can request and
confirm a code or delete its account. Verified Firebase and provider
sessions keep their existing access. Verification is bound to the
authenticated account and email. The API stores a keyed digest for the
verified address. Firebase sign-in tokens retain their original claims.

Configure a verified Resend sender domain and an API key restricted to
sending. Set these server settings together:

- EMAIL_VERIFICATION_FROM contains the verified sender address.
- EMAIL_VERIFICATION_RESEND_KEY contains the sending credential.
- EMAIL_VERIFICATION_KEY contains at least 32 random bytes encoded as
  base64url. Keep it stable across revisions.

The Cloud Run Terraform workload accepts an email_verification object
with from, challenge_secret_id, challenge_secret_version,
resend_secret_id, and resend_secret_version. Use Secret Manager for
both credentials. Keep email, codes and credentials out of evidence
and logs. Code validity is ten minutes, with a 60-second resend pause,
a five-send UTC daily limit, and five attempts per code. Existing clients
need the verification screen before this option is enabled publicly.

## Rewarded ad purchases

Apply database migration `000069` before enabling rewarded ads. Configure
distinct Android and iOS rewarded ad units in AdMob with a reward amount of
`1` and the HTTPS server-side verification callback
`https://<api-host>/v1/ads/admob/callback`. Set both
`ADMOB_ANDROID_REWARDED_UNIT` and `ADMOB_IOS_REWARDED_UNIT`, or supply
`workload.rewarded_ads.android_unit` and `workload.rewarded_ads.ios_unit`
in Terraform. The API verifies the original signed query using Google's
public keys and never grants credit based on a Unity callback. Keep the
callback query intact through the ingress. Avoid exporting the callback
query into general-purpose logs.

One offer per account remains available for seven days. A purchase offer
requires an eligible action and insufficient coins. The server rechecks the
item, price, and prerequisites on redemption. A sponsored purchase keeps
the wallet balance unchanged and has an audit record in `farm_reward_offers`.
The coin bundle grants 25 coins after three verified ads, limited to three
bundle claims per UTC day. Canceling an offer discards its accumulated views.

Direct ad redemption covers seed planting, parcels, livestock, factories and
production facilities, selected farm equipment, and town construction.
Consumable operations with refundable coin balances, such as prepaying a
crop queue, can use coins from the bundle instead.

## Geographic construction, economy and avatars on cPanel

Import `mysql/town-routes-public-avatars.sql` from the database repository
before deploying this API revision. Run `npm run check:mysql` after
installing dependencies. The API readiness check requires the new tables.

- `GET /v1/world/parcels` includes version 1 `townGeography` on MySQL
  worlds with a generated parcel manifest. The API maps fixed site IDs to
  deterministic footprints and returns saved building occupancy and rotation.
  New mapped construction requires owned eligible terrain, with the existing
  bridge site retaining its special rules. Service overlays show mapped
  residential sites in districts the town simulation reports as fully served.
- `PUT /v1/world/town/routes/:kind` saves one polyline per world and kind
  (`road`, `water`, `power`, or `wastewater`). Send `worldId`,
  `expectedRevision`, and an array of `{east, north}` metre offsets. Use
  revision zero for a new route and the corresponding
  `townGeography.routeRevisions` value thereafter. An empty array clears a
  route while advancing its revision. Segments must stay inside owned,
  buildable parcels. The route geometry is displayed separately from the
  existing district capacity rules.
- `GET /v1/farm` and current command responses expose version 1
  `productionDetails`. Demand comes from the same rules as crop quotes.
  One crop water unit represents one watering action. A factory utility unit
  is a required connection to the in-game utilities service. Valuation is a
  coin-denominated catalogue replacement estimate plus wallet and inventory.
  Seed purchases still use existing planting and reservation rules.
- `GET /v1/profile/avatar` and `PUT /v1/profile/avatar` manage an avatar
  owned by the signed-in player. To save, send `pixels` (256 lowercase
  hexadecimal palette indices in row-major order), `visible`, and
  `expectedRevision` (zero for the first save). The palette in index order
  is `#163b32 #2c5b43 #4e7c54 #84a261 #edc867 #f4a259 #b95d42 #77482d
  #4a2e29 #fbf3dc #b9d8ca #7db9d7 #4278a2 #6f5d82 #bf8da8 #23252b`.
  A signed-in viewer can read an opted-in avatar at
  `GET /v1/profiles/:publicId/avatar` while its owner has leaderboard
  visibility enabled and has not been excluded. Eligible Farm City
  ranking entries include `avatarPublicId`.

## Seed and construction supply inventory

Import `mysql/production-inventory.sql` from the database repository before
deploying this API revision. The startup readiness and `npm run check:mysql`
checks include the supply tables.

- `POST /v1/farm/commands` accepts `buy_supply` with the usual
  `commandId` and `expectedRevision`, plus `supplyCode` and `quantity`
  (1–99). The server validates the crop unlock, price, wallet, and per-item
  limit of 9,999 units, including seeds already reserved for queues.
- The farm snapshot exposes the shop catalogue, stock, queue reservations,
  and per-building material requirements and coin quotes in
  `productionDetails`. Prepaid seeds are used first when planting one or
  both fields or queuing a crop. Replacing or clearing a queue returns its
  held seed or refunds its original coin reservation.
- Town construction uses stock and charges the displayed coin price for
  the remaining inputs. Timber and stone cost two coins per unit and brick
  costs three. Residential construction uses timber, infrastructure and
  industrial construction use stone, recreation uses timber and stone,
  and other zones use brick. Buying the materials in advance and then
  building costs the same in total as buying the inputs during construction.
- Existing clients can continue to plant and build at catalogue prices when
  their supply stock is empty.

## Terrain worker milestones

Import `mysql/terrain-generation-stage.sql` from the database repo before
deploying the API. Deploy the updated `workers/terrain/export.py` with the
worker. On MySQL, the queued job starts at boundary validation, then the
exporter reports dataset loading, heightmap generation, chunk output, and
starter placement. The owning player's world response exposes the current
milestone for the active lease. A cancelled, superseded, or expired lease
cannot update the replacement job. Older exporters leave the initial milestone in place until the job finishes.

## Geographic town service coverage

On MySQL, when a town has mapped sites, the API uses the straight-line
distance between home and provider footprints. The service radii are 350 m
for pharmacies, 450 m for clinics, 550 m for workshops, 650 m for schools,
950 m for logistics yards, 1,000 m for hospitals, and 1,200 m for colleges.
Road and bridge access still gate service. Providers share their capacities
across connected districts with west served first. The existing capacity
bonus from upgrades and staffing applies once per provider. Matching can
move a resident to a different reachable provider without removing service
from that resident.

Saves without a mapped town use the existing district model. Unlocated
legacy buildings can participate without a radius check. Utility allocation
and legacy housing continue to use the existing rules. Mapped rowhouses and
apartments also need health, education, and job coverage for their full
cohort before the move-in timer starts. The calculation includes cohorts in
already opened housing at full occupancy. Existing road, utility, safety,
and operating-budget checks still apply. Active move-in timers are retained.
The optional farm snapshot field `town.coverageBlockers` lists sites and
insufficient services after the other activation checks pass. The farm
snapshot's optional `town.geographicServices` exposes configured radii and
supply per occupied mapped home. The world-parcels response uses the same
allocation for its highlighted footprints. This change uses existing rows
and terrain artifacts. It requires no SQL import.
