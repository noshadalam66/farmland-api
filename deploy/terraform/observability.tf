variable "notification_channels" {
  description = "Existing Cloud Monitoring notification channel resource names."
  type        = list(string)
  default     = []
}

resource "google_monitoring_uptime_check_config" "api" {
  for_each     = local.workloads
  display_name = "${local.name} API readiness"
  timeout      = "10s"
  period       = "60s"
  depends_on   = [google_project_service.enabled]

  http_check {
    path         = "/readyz"
    port         = 443
    use_ssl      = true
    validate_ssl = true
  }

  monitored_resource {
    type   = "uptime_url"
    labels = { project_id = var.project_id, host = each.value.api_domain }
  }
}

resource "google_monitoring_alert_policy" "api" {
  for_each              = length(var.notification_channels) > 0 ? local.workloads : {}
  display_name          = "${local.name} API readiness failure"
  combiner              = "OR"
  notification_channels = var.notification_channels

  conditions {
    display_name = "HTTPS readiness fails"
    condition_threshold {
      filter          = "resource.type = \"uptime_url\" AND metric.type = \"monitoring.googleapis.com/uptime_check/check_passed\" AND metric.label.check_id = \"${google_monitoring_uptime_check_config.api[each.key].uptime_check_id}\""
      comparison      = "COMPARISON_LT"
      threshold_value = 1
      duration        = "300s"

      aggregations {
        alignment_period     = "60s"
        per_series_aligner   = "ALIGN_FRACTION_TRUE"
        cross_series_reducer = "REDUCE_MEAN"
      }
    }
  }
}
