import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const runtimeAddresses = new Map([
  ["google_cloud_run_v2_service.api[0]", "api"],
  ["google_cloud_run_v2_service.web[0]", "web"],
  ["google_cloud_run_v2_worker_pool.worker[0]", "worker"],
  ["google_cloud_run_v2_job.migrator[0]", "migrator"],
]);
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const requireSafe = (condition) => {
  if (!condition) throw new Error("S22_FULL_RUNTIME_CONFIGURATION_DENIED");
};
const approvedHeads = new Set([
  "0031_s22_widget_inbound_route_management",
  "0032_s22_widget_recovery",
  "0033_first_owner_signup",
  "0034_clerk_first_owner_link",
]);
const canonical = (value) => {
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === "object")
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, canonical(value[key])]),
    );
  return value;
};
const unknown = (mask) => {
  if (mask === undefined || mask === false) return false;
  if (mask === true) return true;
  requireSafe(mask !== null && typeof mask === "object");
  return Object.values(mask).some(unknown);
};
const configurable = (block) =>
  Object.values(block.attributes ?? {}).some(
    (attribute) => attribute.optional || attribute.required,
  ) || Object.values(block.block_types ?? {}).some((nested) => configurable(nested.block));

// Provider-computed revisions/timestamps may change. Every configurable value,
// including optional+computed attributes, must be known and independently compared.
function configuration(value, block, mask = {}) {
  requireSafe(value !== null && typeof value === "object" && !Array.isArray(value));
  requireSafe(mask !== true && (mask === false || (mask !== null && typeof mask === "object")));
  const attributes = block.attributes ?? {};
  const blocks = block.block_types ?? {};
  requireSafe(Object.keys(value).every((key) => key in attributes || key in blocks));
  const result = {};
  for (const key of Object.keys(attributes).sort()) {
    const attribute = attributes[key];
    if (!attribute.optional && !attribute.required) continue;
    requireSafe(!unknown(mask?.[key]));
    result[key] = canonical(value[key] ?? null);
    if (Array.isArray(attribute.type) && attribute.type[0] === "set" && Array.isArray(result[key]))
      result[key].sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)));
  }
  for (const key of Object.keys(blocks).sort()) {
    const nested = blocks[key];
    if (!configurable(nested.block)) continue;
    const field = value[key];
    const fieldMask = mask?.[key] ?? {};
    requireSafe(fieldMask !== true);
    if (field === null || field === undefined) {
      requireSafe(!unknown(fieldMask));
      result[key] = null;
    } else if (["list", "set"].includes(nested.nesting_mode)) {
      requireSafe(Array.isArray(field));
      result[key] = field.map((entry, index) =>
        configuration(entry, nested.block, fieldMask[index] ?? {}),
      );
      if (nested.nesting_mode === "set")
        result[key].sort((left, right) =>
          JSON.stringify(left).localeCompare(JSON.stringify(right)),
        );
    } else if (nested.nesting_mode === "map") {
      result[key] = Object.fromEntries(
        Object.keys(field)
          .sort()
          .map((entry) => [
            entry,
            configuration(field[entry], nested.block, fieldMask[entry] ?? {}),
          ]),
      );
    } else {
      requireSafe(["single", "group"].includes(nested.nesting_mode));
      result[key] = configuration(field, nested.block, fieldMask);
    }
  }
  return result;
}

// Shared schema-aware comparison only; each rollout keeps its own action policy.
export { configuration as comparableResourceConfiguration };

const clerkSecretName = "lead-agent-staging-clerk-staff-secret-key";
const clerkSecretAddress = "google_secret_manager_secret.clerk_staff_preview[0]";
const clerkIamPrefix = "google_secret_manager_secret_iam_member.clerk_staff_preview";
const clerkEnvironmentNames = new Set([
  "CLERK_ISSUER",
  "CLERK_PUBLISHABLE_KEY",
  "CLERK_SECRET_KEY",
  "CLERK_STAFF_PREVIEW_LINK_ORGANIZATION_ID",
  "CLERK_STAFF_PREVIEW_SIGNUP_SUBJECT",
  "CLERK_STAFF_SIGN_IN_PREVIEW_ONLY",
]);
const validSecretVersion = (version) =>
  typeof version === "string" && /^[1-9][0-9]*$/u.test(version);
const validSignupSubject = (subject) =>
  typeof subject === "string" && /^user_[A-Za-z0-9]{1,128}$/u.test(subject);

function removeReviewedClerkEnvironment(container, workload, preview, after) {
  const settings = new Map(
    container.env
      .filter(({ name }) => clerkEnvironmentNames.has(name))
      .map((entry) => [entry.name, entry]),
  );
  if (workload !== "api" && workload !== "web") {
    requireSafe(settings.size === 0);
    return;
  }
  const expectedVersion = preview?.secret_version;
  if ((after && !expectedVersion) || (!after && settings.size === 0)) {
    requireSafe(settings.size === 0);
    return;
  }
  requireSafe(
    typeof preview?.issuer === "string" &&
      /^https:\/\/[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.clerk\.accounts\.dev$/u.test(preview.issuer),
  );
  const origin = workload === "api" ? "CLERK_ISSUER" : "CLERK_PUBLISHABLE_KEY";
  const publishable = `pk_test_${Buffer.from(`${new URL(preview.issuer).hostname}$`).toString("base64")}`;
  const secret = settings.get("CLERK_SECRET_KEY");
  const reference = secret?.value_source?.[0]?.secret_key_ref?.[0];
  const signup = settings.get("CLERK_STAFF_PREVIEW_SIGNUP_SUBJECT");
  const expectedSubject = workload === "api" ? preview.signup_subject : null;
  const ownerLink = settings.get("CLERK_STAFF_PREVIEW_LINK_ORGANIZATION_ID");
  requireSafe(
    (signup === undefined ||
      (workload === "api" && validSignupSubject(signup.value) && !signup.value_source?.length)) &&
      (!after || (signup?.value ?? null) === (expectedSubject ?? null)) &&
      (ownerLink === undefined ||
        (typeof ownerLink.value === "string" &&
          uuid.test(ownerLink.value) &&
          !ownerLink.value_source?.length)) &&
      (!after || (ownerLink?.value ?? null) === (preview.link_organization_id ?? null)) &&
      settings.size === 3 + Number(signup !== undefined) + Number(ownerLink !== undefined) &&
      settings.get(origin)?.value === (workload === "api" ? preview.issuer : publishable) &&
      settings.get("CLERK_STAFF_SIGN_IN_PREVIEW_ONLY")?.value === "true" &&
      [origin, "CLERK_STAFF_SIGN_IN_PREVIEW_ONLY"].every(
        (name) => !settings.get(name)?.value_source?.length,
      ) &&
      (secret?.value == null || secret?.value === "") &&
      secret?.value_source?.length === 1 &&
      secret.value_source[0]?.secret_key_ref?.length === 1 &&
      reference?.secret === clerkSecretName &&
      validSecretVersion(reference?.version) &&
      (!after || reference.version === expectedVersion),
  );
  container.env = container.env.filter(({ name }) => !clerkEnvironmentNames.has(name));
}

function verifyClerkSecretCreation(resource, after, variables) {
  const preview = variables.clerk_staff_preview?.value;
  const project = variables.project_id?.value;
  requireSafe(
    preview != null &&
      preview.secret_version == null &&
      preview.signup_subject == null &&
      preview.link_organization_id == null &&
      project === "lead-agent-stg-739284" &&
      after.project === project &&
      resource.change.before === null &&
      (resource.change.replace_paths ?? []).length === 0,
  );
  if (resource.address === clerkSecretAddress) {
    const replication = after.replication?.[0];
    const replicas = replication?.user_managed?.[0]?.replicas;
    requireSafe(
      after.secret_id === clerkSecretName &&
        after.ttl == null &&
        after.expire_time == null &&
        after.replication?.length === 1 &&
        replication.user_managed?.length === 1 &&
        !replication.auto?.length &&
        replicas?.length === 1 &&
        replicas[0].location === variables.region?.value,
    );
    return;
  }
  const workload = ["api", "web"].find(
    (name) => resource.address === `${clerkIamPrefix}["${name}"]`,
  );
  requireSafe(
    workload !== undefined &&
      after.secret_id === clerkSecretName &&
      after.role === "roles/secretmanager.secretAccessor" &&
      after.member ===
        `serviceAccount:lead-agent-staging-${workload}@${project}.iam.gserviceaccount.com` &&
      !after.condition?.length,
  );
}

function clerkSecretCreationConfiguration(plan, resource, block) {
  const { after, after_unknown: unknownFields } = resource.change;
  const mask = { ...unknownFields };
  const address = resource.address.replace(/\[[^\]]+\]$/u, "");
  const source = plan.configuration?.root_module?.resources?.find(
    (entry) => entry.address === address,
  );
  const fields = resource.address === clerkSecretAddress ? ["id", "expire_time"] : ["id"];
  for (const field of fields) {
    const attribute = block.attributes?.[field];
    if (
      mask[field] === true &&
      attribute?.optional === true &&
      attribute.computed === true &&
      after[field] == null &&
      source?.expressions &&
      !Object.hasOwn(source.expressions, field)
    ) {
      delete mask[field];
    }
  }
  return configuration(after, block, mask);
}

function permittedRuntime(configurationValue, workload, variables, after) {
  const value = structuredClone(configurationValue);
  const container =
    workload === "migrator"
      ? value.template?.[0]?.template?.[0]?.containers?.[0]
      : value.template?.[0]?.containers?.[0];
  requireSafe(container !== undefined && Array.isArray(container.env));
  const environment = new Map();
  for (const entry of container.env) {
    requireSafe(typeof entry.name === "string" && !environment.has(entry.name));
    environment.set(entry.name, entry.value);
  }
  removeReviewedClerkEnvironment(container, workload, variables.clerk_staff_preview?.value, after);
  const head = variables.migration_head?.value;
  requireSafe(approvedHeads.has(head));
  requireSafe(
    !variables.runtime_migration_head?.value || variables.runtime_migration_head.value === head,
  );
  requireSafe(!variables.api_migration_head?.value || variables.api_migration_head.value === head);
  requireSafe(approvedHeads.has(environment.get("DEPLOYMENT_MIGRATION_HEAD")));
  requireSafe(
    value.labels?.["migration-head"] ===
      environment.get("DEPLOYMENT_MIGRATION_HEAD").replaceAll("_", "-"),
  );
  if (after) {
    requireSafe(container.image === variables[`${workload}_image`].value);
    requireSafe(value.labels?.["git-sha"] === variables.git_commit_sha.value.slice(0, 12));
    for (const [name, expected] of [
      ["DEPLOYMENT_GIT_SHA", variables.git_commit_sha.value],
      ["DEPLOYMENT_TIMESTAMP", variables.deployment_timestamp.value],
      ["DEPLOYMENT_MIGRATION_HEAD", head],
    ])
      requireSafe(environment.get(name) === expected);
    if (["api", "migrator"].includes(workload))
      requireSafe(
        environment.get("DEPLOYMENT_IMAGE_DIGEST") === variables[`${workload}_image`].value,
      );
  }
  const permitted = new Set([
    "DEPLOYMENT_GIT_SHA",
    "DEPLOYMENT_TIMESTAMP",
    "DEPLOYMENT_MIGRATION_HEAD",
  ]);
  if (["api", "migrator"].includes(workload)) permitted.add("DEPLOYMENT_IMAGE_DIGEST");
  if (workload === "worker") {
    const mode = environment.get("AI_JOURNEY_MODE");
    const session = environment.get("AI_JOURNEY_WIDGET_SESSION_ID") ?? "";
    requireSafe(["paused", "booking", "widget_booking"].includes(mode));
    requireSafe(
      typeof session === "string" &&
        (mode === "widget_booking" ? uuid.test(session) : session === ""),
    );
    if (after) {
      requireSafe(mode === variables.ai_journey_mode.value);
      requireSafe(session === variables.ai_journey_widget_session_id.value);
    }
    permitted.add("AI_JOURNEY_MODE");
    permitted.add("AI_JOURNEY_WIDGET_SESSION_ID");
  }
  requireSafe(
    container.env
      .filter((entry) => permitted.has(entry.name))
      .every(
        (entry) =>
          entry.value_source === null ||
          (Array.isArray(entry.value_source) && entry.value_source.length === 0),
      ),
  );
  container.env = container.env
    .filter((entry) => !permitted.has(entry.name))
    .sort((left, right) => left.name.localeCompare(right.name));
  delete container.image;
  delete value.labels["git-sha"];
  delete value.labels["migration-head"];
  return value;
}

export function verifyFullRuntimeConfiguration(plan, providerSchema) {
  requireSafe(Array.isArray(plan.resource_changes) && plan.variables !== null);
  const variables = plan.variables;
  const mode = variables.ai_journey_mode?.value;
  const session = variables.ai_journey_widget_session_id?.value;
  requireSafe(["paused", "booking", "widget_booking"].includes(mode));
  requireSafe(
    typeof session === "string" &&
      (mode === "widget_booking" ? uuid.test(session) : session === ""),
  );
  const schemas =
    providerSchema.provider_schemas?.["registry.terraform.io/hashicorp/google"]?.resource_schemas;
  requireSafe(schemas !== undefined);
  const seen = new Set();
  let managed = 0;
  let changed = 0;
  let clerkCreates = 0;
  let readyMigrator = false;
  for (const resource of plan.resource_changes) {
    if (resource.mode !== "managed") continue;
    requireSafe(resource.provider_name === "registry.terraform.io/hashicorp/google");
    requireSafe(!seen.has(resource.address));
    seen.add(resource.address);
    const block = schemas[resource.type]?.block;
    requireSafe(block !== undefined);
    const change = resource.change;
    const workload = runtimeAddresses.get(resource.address);
    if (change.actions.length === 1 && change.actions[0] === "create") {
      verifyClerkSecretCreation(
        resource,
        clerkSecretCreationConfiguration(plan, resource, block),
        variables,
      );
      clerkCreates++;
      managed++;
      continue;
    }
    const after = configuration(change.after, block, change.after_unknown);
    requireSafe(
      ["update", "no-op"].some(
        (action) => JSON.stringify(change.actions) === JSON.stringify([action]),
      ),
    );
    requireSafe((change.replace_paths ?? []).length === 0);
    const before = configuration(change.before, block);
    if (change.actions[0] === "update") {
      requireSafe(workload !== undefined);
      requireSafe(
        JSON.stringify(canonical(permittedRuntime(before, workload, variables, false))) ===
          JSON.stringify(canonical(permittedRuntime(after, workload, variables, true))),
      );
      changed++;
    } else {
      requireSafe(JSON.stringify(canonical(before)) === JSON.stringify(canonical(after)));
      if (
        workload === "migrator" &&
        (variables.migration_head?.value === "0032_s22_widget_recovery" ||
          variables.migration_head?.value === "0033_first_owner_signup")
      ) {
        permittedRuntime(after, workload, variables, true);
        readyMigrator = true;
      }
    }
    managed++;
  }
  requireSafe(
    (clerkCreates === 0 || clerkCreates === 3) &&
      ((changed === 3 && readyMigrator) ||
        (changed === 4 && variables.migration_head?.value !== "0033_first_owner_signup")) &&
      [...runtimeAddresses.keys()].every((address) => seen.has(address)),
  );
  return { managedResources: managed, changedResources: changed };
}

// Provisioning the Clerk key container must be independent of runtime rollouts.
export function verifyClerkSecretPlan(plan, providerSchema, expectedIssuer) {
  const variables = plan.variables;
  requireSafe(
    typeof expectedIssuer === "string" &&
      /^https:\/\/[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.clerk\.accounts\.dev$/u.test(
        expectedIssuer,
      ) &&
      variables?.clerk_staff_preview?.value?.issuer === expectedIssuer &&
      variables.region?.value === "me-central1" &&
      Array.isArray(plan.resource_changes),
  );
  const schemas =
    providerSchema.provider_schemas?.["registry.terraform.io/hashicorp/google"]?.resource_schemas;
  const creates = new Set();
  for (const resource of plan.resource_changes) {
    const change = resource.change;
    if (JSON.stringify(change.actions) === '["no-op"]') continue;
    if (resource.mode === "data") {
      requireSafe(
        resource.address === "data.google_project.staging" &&
          JSON.stringify(change.actions) === '["read"]',
      );
      continue;
    }
    requireSafe(
      resource.mode === "managed" &&
        resource.provider_name === "registry.terraform.io/hashicorp/google" &&
        !creates.has(resource.address) &&
        JSON.stringify(change.actions) === '["create"]' &&
        schemas?.[resource.type]?.block !== undefined,
    );
    verifyClerkSecretCreation(
      resource,
      clerkSecretCreationConfiguration(plan, resource, schemas[resource.type].block),
      variables,
    );
    creates.add(resource.address);
  }
  requireSafe(creates.size === 3);
  return { managedResources: creates.size, changedResources: 0 };
}

export function verifyClerkPreviewPlan(plan, providerSchema, expectedPreview) {
  const variables = plan.variables;
  const preview = variables?.clerk_staff_preview?.value;
  const head = variables?.migration_head?.value;
  requireSafe(
    Array.isArray(plan.resource_changes) &&
      typeof expectedPreview?.issuer === "string" &&
      /^https:\/\/[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.clerk\.accounts\.dev$/u.test(
        expectedPreview.issuer,
      ) &&
      preview?.issuer === expectedPreview.issuer &&
      (preview.secret_version ?? null) === (expectedPreview.secret_version ?? null) &&
      (preview.secret_version == null || validSecretVersion(preview.secret_version)) &&
      (preview.signup_subject ?? null) === (expectedPreview.signup_subject ?? null) &&
      (preview.signup_subject == null ||
        (validSecretVersion(preview.secret_version) &&
          validSignupSubject(preview.signup_subject))) &&
      (preview.link_organization_id ?? null) === (expectedPreview.link_organization_id ?? null) &&
      (preview.link_organization_id == null ||
        (head === "0034_clerk_first_owner_link" &&
          validSecretVersion(preview.secret_version) &&
          preview.signup_subject == null &&
          typeof preview.link_organization_id === "string" &&
          uuid.test(preview.link_organization_id))) &&
      variables.project_id?.value === "lead-agent-stg-739284" &&
      variables.region?.value === "me-central1" &&
      ["0033_first_owner_signup", "0034_clerk_first_owner_link"].includes(head),
  );
  const block =
    providerSchema.provider_schemas?.["registry.terraform.io/hashicorp/google"]?.resource_schemas
      ?.google_cloud_run_v2_service?.block;
  requireSafe(block !== undefined);
  const changed = new Set();
  let removedSignupSubject = false;
  for (const resource of plan.resource_changes) {
    const change = resource.change;
    if (JSON.stringify(change.actions) === '["no-op"]') continue;
    if (resource.mode === "data") {
      requireSafe(
        resource.address === "data.google_project.staging" &&
          JSON.stringify(change.actions) === '["read"]',
      );
      continue;
    }
    const workload = runtimeAddresses.get(resource.address);
    requireSafe(
      resource.mode === "managed" &&
        resource.type === "google_cloud_run_v2_service" &&
        resource.provider_name === "registry.terraform.io/hashicorp/google" &&
        (workload === "api" || workload === "web") &&
        !changed.has(workload) &&
        JSON.stringify(change.actions) === '["update"]' &&
        (change.replace_paths ?? []).length === 0,
    );
    const before = configuration(change.before, block);
    const after = configuration(change.after, block, change.after_unknown);
    if (workload === "api" && preview.signup_subject == null) {
      removedSignupSubject =
        before.template?.[0]?.containers?.[0]?.env?.some(
          ({ name }) => name === "CLERK_STAFF_PREVIEW_SIGNUP_SUBJECT",
        ) === true;
    }
    requireSafe(
      JSON.stringify(canonical(permittedRuntime(before, workload, variables, false))) ===
        JSON.stringify(canonical(permittedRuntime(after, workload, variables, true))),
    );
    changed.add(workload);
  }
  requireSafe(changed.size === 2 || (removedSignupSubject && changed.size === 1));
  return { managedResources: changed.size, changedResources: changed.size };
}

// Migration-first preparation must leave every other managed configuration intact.
export function verifyMigratorConfiguration(plan, providerSchema) {
  requireSafe(Array.isArray(plan.resource_changes) && plan.variables !== null);
  const variables = {
    ...plan.variables,
    git_commit_sha: plan.variables.migrator_git_commit_sha,
    deployment_timestamp: plan.variables.migrator_deployment_timestamp,
    runtime_migration_head: { value: "" },
    api_migration_head: { value: "" },
  };
  const schemas =
    providerSchema.provider_schemas?.["registry.terraform.io/hashicorp/google"]?.resource_schemas;
  requireSafe(schemas !== undefined);
  const seen = new Set();
  let managed = 0;
  let changed = 0;
  for (const resource of plan.resource_changes) {
    if (resource.mode !== "managed") continue;
    requireSafe(
      resource.provider_name === "registry.terraform.io/hashicorp/google" &&
        !seen.has(resource.address),
    );
    seen.add(resource.address);
    const block = schemas[resource.type]?.block;
    requireSafe(block !== undefined);
    const change = resource.change;
    requireSafe((change.replace_paths ?? []).length === 0);
    const before = configuration(change.before, block);
    const after = configuration(change.after, block, change.after_unknown);
    if (JSON.stringify(change.actions) === '["update"]') {
      requireSafe(resource.address === "google_cloud_run_v2_job.migrator[0]");
      requireSafe(
        JSON.stringify(canonical(permittedRuntime(before, "migrator", variables, false))) ===
          JSON.stringify(canonical(permittedRuntime(after, "migrator", variables, true))),
      );
      changed++;
    } else {
      requireSafe(JSON.stringify(change.actions) === '["no-op"]');
      requireSafe(JSON.stringify(canonical(before)) === JSON.stringify(canonical(after)));
    }
    managed++;
  }
  requireSafe(changed === 1);
  return { managedResources: managed, changedResources: changed };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    requireSafe(
      process.argv[4] === undefined ||
        ["migrator", "clerk-secret", "clerk-preview"].includes(process.argv[4]),
    );
    const plan = JSON.parse(readFileSync(process.argv[2], "utf8"));
    const schema = JSON.parse(readFileSync(process.argv[3], "utf8"));
    if (process.argv[4] === "clerk-secret") {
      const preview = JSON.parse(process.env.TF_VAR_clerk_staff_preview ?? "null");
      requireSafe(preview != null && preview.secret_version == null);
      const result = verifyClerkSecretPlan(plan, schema, preview.issuer);
      console.log(`clerk_secret_plan_creates=${result.managedResources}`);
      console.log("clerk_secret_runtime_changes=0");
    } else if (process.argv[4] === "clerk-preview") {
      const preview = JSON.parse(process.env.TF_VAR_clerk_staff_preview ?? "null");
      requireSafe(
        ["git_commit_sha", "api_image", "web_image", "deployment_timestamp"].every(
          (name) => plan.variables?.[name]?.value === process.env[`TF_VAR_${name}`],
        ),
      );
      const result = verifyClerkPreviewPlan(plan, schema, preview);
      console.log(`clerk_preview_runtime_updates=${result.changedResources}`);
      console.log("clerk_preview_other_changes=0");
    } else {
      const verify =
        process.argv[4] === "migrator"
          ? verifyMigratorConfiguration
          : verifyFullRuntimeConfiguration;
      const result = verify(plan, schema);
      console.log(`full_runtime_configuration_verified=${result.managedResources}`);
      console.log("full_runtime_configurable_unknowns=NONE");
      console.log("full_runtime_unreviewed_configuration_changes=NONE");
    }
  } catch {
    console.error("S22_FULL_RUNTIME_CONFIGURATION_DENIED");
    process.exitCode = 1;
  }
}
