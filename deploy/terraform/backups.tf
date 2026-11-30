variable "terrain_backup_database_version" {
  description = "Version of the dedicated read-only database URL secret. Null disables scheduled terrain export."
  type        = string
  default     = null
}

locals {
  terrain_backup = var.terrain_backup_database_version == null ? {} : local.workloads
}

resource "google_secret_manager_secret" "terrain_backup_database" {
  secret_id = "${local.name}-terrain-backup-database-url"
  replication {
    auto {}
  }
  depends_on = [google_project_service.enabled]
}

resource "google_service_account" "terrain_backup" {
  for_each   = local.terrain_backup
  account_id = "${local.name}-backup"
  depends_on = [google_project_service.enabled]
}

resource "google_secret_manager_secret_iam_member" "terrain_backup_database" {
  for_each  = local.terrain_backup
  secret_id = google_secret_manager_secret.terrain_backup_database.id
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${google_service_account.terrain_backup[each.key].email}"
}

resource "google_storage_bucket_iam_member" "terrain_backup" {
  for_each = local.terrain_backup
  bucket   = google_storage_bucket.private_backups.name
  role     = "roles/storage.objectCreator"
  member   = "serviceAccount:${google_service_account.terrain_backup[each.key].email}"
}

resource "google_cloud_run_v2_job" "terrain_backup" {
  for_each            = local.terrain_backup
  name                = "${local.name}-terrain-backup"
  location            = var.region
  deletion_protection = true

  template {
    template {
      service_account = google_service_account.terrain_backup[each.key].email
      timeout         = "1800s"
      max_retries     = 0
      vpc_access {
        network_interfaces {
          network    = google_compute_network.private.name
          subnetwork = google_compute_subnetwork.workloads.name
        }
        egress = "PRIVATE_RANGES_ONLY"
      }
      volumes {
        name = "terrain"
        nfs {
          server    = each.value.terrain_nfs_ip
          path      = each.value.terrain_nfs_path
          read_only = true
        }
      }
      containers {
        image   = each.value.image
        command = ["node", "dist/backup-terrain.js"]
        volume_mounts {
          name       = "terrain"
          mount_path = "/terrain"
        }
        env {
          name  = "TERRAIN_ROOT"
          value = "/terrain/artifacts"
        }
        env {
          name  = "TERRAIN_BACKUP_BUCKET"
          value = google_storage_bucket.private_backups.name
        }
        env {
          name = "DATABASE_URL"
          value_source {
            secret_key_ref {
              secret  = google_secret_manager_secret.terrain_backup_database.secret_id
              version = var.terrain_backup_database_version
            }
          }
        }
      }
    }
  }

  depends_on = [google_secret_manager_secret_iam_member.terrain_backup_database, google_storage_bucket_iam_member.terrain_backup]
}

resource "google_cloud_run_v2_job_iam_member" "terrain_backup_scheduler" {
  for_each = local.terrain_backup
  name     = google_cloud_run_v2_job.terrain_backup[each.key].name
  location = var.region
  role     = "roles/run.invoker"
  member   = "serviceAccount:${google_service_account.terrain_scheduler[each.key].email}"
}

resource "google_cloud_scheduler_job" "terrain_backup" {
  for_each  = local.terrain_backup
  name      = "${local.name}-terrain-backup"
  region    = var.scheduler_region
  schedule  = "30 1 * * *"
  time_zone = "Etc/UTC"

  http_target {
    http_method = "POST"
    uri         = "https://run.googleapis.com/v2/projects/${var.project_id}/locations/${var.region}/jobs/${google_cloud_run_v2_job.terrain_backup[each.key].name}:run"
    oauth_token {
      service_account_email = google_service_account.terrain_scheduler[each.key].email
    }
  }
  depends_on = [google_cloud_run_v2_job_iam_member.terrain_backup_scheduler]
}
