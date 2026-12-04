variable "ai_journey_mode" {
  description = "Internal S22 synthetic booking gate; booking needs historical-reserve and exact saved-plan owner approval."
  type        = string
  default     = "paused"

  validation {
    condition     = contains(["paused", "booking", "widget_booking"], var.ai_journey_mode)
    error_message = "ai_journey_mode must be paused, booking, or widget_booking."
  }
}

variable "ai_journey_widget_session_id" {
  description = "Exact trusted owner-selected Widget session UUIDv7; present only for the approved widget_booking mode."
  type        = string
  default     = ""

  validation {
    condition     = var.ai_journey_mode == "widget_booking" ? can(regex("^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$", var.ai_journey_widget_session_id)) : var.ai_journey_widget_session_id == ""
    error_message = "widget_booking requires an exact canonical UUIDv7 session; other modes require an empty Widget session binding."
  }
}

variable "s22_connection_fault_enabled" {
  description = "Default-off, exact-plan-only S22 connection exercise; never enables a SQL stop or provider fault."
  type        = bool
  default     = false

  validation {
    condition     = !var.s22_connection_fault_enabled || (var.deploy_runtime && !var.bootstrap_runtime && var.project_id == "lead-agent-stg-739284" && var.api_git_commit_sha == "7a4201c824be3db2396b51c14d62e6758f43e860")
    error_message = "The connection exercise requires the reviewed full staging API runtime."
  }
}

variable "s22_connection_fault_profile" {
  description = "Private fixed exercise JSON. Sensitive values still exist in saved plans/state; the workflow validates the complete contract."
  type        = string
  sensitive   = true
  default     = ""

  validation {
    condition     = var.s22_connection_fault_enabled ? (length(var.s22_connection_fault_profile) > 0 && length(var.s22_connection_fault_profile) <= 2048 && can(jsondecode(var.s22_connection_fault_profile))) : var.s22_connection_fault_profile == ""
    error_message = "The connection profile must be bounded JSON only when enabled, and empty otherwise."
  }
}

variable "project_id" {
  description = "Billing-enabled, staging-only Google Cloud project ID."
  type        = string

  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{4,28}[a-z0-9]$", var.project_id))
    error_message = "project_id must be a canonical Google Cloud project ID."
  }
}

variable "region" {
  description = "Approved S22 staging region."
  type        = string
  default     = "me-central1"

  validation {
    condition     = var.region == "me-central1"
    error_message = "S22 staging is frozen to me-central1."
  }
}

variable "environment" {
  description = "Deployment environment."
  type        = string
  default     = "staging"

  validation {
    condition     = var.environment == "staging"
    error_message = "This stack is staging-only."
  }
}

variable "deploy_runtime" {
  description = "Create Cloud Run workloads after foundation resources and images are ready."
  type        = bool
  default     = false
}

variable "bootstrap_runtime" {
  description = "Create temporary health-only API/Web revisions so their run.app origins can be frozen before full runtime deployment."
  type        = bool
  default     = false

  validation {
    condition     = !var.bootstrap_runtime || var.deploy_runtime
    error_message = "bootstrap_runtime requires deploy_runtime."
  }
}

variable "prepare_migration" {
  description = "Create the one-shot migrator while API/Web remain on health-only bootstrap revisions."
  type        = bool
  default     = false

  validation {
    condition     = !var.prepare_migration || var.deploy_runtime
    error_message = "prepare_migration requires deploy_runtime."
  }
}

variable "temporary_instagram_verifier_access_enabled" {
  description = "Temporarily allow the staging deployer to read only the Instagram webhook verification token for one sanitized HTTP challenge."
  type        = bool
  default     = false
}

variable "temporary_telegram_verifier_access_enabled" {
  description = "Temporarily allow the staging deployer to read only the Telegram bot token and webhook secret for one sanitized live webhook verification."
  type        = bool
  default     = false
}

variable "cloud_sql_tier" {
  description = "Cost-bounded Cloud SQL tier. Shared-core is the dormant/functional default; dedicated-core is temporary for capacity drills."
  type        = string
  default     = "db-f1-micro"

  validation {
    condition     = contains(["db-f1-micro", "db-custom-1-3840"], var.cloud_sql_tier)
    error_message = "S22 permits only db-f1-micro or the temporary db-custom-1-3840 capacity profile."
  }
}

variable "cloud_sql_activation_policy" {
  description = "ALWAYS during approved test windows; NEVER while staging is dormant."
  type        = string
  default     = "NEVER"

  validation {
    condition     = contains(["ALWAYS", "NEVER"], var.cloud_sql_activation_policy)
    error_message = "cloud_sql_activation_policy must be ALWAYS or NEVER."
  }
}

variable "api_max_instance_count" {
  description = "Bounded API scale ceiling; normally one and temporarily three for capacity measurement."
  type        = number
  default     = 1

  validation {
    condition     = contains([1, 3], var.api_max_instance_count)
    error_message = "api_max_instance_count must be 1 normally or 3 for the approved load profile."
  }
}

variable "web_max_instance_count" {
  description = "Bounded Web scale ceiling; normally one and temporarily two for capacity measurement."
  type        = number
  default     = 1

  validation {
    condition     = contains([1, 2], var.web_max_instance_count)
    error_message = "web_max_instance_count must be 1 normally or 2 for the approved load profile."
  }
}

variable "worker_instance_count" {
  description = "Worker pool is off while dormant and exactly one during approved test windows."
  type        = number
  default     = 0

  validation {
    condition     = contains([0, 1], var.worker_instance_count)
    error_message = "worker_instance_count must be zero or one."
  }
}

variable "worker_memory" {
  description = "Worker memory is 512 MiB normally and may be raised to 1 GiB for capacity measurement."
  type        = string
  default     = "512Mi"

  validation {
    condition     = contains(["512Mi", "1Gi"], var.worker_memory)
    error_message = "worker_memory must be 512Mi or 1Gi."
  }
}

variable "git_commit_sha" {
  description = "Exact source commit for deployment provenance. Required for runtime plans."
  type        = string
  default     = ""

  validation {
    condition     = !var.deploy_runtime || can(regex("^[0-9a-f]{40}$", var.git_commit_sha))
    error_message = "Runtime deployments require a full lowercase Git SHA."
  }
}

variable "deployment_timestamp" {
  description = "UTC RFC3339 timestamp supplied once by the deployment workflow."
  type        = string
  default     = ""

  validation {
    condition     = !var.deploy_runtime || can(regex("^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$", var.deployment_timestamp))
    error_message = "Runtime deployments require an immutable UTC RFC3339 timestamp."
  }
}

variable "migration_head" {
  description = "Migration head packaged in the exact deployment artifact."
  type        = string
  default     = "0031_s22_widget_inbound_route_management"

  validation {
    condition = contains([
      "0031_s22_widget_inbound_route_management",
      "0032_s22_widget_recovery",
      "0033_first_owner_signup",
      "0034_clerk_first_owner_link",
    ], var.migration_head)
    error_message = "S22 requires an explicitly reviewed migration head (0031 through 0034)."
  }
}

variable "runtime_migration_head" {
  description = "Optional migration head preserved on already-deployed API, Web, and Worker resources during an isolated migrator update."
  type        = string
  default     = ""

  validation {
    condition     = var.runtime_migration_head == "" || can(regex("^[0-9]{4}_[a-z0-9_]+$", var.runtime_migration_head))
    error_message = "runtime_migration_head must be empty or a normalized migration identifier."
  }
}

variable "api_git_commit_sha" {
  description = "Optional exact source commit for an API-only image update."
  type        = string
  default     = ""

  validation {
    condition     = var.api_git_commit_sha == "" || can(regex("^[0-9a-f]{40}$", var.api_git_commit_sha))
    error_message = "api_git_commit_sha must be empty or an exact lowercase 40-character commit SHA."
  }
}

variable "api_deployment_timestamp" {
  description = "Optional UTC deployment timestamp for an API-only image update."
  type        = string
  default     = ""

  validation {
    condition     = var.api_deployment_timestamp == "" || can(regex("^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$", var.api_deployment_timestamp))
    error_message = "api_deployment_timestamp must be empty or a UTC RFC3339 timestamp."
  }
}

variable "api_migration_head" {
  description = "Optional migration head packaged in an API-only image update."
  type        = string
  default     = ""

  validation {
    condition     = var.api_migration_head == "" || can(regex("^[0-9]{4}_[a-z0-9_]+$", var.api_migration_head))
    error_message = "api_migration_head must be empty or a normalized migration identifier."
  }
}

variable "api_image" {
  description = "Immutable API image reference by sha256 digest."
  type        = string
  default     = ""

  validation {
    condition     = !var.deploy_runtime || can(regex("^me-central1-docker\\.pkg\\.dev/[^/]+/[^/]+/api@sha256:[0-9a-f]{64}$", var.api_image))
    error_message = "api_image must be a me-central1 Artifact Registry digest reference."
  }
}

variable "web_image" {
  description = "Immutable Web image reference by sha256 digest."
  type        = string
  default     = ""

  validation {
    condition     = !var.deploy_runtime || can(regex("^me-central1-docker\\.pkg\\.dev/[^/]+/[^/]+/web@sha256:[0-9a-f]{64}$", var.web_image))
    error_message = "web_image must be a me-central1 Artifact Registry digest reference."
  }
}

variable "worker_image" {
  description = "Immutable worker image reference by sha256 digest."
  type        = string
  default     = ""

  validation {
    condition     = !var.deploy_runtime || var.bootstrap_runtime || can(regex("^me-central1-docker\\.pkg\\.dev/[^/]+/[^/]+/worker@sha256:[0-9a-f]{64}$", var.worker_image))
    error_message = "worker_image must be a me-central1 Artifact Registry digest reference."
  }
}

variable "migrator_image" {
  description = "Immutable migrator image reference by sha256 digest."
  type        = string
  default     = ""

  validation {
    condition     = !var.prepare_migration || can(regex("^me-central1-docker\\.pkg\\.dev/[^/]+/[^/]+/migrator@sha256:[0-9a-f]{64}$", var.migrator_image))
    error_message = "migrator_image must be a me-central1 Artifact Registry digest reference."
  }
}

variable "migrator_git_commit_sha" {
  description = "Optional exact source commit for a migrator-only image update."
  type        = string
  default     = ""

  validation {
    condition     = var.migrator_git_commit_sha == "" || can(regex("^[0-9a-f]{40}$", var.migrator_git_commit_sha))
    error_message = "migrator_git_commit_sha must be empty or an exact lowercase 40-character commit SHA."
  }
}

variable "migrator_deployment_timestamp" {
  description = "Optional UTC deployment timestamp for a migrator-only image update."
  type        = string
  default     = ""

  validation {
    condition     = var.migrator_deployment_timestamp == "" || can(regex("^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$", var.migrator_deployment_timestamp))
    error_message = "migrator_deployment_timestamp must be empty or a UTC RFC3339 timestamp."
  }
}

variable "api_public_origin" {
  description = "Exact HTTPS API run.app origin captured after the bootstrap revision."
  type        = string
  default     = ""

  validation {
    condition     = !var.deploy_runtime || var.bootstrap_runtime || can(regex("^https://[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\\.run\\.app$", var.api_public_origin))
    error_message = "Full runtime deployment requires the exact API run.app origin."
  }
}

variable "web_public_origin" {
  description = "Exact HTTPS Web run.app origin captured after the bootstrap revision."
  type        = string
  default     = ""

  validation {
    condition     = !var.deploy_runtime || var.bootstrap_runtime || can(regex("^https://[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\\.run\\.app$", var.web_public_origin))
    error_message = "Full runtime deployment requires the exact Web run.app origin."
  }
}

variable "auth0_issuer" {
  description = "Isolated staging Auth0 issuer ending in a slash."
  type        = string
  default     = ""
}

variable "auth0_client_id" {
  description = "Isolated staging Auth0 client ID (not a secret)."
  type        = string
  default     = ""
}

variable "clerk_staff_preview" {
  description = "Clerk development issuer, optional pinned secret version, and optional disposable signup subject or existing-owner pilot organization."
  type = object({
    issuer               = string
    secret_version       = optional(string)
    signup_subject       = optional(string)
    link_organization_id = optional(string)
  })
  default = null

  validation {
    condition = var.clerk_staff_preview == null ? true : (
      can(regex("^https://[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\\.clerk\\.accounts\\.dev$", var.clerk_staff_preview.issuer)) &&
      (var.clerk_staff_preview.secret_version == null ? true : can(regex("^[1-9][0-9]*$", var.clerk_staff_preview.secret_version))) &&
      (var.clerk_staff_preview.signup_subject == null ? true : (
        var.clerk_staff_preview.secret_version != null && can(regex("^user_[A-Za-z0-9]{1,128}$", var.clerk_staff_preview.signup_subject))
      )) &&
      (var.clerk_staff_preview.link_organization_id == null ? true : (
        var.clerk_staff_preview.secret_version != null && var.clerk_staff_preview.signup_subject == null &&
        can(regex("^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$", var.clerk_staff_preview.link_organization_id))
      ))
    )
    error_message = "The Clerk preview requires a development issuer. A disposable subject or one existing-owner pilot UUIDv7 requires a pinned positive secret version."
  }
}

variable "telegram_bot_username" {
  description = "Synthetic staging Telegram bot username (not its token)."
  type        = string
  default     = ""
}

variable "instagram_app_id" {
  description = "Synthetic staging Meta application ID (not its secret)."
  type        = string
  default     = ""
}

variable "instagram_graph_api_version" {
  description = "Approved Meta Graph API version for the staging app."
  type        = string
  default     = "v24.0"
}

variable "monitoring_notification_channel_ids" {
  description = "Existing Cloud Monitoring notification-channel resource IDs."
  type        = list(string)

  validation {
    condition     = length(var.monitoring_notification_channel_ids) > 0 && alltrue([for id in var.monitoring_notification_channel_ids : can(regex("^projects/[^/]+/notificationChannels/[0-9]+$", id))])
    error_message = "At least one canonical staging Monitoring notification channel is required."
  }
}

variable "billing_account_id" {
  description = "Billing account ID used to create target and hard-ceiling staging budgets."
  type        = string

  validation {
    condition     = can(regex("^[0-9A-F]{6}-[0-9A-F]{6}-[0-9A-F]{6}$", var.billing_account_id))
    error_message = "billing_account_id must use the canonical XXXXXX-XXXXXX-XXXXXX form."
  }
}

variable "deployer_service_account_email" {
  description = "Bootstrap-created GitHub deployment identity granted actAs only on the four staging runtime service accounts."
  type        = string

  validation {
    condition     = var.deployer_service_account_email == "lead-agent-staging-deploy@${var.project_id}.iam.gserviceaccount.com"
    error_message = "deployer_service_account_email must be the bootstrap-created deployer in this staging project."
  }
}
