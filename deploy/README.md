# Shared staging environment

Use a staging PostgreSQL instance reachable from the Docker host and a
matching Firebase project with Email/Password authentication enabled.
Apply the database repository's migrations through 000026 before starting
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
