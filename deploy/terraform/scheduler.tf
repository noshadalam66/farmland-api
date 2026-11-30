variable "enable_terrain_schedule" {
  type    = bool
  default = false
}

variable "scheduler_region" {
  description = "Cloud Scheduler region. It may differ from the workload region."
  type        = string
  default     = "europe-west1"
}

resource "google_service_account" "terrain_scheduler" {
  for_each   = local.workloads
  account_id = "${local.name}-scheduler"
  depends_on = [google_project_service.enabled]
}

resource "google_cloud_run_v2_job_iam_member" "terrain_scheduler" {
  for_each = local.workloads
  name     = google_cloud_run_v2_job.terrain[each.key].name
  location = var.region
  role     = "roles/run.invoker"
  member   = "serviceAccount:${google_service_account.terrain_scheduler[each.key].email}"
}

resource "google_cloud_scheduler_job" "terrain" {
  for_each  = local.workloads
  name      = "${local.name}-terrain"
  region    = var.scheduler_region
  schedule  = "* * * * *"
  time_zone = "Etc/UTC"
  paused    = true

  http_target {
    http_method = "POST"
    uri         = "https://run.googleapis.com/v2/projects/${var.project_id}/locations/${var.region}/jobs/${google_cloud_run_v2_job.terrain[each.key].name}:run"
    oauth_token {
      service_account_email = google_service_account.terrain_scheduler[each.key].email
    }
  }

  depends_on = [google_cloud_run_v2_job_iam_member.terrain_scheduler]
}
