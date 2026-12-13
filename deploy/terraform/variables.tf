variable "project_id" { type = string }
variable "region" {
  type    = string
  default = "me-central1"
}
variable "environment" {
  type = string
  validation {
    condition     = contains(["staging", "load-test", "production"], var.environment)
    error_message = "Choose staging, load-test, or production."
  }
}
variable "database_tier" {
  type    = string
  default = "db-custom-2-7680"
}
variable "workload" {
  description = "Supply this after migrations, database secret, image and POSIX terrain share are ready."
  type = object({
    image                = string
    firebase_project_id  = string
    web_origin           = string
    api_domain           = string
    terrain_nfs_ip       = string
    terrain_nfs_path     = string
    database_url_version = string
    native_sign_in = optional(object({
      api_key     = string
      auth_domain = string
    }))
    rewarded_ads = optional(object({
      android_unit = string
      ios_unit     = string
    }))
    email_verification = optional(object({
      from                     = string
      challenge_secret_id      = string
      challenge_secret_version = string
      resend_secret_id         = string
      resend_secret_version    = string
    }))
    leaderboard_weights = optional(string, "20,20,20,20,20")
  })
  default = null
}
