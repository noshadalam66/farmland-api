# FarmLand Empire API

Fastify and TypeScript service for the shared game backend. The initial endpoint is `GET /healthz`.

Run locally with Node.js 24.

```sh
npm ci
npm run dev
curl http://localhost:8080/healthz
```

Build with `npm run build` and start the compiled service with `npm start`. Set `PORT` to override the default.

The first gameplay milestone adds Firebase identity verification, server-authoritative farm commands and server-time crop progression. Database migrations live in `farmland-db`.

Open pull requests against `main` after the initial bootstrap.

## Privacy, terms and support pages

The server serves the pages app stores ask for, without sign-in, at
`/legal/privacy`, `/legal/terms`, `/legal/support` and
`/legal/delete-account` (under `API_BASE_PATH` when it is set). Set
`LEGAL_OPERATOR_NAME` to the person or company that runs the game and
`LEGAL_CONTACT_EMAIL` to the address players write to for support, privacy
questions and deletion requests. `LEGAL_UPDATED` (YYYY-MM-DD) is the date the
pages show as last updated. Without `LEGAL_CONTACT_EMAIL` the server logs a
warning and the pages point players to the store listing instead. Review the
text with whoever is responsible for the game's legal compliance before
publishing.

## Starter farm

Apply farm migrations 000002 and 000005–000011 from `farmland-db`. Set
`DATABASE_URL` and `FIREBASE_PROJECT_ID`, then restart the server. For the Unity
Web shell, set `WEB_ORIGIN` to the exact origin that serves it. With both required
variables unset the service exposes only the health endpoint.

All farm requests use `Authorization: Bearer <Firebase ID token>`. Use the same
Firebase project and player account across platforms.

| Request | Result |
| --- | --- |
| `GET /v1/farm` | Latest confirmed plot, wheat inventory, revision, and server time. A new farm starts empty at revision zero. |
| `POST /v1/farm/commands` | Applies one action and returns the updated farm. |

A command body looks like this:

```json
{
  "commandId": "e2a23624-705b-4a1b-97eb-94e3670777d8",
  "expectedRevision": 0,
  "action": "plant"
}
```

Use the revision from the latest state and a fresh UUID for each new action.
For `plant`, add a `crop` of `wheat`, `corn`, or `rice`. Omitting it plants
wheat. The prototype uses 60, 90, and 120 second timers respectively.
`harvest` takes no crop parameter. It clears the ready plot and adds one of
the crop that was planted. State includes `plot` (null or
`{ crop, plantedAt, readyAt }`), inventory totals for each crop, `revision`,
and `serverTime`. All times are UTC ISO 8601.

Send `action: "sell"` with a crop to sell one harvested unit. The server
deducts inventory and credits `wallet.coins` at the current
`market.sellPrices[crop]`. The prototype prices are 3 for wheat, 5 for corn,
and 7 for rice. Empty stock returns HTTP 409 with `insufficient_crop`.
The wallet entry and command receipt commit together.

Send `action: "buy_parcel"` to buy the single pilot expansion for the
server-provided `expansion.price` (7 coins). Once `expansion.owned` is true,
plant and harvest may specify `plotId: "expansion"`. Omitting `plotId` uses the
starter plot. The expansion has its own timer in `expansion.plot`.

Send `action: "buy_animal"` with `species: "goat"` or `"chicken"` to
purchase one animal at the server price. The farm response exposes
`livestock.animals`, `livestock.prices`, and `livestock.capacity`. The
prototype prices are 12 and 6 coins, with a shared capacity of eight animals.
Animal creation, coin debit, and receipt are committed together.

Submit `feed_animal` with an owned `animalId` to spend one wheat. Chickens
produce eggs in 60 seconds and goats produce milk in 90 seconds. The roster
exposes each animal's `productReadyAt`. Once ready, submit `collect_animal`
with its ID to add one unit to `inventory.eggs` or `inventory.milk`. Feeding
cannot reset a timer or consume another unit while a product is pending.

A farm without enough wheat can add `"buyFeed": true` to `feed_animal`. The
feeding then costs `livestock.feedPrice` coins (3) per feed unit instead of
wheat: 3 coins for a goat, chicken, sheep or duck, and 6 for a cow or buffalo.
The coins are recorded in the wallet as `animal_feed_purchase`. Import
`mysql/animal-feed.sql` from `farmland-db` before deploying this API.

### Farm layout

`layout` in the farm state holds each field's shape (`cols` × `rows` blocks),
where the fields, pasture, mill, bakery and factories stand (`places`, in
thousandths of the farm scene), the wooden `fences`, and the `limits` below.

- `shape_field` with `fieldCols`, `fieldRows` (4–20 each) and an optional
  `plotId` reshapes an empty field. A field may hold 100 blocks at level 1,
  150 at level 2, 200 at level 3, 300 at level 4 and 400 from level 5. Blocks
  beyond the largest size the field has had cost 2 coins each
  (`field_expansion`). Harvests scale with the field: a 200-block field yields
  twice a 10 × 10 field.
- `place_farm_item` with `farmItem` and `placeX`, `placeY` moves an item; free.
- `build_fence` with `farmItem` (`starter`, `expansion` or `pasture`) builds a
  wooden fence from level 2: 20 coins for a field, 15 for the pasture
  (`fence_purchase`).
- `limits.seaTradeLevel` (6) is when the ships waiting at the coast open sea
  trade.

Import `mysql/farm-layout.sql` from `farmland-db` before deploying this API.

Submit `start_breeding` with `animalId` and `partnerId`. The pilot requires
two adult, opposite-sex animals of the same species with no shared ancestry.
One pending pair per account reserves one livestock slot. After the
server's three-minute timer, `collect_offspring` adds the child with its
parent IDs. Children can join breeding after a two-minute maturation
period. The farm snapshot includes the pending timer and all owned animals'
parent IDs.

After a lost response, retry the same command unchanged. The API returns the
original committed snapshot, which may be older than the latest farm state.
Refresh via GET before presenting the state after a retry. Conflicts return
HTTP 409 with `{ code, state }`, including the latest state as of the check.
Rejected actions leave progress unchanged.

The grain mill supports `buy_mill`, `start_milling`, `collect_flour`, and
`sell_flour`. It processes two wheat per 60-second batch. The `mill` snapshot
supplies prices and the batch timer.

Run `TEST_DATABASE_URL=postgresql://… npm run test:integration` against a test
database with migrations 000002 and 000005–000011 applied. The test runs actual PostgreSQL
transactions and substitutes an in-process token verifier.


### Farm kitchen and order board

`buy_kitchen` builds the farm kitchen (30 coins, level 2 when progression gates
are on). `cook` with `kitchenRecipe` queues a dish, up to three at a time, made
one after another: `cake` (1 wheat, 1 milk, 1 egg), `thread` (1 wool), `cheese`
(2 milk), `butter` (2 milk) and `yogurt` (1 milk). `collect_kitchen` moves every
finished dish into `kitchen.stock`.

`orders` is a rolling order board: 3 orders at level 1, one more every two
levels, up to 6. Orders ask for crops, animal products and kitchen products the
farm can make with its animals. `deliver_order` with `orderId` takes the goods
and pays the order's coins (wallet reason `farm_order`); `discard_order` drops
it. Either way a new order arrives in the slot after 15 or 60 seconds
(`arrivesAt`). Collecting from the kitchen earns industry XP and delivering an
order earns trade XP. Import `kitchen-orders.sql` from farmland-db first.
### Phase 1 service acceptance

Run Firebase Authentication Emulator for a `demo-*` project and start this API
with the matching `FIREBASE_PROJECT_ID`, `FIREBASE_AUTH_EMULATOR_HOST`
(for example, `127.0.0.1:9099`), and a disposable PostgreSQL database with the
farm migrations applied. The Admin SDK uses emulator mode when this variable
is set. Keep it out of deployments.

In a second terminal, use the same Firebase values and set
`FARM_API_ORIGIN=http://127.0.0.1:8080`. Optionally set the same `WEB_ORIGIN`
as the API to assert its browser response header. Run:

```sh
node test/phase-one-acceptance.mjs
```

The script creates a unique emulator user, signs in three times, refreshes an
ID token, and waits for the actual crop timer. It verifies that observers see
the same plot and a replayed harvest awards wheat once. Run against disposable
services because the test leaves its account and farm in the test databases.
The Unity Play Mode and device handoff checks are separate.

## Harvest leaderboard

Apply migration 000012 to enable the first global leaderboard category.
`GET /v1/leaderboard/harvests` returns the top 20 opted-in farms and the
caller's own rank when ranked. Each score counts successful harvest command
receipts. Equal scores share a rank. Names are generated aliases and the API
does not return Firebase IDs or email addresses.

Players are hidden by default. Send `PUT /v1/leaderboard/preferences` with
`{ "enabled": true }` to join or `false` to hide the entry. This pilot ranks
lifetime harvests. Seasonal snapshots and the other categories will need
their own scoring rules and reporting.
## World selection

Apply world migrations `000003` and `000004` from `farmland-db`. Authenticate
with the same Firebase account as the farm endpoints.

- `POST /v1/world` accepts `{ requestId, latitude, longitude, areaKm2 }`.
  Provide a UUID, center coordinates in WGS 84, and an area preset of 1, 4,
  or 9 square kilometers. The initial supported center range is ±80° latitude
  and longitude from −180° inclusive to 180° exclusive.
- The first request returns HTTP 201 with the world ID and queued status.
  Repeating the same request returns the saved world. Reusing an ID with
  different inputs or submitting another world for the account returns HTTP 409.
- `GET /v1/world` returns the caller's world or HTTP 404 if they have no world.

### Built-in terrain (no elevation data)

When neither `TERRAIN_REGION_CATALOG` nor `TERRAIN_SOURCE` is set, the API
generates terrain itself, so previews and new worlds work on hosts such as
cPanel that cannot run Python, GDAL or the terrain worker. Each place gets
gentle hills, a river and lakes generated from its coordinates: the same place
always gives the same land, and every world has a flat, dry starter site in the
middle. The API builds queued worlds itself every few seconds and writes them to
`TERRAIN_ROOT`, or to `terrain-data` in the API's folder when that is unset; the
folder must be writable and kept between deploys. Previews report `sourceId`
`farmland-generated-v1`. Set `TERRAIN_BUILTIN=off` to turn this off. Once an
elevation dataset is configured, the Python worker below is used instead.

### Elevation datasets

One selection per account is supported in the pilot. Run one terrain job with `npm run terrain:once` after `npm run build`.
Set `DATABASE_URL`, `TERRAIN_ROOT`, `TERRAIN_SOURCE` (the raster file path),
and `TERRAIN_SOURCE_ID` (a versioned dataset reference). Set `TERRAIN_PYTHON`
if the GDAL bindings are installed in a different Python interpreter.
A worker can reclaim an interrupted job after its five-minute lease.

Set the same `TERRAIN_ROOT` on the API with read access to the worker's output.
For a ready world, the authenticated owner can GET
`/v1/world/terrain/manifest.json` and the named chunks under
`/v1/world/terrain/`. This pilot uses shared local storage and one operator-
selected source raster.

## Starter settlement

Apply migration 000013 and purchase the farm expansion before construction.
Send `action: "build_town"` with `building: "road"` or `"cottage"`. The town
catalog in `GET /v1/farm` supplies prices and limits. A road costs 6 coins
and unlocks cottages, which cost 12 coins. The pilot supports one road and
up to four cottages.

Each cottage has space for three residents. One arrives per minute based on
the server's construction timestamp, including while the player is away.
The snapshot reports building IDs, housing capacity, and current population.
Construction uses the same farm revision, wallet ledger, and retry receipt
as other purchases.


Migration 000014 adds a water tower, workshops, schools, and clinics.
Construction uses the same `build_town` command and the catalog's
prerequisites, limits, and prices. The town snapshot shows service capacity,
residents served, and a 0–100 wellbeing score. The score is zero until
residents arrive, then starts at 40 and adds up to 15 points each for water,
employment, school, and clinic coverage. Existing cottage arrival rules
still apply.


Migration 000015 adds daily settlement supply orders. `townOrders` reports
the UTC date, offers, prerequisites, and which offers have been filled. Send
`fulfil_town_order` with the offer's `orderKey` and displayed `orderDate`.
Wheat, flour, and milk offers unlock at two, three, and four residents.
Each offer can be fulfilled once per UTC day. Changes to inventory, coins,
and the receipt commit together.

### Crop care

Apply database migration 000023 before deploying this API. Use the
existing authenticated farm command endpoint with `action: "water"` or
`action: "fertilize"`. Both accept an optional `plotId` and use the
normal command ID and revision rules. Each treatment can be applied once
while a crop is growing. Applying both increases the harvest from one
unit to two. Treatments are free in the MVP and preserve the original
maturity time. The snapshot includes treatment flags when applied and
includes `expectedYield` when the crop earns the bonus.

### Phase 3 farming acceptance

With the gameplay migrations applied to a disposable database, run
`TEST_REAL_CROP_TIMERS=1 npm run test:integration` using the usual
`TEST_DATABASE_URL`. The Phase 3 check takes about four minutes. It
lets the three crops mature on their real server timers, resumes from
a second session, sells rice, buys the expansion, and harvests the two
plots independently. The check uses separate API sessions for one
test account. Verify the same flow in the platform builds for release.

### Phase 4 livestock and grain processing

Apply migration 000016 before deploying the livestock market API.
The farm snapshot advertises milk and egg prices in
`livestock.productPrices`. Use `sell_milk` or `sell_eggs` with the normal
revision and command ID to sell one unit. Sale proceeds and stock changes
commit together, with a `livestock_sale` wallet entry. Offspring must
mature before starting a new production timer. Existing active production
timers can still be collected.

The farm integration suite covers purchasing goats and chickens, feed
and collection, breeding and saved lineage, both livestock product sales,
and processing wheat into flour. It uses shortened database timers to
verify the transitions and retries without waiting for production.

### Phase 5 industry and market

Apply migration 000025 before deploying the API. A player who owns a grain
mill can buy a bakery for 24 coins. Each batch takes 90 seconds and uses
one flour, one milk, and one egg. A collected loaf can be sold for 22 coins
or used to fill a 30-coin daily bread contract once the town reaches five
residents. The starter warehouse holds three loaves. For 18 coins, players
with a bakery can upgrade it to twelve. A finished batch stays ready until
storage is available. The farm snapshot exposes the recipe, prices, stock, and batch
deadline. All commands use the existing revision and replay protection.


Use `queue_baking` to reserve ingredients for a second loaf while a batch
exists. The queued loaf starts when the first finishes, or immediately
if the first is already ready. Both timers continue offline. Collect in
order, subject to warehouse capacity. Daily supply rewards include a
bounded weekend demand premium of up to 20% in UTC. The same quote is
used for display and payment, and the previous day's offers expire.

### Phase 6 town infrastructure

Apply migration 000018 before deploying the API. A road extension opens
rowhouse construction. Rowhouses add six residents of housing capacity.
Each water tower, power station, and wastewater plant serves up to twelve
residents, with two of each available. Rowhouses and subsequent housing
require enough of all three utilities for the resulting housing capacity.
Existing cottages keep their saved occupancy schedule. The town snapshot
reports service coverage, wellbeing across six services, and the next
scheduled arrival. Resident growth and daily contract eligibility use
server time.

Migration 000019 adds parks and hospitals. Parks require the road extension
and add recreation coverage for six residents each. The hospital requires a
clinic and adds healthcare coverage for twelve residents. Recreation can
raise wellbeing, which remains capped at 100%.

Apply migration 000026 before deploying the Phase 6 API. New rowhouses
require spare utility capacity to build and wait for workshop jobs,
education, and healthcare before residents begin arriving. The last
required service starts their first 60-second arrival cycle. Existing
cottages and rowhouses keep their move-in schedules. The town snapshot
exposes resident counts by housing type and identifies waiting housing
and missing services.

### Phase 0 discovery baseline

See the [discovery baseline](docs/phase-zero.md) for the pilot datasets,
first release boundary, economy, art direction, and acceptance matrix.

### Shared staging services

The [staging guide](deploy/README.md) runs the API and terrain worker
from one image against the same database and terrain directory.

### Starter parcel onboarding

Apply migration 000020 before enabling the starter parcel flow. New accounts
see a 5-credit starter voucher reserved for buying the first plot. The
`buy_starter_parcel` command consumes the voucher through the ownership
transition and leaves the coin wallet unchanged. The normal command receipt
makes retries safe. Existing farms and historical receipts retain ownership.
Release the updated client alongside the API so new accounts can use the
purchase control.

### Account profiles

Apply migration 000021 before deploying. Authenticated clients use
`GET /v1/profile` and `PUT /v1/profile`. Send `displayName`, `farmName`, and
the last read `expectedRevision` on edit. A missing profile returns empty
names at revision zero. A stale edit returns HTTP 409 and the latest profile.
The routes derive ownership from the Firebase UID and do not publish
profile names on the leaderboard.


### Phase 4 livestock care and incubation

Apply database migration 000024 before deploying the API. The authenticated
farm command endpoint accepts `water_animal` with an `animalId` during an
active production cycle. Watering uses the normal revision and command ID
rules, adds one milk or egg at collection, and clears when the cycle ends.
A chicken pair consumes one egg when starting incubation. Goats use the
same breeding flow without an egg cost. Incubations already in progress
retain their timer and collect without an additional charge.

Offspring inherit a production trait derived from both parents with a
server-generated variation of one point. Each point reduces the production
duration by 2.5%, capped at 10%. Existing animals start with a neutral trait.


### Phase 7 operations

The API issues an `X-Request-Id` for each response and exposes it to the
configured WebGL origin. Search structured logs by `reqId` when a player
supplies a support reference. The `api_request` event records method, route
template, status, and duration. The `farm_command_response` event records
the action and outcome. Counts include retries and are request counts.

The authenticated `POST /v1/analytics` accepts only the opt-in `farm_opened`
event and a platform label. The client sends no additional event fields.
Group `opt_in_client_event` log entries by platform to view opt-in opens.
The event counts represent opens, including repeat visits.

### Phase 10 crop queue

Apply database migration 000028 before deploying. On an occupied starter
or expansion plot, send `queue_crop` with the crop code to set or replace
its next crop. Send `clear_crop_queue` to clear it. Both use the regular
command ID, revision, and optional plot ID. The queued crop starts from
server time when the current crop is harvested. A retry returns the
original harvest receipt and cannot award another unit or restart the timer.

The authenticated farm read includes a `returnSummary` computed from the
same server timestamp as its state. It lists crops, livestock products,
offspring, flour, and bread batches currently ready to collect. It also
reports when bread storage is full. This is a read-only readiness summary.

After applying migration 000029, `plant_both` plants the named crop on
both owned plots when both are empty. `harvest_both` requires both crops
to be mature. Each bulk action uses one command ID and one revision.
Bulk harvest applies each field's yield and queue in the same transaction,
and counts as two field harvests for leaderboard scoring.

The catalogue adds vegetables, potatoes, barley, soybean, cotton,
sugarcane, and orchard fruit after migration 000030. Fruit regrows after
harvest unless a different crop is queued. Migration 000031 adds
`install_irrigation`, a one-time purchase for the selected owned plot.
Irrigation waters new plantings automatically. When a new planting
differs from the last crop harvested on that field, watering and
fertilizing it increases the harvest to three units. Both settings
use the normal command and revision protections.

Apply migrations through 000051 before using the current farming API.
`cropSeedPrices` contains coin costs per plot. Planting both plots charges for
two seeds in one transaction. Queueing prepays the next seed, replacing it
settles the price difference, and clearing it refunds the reservation.
Harvesting a prepaid crop never requires additional coins. Orchard regrowth
retains the seed batch. Once the expansion is owned, `hire_farmhand` spends
three coins to shorten the selected crop's remaining timer by up to 30 seconds,
at most once per growth cycle.

Field condition is derived from server timestamps, soil nutrients, crop care
and the UTC season at planting. Summer pests can be treated before maturity.
Winter lengthens cotton and sugarcane growth. Soil quality and pest damage
affect eligible harvest yields. The tractor unlocks with a farm expansion,
costs 18 coins, and cuts future growth durations by 20%.

Offline progression uses the active crop, animal and production timers plus
explicitly queued batches as the limit. Reading return status does not mint
inventory, charge money or start additional cycles. Orchard regrowth and field
queues start their next cycle when the player harvests the completed crop.

The market's `nextSalePrices` quotes the oldest unit of each in-stock crop.
High grade adds one coin, low grade subtracts one coin, and standard grade
uses the base `sellPrices`. The sale validates the farm revision and computes
the price inside the same transaction that consumes the unit.

The background simulation checks due work every five seconds, completes up
to 100 active timers per pass and coordinates concurrent instances with row
locks. Starting, changing or collecting work updates the indexed timer
queue transactionally. One timer is retained per active slot. Readiness and
claim validation use the database clock even while the backlog is draining.
Completing a timer does not grant stock, start another cycle or charge coins.

### Phase 11 livestock and poultry

The farm expansion provides species-specific facilities for cows, sheep,
ducks and buffalo. Each species has its own shelter capacity and the overall
herd limit still applies. Breeding reserves a shelter space. The hatchery
enables duck incubation and shortens chicken and duck incubation. Breeding
still requires an eligible pair and consumes one stored egg for poultry.

Mixing one corn, one barley and one soybean prepares two poultry rations,
up to six stored rations. The background worker uses one prefunded ration
per automatic cycle and collects that cycle's eggs. It processes at most
one poultry transition per farm in a batch, using the same farm-row lock
as manual commands. Manual cycles remain available.

The meat processor unlocks after expansion. Converting a mature animal
requires an idle production timer and no active breeding participation.
The conversion frees housing, adds species-specific meat stock and retains
the animal's permanent pedigree record. The farm snapshot includes the
16 most recently processed records. Relatedness checks use the full
indexed ancestry records.

Offspring inherit yield, growth, resistance and temperament scores in
the range 0–4 with bounded server-side variation. Yield affects manual
and automatic collection. Growth affects maturity duration, resistance
reduces health loss and temperament improves breeding condition.

### Phase 12 factory production

Apply migrations 000042 and 000043 to enable factory production. The
expansion unlocks industrial facilities, with cold storage, water and
power, or packaging prerequisites where applicable. The meat packing plant
also requires the livestock processor. Factory inputs can come from farm
inventory or earlier production batches. Feed mill output can supply the
existing hatchery automation.

Queues run sequentially using server time. Tier two raises the queue
limit from two to three and reduces new batch duration by 20%. While
wear is below three, tier-two batches yield one additional primary
output unit. At six wear, service is required before queuing more work.
Existing batch deadlines and outputs survive upgrades and maintenance.
An optional warehouse expansion increases storage from 40 to 80 units.

### Phase 13 economy

Farm snapshots report seven UTC days of revenue, gross expenses, refunds,
net cash flow and estimated sellable inventory value. The crop quote uses
the next inventory grade, the town's residents and jobs, season, stock
and completed local sales. Saturated demand reduces the quote within the
crop's price band. Sale receipts replay the original ledger-backed result.

### Trade contracts and freshness

Town retail, wholesale and export contracts reset at midnight UTC and
can be fulfilled once per account per day. Unlocks use town population,
staffed jobs and road access. Retail yogurt reward also responds to
wellbeing. The finance panel shows all available contracts and their
potential value.

New yogurt, packaged meat, cheese and butter batches expire after 24,
48, 72 and 72 hours respectively, measured from their ready timestamp.
Expired units are excluded from stock, sales and contracts. Factory
sales and contracts consume the earliest-expiring lots first. A batch
collected after its shelf life clears its queue slot without adding
expired goods. Existing stock retains its previous shelf behavior.

### Phase 14 city growth

Migration 000046 adds apartments, grocery stores, restaurants,
pharmacies, colleges, logistics yards, fire stations and community
centers. Apartments require enough water, power and wastewater capacity
to build, then wait for jobs, education, healthcare and safety capacity
before starting one arrival per minute. Grocery stores and restaurants
expand the retail coverage used by local market demand.

Migration 000047 adds zoned construction sites and an east district
openable by bridge. New city buildings require a matching vacant site.
Starter construction still accepts an omitted site. Utility hubs add
water and power capacity and waste centers expand wastewater service.

City operating costs are computed from buildings placed on assigned sites.
The player funds each UTC week once through the wallet ledger. A zoned
apartment needs that funding, adequate infrastructure and essential
services before move-in begins. Ongoing occupancy uses server timestamps.

### Phase 15 progression

Migration 000048 enables progress across farming, livestock, industry,
settlement, trade, exploration and sustainability. For each track,
the first five events in a UTC day give four XP each, the next five
give one each, and later events still count toward achievements.
The farm snapshot includes the current rank, next threshold and achievements.

Migration 000049 enables level-gated acquisitions on new farms and keeps
preexisting farms' access. Quarterly goals use UTC calendar quarters. Each
completed season earns one 24-coin reward. Prestige is cosmetic and can be
claimed once per 100 XP beyond the level-ten threshold without resetting XP,
inventory or unlocks. Claims use the farm command receipt and revision.

### Phase 16 leaderboards

Migration 000050 adds live empire ranks for overall score, wealth, farming,
livestock, industry, city and sustainability. Scores use committed server
state, and the existing leaderboard visibility applies to every category.
The harvest-count route remains available.

Migration 000051 adds daily publications. The weekly, monthly and quarterly
season views select the latest published standings within the chosen UTC
period. The archive starts on deployment. An opt-out or review hold hides
the farm from historical views as well as live rankings. Screening also
excludes farms with harvesting activity above the modeled maximum.


## MariaDB on cPanel

Apply the schema and routines from farmland-db PR #40 before starting the API. The API supports MariaDB through the cPanel application environment:

| Variable | Value |
| --- | --- |
| `DB_NAME` | Full database name from cPanel |
| `DB_USER` | Full database user name from cPanel |
| `DB_PASSWORD` | Database user's password |
| `DB_HOST` | Optional database host, defaults to `localhost` |
| `DB_PORT` | Optional TCP port, defaults to `3306` |
| `DB_SOCKET` | Optional Unix socket path supplied by the host |
| `FIREBASE_PROJECT_ID` | Firebase project used to verify player identities |

The application database user needs read and write permissions and `EXECUTE` on the imported routines. Remove the previous `DATABASE_URL` entry when configuring MariaDB. Firebase Admin credentials must be available to the running application.

Use Node.js 24 and the startup file `app.cjs`. From an environment with the same database settings, `npm run check:mysql` verifies basic access after the build. The running API exposes `/healthz` and `/readyz`. Run `npm run test:mysql` with a disposable database containing the full schema and routines.

### FTPS upload

The separate upload workflow runs from `main` when the `hosting` environment sets `CPANEL_DEPLOY_ENABLED` to `true`. Add repository secrets `CPANEL_FTP_HOST`, `CPANEL_FTP_USER`, and `CPANEL_FTP_PASSWORD`. Use the certificate-valid FTPS hostname and a dedicated cPanel FTP account rooted at the Node.js application directory (`/home/gameozbh/farmland/api` for this deployment). The workflow uses explicit FTPS on port 21 and uploads into that account’s login directory.

After the first upload or a dependency change, run **Run NPM Install** in cPanel and restart the application. FTPS transfers the built files. For terrain generation, run the existing `terrain:once` or `terrain:watch` command in a separate process with the same database settings and the terrain configuration.
