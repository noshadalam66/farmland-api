locals {
  name       = "farmland-${var.environment}"
  production = var.environment == "production"
  apis = toset([
    "artifactregistry.googleapis.com", "cloudscheduler.googleapis.com", "compute.googleapis.com", "iam.googleapis.com", "iamcredentials.googleapis.com",
    "logging.googleapis.com", "monitoring.googleapis.com", "run.googleapis.com", "secretmanager.googleapis.com", "servicenetworking.googleapis.com",
    "sqladmin.googleapis.com", "storage.googleapis.com",
  ])
}

resource "google_project_service" "enabled" {
  for_each           = local.apis
  service            = each.value
  disable_on_destroy = false
}

resource "google_compute_network" "private" {
  name                    = local.name
  auto_create_subnetworks = false
  depends_on              = [google_project_service.enabled]
}

resource "google_compute_subnetwork" "workloads" {
  name                     = "${local.name}-workloads"
  ip_cidr_range            = "10.80.0.0/24"
  network                  = google_compute_network.private.id
  private_ip_google_access = true
}

resource "google_compute_global_address" "sql" {
  name          = "${local.name}-sql"
  purpose       = "VPC_PEERING"
  address_type  = "INTERNAL"
  prefix_length = 16
  network       = google_compute_network.private.id
}

resource "google_service_networking_connection" "sql" {
  network                 = google_compute_network.private.id
  service                 = "servicenetworking.googleapis.com"
  reserved_peering_ranges = [google_compute_global_address.sql.name]
}

resource "google_sql_database_instance" "postgres" {
  name                = local.name
  database_version    = "POSTGRES_17"
  deletion_protection = true

  settings {
    tier                        = var.database_tier
    availability_type           = local.production ? "REGIONAL" : "ZONAL"
    deletion_protection_enabled = true

    ip_configuration {
      ipv4_enabled    = false
      private_network = google_compute_network.private.id
      ssl_mode        = "ENCRYPTED_ONLY"
    }

    backup_configuration {
      enabled                        = true
      point_in_time_recovery_enabled = true
      start_time                     = "01:00"
    }
  }

  depends_on = [google_service_networking_connection.sql]
}

resource "google_sql_database" "farm" {
  name     = "farmland"
  instance = google_sql_database_instance.postgres.name
}

resource "google_artifact_registry_repository" "images" {
  repository_id = local.name
  location      = var.region
  format        = "DOCKER"
  depends_on    = [google_project_service.enabled]
}

resource "google_storage_bucket" "private_backups" {
  name                        = "${var.project_id}-farmland-backups"
  location                    = var.region
  uniform_bucket_level_access = true
  public_access_prevention    = "enforced"
  force_destroy               = false

  versioning { enabled = true }

  depends_on = [google_project_service.enabled]
}

resource "google_secret_manager_secret" "database_url" {
  secret_id = "${local.name}-database-url"
  replication {
    auto {}
  }
  depends_on = [google_project_service.enabled]
}

resource "google_service_account" "runtime" {
  account_id   = "${local.name}-runtime"
  display_name = "FarmLand application runtime"
  depends_on   = [google_project_service.enabled]
}

resource "google_secret_manager_secret_iam_member" "database_url" {
  secret_id = google_secret_manager_secret.database_url.id
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${google_service_account.runtime.email}"
}

output "database_private_ip" { value = google_sql_database_instance.postgres.private_ip_address }
output "database_url_secret" { value = google_secret_manager_secret.database_url.id }
output "artifact_registry" { value = google_artifact_registry_repository.images.id }
output "backup_bucket" { value = google_storage_bucket.private_backups.name }
output "network" { value = google_compute_network.private.id }


resource "google_project_iam_custom_role" "account_erasure" {
  project     = var.project_id
  role_id     = "farmlandAccountErasure"
  title       = "FarmLand account erasure"
  permissions = ["firebaseauth.users.delete", "firebaseauth.users.get"]
}

resource "google_project_iam_member" "account_erasure" {
  project = var.project_id
  role    = google_project_iam_custom_role.account_erasure.name
  member  = "serviceAccount:${google_service_account.runtime.email}"
}
