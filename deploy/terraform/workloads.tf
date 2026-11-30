locals {
  workloads = var.workload == null ? {} : { active = var.workload }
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
    scaling { max_instance_count = 5 }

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
      image = each.value.image
      volume_mounts {
        name       = "terrain"
        mount_path = "/terrain"
      }

      dynamic "env" {
        for_each = {
          FIREBASE_PROJECT_ID    = each.value.firebase_project_id
          WEB_ORIGIN             = each.value.web_origin
          TERRAIN_ROOT           = "/terrain/artifacts"
          TERRAIN_REGION_CATALOG = "/terrain/datasets/terrain-regions.json"
        }
        content {
          name  = env.key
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
      startup_probe {
        http_get { path = "/readyz" }
        period_seconds    = 5
        failure_threshold = 12
      }
    }
  }
  depends_on = [google_secret_manager_secret_iam_member.database_url]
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
  depends_on = [google_secret_manager_secret_iam_member.database_url]
}
