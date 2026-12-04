mock_provider "google" {
  override_during = plan

  mock_data "google_project" {
    defaults = { number = "123456789012" }
  }

  mock_resource "google_service_account" {
    defaults = {
      email = "mock-runtime@lead-agent-stg-739284.iam.gserviceaccount.com"
      name  = "projects/lead-agent-stg-739284/serviceAccounts/mock-runtime@lead-agent-stg-739284.iam.gserviceaccount.com"
    }
  }
}

variables {
  project_id                          = "lead-agent-stg-739284"
  billing_account_id                  = "AAAAAA-BBBBBB-CCCCCC"
  deployer_service_account_email      = "lead-agent-staging-deploy@lead-agent-stg-739284.iam.gserviceaccount.com"
  monitoring_notification_channel_ids = ["projects/lead-agent-stg-739284/notificationChannels/1"]
  deploy_runtime                      = true
  cloud_sql_activation_policy         = "ALWAYS"
  git_commit_sha                      = "abc3071fb81777068f5adfb98f6144d9081077eb"
  deployment_timestamp                = "2026-11-30T12:00:00Z"
  migration_head                      = "0033_first_owner_signup"
  api_image                           = "me-central1-docker.pkg.dev/lead-agent-stg-739284/lead-agent/api@sha256:624e2d17ca48394af37bd70ac305e9b3104712afe25c83b3f3e2449711e2e2b9"
  web_image                           = "me-central1-docker.pkg.dev/lead-agent-stg-739284/lead-agent/web@sha256:4a57a0d4d80caa0eab3c0efb824aa1f97e33bb7f9d163b31fac129561e8f6dfe"
  worker_image                        = "me-central1-docker.pkg.dev/lead-agent-stg-739284/lead-agent/worker@sha256:b6d550af4f2c071f00b7ae8388dddd7d8ef7efc3be8923aebd5c168140f75c5a"
  api_public_origin                   = "https://lead-agent-staging-api-synthetic.ww.run.app"
  web_public_origin                   = "https://lead-agent-staging-web-synthetic.ww.run.app"
  auth0_issuer                        = "https://synthetic.invalid/"
  auth0_client_id                     = "synthetic-client"
  telegram_bot_username               = "synthetic_staging_bot"
  instagram_app_id                    = "1234567890"
}

run "default_off" {
  command = plan

  assert {
    condition     = length(google_secret_manager_secret.clerk_staff_preview) == 0 && length(google_secret_manager_secret_iam_member.clerk_staff_preview) == 0
    error_message = "Default staging must not grant or provision a Clerk credential."
  }
}

run "provision_without_activating" {
  command = plan
  variables {
    clerk_staff_preview = { issuer = "https://staging-example.clerk.accounts.dev" }
  }

  assert {
    condition     = length(google_secret_manager_secret.clerk_staff_preview) == 1 && toset(keys(google_secret_manager_secret_iam_member.clerk_staff_preview)) == toset(["api", "web"])
    error_message = "Provisioning grants access to the staging API and Web only."
  }

  assert {
    condition = alltrue([for service in [google_cloud_run_v2_service.api[0], google_cloud_run_v2_service.web[0]] :
      alltrue([for entry in service.template[0].containers[0].env : !startswith(entry.name, "CLERK_")])
    ])
    error_message = "The two runtimes must not reference an empty credential."
  }
}

run "activate_with_pinned_version" {
  command = plan
  variables {
    clerk_staff_preview = { issuer = "https://staging-example.clerk.accounts.dev", secret_version = "2" }
  }

  assert {
    condition = alltrue([for service in [google_cloud_run_v2_service.api[0], google_cloud_run_v2_service.web[0]] :
      one([for entry in service.template[0].containers[0].env : entry.value if entry.name == "CLERK_STAFF_SIGN_IN_PREVIEW_ONLY"]) == "true" &&
      one([for entry in service.template[0].containers[0].env : entry.value_source[0].secret_key_ref[0].version if entry.name == "CLERK_SECRET_KEY"]) == "2"
    ])
    error_message = "Both services must use preview mode and the same explicitly pinned secret version."
  }

  assert {
    condition     = local.api_plain_env.CLERK_ISSUER == "https://staging-example.clerk.accounts.dev"
    error_message = "The API must validate the exact development issuer."
  }
}

run "reject_unpinned_version" {
  command = plan
  variables {
    clerk_staff_preview = { issuer = "https://staging-example.clerk.accounts.dev", secret_version = "latest" }
  }
  expect_failures = [var.clerk_staff_preview]
}

run "scope_disposable_signup_to_api" {
  command = plan
  variables {
    clerk_staff_preview = {
      issuer         = "https://staging-example.clerk.accounts.dev"
      secret_version = "2"
      signup_subject = "user_DisposableFixture"
    }
  }

  assert {
    condition     = local.api_plain_env.CLERK_STAFF_PREVIEW_SIGNUP_SUBJECT == "user_DisposableFixture"
    error_message = "The API must use the exact disposable Clerk subject."
  }

  assert {
    condition     = alltrue([for entry in google_cloud_run_v2_service.web[0].template[0].containers[0].env : entry.name != "CLERK_STAFF_PREVIEW_SIGNUP_SUBJECT"])
    error_message = "The disposable subject must remain API configuration."
  }
}

run "reject_non_development_issuer" {
  command = plan
  variables {
    clerk_staff_preview = { issuer = "https://clerk.example.com", secret_version = "2" }
  }
  expect_failures = [var.clerk_staff_preview]
}

run "scope_existing_owner_link_to_reviewed_head" {
  command = plan
  variables {
    migration_head = "0034_clerk_first_owner_link"
    clerk_staff_preview = {
      issuer               = "https://staging-example.clerk.accounts.dev"
      secret_version       = "2"
      link_organization_id = "0193f1a8-7f65-7c28-a434-a10796c46299"
    }
  }

  assert {
    condition = alltrue([for service in [google_cloud_run_v2_service.api[0], google_cloud_run_v2_service.web[0]] :
      one([for entry in service.template[0].containers[0].env : entry.value if entry.name == "CLERK_STAFF_PREVIEW_LINK_ORGANIZATION_ID"]) == "0193f1a8-7f65-7c28-a434-a10796c46299"
    ])
    error_message = "Only the reviewed clinic may be configured on both pilot services."
  }

  assert {
    condition     = local.api_plain_env.AUTH_STAGING_SIMPLE_SIGN_IN == "true"
    error_message = "The pilot preserves regular staging sign-in."
  }
}

run "deny_existing_owner_link_before_migration" {
  command = plan
  variables {
    clerk_staff_preview = {
      issuer               = "https://staging-example.clerk.accounts.dev"
      secret_version       = "2"
      link_organization_id = "0193f1a8-7f65-7c28-a434-a10796c46299"
    }
  }
  expect_failures = [google_cloud_run_v2_service.api]
}
