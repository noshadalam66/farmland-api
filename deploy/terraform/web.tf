variable "enable_web_cdn" {
  description = "Publish a dedicated public bucket for WebGL build artifacts."
  type        = bool
  default     = false
}

locals {
  web         = var.enable_web_cdn ? local.workloads : {}
  web_domains = { for key, value in local.web : key => trimprefix(value.web_origin, "https://") }
}

resource "google_storage_bucket" "web" {
  for_each                    = local.web
  name                        = "${var.project_id}-farmland-web"
  location                    = var.region
  uniform_bucket_level_access = true
  force_destroy               = false

  website {
    main_page_suffix = "index.html"
    not_found_page   = "404.html"
  }
  versioning { enabled = true }

  depends_on = [google_project_service.enabled]
}

resource "google_storage_bucket_iam_member" "public_web" {
  for_each = local.web
  bucket   = google_storage_bucket.web[each.key].name
  role     = "roles/storage.objectViewer"
  member   = "allUsers"
}

resource "google_compute_backend_bucket" "web" {
  for_each    = local.web
  name        = "${local.name}-web"
  bucket_name = google_storage_bucket.web[each.key].name
  enable_cdn  = true
}

output "web_build_bucket" { value = try(google_storage_bucket.web["active"].name, null) }
