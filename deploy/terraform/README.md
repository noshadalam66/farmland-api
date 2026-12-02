# FarmLand Empire cloud foundation

Use a separate billed Google Cloud project and Terraform state per environment.
The configuration supports staging, load-test, and production. Production
PostgreSQL uses regional availability. Scheduled backups and point-in-time
recovery are enabled in all environments. This directory contains Terraform
source and tests. No cloud resources have been installed by the tests.

## Validate locally

Use Terraform 1.11. Run:

```sh
terraform init -backend=false
terraform fmt -check -recursive
terraform validate
terraform test
```

The tests use a mocked Google provider and do not need cloud credentials.

## Deploy

1. Select the environment project, region, and an existing private state bucket.
   Initialize Terraform with `-backend-config=bucket=BUCKET` and an environment-specific `prefix`. Authenticate
   using Application Default Credentials or a short-lived deployment identity.
2. Set `project_id` and `environment` and review the foundation plan with
   `workload` unset. Allow the deployer to enable the services named in
   `main.tf`. Apply to the chosen project.
3. From a host that can reach the private database, create the migration and
   application roles, install the database migrations in numeric order, and
   create the database URL secret version outside Terraform. Use an encrypted
   PostgreSQL connection. Build the API image from a reviewed commit and push
   it into Artifact Registry. Use the image digest in the workload inputs.
4. Prepare a reachable NFS share on the workload VPC. Its `artifacts` directory
   must be writable by UID 1000 and its `datasets/terrain-regions.json` and
   source files readable by UID 1000. The worker publishes packages via
   filesystem rename. The API mounts the same export read-only. Use a regional
   share with an appropriate backup policy for production.
5. Set the workload inputs and review the plan again. Set the DNS A record for
   `api_domain` to the `api_ip` output. Wait for the certificate to become
   active. Check `/readyz`. Manually run the terrain job once with a staged
   world request, then set `enable_terrain_schedule = true` in Terraform.
   The scheduler starts one worker per minute. Revisit throughput after
   measuring the staging queue.
6. Run the Phase 8 API and installed-client checks from the application
   repositories. Run the offline backup and recovery drill with a staging
   copy and verify the restored world, terrain, farm state, and timers.

The runtime identity reads only its environment's database URL secret.
The scheduler identity can invoke the terrain job. The load balancer is the
public API entry point, and the game API validates Firebase sessions. Tune
the edge rate limit using the staging load profile before production.

The POSIX share, Terraform state bucket, Firebase project, and DNS record
are deployment inputs. For public WebGL hosting, set `enable_web_cdn = true`,
point the hostname in `web_origin` to `api_ip`, and publish the build to
`web_build_bucket`. Supply an HTTPS origin with a bare hostname and no port.
Upload only public build files to this bucket and set the correct content
types and encoding metadata for compressed Unity artifacts. The project
must permit public object reads for this bucket. Live CDN behavior still needs verification in the target environment.
Supply existing Cloud Monitoring notification channel names to enable the
HTTPS readiness alert.


## Scheduled terrain recovery copies

Create a PostgreSQL login with SELECT access to the `world_id`, `artifact_id`,
and `status` columns of `world_requests`. Grant schema usage and connect
permissions as required. Add its encrypted connection URL to the
`farmland-<environment>-terrain-backup-database-url` secret, then set
`terrain_backup_database_version` to that version. The scheduled Cloud Run
job reads ready artifacts and creates one private archive per artifact in
`terrain/<world UUID>/<artifact UUID>.tar.gz`. It cannot delete objects.
An already present object is treated as a successful prior backup.

Cloud SQL backups and these copies run independently. For recovery, restore
PostgreSQL to the selected point first. Download the archive for each ready
world using the artifact ID in the restored database. Extract trusted
archives into an empty terrain root and confirm the restored world loads
before enabling writes. Keep the offline database-plus-terrain drill for
an exact, coordinated snapshot. Verify the daily job once and check its
`terrain_backup` log and execution status after deployment.

### Private terrain delivery

Set `enable_terrain_storage = true` with workload configuration to publish
new terrain packages to a private bucket and issue short-lived Cloud
Storage URLs. Jobs retain the local copy for compatibility and fallback.
Older packages can continue using their local copy. Prepare the bucket and
runtime IAM before enabling scheduled generation.

To add Cloud CDN, install a 128-bit URL signing key on the backend bucket
named by `terrain_cdn_backend`. Authorize the Cloud CDN cache-fill service
account to read objects from the private terrain bucket. Put the same
base64url key in the Secret Manager secret printed as `terrain_cdn_secret`.
Set `terrain_cdn.key_name` and `terrain_cdn.key_version` and apply. Keep the
key value out of Terraform state. The HTTPS API hostname then routes
`/terrain/*` to Cloud CDN while the existing API paths remain on Cloud Run.

Verify unsigned reads fail, valid links load terrain from WebGL and native
builds, and expired links fall back to signed-in API requests. Use a
disposable staging world to verify the worker publishes the manifest last.
