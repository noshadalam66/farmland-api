mock_provider "google" {}

variables {
  project_id  = "farmland-test-project"
  environment = "staging"
}

run "foundation_without_workload" {
  command = plan
  assert {
    condition     = length(google_cloud_run_v2_service.api) == 0
    error_message = "Initial provisioning must work before runtime inputs are supplied."
  }
  assert {
    condition     = !google_sql_database_instance.postgres.settings[0].ip_configuration[0].ipv4_enabled
    error_message = "PostgreSQL must have no public IP."
  }
}

run "production_workload" {
  command = plan
  variables {
    environment                     = "production"
    notification_channels           = ["projects/farmland-test-project/notificationChannels/123"]
    enable_terrain_storage          = true
    terrain_cdn                     = { key_name = "staging-key", key_version = "1" }
    enable_web_cdn                  = true
    terrain_backup_database_version = "1"
    workload = {
      image                = "me-central1-docker.pkg.dev/farmland-test-project/farmland-production/api:test"
      firebase_project_id  = "farmland-test-project"
      web_origin           = "https://farm.example.com"
      api_domain           = "api.example.com"
      terrain_nfs_ip       = "10.80.1.2"
      terrain_nfs_path     = "/farm"
      database_url_version = "1"
      email_verification = {
        from                     = "FarmLand <accounts@example.com>"
        challenge_secret_id      = "farm-email-challenge"
        challenge_secret_version = "1"
        resend_secret_id         = "farm-email-sender"
        resend_secret_version    = "2"
      }
    }
  }
  assert {
    condition     = google_sql_database_instance.postgres.settings[0].availability_type == "REGIONAL"
    error_message = "Production PostgreSQL requires regional availability."
  }
  assert {
    condition     = google_cloud_run_v2_service.api["active"].ingress == "INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCER"
    error_message = "The application should use the load balancer for external traffic."
  }
  assert {
    condition     = google_compute_backend_bucket.web["active"].enable_cdn
    error_message = "The enabled web build bucket must be served by Cloud CDN."
  }
  assert {
    condition     = google_cloud_scheduler_job.terrain["active"].paused
    error_message = "Leave the schedule paused until a terrain run has been verified."
  }
  assert {
    condition     = google_storage_bucket_iam_member.terrain_backup["active"].role == "roles/storage.objectCreator"
    error_message = "The terrain exporter must not be able to overwrite or delete backups."
  }
  assert {
    condition     = strcontains(google_logging_metric.farm_timer_backlog["active"].filter, "jsonPayload.event=\"farm_timer_backlog\"")
    error_message = "The timer metric must select structured backlog warnings."
  }
  assert {
    condition     = toset(google_monitoring_alert_policy.farm_timer_backlog["active"].notification_channels) == toset(var.notification_channels)
    error_message = "The timer alert must notify the configured channels."
  }
  assert {
    condition     = google_logging_metric.api_latency["active"].metric_descriptor[0].value_type == "DISTRIBUTION"
    error_message = "Gameplay latency must retain a distribution for percentile alerts."
  }
  assert {
    condition     = toset(google_monitoring_alert_policy.api_degradation["active"].notification_channels) == toset(var.notification_channels)
    error_message = "Gameplay degradation must notify the configured channels."
  }
  assert {
    condition     = length(google_secret_manager_secret_iam_member.email_verification) == 2
    error_message = "Email verification must grant the API runtime access to its two configured secrets."
  }

}
