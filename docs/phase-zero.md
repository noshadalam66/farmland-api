# Phase 0 discovery and validation

This is the engineering baseline for the FarmLand Empire GDD. It covers the
first release boundary, pilot geography, balance, art direction, device targets,
and acceptance evidence. Use the six merged gameplay phases as the starting
point for the next development milestone.

## First release boundary

The first commercial release targets native Android and iOS plus desktop web.
The same account sees the same saved world and farm on all three. The pilot
covers western San Francisco with 1, 4, and 9 km² presets. The player's goal is
to obtain a starter parcel, grow and sell crops, expand, raise animals, use a
factory, and return to saved progress.

The required content is wheat, corn, and rice, goats and chickens, visible
lineage, one working industrial chain, and a server-calculated leaderboard.
Keep the bakery, daily contracts, and basic town already implemented in the
same playthrough for regression testing. The broader GDD remains the backlog
for later milestones, including additional regions, advanced production and
town systems, seasonal competition, and live operations. Guest mode and
premium Gems are optional product decisions. Initial competition uses
asynchronous leaderboards. The selected geography represents a fictional
world and conveys no property rights.

## Geographic data register

| Layer | Pilot source and version | Resolution and limits | Release review |
| --- | --- | --- | --- |
| Elevation | USGS 3DEP, `USGS_13_n38w123_20220810` | Source is 1/3 arc second. The game samples at 31.25 m. Source vertical datum is retained. | USGS catalog identifies the product as public domain. Retain provider, release ID, source link, and processing record. |
| Water | U.S. Census Bureau TIGER/Line 2024 Area Water, San Francisco County FIPS 06075 | County polygon coverage. Rasterized to the game sample grid. The 9 km² pilot spans both land and water. | Retain Census Bureau attribution, release year, county ID, and official archive URL. Confirm redistribution terms before public distribution. |
| Road and path reference | No pilot source selected | Starter roads are game objects. | Review official open data or OSM coverage and applicable attribution and share-alike terms before import. |
| Land cover, climate, and soil | No pilot sources selected | Regional gameplay estimates can be added with documented confidence and fallbacks. | Record licenses, versions, sampling resolution, and coverage before enabling each layer. |
| Location selection | Google Maps web picker, numeric coordinate entry elsewhere | Used for choosing a location. | Review current platform terms before release. Terrain generation uses the independent elevation and water inputs above. |

The test center is `37.7598, -122.499`. Source acquisition and reproduction
commands are in the [terrain worker guide](../workers/terrain/README.md).
The following SHA-256 values identify the local discovery inputs used in
this review. Record acquisition date when reacquiring files. These hashes
document the tested copies and are not a contract for future upstream builds.

| Local input | SHA-256 |
| --- | --- |
| Cropped USGS pilot raster | `04f9dc6c3446fdb7d126eab7668dbea8de86b1764b7d7c95818e377ae0c9a731` |
| TIGER/Line 2024 water archive | `794b8c23203671724ed227edf568c262a0b716502f43a0a507a10169666bf401` |

Sources: [USGS 3DEP catalog](https://data.usgs.gov/datacatalog/data/USGS%3A3a81321b-c153-416f-98b7-cc8e5f0e17c3) · [Census Area Water archive](https://www2.census.gov/geo/tiger/TIGER2024/AREAWATER/)

## Initial balance and art direction

| Player decision | Current baseline |
| --- | --- |
| First crop | Wheat takes 60 seconds and sells for 3 coins. Corn takes 90 seconds and sells for 5. Rice takes 120 seconds and sells for 7. |
| First expansion | The second plot costs 7 coins. One rice sale covers it. The starter plot is currently pre-owned, so the purchase step in the GDD is still pending. |
| Livestock | A chicken costs 6 coins and a goat costs 12. Each production cycle uses one wheat. Eggs sell for 3 coins and milk for 5. |
| Processing | A mill costs 15 coins and uses two wheat per flour. Flour sells for 9 coins. The bakery costs 24 coins and converts one flour, milk, and egg into one loaf in 90 seconds. |

Use these values for onboarding and regression runs. The fresh-account test
should record time to first harvest, first sale, expansion, and first
processing output. The GDD proposes 3–10 minute check-ins and longer
planning sessions. Current timers are starting values for balance review.

Use a fixed isometric view, stylized low-poly buildings and animals, and
recognizable broad terrain features. Crop models and growth stages should
read by shape as well as color. Use distinct silhouettes for cottages,
utilities, factories, and services. Touch actions belong within thumb reach
and must remain usable with larger text. Reuse materials and atlases, pool
ambient objects, and budget assets and effects against the weakest supported
device before scaling content production.

## Acceptance and device coverage

| Gate | Evidence at discovery close | What closes release acceptance |
| --- | --- | --- |
| Registration, location, and generation | Email auth passed in the emulator. Pilot data exported and served locally. | Create an account, choose an area, generate terrain and recover from an uncovered request in a release build. |
| Terrain fidelity | Finite heights, matching tile edges, and coastal water classification verified with real datasets. | Compare known elevations and the coastline at source resolution. Verify client rendering and stable memory during navigation. |
| Starter parcel and three crops | Three-crop server playthrough passed with real timers and sale-funded expansion. | Implement starter purchase and prove ownership, offline growth, harvest, sale, and expansion in a fresh account. |
| Livestock and family tree | Server care, products, breeding, lineage and retry rules passed integration tests. | Verify buying and caring for goats and chickens, eligible breeding, and the visible family tree across clients. |
| Factory chain | Server tests covered mill and bakery, input consumption, output, storage, and sales. | Build and run one complete agricultural chain from the release client. |
| Save handoff | Three separate sessions shared progress at the API layer. | Plant on Android, see the crop on web, harvest on iOS, and confirm the same world, inventory, and wallet afterward. |
| Integrity and ranks | Server tests covered invalid actions, replay safety, and harvest scores derived from committed records. | Repeat under concurrent requests and verify the server score in the client leaderboard. |
| Performance | GDD targets recorded. Device measurements are pending. | Measure frame rate, peak memory, load time, and stability on each supported target. |

Start device coverage with one mid-range and one capable Android and iOS
device, plus desktop Chrome, Edge, Safari, and Firefox. Final device models,
OS/browser versions, memory budgets, and startup targets depend on staging
measurements. The GDD frame-rate gates are 30 FPS minimum on supported
mid-range phones and 60 FPS on capable devices. Mobile-browser support is
a separate compatibility tier.

## Next development milestone

Use the existing client, API, and database repositories. Phase 1 covers the
staging deployment and release builds. Close the starter parcel gap before
the fresh-account release playthrough. Budget later GDD work separately
for geography, game systems, 3D and audio production, QA, infrastructure,
and launch. The GDD schedule and costs are planning estimates. Reforecast
the remaining effort once the scope and first device measurements are
available.
