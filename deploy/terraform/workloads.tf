locals {
  workloads = var.workload == null ? {} : { active = var.workload }
}

locals {
  email_verification = try(var.workload.email_verification, null)
  email_verification_secrets = local.email_verification == null ? {} : {
    EMAIL_VERIFICATION_KEY = {
      id      = local.email_verification.challenge_secret_id
      version = local.email_verification.challenge_secret_version
    }
    EMAIL_VERIFICATION_RESEND_KEY = {
      id      = local.email_verification.resend_secret_id
      version = local.email_verification.resend_secret_version
    }
  }
}

resource "google_secret_manager_secret_iam_member" "email_verification" {
  for_each  = local.email_verification_secrets
  secret_id = each.value.id
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${google_service_account.runtime.email}"
}

resource "google_cloud_run_v2_service" "api" {
  for_each             = local.workloads
  name                 = "${local.name}-api"
  location             = var.region
  deletion_protection  = true
  ingress              = "INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCER"
  invoker_iam_disabled = true

  template {
    service_account       = google_service_account.runtime.email
    execution_environment = "EXECUTION_ENVIRONMENT_GEN2"
    scaling {
      min_instance_count = 1
      max_instance_count = 5
    }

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
        read_only = false
      }
    }

    containers {
      image = each.value.image
      resources {
        cpu_idle = false
      }
      volume_mounts {
        name       = "terrain"
        mount_path = "/terrain"
      }

      dynamic "env" {
        for_each = {
          FIREBASE_PROJECT_ID    = each.value.firebase_project_id
          LEADERBOARD_WEIGHTS    = each.value.leaderboard_weights
          WEB_ORIGIN             = each.value.web_origin
          TERRAIN_ROOT           = "/terrain/artifacts"
          TERRAIN_REGION_CATALOG = "/terrain/datasets/terrain-regions.json"
        }
        content {
          name  = env.key
          value = env.value
        }
      }
      dynamic "env" {
        for_each = each.value.rewarded_ads == null ? {} : {
          ADMOB_ANDROID_REWARDED_UNIT = each.value.rewarded_ads.android_unit
          ADMOB_IOS_REWARDED_UNIT     = each.value.rewarded_ads.ios_unit
        }
        content {
          name  = env.key
          value = env.value
        }
      }
      dynamic "env" {
        for_each = each.value.native_sign_in == null ? {} : {
          NATIVE_FIREBASE_API_KEY     = each.value.native_sign_in.api_key
          NATIVE_FIREBASE_AUTH_DOMAIN = each.value.native_sign_in.auth_domain
        }
        content {
          name  = env.key
          value = env.value
        }
      }
      dynamic "env" {
        for_each = contains(keys(local.terrain_delivery), each.key) ? {
          TERRAIN_STORAGE_BUCKET = google_storage_bucket.terrain[each.key].name
        } : {}
        content {
          name  = env.key
          value = env.value
        }
      }
      dynamic "env" {
        for_each = contains(keys(local.terrain_cdn), each.key) ? {
          TERRAIN_CDN_ORIGIN   = "https://${each.value.api_domain}"
          TERRAIN_CDN_KEY_NAME = var.terrain_cdn.key_name
        } : {}
        content {
          name  = env.key
          value = env.value
        }
      }
      dynamic "env" {
        for_each = contains(keys(local.terrain_cdn), each.key) ? [var.terrain_cdn.key_version] : []
        content {
          name = "TERRAIN_CDN_KEY"
          value_source {
            secret_key_ref {
              secret  = google_secret_manager_secret.terrain_cdn[each.key].secret_id
              version = env.value
            }
          }
        }
      }
      dynamic "env" {
        for_each = local.email_verification == null ? [] : [local.email_verification.from]
        content {
          name  = "EMAIL_VERIFICATION_FROM"
          value = env.value
        }
      }
      dynamic "env" {
        for_each = local.email_verification_secrets
        content {
          name = env.key
          value_source {
            secret_key_ref {
              secret  = env.value.id
              version = env.value.version
            }
          }
        }
      }
      env {
        name = "DATABASE_URL"
        value_source {
          secret_key_ref {
            secret  = google_secret_manager_secret.database_url.secret_id
            version = each.value.database_url_version
          }
        }
      }
      startup_probe {
        http_get { path = "/readyz" }
        period_seconds    = 5
        failure_threshold = 12
      }
    }
  }
  depends_on = [google_secret_manager_secret_iam_member.database_url, google_storage_bucket_iam_member.terrain_runtime, google_secret_manager_secret_iam_member.terrain_cdn, google_secret_manager_secret_iam_member.email_verification]
}

resource "google_cloud_run_v2_job" "terrain" {
  for_each            = local.workloads
  name                = "${local.name}-terrain"
  location            = var.region
  deletion_protection = true

  template {
    task_count  = 1
    parallelism = 1
    template {
      service_account = google_service_account.runtime.email
      timeout         = "300s"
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
          server = each.value.terrain_nfs_ip
          path   = each.value.terrain_nfs_path
        }
      }
      containers {
        image   = each.value.image
        command = ["node", "dist/run-terrain-job.js"]
        resources {
          limits = { cpu = "2", memory = "2Gi" }
        }
        volume_mounts {
          name       = "terrain"
          mount_path = "/terrain"
        }
        env {
          name  = "TERRAIN_ROOT"
          value = "/terrain/artifacts"
        }
        env {
          name  = "TERRAIN_REGION_CATALOG"
          value = "/terrain/datasets/terrain-regions.json"
        }
        dynamic "env" {
          for_each = contains(keys(local.terrain_delivery), each.key) ? [google_storage_bucket.terrain[each.key].name] : []
          content {
            name  = "TERRAIN_STORAGE_BUCKET"
            value = env.value
          }
        }
        env {
          name = "DATABASE_URL"
          value_source {
            secret_key_ref {
              secret  = google_secret_manager_secret.database_url.secret_id
              version = each.value.database_url_version
            }
          }
        }
      }
    }
  }
  depends_on = [google_secret_manager_secret_iam_member.database_url, google_storage_bucket_iam_member.terrain_runtime, google_secret_manager_secret_iam_member.terrain_cdn]
}
