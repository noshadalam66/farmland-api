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

resource "google_logging_metric" "farm_timer_backlog" {
  for_each = local.workloads
  name     = "${local.name}-timer-backlog"
  filter   = "resource.type=\"cloud_run_revision\" AND resource.labels.service_name=\"${google_cloud_run_v2_service.api[each.key].name}\" AND jsonPayload.event=\"farm_timer_backlog\""

  metric_descriptor {
    metric_kind = "DELTA"
    value_type  = "INT64"
    unit        = "1"
  }

  depends_on = [google_project_service.enabled]
}

resource "google_monitoring_alert_policy" "farm_timer_backlog" {
  for_each              = length(var.notification_channels) > 0 ? local.workloads : {}
  display_name          = "${local.name} delayed farm timers"
  combiner              = "OR"
  notification_channels = var.notification_channels

  conditions {
    display_name = "Farm timers remain overdue"
    condition_threshold {
      filter          = "resource.type = \"cloud_run_revision\" AND metric.type = \"logging.googleapis.com/user/${google_logging_metric.farm_timer_backlog[each.key].name}\""
      comparison      = "COMPARISON_GT"
      threshold_value = 0
      duration        = "0s"

      aggregations {
        alignment_period     = "60s"
        per_series_aligner   = "ALIGN_SUM"
        cross_series_reducer = "REDUCE_SUM"
      }
    }
  }
}

resource "google_logging_metric" "client_usage" {
  for_each = local.workloads
  name     = "${local.name}-client-usage"
  filter   = "resource.type=\"cloud_run_revision\" AND resource.labels.service_name=\"${google_cloud_run_v2_service.api[each.key].name}\" AND jsonPayload.event=\"opt_in_client_event\""

  label_extractors = {
    event    = "EXTRACT(jsonPayload.name)"
    platform = "EXTRACT(jsonPayload.platform)"
  }

  metric_descriptor {
    metric_kind = "DELTA"
    value_type  = "INT64"
    unit        = "1"

    labels {
      key        = "event"
      value_type = "STRING"
    }

    labels {
      key        = "platform"
      value_type = "STRING"
    }
  }

  depends_on = [google_project_service.enabled]
}

resource "google_logging_metric" "api_latency" {
  for_each        = local.workloads
  name            = "${local.name}-api-latency"
  filter          = "resource.type=\"cloud_run_revision\" AND resource.labels.service_name=\"${google_cloud_run_v2_service.api[each.key].name}\" AND jsonPayload.event=\"api_request\" AND jsonPayload.route=~\"^/v1/\" AND jsonPayload.durationMs:*"
  value_extractor = "EXTRACT(jsonPayload.durationMs)"

  metric_descriptor {
    metric_kind = "DELTA"
    value_type  = "DISTRIBUTION"
    unit        = "ms"
  }

  bucket_options {
    explicit_buckets {
      bounds = [10, 25, 50, 100, 200, 350, 500, 750, 1000, 2000, 5000, 15000]
    }
  }

  depends_on = [google_project_service.enabled]
}

resource "google_logging_metric" "api_server_errors" {
  for_each = local.workloads
  name     = "${local.name}-api-server-errors"
  filter   = "resource.type=\"cloud_run_revision\" AND resource.labels.service_name=\"${google_cloud_run_v2_service.api[each.key].name}\" AND jsonPayload.event=\"api_request\" AND jsonPayload.route=~\"^/v1/\" AND jsonPayload.status>=500"

  metric_descriptor {
    metric_kind = "DELTA"
    value_type  = "INT64"
    unit        = "1"
  }

  depends_on = [google_project_service.enabled]
}

resource "google_monitoring_alert_policy" "api_degradation" {
  for_each              = length(var.notification_channels) > 0 ? local.workloads : {}
  display_name          = "${local.name} gameplay API degradation"
  combiner              = "OR"
  notification_channels = var.notification_channels

  conditions {
    display_name = "API p95 latency above 500 ms"
    condition_threshold {
      filter          = "resource.type = \"cloud_run_revision\" AND metric.type = \"logging.googleapis.com/user/${google_logging_metric.api_latency[each.key].name}\""
      comparison      = "COMPARISON_GT"
      threshold_value = 500
      duration        = "300s"

      aggregations {
        alignment_period   = "60s"
        per_series_aligner = "ALIGN_PERCENTILE_95"
      }
    }
  }

  conditions {
    display_name = "At least 20 API server errors per minute"
    condition_threshold {
      filter          = "resource.type = \"cloud_run_revision\" AND metric.type = \"logging.googleapis.com/user/${google_logging_metric.api_server_errors[each.key].name}\""
      comparison      = "COMPARISON_GT"
      threshold_value = 19
      duration        = "300s"

      aggregations {
        alignment_period     = "60s"
        per_series_aligner   = "ALIGN_SUM"
        cross_series_reducer = "REDUCE_SUM"
      }
    }
  }
}
