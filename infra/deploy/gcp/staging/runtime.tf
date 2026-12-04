locals {
  bootstrap_command = ["node"]
  bootstrap_args = [
    "-e",
    "require('http').createServer((_,response)=>{response.writeHead(200,{'content-type':'text/plain'});response.end('ok')}).listen(process.env.PORT||8080,'0.0.0.0')",
  ]

  runtime_migration_head = var.runtime_migration_head != "" ? var.runtime_migration_head : var.migration_head

  clerk_staff_preview_enabled = !var.bootstrap_runtime && try(var.clerk_staff_preview.secret_version != null, false)
  clerk_staff_preview_mode = local.clerk_staff_preview_enabled ? {
    CLERK_STAFF_SIGN_IN_PREVIEW_ONLY = "true"
  } : {}
  clerk_owner_link_env = local.clerk_staff_preview_enabled && try(var.clerk_staff_preview.link_organization_id != null, false) ? {
    CLERK_STAFF_PREVIEW_LINK_ORGANIZATION_ID = var.clerk_staff_preview.link_organization_id
  } : {}
  first_owner_signup_available = contains(["0033_first_owner_signup", "0034_clerk_first_owner_link"], local.api_migration_head)

  # Secret Manager responses use the canonical project-number resource name.
  # API and worker must share that exact namespace; do not accept arbitrary aliases.
  channel_credential_resource = "projects/${data.google_project.staging.number}/secrets/${google_secret_manager_secret.channel_credentials.secret_id}"

  provenance_env = {
    DEPLOYMENT_ENVIRONMENT    = var.environment
    DEPLOYMENT_GIT_SHA        = var.git_commit_sha
    DEPLOYMENT_MIGRATION_HEAD = local.runtime_migration_head
    DEPLOYMENT_TIMESTAMP      = var.deployment_timestamp
  }

  api_git_commit_sha = var.api_git_commit_sha != "" ? var.api_git_commit_sha : var.git_commit_sha
  api_deployment_timestamp = (
    var.api_deployment_timestamp != "" ? var.api_deployment_timestamp : var.deployment_timestamp
  )
  api_migration_head = var.api_migration_head != "" ? var.api_migration_head : local.runtime_migration_head
  api_provenance_env = merge(local.provenance_env, {
    DEPLOYMENT_GIT_SHA        = local.api_git_commit_sha
    DEPLOYMENT_IMAGE_DIGEST   = var.api_image
    DEPLOYMENT_MIGRATION_HEAD = local.api_migration_head
    DEPLOYMENT_TIMESTAMP      = local.api_deployment_timestamp
  })

  migrator_git_commit_sha = var.migrator_git_commit_sha != "" ? var.migrator_git_commit_sha : var.git_commit_sha
  migrator_deployment_timestamp = (
    var.migrator_deployment_timestamp != "" ? var.migrator_deployment_timestamp : var.deployment_timestamp
  )
  migrator_provenance_env = merge(local.provenance_env, {
    DEPLOYMENT_GIT_SHA        = local.migrator_git_commit_sha
    DEPLOYMENT_MIGRATION_HEAD = var.migration_head
    DEPLOYMENT_TIMESTAMP      = local.migrator_deployment_timestamp
  })

  api_plain_env = merge(local.api_provenance_env, {
    APP_ENV                         = "production"
    AUTH0_CALLBACK_URI              = "${var.web_public_origin}/v1/staff/auth/callback"
    AUTH0_CLIENT_ID                 = var.auth0_client_id
    AUTH0_ISSUER                    = var.auth0_issuer
    AUTH_PRODUCTION_MFA_REQUIRED    = "true"
    CREDENTIAL_SECRET_RESOURCE      = local.channel_credential_resource
    CUSTOMER_DATA_ENCRYPTION_KEY_ID = "s22-staging-v1"
    HOST                            = "0.0.0.0"
    INSTAGRAM_APP_ID                = var.instagram_app_id
    INSTAGRAM_GRAPH_API_VERSION     = var.instagram_graph_api_version
    INSTAGRAM_OAUTH_REDIRECT_URI    = "${var.web_public_origin}/v1/integrations/instagram/callback"
    STAFF_ALLOWED_ORIGINS           = var.web_public_origin
    STAFF_APPLICATION_ORIGIN        = var.web_public_origin
    TELEGRAM_BOT_USERNAME           = var.telegram_bot_username
    TELEGRAM_WEBHOOK_URL            = "${var.web_public_origin}/v1/webhooks/telegram"
    WIDGET_PLATFORM_ORIGIN          = var.web_public_origin
    WIDGET_PUBLIC_API_ORIGIN        = var.web_public_origin
    }, local.first_owner_signup_available ? {
    AUTH_STAGING_SIMPLE_SIGN_IN = "true"
    } : {}, local.clerk_staff_preview_mode, local.clerk_owner_link_env, local.clerk_staff_preview_enabled ? {
    CLERK_ISSUER = var.clerk_staff_preview.issuer
    } : {}, local.clerk_staff_preview_enabled && try(var.clerk_staff_preview.signup_subject != null, false) ? {
    CLERK_STAFF_PREVIEW_SIGNUP_SUBJECT = var.clerk_staff_preview.signup_subject
  } : {})

  api_secret_env = {
    AUTH0_CLIENT_SECRET              = "auth0-client-secret"
    AUTH_BROWSER_ENVELOPE_KEY        = "auth-browser-envelope-key"
    AUTH_DATABASE_URL                = "auth-database-url"
    CUSTOMER_DATA_ENCRYPTION_KEY     = "customer-data-encryption-key"
    CUSTOMER_DATA_LOOKUP_KEY         = "customer-data-lookup-key"
    DATABASE_URL                     = "runtime-database-url"
    INGRESS_DATABASE_URL             = "ingress-database-url"
    INSTAGRAM_APP_SECRET             = "instagram-app-secret"
    INSTAGRAM_WEBHOOK_VERIFY_TOKEN   = "instagram-webhook-verify-token"
    INVITATION_TARGET_ENCRYPTION_KEY = "invitation-target-encryption-key"
    INVITATION_TARGET_LOOKUP_KEY     = "invitation-target-lookup-key"
    TELEGRAM_BOT_TOKEN               = "telegram-bot-token"
    TELEGRAM_WEBHOOK_SECRET          = "telegram-webhook-secret"
    WIDGET_EXCHANGE_ENCRYPTION_KEY   = "widget-exchange-encryption-key"
    WIDGET_SIGNING_KEY               = "widget-signing-key"
  }

  # Keys are public and independent of the sensitive profile. Never merge this
  # value into api_plain_env or declassify it to construct for_each keys.
  connection_fault_env = {
    S22_CONNECTION_FAULT_PROFILE = var.s22_connection_fault_profile
    GOOGLE_CLOUD_PROJECT         = var.project_id
    GOOGLE_CLOUD_REGION          = var.region
  }

  worker_plain_env = merge(local.provenance_env, {
    AI_JOURNEY_MODE                 = var.ai_journey_mode
    AI_MODEL                        = "gemini-3.8-flash"
    AI_PROVIDER                     = "gemini"
    AI_REQUEST_TIMEOUT_MS           = "15000"
    CREDENTIAL_SECRET_RESOURCE      = local.channel_credential_resource
    CUSTOMER_DATA_ENCRYPTION_KEY_ID = "s22-staging-v1"
    INSTAGRAM_APP_ID                = var.instagram_app_id
    INSTAGRAM_GRAPH_API_VERSION     = var.instagram_graph_api_version
    INSTAGRAM_OAUTH_REDIRECT_URI    = "${var.web_public_origin}/v1/integrations/instagram/callback"
    TELEGRAM_BOT_USERNAME           = var.telegram_bot_username
    TELEGRAM_WEBHOOK_URL            = "${var.web_public_origin}/v1/webhooks/telegram"
    }, var.ai_journey_widget_session_id == "" ? {} : {
    AI_JOURNEY_WIDGET_SESSION_ID = var.ai_journey_widget_session_id
  })

  worker_secret_env = {
    CUSTOMER_DATA_ENCRYPTION_KEY   = "customer-data-encryption-key"
    CUSTOMER_DATA_LOOKUP_KEY       = "customer-data-lookup-key"
    DATABASE_URL                   = "runtime-database-url"
    GEMINI_API_KEY                 = "gemini-api-key"
    INSTAGRAM_APP_SECRET           = "instagram-app-secret"
    INSTAGRAM_WEBHOOK_VERIFY_TOKEN = "instagram-webhook-verify-token"
    QUEUE_DATABASE_URL             = "queue-database-url"
    TELEGRAM_BOT_TOKEN             = "telegram-bot-token"
    TELEGRAM_WEBHOOK_SECRET        = "telegram-webhook-secret"
  }

  migrator_secret_env = {
    AUTH_DATABASE_URL      = "auth-database-url"
    DATABASE_URL           = "runtime-database-url"
    INGRESS_DATABASE_URL   = "ingress-database-url"
    MIGRATION_DATABASE_URL = "migration-database-url"
    QUEUE_DATABASE_URL     = "queue-database-url"
  }

  deployment_labels = merge(local.common_labels, {
    git-sha        = var.deploy_runtime ? substr(var.git_commit_sha, 0, 12) : "foundation"
    migration-head = replace(local.runtime_migration_head, "_", "-")
  })
  api_deployment_labels = merge(local.deployment_labels, {
    git-sha        = var.deploy_runtime ? substr(local.api_git_commit_sha, 0, 12) : "foundation"
    migration-head = replace(local.api_migration_head, "_", "-")
  })
  migrator_deployment_labels = merge(local.deployment_labels, {
    git-sha        = substr(local.migrator_git_commit_sha, 0, 12)
    migration-head = replace(var.migration_head, "_", "-")
  })
}

resource "google_cloud_run_v2_service" "api" {
  count = var.deploy_runtime ? 1 : 0

  name                = "${local.name_prefix}-api"
  project             = var.project_id
  location            = var.region
  deletion_protection = true
  ingress             = "INGRESS_TRAFFIC_ALL"
  labels              = local.api_deployment_labels

  template {
    service_account                  = google_service_account.api.email
    timeout                          = "60s"
    max_instance_request_concurrency = 40

    scaling {
      min_instance_count = 0
      max_instance_count = var.api_max_instance_count
    }

    containers {
      image   = var.api_image
      command = var.bootstrap_runtime ? local.bootstrap_command : null
      args    = var.bootstrap_runtime ? local.bootstrap_args : null

      ports {
        container_port = 8080
      }

      resources {
        limits = {
          cpu    = "1"
          memory = "512Mi"
        }
        cpu_idle          = true
        startup_cpu_boost = true
      }

      dynamic "env" {
        for_each = var.bootstrap_runtime ? {} : local.api_plain_env
        content {
          name  = env.key
          value = env.value
        }
      }

      dynamic "env" {
        for_each = var.s22_connection_fault_enabled ? toset(["S22_CONNECTION_FAULT_PROFILE", "GOOGLE_CLOUD_PROJECT", "GOOGLE_CLOUD_REGION"]) : toset([])
        content {
          name  = env.value
          value = local.connection_fault_env[env.value]
        }
      }

      dynamic "env" {
        for_each = var.bootstrap_runtime ? {} : local.api_secret_env
        content {
          name = env.key
          value_source {
            secret_key_ref {
              secret  = google_secret_manager_secret.runtime[env.value].secret_id
              version = "latest"
            }
          }
        }
      }

      dynamic "env" {
        for_each = local.clerk_staff_preview_enabled ? [var.clerk_staff_preview.secret_version] : []
        content {
          name = "CLERK_SECRET_KEY"
          value_source {
            secret_key_ref {
              secret  = google_secret_manager_secret.clerk_staff_preview[0].secret_id
              version = env.value
            }
          }
        }
      }

      startup_probe {
        initial_delay_seconds = 2
        timeout_seconds       = 3
        period_seconds        = 5
        failure_threshold     = 12
        http_get {
          path = var.bootstrap_runtime ? "/" : "/health"
        }
      }

      liveness_probe {
        timeout_seconds   = 3
        period_seconds    = 30
        failure_threshold = 3
        http_get {
          path = var.bootstrap_runtime ? "/" : "/health"
        }
      }
    }

    vpc_access {
      egress = "PRIVATE_RANGES_ONLY"
      network_interfaces {
        network    = google_compute_network.staging.id
        subnetwork = google_compute_subnetwork.cloud_run.id
        tags       = ["lead-agent-api"]
      }
    }
  }

  lifecycle {
    precondition {
      condition     = var.bootstrap_runtime || (var.auth0_issuer != "" && var.auth0_client_id != "" && var.telegram_bot_username != "" && var.instagram_app_id != "")
      error_message = "Full runtime deployment requires the staging Auth0, Telegram and Instagram public identifiers."
    }
    precondition {
      condition     = !local.clerk_staff_preview_enabled || local.first_owner_signup_available
      error_message = "The password-only Clerk preview requires the reviewed staging first-owner API migration head."
    }
    precondition {
      condition     = length(local.clerk_owner_link_env) == 0 || local.api_migration_head == "0034_clerk_first_owner_link"
      error_message = "The existing-owner Clerk pilot requires the applied owner-link migration."
    }
  }

  depends_on = [google_service_account_iam_member.deployer_act_as, google_secret_manager_secret_iam_member.clerk_staff_preview]
}

resource "google_cloud_run_v2_service_iam_member" "api_public" {
  count = var.deploy_runtime ? 1 : 0

  project  = var.project_id
  location = google_cloud_run_v2_service.api[0].location
  name     = google_cloud_run_v2_service.api[0].name
  role     = "roles/run.invoker"
  member   = "allUsers"
}

resource "google_cloud_run_v2_service" "web" {
  count = var.deploy_runtime ? 1 : 0

  name                = "${local.name_prefix}-web"
  project             = var.project_id
  location            = var.region
  deletion_protection = true
  ingress             = "INGRESS_TRAFFIC_ALL"
  labels              = local.deployment_labels

  template {
    service_account                  = google_service_account.web.email
    timeout                          = "60s"
    max_instance_request_concurrency = 80

    scaling {
      min_instance_count = 0
      max_instance_count = var.web_max_instance_count
    }

    containers {
      image   = var.web_image
      command = var.bootstrap_runtime ? local.bootstrap_command : null
      args    = var.bootstrap_runtime ? local.bootstrap_args : null

      ports {
        container_port = 8080
      }

      resources {
        limits = {
          cpu    = "1"
          memory = "512Mi"
        }
        cpu_idle          = true
        startup_cpu_boost = true
      }

      dynamic "env" {
        for_each = var.bootstrap_runtime ? {} : merge(local.provenance_env, {
          API_INTERNAL_ORIGIN      = var.api_public_origin
          NEXT_PUBLIC_API_ORIGIN   = var.web_public_origin
          WIDGET_PLATFORM_ORIGIN   = var.web_public_origin
          WIDGET_PUBLIC_API_ORIGIN = var.web_public_origin
          }, local.clerk_staff_preview_mode, local.clerk_owner_link_env, local.clerk_staff_preview_enabled ? {
          CLERK_PUBLISHABLE_KEY = "pk_test_${base64encode("${trimprefix(var.clerk_staff_preview.issuer, "https://")}$")}"
        } : {})
        content {
          name  = env.key
          value = env.value
        }
      }

      dynamic "env" {
        for_each = local.clerk_staff_preview_enabled ? [var.clerk_staff_preview.secret_version] : []
        content {
          name = "CLERK_SECRET_KEY"
          value_source {
            secret_key_ref {
              secret  = google_secret_manager_secret.clerk_staff_preview[0].secret_id
              version = env.value
            }
          }
        }
      }

      startup_probe {
        initial_delay_seconds = 2
        timeout_seconds       = 3
        period_seconds        = 5
        failure_threshold     = 12
        http_get {
          path = var.bootstrap_runtime ? "/" : "/staff"
        }
      }
    }

    vpc_access {
      egress = "PRIVATE_RANGES_ONLY"
      network_interfaces {
        network    = google_compute_network.staging.id
        subnetwork = google_compute_subnetwork.cloud_run.id
        tags       = ["lead-agent-web"]
      }
    }
  }

  depends_on = [google_service_account_iam_member.deployer_act_as, google_secret_manager_secret_iam_member.clerk_staff_preview]
}

resource "google_cloud_run_v2_service_iam_member" "web_public" {
  count = var.deploy_runtime ? 1 : 0

  project  = var.project_id
  location = google_cloud_run_v2_service.web[0].location
  name     = google_cloud_run_v2_service.web[0].name
  role     = "roles/run.invoker"
  member   = "allUsers"
}

resource "google_cloud_run_v2_worker_pool" "worker" {
  count = var.deploy_runtime && !var.bootstrap_runtime ? 1 : 0

  name     = "${local.name_prefix}-worker"
  project  = var.project_id
  location = var.region
  labels   = local.deployment_labels

  scaling {
    scaling_mode          = "MANUAL"
    manual_instance_count = var.worker_instance_count
  }

  template {
    service_account = google_service_account.worker.email

    containers {
      image = var.worker_image

      resources {
        limits = {
          cpu    = "1"
          memory = var.worker_memory
        }
      }

      dynamic "env" {
        for_each = local.worker_plain_env
        content {
          name  = env.key
          value = env.value
        }
      }

      dynamic "env" {
        for_each = local.worker_secret_env
        content {
          name = env.key
          value_source {
            secret_key_ref {
              secret  = google_secret_manager_secret.runtime[env.value].secret_id
              version = "latest"
            }
          }
        }
      }
    }

    vpc_access {
      egress = "PRIVATE_RANGES_ONLY"
      network_interfaces {
        network    = google_compute_network.staging.id
        subnetwork = google_compute_subnetwork.cloud_run.id
        tags       = ["lead-agent-worker"]
      }
    }
  }

  depends_on = [google_service_account_iam_member.deployer_act_as]
}

resource "google_cloud_run_v2_job" "migrator" {
  count = var.prepare_migration ? 1 : 0

  name                = "${local.name_prefix}-migrator"
  project             = var.project_id
  location            = var.region
  deletion_protection = true
  labels              = local.migrator_deployment_labels

  lifecycle {
    precondition {
      condition     = var.cloud_sql_activation_policy == "ALWAYS"
      error_message = "The one-shot migrator requires an active Cloud SQL instance."
    }
  }

  template {
    task_count  = 1
    parallelism = 1

    template {
      service_account = google_service_account.migrator.email
      max_retries     = 0
      timeout         = "900s"

      containers {
        image   = var.migrator_image
        command = ["node"]
        args    = ["dist/index.js"]

        resources {
          limits = {
            cpu    = "1"
            memory = "512Mi"
          }
        }

        dynamic "env" {
          for_each = merge(local.migrator_provenance_env, {
            DEPLOYMENT_IMAGE_DIGEST = var.migrator_image
          })
          content {
            name  = env.key
            value = env.value
          }
        }

        dynamic "env" {
          for_each = local.migrator_secret_env
          content {
            name = env.key
            value_source {
              secret_key_ref {
                secret  = google_secret_manager_secret.runtime[env.value].secret_id
                version = "latest"
              }
            }
          }
        }
      }

      vpc_access {
        egress = "PRIVATE_RANGES_ONLY"
        network_interfaces {
          network    = google_compute_network.staging.id
          subnetwork = google_compute_subnetwork.cloud_run.id
          tags       = ["lead-agent-migrator"]
        }
      }
    }
  }

  depends_on = [google_service_account_iam_member.deployer_act_as]
}
