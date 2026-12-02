resource "google_compute_global_address" "api" {
  for_each = local.workloads
  name     = "${local.name}-api"
}

resource "google_compute_region_network_endpoint_group" "api" {
  for_each              = local.workloads
  name                  = "${local.name}-api"
  network_endpoint_type = "SERVERLESS"
  region                = var.region
  cloud_run {
    service = google_cloud_run_v2_service.api[each.key].name
  }
}

resource "google_compute_security_policy" "api" {
  for_each = local.workloads
  name     = "${local.name}-api"

  rule {
    priority = 1000
    action   = "throttle"
    match {
      versioned_expr = "SRC_IPS_V1"
      config { src_ip_ranges = ["*"] }
    }
    rate_limit_options {
      conform_action = "allow"
      exceed_action  = "deny(429)"
      enforce_on_key = "IP"
      rate_limit_threshold {
        count        = 300
        interval_sec = 60
      }
    }
  }

  rule {
    priority = 2147483647
    action   = "allow"
    match {
      versioned_expr = "SRC_IPS_V1"
      config { src_ip_ranges = ["*"] }
    }
  }
}

resource "google_compute_backend_service" "api" {
  for_each              = local.workloads
  name                  = "${local.name}-api"
  load_balancing_scheme = "EXTERNAL_MANAGED"
  protocol              = "HTTP"
  security_policy       = google_compute_security_policy.api[each.key].id
  backend {
    group = google_compute_region_network_endpoint_group.api[each.key].id
  }
}

resource "google_compute_url_map" "api" {
  for_each        = local.workloads
  name            = "${local.name}-api"
  default_service = google_compute_backend_service.api[each.key].id

  dynamic "host_rule" {
    for_each = local.terrain_cdn
    content {
      hosts        = [host_rule.value.api_domain]
      path_matcher = "terrain"
    }
  }

  dynamic "path_matcher" {
    for_each = local.terrain_cdn
    content {
      name            = "terrain"
      default_service = google_compute_backend_service.api[path_matcher.key].id
      path_rule {
        paths   = ["/terrain/*"]
        service = google_compute_backend_bucket.terrain[path_matcher.key].id
      }
    }
  }

  dynamic "host_rule" {
    for_each = local.web
    content {
      hosts        = [local.web_domains[host_rule.key]]
      path_matcher = "web"
    }
  }

  dynamic "path_matcher" {
    for_each = local.web
    content {
      name            = "web"
      default_service = google_compute_backend_bucket.web[path_matcher.key].id
    }
  }
}

resource "google_compute_managed_ssl_certificate" "api" {
  for_each = local.workloads
  name     = "${local.name}-api"
  managed {
    domains = concat([each.value.api_domain], values(local.web_domains))
  }
}

resource "google_compute_target_https_proxy" "api" {
  for_each         = local.workloads
  name             = "${local.name}-api"
  url_map          = google_compute_url_map.api[each.key].id
  ssl_certificates = [google_compute_managed_ssl_certificate.api[each.key].id]
}

resource "google_compute_global_forwarding_rule" "api" {
  for_each              = local.workloads
  name                  = "${local.name}-api"
  target                = google_compute_target_https_proxy.api[each.key].id
  ip_address            = google_compute_global_address.api[each.key].id
  port_range            = "443"
  load_balancing_scheme = "EXTERNAL_MANAGED"
}

output "api_ip" { value = try(google_compute_global_address.api["active"].address, null) }
