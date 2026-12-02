variable "enable_terrain_storage" {
  type    = bool
  default = false
}

variable "terrain_cdn" {
  description = "Optional Cloud CDN key name and Secret Manager version configured after creation."
  type        = object({ key_name = string, key_version = string })
  default     = null
}

locals {
  terrain_delivery = var.enable_terrain_storage ? local.workloads : {}
  terrain_cdn      = var.terrain_cdn == null ? {} : local.terrain_delivery
}

resource "google_storage_bucket" "terrain" {
  for_each                    = local.terrain_delivery
  name                        = "${var.project_id}-farmland-terrain"
  location                    = var.region
  uniform_bucket_level_access = true
  public_access_prevention    = "enforced"
  force_destroy               = false

  cors {
    origin          = [each.value.web_origin]
    method          = ["GET", "HEAD"]
    response_header = ["Content-Type"]
    max_age_seconds = 300
  }
}

resource "google_storage_bucket_iam_member" "terrain_runtime" {
  for_each = {
    for item in flatten([
      for key in keys(local.terrain_delivery) : [
        for role in ["roles/storage.objectCreator", "roles/storage.objectViewer"] : { key = key, role = role }
      ]
    ]) : "${item.key}/${item.role}" => item
  }
  bucket = google_storage_bucket.terrain[each.value.key].name
  role   = each.value.role
  member = "serviceAccount:${google_service_account.runtime.email}"
}

resource "google_service_account_iam_member" "terrain_signer" {
  for_each           = local.terrain_delivery
  service_account_id = google_service_account.runtime.name
  role               = "roles/iam.serviceAccountTokenCreator"
  member             = "serviceAccount:${google_service_account.runtime.email}"
}

resource "google_compute_backend_bucket" "terrain" {
  for_each    = local.terrain_delivery
  name        = "${local.name}-terrain"
  bucket_name = google_storage_bucket.terrain[each.key].name
  enable_cdn  = true
}

resource "google_secret_manager_secret" "terrain_cdn" {
  for_each  = local.terrain_delivery
  secret_id = "${local.name}-terrain-cdn-key"
  replication {
    auto {}
  }
}

resource "google_secret_manager_secret_iam_member" "terrain_cdn" {
  for_each  = local.terrain_cdn
  secret_id = google_secret_manager_secret.terrain_cdn[each.key].id
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${google_service_account.runtime.email}"
}

output "terrain_delivery_bucket" { value = try(google_storage_bucket.terrain["active"].name, null) }
output "terrain_cdn_backend" { value = try(google_compute_backend_bucket.terrain["active"].name, null) }
output "terrain_cdn_secret" { value = try(google_secret_manager_secret.terrain_cdn["active"].id, null) }
