#!/usr/bin/env bash

set -euo pipefail

PLAN_PATH="${1:?usage: s22-full-runtime-plan-check.sh <saved-plan>}"
PLAN_DIRECTORY="$(cd "$(dirname "$PLAN_PATH")" && pwd)"
PLAN_FILENAME="$(basename "$PLAN_PATH")"
PLAN_JSON="$(mktemp)"
PROVIDER_SCHEMA="$(mktemp)"
trap 'rm -f "$PLAN_JSON" "$PROVIDER_SCHEMA"' EXIT

terraform -chdir="$PLAN_DIRECTORY" show -json "$PLAN_FILENAME" > "$PLAN_JSON"

if [[ "${2:-}" == "clerk-secret" || "${2:-}" == "clerk-preview" ]]; then
  terraform -chdir="$PLAN_DIRECTORY" providers schema -json > "$PROVIDER_SCHEMA"
  node "$(dirname "${BASH_SOURCE[0]}")/s22-full-runtime-config-check.mjs" "$PLAN_JSON" "$PROVIDER_SCHEMA" "$2"
  exit 0
fi

jq -e --arg project "$TF_VAR_project_id" --arg region "$TF_VAR_region" \
  --arg commit "$TF_VAR_git_commit_sha" --arg timestamp "$TF_VAR_deployment_timestamp" \
  --arg api_image "$TF_VAR_api_image" --arg web_image "$TF_VAR_web_image" \
  --arg worker_image "$TF_VAR_worker_image" --arg migrator_image "$TF_VAR_migrator_image" \
  --arg migration_head "$TF_VAR_migration_head" \
  --arg journey_mode "$TF_VAR_ai_journey_mode" \
  --arg widget_session "${TF_VAR_ai_journey_widget_session_id:-}" \
  --arg api_origin "$TF_VAR_api_public_origin" --arg web_origin "$TF_VAR_web_public_origin" \
  --argjson clerk_preview "${TF_VAR_clerk_staff_preview:-null}" '
  def clerk_config: if . == null then null else {issuer, secret_version, signup_subject, link_organization_id} end;
  .variables.project_id.value == $project
    and .variables.region.value == $region
    and .variables.git_commit_sha.value == $commit
    and .variables.deployment_timestamp.value == $timestamp
    and .variables.api_image.value == $api_image
    and .variables.web_image.value == $web_image
    and .variables.worker_image.value == $worker_image
    and .variables.migrator_image.value == $migrator_image
    and .variables.ai_journey_mode.value == $journey_mode
    and .variables.ai_journey_widget_session_id.value == $widget_session
    and ($journey_mode == "paused" or $journey_mode == "booking" or $journey_mode == "widget_booking")
    and (if $journey_mode == "widget_booking"
         then ($widget_session | test("^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$"))
         else $widget_session == "" end)
    and .variables.api_public_origin.value == $api_origin
    and .variables.web_public_origin.value == $web_origin
    and (.variables.clerk_staff_preview.value | clerk_config) == ($clerk_preview | clerk_config)
    and .variables.deploy_runtime.value == "true"
    and .variables.bootstrap_runtime.value == "false"
    and .variables.prepare_migration.value == "true"
    and .variables.cloud_sql_activation_policy.value == "ALWAYS"
    and .variables.cloud_sql_tier.value == "db-f1-micro"
    and .variables.api_max_instance_count.value == "1"
    and .variables.web_max_instance_count.value == "1"
    and .variables.worker_instance_count.value == "1"
    and .variables.worker_memory.value == "512Mi"
    and .variables.migration_head.value == $migration_head
' "$PLAN_JSON" > /dev/null

INITIAL_ACTIONS='["create:google_cloud_run_v2_worker_pool.worker[0]","update:google_cloud_run_v2_job.migrator[0]","update:google_cloud_run_v2_service.api[0]","update:google_cloud_run_v2_service.web[0]"]'
RECONCILIATION_ACTIONS='["update:google_cloud_run_v2_job.migrator[0]","update:google_cloud_run_v2_service.api[0]","update:google_cloud_run_v2_service.web[0]","update:google_cloud_run_v2_worker_pool.worker[0]"]'
MIGRATION_FIRST_ACTIONS='["update:google_cloud_run_v2_service.api[0]","update:google_cloud_run_v2_service.web[0]","update:google_cloud_run_v2_worker_pool.worker[0]"]'
ACTUAL_ACTIONS="$(
  jq -c '
    [.resource_changes[]
     | select(.mode == "managed" and .change.actions != ["no-op"])
     | ((.change.actions | join(",")) + ":" + .address)]
    | sort
  ' "$PLAN_JSON"
)"
CLERK_PREVIEW_CREATES='["create:google_secret_manager_secret.clerk_staff_preview[0]","create:google_secret_manager_secret_iam_member.clerk_staff_preview[\"api\"]","create:google_secret_manager_secret_iam_member.clerk_staff_preview[\"web\"]"]'
PREVIEW_ACTIONS="$(jq -cn --argjson actions "$ACTUAL_ACTIONS" --argjson preview "$CLERK_PREVIEW_CREATES" '$actions - ($actions - $preview)')"
ALL_ACTIONS="$ACTUAL_ACTIONS"
if [[ "$PREVIEW_ACTIONS" != '[]' ]]; then
  [[ "$PREVIEW_ACTIONS" == "$CLERK_PREVIEW_CREATES" ]]
  ACTUAL_ACTIONS="$(jq -cn --argjson actions "$ACTUAL_ACTIONS" --argjson preview "$PREVIEW_ACTIONS" '$actions - $preview')"
fi

if [[ "$TF_VAR_migration_head" == "0033_first_owner_signup" ]]; then
  [[ "$ACTUAL_ACTIONS" == "$MIGRATION_FIRST_ACTIONS" ]]
fi

case "$ACTUAL_ACTIONS" in
  "$INITIAL_ACTIONS")
    CREATE_COUNT=1
    UPDATE_COUNT=3
    PLAN_MODE=initial
    ;;
  "$RECONCILIATION_ACTIONS")
    CREATE_COUNT=0
    UPDATE_COUNT=4
    PLAN_MODE=reconciliation
    ;;
  "$MIGRATION_FIRST_ACTIONS")
    [[ "$TF_VAR_migration_head" == "0032_s22_widget_recovery" || "$TF_VAR_migration_head" == "0033_first_owner_signup" ]]
    CREATE_COUNT=0
    UPDATE_COUNT=3
    PLAN_MODE=reconciliation
    ;;
  *)
    echo "Unexpected full-runtime action set: $ACTUAL_ACTIONS" >&2
    exit 1
    ;;
esac

if [[ "$TF_VAR_ai_journey_mode" != "paused" && "$PLAN_MODE" != "reconciliation" ]]; then
  echo "Booking gate requires an existing full runtime, not initial resource creation." >&2
  exit 1
fi

jq -e '
  [.resource_changes[]
   | select(.mode == "data" and .change.actions != ["no-op"])]
  | all(.[];
      .address == "data.google_project.staging"
        and .change.actions == ["read"])
' "$PLAN_JSON" > /dev/null

jq -e --arg image "$TF_VAR_api_image" '
  [.resource_changes[]
   | select(.address == "google_cloud_run_v2_service.api[0]")
   | .change.after] as $api
  | ($api | length) == 1
    and $api[0].deletion_protection == true
    and $api[0].ingress == "INGRESS_TRAFFIC_ALL"
    and $api[0].template[0].service_account == "lead-agent-staging-api@lead-agent-stg-739284.iam.gserviceaccount.com"
    and $api[0].template[0].containers[0].image == $image
    and ($api[0].template[0].containers[0].command == null or $api[0].template[0].containers[0].command == [])
    and ($api[0].template[0].containers[0].args == null or $api[0].template[0].containers[0].args == [])
    and $api[0].template[0].scaling[0].min_instance_count == 0
    and $api[0].template[0].scaling[0].max_instance_count == 1
    and $api[0].template[0].vpc_access[0].egress == "PRIVATE_RANGES_ONLY"
' "$PLAN_JSON" > /dev/null

jq -e --arg image "$TF_VAR_web_image" '
  [.resource_changes[]
   | select(.address == "google_cloud_run_v2_service.web[0]")
   | .change.after] as $web
  | ($web | length) == 1
    and $web[0].deletion_protection == true
    and $web[0].ingress == "INGRESS_TRAFFIC_ALL"
    and $web[0].template[0].service_account == "lead-agent-staging-web@lead-agent-stg-739284.iam.gserviceaccount.com"
    and $web[0].template[0].containers[0].image == $image
    and ($web[0].template[0].containers[0].command == null or $web[0].template[0].containers[0].command == [])
    and ($web[0].template[0].containers[0].args == null or $web[0].template[0].containers[0].args == [])
    and $web[0].template[0].scaling[0].min_instance_count == 0
    and $web[0].template[0].scaling[0].max_instance_count == 1
    and $web[0].template[0].vpc_access[0].egress == "PRIVATE_RANGES_ONLY"
' "$PLAN_JSON" > /dev/null

jq -e --arg image "$TF_VAR_worker_image" --arg journey_mode "$TF_VAR_ai_journey_mode" \
  --arg widget_session "${TF_VAR_ai_journey_widget_session_id:-}" '
  [.resource_changes[]
   | select(.address == "google_cloud_run_v2_worker_pool.worker[0]")
   | .change.after] as $worker
  | ($worker | length) == 1
    and $worker[0].scaling[0].scaling_mode == "MANUAL"
    and $worker[0].scaling[0].manual_instance_count == 1
    and $worker[0].template[0].service_account == "lead-agent-staging-worker@lead-agent-stg-739284.iam.gserviceaccount.com"
    and $worker[0].template[0].containers[0].image == $image
    and ([$worker[0].template[0].containers[0].env[] | select(.name == "AI_JOURNEY_MODE") | .value] == [$journey_mode])
    and ([$worker[0].template[0].containers[0].env[] | select(.name == "AI_JOURNEY_WIDGET_SESSION_ID") | .value]
         == (if $widget_session == "" then [] else [$widget_session] end))
    and $worker[0].template[0].containers[0].resources[0].limits.cpu == "1"
    and $worker[0].template[0].containers[0].resources[0].limits.memory == "512Mi"
    and $worker[0].template[0].vpc_access[0].egress == "PRIVATE_RANGES_ONLY"
' "$PLAN_JSON" > /dev/null

jq -e --arg image "$TF_VAR_migrator_image" '
  [.resource_changes[]
   | select(.address == "google_cloud_run_v2_job.migrator[0]")
   | .change.after] as $migrator
  | ($migrator | length) == 1
    and $migrator[0].deletion_protection == true
    and $migrator[0].template[0].task_count == 1
    and $migrator[0].template[0].parallelism == 1
    and $migrator[0].template[0].template[0].service_account == "lead-agent-staging-migrator@lead-agent-stg-739284.iam.gserviceaccount.com"
    and $migrator[0].template[0].template[0].max_retries == 0
    and $migrator[0].template[0].template[0].containers[0].image == $image
    and $migrator[0].template[0].template[0].containers[0].command == ["node"]
    and $migrator[0].template[0].template[0].containers[0].args == ["dist/index.js"]
    and $migrator[0].template[0].template[0].vpc_access[0].egress == "PRIVATE_RANGES_ONLY"
' "$PLAN_JSON" > /dev/null

jq -e '[.resource_changes[] | select(.change.actions == ["delete"])] | length == 0' "$PLAN_JSON" > /dev/null
jq -e '[.resource_changes[] | select(.change.actions == ["delete", "create"] or .change.actions == ["create", "delete"])] | length == 0' "$PLAN_JSON" > /dev/null

if [[ "$PLAN_MODE" == "reconciliation" ]]; then
  terraform -chdir="$PLAN_DIRECTORY" providers schema -json > "$PROVIDER_SCHEMA"
  node "$(dirname "${BASH_SOURCE[0]}")/s22-full-runtime-config-check.mjs" "$PLAN_JSON" "$PROVIDER_SCHEMA"
fi
if [[ "$PREVIEW_ACTIONS" != '[]' ]]; then
  [[ "$PLAN_MODE" == "reconciliation" ]]
  CREATE_COUNT=$((CREATE_COUNT + 3))
fi

printf '%s\n' \
  "full_runtime_plan_mode=$PLAN_MODE" \
  "full_runtime_plan_creates=$CREATE_COUNT" \
  "full_runtime_plan_changes=$UPDATE_COUNT" \
  "full_runtime_plan_destroys=0" \
  "full_runtime_plan_replacements=0" \
  "full_runtime_plan_actions=$ALL_ACTIONS" \
  "full_runtime_public_iam_changes=NONE" \
  "full_runtime_migrator_execution=DISABLED" \
  "full_runtime_unexpected_actions=NONE"
