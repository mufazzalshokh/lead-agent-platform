import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import {
  verifyClerkPreviewPlan,
  verifyClerkSecretPlan,
  verifyFullRuntimeConfiguration,
  verifyMigratorConfiguration,
} from "./s22-full-runtime-config-check.mjs";

const provider = "registry.terraform.io/hashicorp/google";
const sessionId = "01923456-1234-7123-8123-123456789abc";
const optional = { type: "string", optional: true };
const required = { type: "string", required: true };
const nested = (block) => ({ nesting_mode: "list", block });
const environment = {
  attributes: { name: required, value: optional },
  block_types: {
    value_source: nested({
      block_types: {
        secret_key_ref: nested({ attributes: { secret: required, version: required } }),
      },
    }),
  },
};
const container = {
  attributes: { image: required, args: { type: ["list", "string"], optional: true } },
  block_types: {
    env: nested(environment),
    resources: nested({
      attributes: {
        limits: { type: ["map", "string"], optional: true },
      },
    }),
  },
};
const template = {
  attributes: { service_account: optional },
  block_types: {
    containers: nested(container),
    vpc_access: nested({
      attributes: {
        egress: optional,
      },
    }),
  },
};
const top = {
  attributes: {
    name: required,
    labels: { type: ["map", "string"], optional: true },
    latest_revision: { type: "string", computed: true },
    optional_computed: { type: "string", optional: true, computed: true },
  },
  block_types: { template: nested(template) },
};
const job = {
  ...top,
  block_types: {
    template: nested({
      block_types: {
        template: nested(template),
      },
    }),
  },
};
const schema = {
  provider_schemas: {
    [provider]: {
      resource_schemas: {
        google_cloud_run_v2_service: { block: top },
        google_cloud_run_v2_worker_pool: { block: top },
        google_cloud_run_v2_job: { block: job },
        google_sql_database_instance: { block: { attributes: { name: required, tier: optional } } },
        google_secret_manager_secret: {
          block: {
            attributes: {
              project: required,
              secret_id: required,
              id: { ...optional, computed: true },
              expire_time: { ...optional, computed: true },
              ttl: optional,
            },
            block_types: {
              replication: nested({
                block_types: {
                  user_managed: nested({
                    block_types: { replicas: nested({ attributes: { location: required } }) },
                  }),
                },
              }),
            },
          },
        },
        google_secret_manager_secret_iam_member: {
          block: {
            attributes: {
              project: required,
              secret_id: required,
              role: required,
              member: required,
            },
          },
        },
      },
    },
  },
};
const addresses = {
  api: "google_cloud_run_v2_service.api[0]",
  web: "google_cloud_run_v2_service.web[0]",
  worker: "google_cloud_run_v2_worker_pool.worker[0]",
  migrator: "google_cloud_run_v2_job.migrator[0]",
};
const getContainer = (value, workload = "worker") =>
  workload === "migrator"
    ? value.template[0].template[0].containers[0]
    : value.template[0].containers[0];
const findChange = (plan, workload = "worker") =>
  plan.resource_changes.find((resource) => resource.address === addresses[workload]).change;

function fixture(mode = "widget_booking") {
  const commit = "a".repeat(40);
  const timestamp = "2026-10-08T06:00:00Z";
  const variables = Object.fromEntries(
    Object.keys(addresses).map((workload) => [
      `${workload}_image`,
      { value: `image/${workload}@sha256:${"a".repeat(64)}` },
    ]),
  );
  Object.assign(variables, {
    git_commit_sha: { value: commit },
    deployment_timestamp: { value: timestamp },
    migration_head: { value: "0031_s22_widget_inbound_route_management" },
    ai_journey_mode: { value: mode },
    ai_journey_widget_session_id: { value: mode === "widget_booking" ? sessionId : "" },
  });
  const resource_changes = Object.entries(addresses).map(([workload, address]) => {
    const env = [
      { name: "DEPLOYMENT_GIT_SHA", value: "b".repeat(40) },
      { name: "DEPLOYMENT_TIMESTAMP", value: "2026-10-07T20:22:40Z" },
      { name: "DEPLOYMENT_MIGRATION_HEAD", value: "0031_s22_widget_inbound_route_management" },
      {
        name: "DATABASE_URL",
        value: null,
        value_source: [{ secret_key_ref: [{ secret: "worker-db", version: "latest" }] }],
      },
    ];
    if (["api", "migrator"].includes(workload))
      env.push({ name: "DEPLOYMENT_IMAGE_DIGEST", value: "old-image" });
    if (workload === "worker") env.push({ name: "AI_JOURNEY_MODE", value: "booking" });
    const inner = {
      service_account: `${workload}@staging.example`,
      vpc_access: [{ egress: "PRIVATE_RANGES_ONLY" }],
      containers: [
        {
          image: "old-image",
          args: [],
          env,
          resources: [{ limits: { cpu: "1", memory: "512Mi" } }],
        },
      ],
    };
    const before = {
      name: workload,
      labels: {
        "git-sha": "b".repeat(12),
        "migration-head": "0031-s22-widget-inbound-route-management",
        environment: "staging",
      },
      latest_revision: "old-revision",
      optional_computed: "stable-provider-default",
      template: workload === "migrator" ? [{ template: [inner] }] : [inner],
    };
    const after = structuredClone(before);
    after.labels["git-sha"] = commit.slice(0, 12);
    after.latest_revision = null;
    const afterContainer = getContainer(after, workload);
    afterContainer.image = variables[`${workload}_image`].value;
    for (const entry of afterContainer.env) {
      if (entry.name === "DEPLOYMENT_GIT_SHA") entry.value = commit;
      if (entry.name === "DEPLOYMENT_TIMESTAMP") entry.value = timestamp;
      if (entry.name === "DEPLOYMENT_IMAGE_DIGEST") entry.value = afterContainer.image;
      if (entry.name === "AI_JOURNEY_MODE") entry.value = mode;
    }
    if (workload === "worker" && mode === "widget_booking")
      afterContainer.env.push({ name: "AI_JOURNEY_WIDGET_SESSION_ID", value: sessionId });
    return {
      address,
      mode: "managed",
      provider_name: provider,
      type: address.split(".")[0],
      change: {
        actions: ["update"],
        before,
        after,
        after_unknown: { latest_revision: true },
        replace_paths: [],
      },
    };
  });
  resource_changes.push({
    address: "google_sql_database_instance.staging",
    mode: "managed",
    provider_name: provider,
    type: "google_sql_database_instance",
    change: {
      actions: ["no-op"],
      before: { name: "staging", tier: "db-f1-micro" },
      after: { name: "staging", tier: "db-f1-micro" },
      after_unknown: {},
      replace_paths: [],
    },
  });
  return { variables, resource_changes };
}
const denied = (plan) =>
  assert.throws(
    () => verifyFullRuntimeConfiguration(plan, schema),
    /S22_FULL_RUNTIME_CONFIGURATION_DENIED/u,
  );
const recoveryFixture = (head = "0032_s22_widget_recovery") => {
  const plan = fixture();
  plan.variables.migration_head.value = head;
  for (const workload of Object.keys(addresses)) {
    const value = findChange(plan, workload).after;
    value.labels["migration-head"] = head.replaceAll("_", "-");
    getContainer(value, workload).env.find(
      (entry) => entry.name === "DEPLOYMENT_MIGRATION_HEAD",
    ).value = head;
  }
  return plan;
};

const clerkPreviewIssuer = "https://synthetic-staging.clerk.accounts.dev";
const clerkPreviewSecret = "lead-agent-staging-clerk-staff-secret-key";

function clerkPreviewFixture(head = "0033_first_owner_signup") {
  const plan = recoveryFixture(head);
  const migrator = findChange(plan, "migrator");
  migrator.actions = ["no-op"];
  migrator.before = structuredClone(migrator.after);
  migrator.after_unknown = {};
  plan.variables.clerk_staff_preview = {
    value: { issuer: clerkPreviewIssuer, secret_version: "2" },
  };
  for (const workload of ["api", "web"]) {
    getContainer(findChange(plan, workload).after, workload).env.push(
      workload === "api"
        ? { name: "CLERK_ISSUER", value: clerkPreviewIssuer }
        : {
            name: "CLERK_PUBLISHABLE_KEY",
            value: `pk_test_${Buffer.from("synthetic-staging.clerk.accounts.dev$").toString("base64")}`,
          },
      { name: "CLERK_STAFF_SIGN_IN_PREVIEW_ONLY", value: "true" },
      {
        name: "CLERK_SECRET_KEY",
        value: null,
        value_source: [{ secret_key_ref: [{ secret: clerkPreviewSecret, version: "2" }] }],
      },
    );
  }
  return plan;
}

test("allows the exact Clerk preview on API and Web only", () => {
  assert.equal(verifyFullRuntimeConfiguration(clerkPreviewFixture(), schema).changedResources, 3);
  const worker = clerkPreviewFixture();
  getContainer(findChange(worker).after).env.push({
    name: "CLERK_ISSUER",
    value: clerkPreviewIssuer,
  });
  denied(worker);

  const mutableVersion = clerkPreviewFixture();
  const api = getContainer(findChange(mutableVersion, "api").after, "api");
  api.env.find(
    ({ name }) => name === "CLERK_SECRET_KEY",
  ).value_source[0].secret_key_ref[0].version = "latest";
  denied(mutableVersion);

  const wrongMode = clerkPreviewFixture();
  getContainer(findChange(wrongMode, "web").after, "web").env.find(
    ({ name }) => name === "CLERK_STAFF_SIGN_IN_PREVIEW_ONLY",
  ).value = "false";
  denied(wrongMode);
});

test("requires two isolated Clerk preview runtime updates and the exact pinned version", () => {
  const plan = clerkPreviewFixture();
  plan.variables.project_id = { value: "lead-agent-stg-739284" };
  plan.variables.region = { value: "me-central1" };
  const required = plan.variables.clerk_staff_preview.value;
  assert.throws(
    () => verifyClerkPreviewPlan(plan, schema, required),
    /S22_FULL_RUNTIME_CONFIGURATION_DENIED/u,
  );
  const worker = findChange(plan, "worker");
  worker.actions = ["no-op"];
  worker.after = structuredClone(worker.before);
  worker.after_unknown = {};
  assert.equal(verifyClerkPreviewPlan(plan, schema, required).changedResources, 2);
  assert.throws(
    () => verifyClerkPreviewPlan(plan, schema, { ...required, secret_version: "3" }),
    /S22_FULL_RUNTIME_CONFIGURATION_DENIED/u,
  );
  getContainer(findChange(plan, "api").after, "api").resources[0].limits.memory = "1Gi";
  assert.throws(
    () => verifyClerkPreviewPlan(plan, schema, required),
    /S22_FULL_RUNTIME_CONFIGURATION_DENIED/u,
  );
});

test("limits the disposable signup setting to the exact approved API subject", () => {
  const plan = clerkPreviewFixture();
  plan.variables.project_id = { value: "lead-agent-stg-739284" };
  plan.variables.region = { value: "me-central1" };
  const worker = findChange(plan, "worker");
  worker.actions = ["no-op"];
  worker.after = structuredClone(worker.before);
  worker.after_unknown = {};
  const preview = plan.variables.clerk_staff_preview.value;
  preview.signup_subject = "user_DisposableFixture";
  const setting = { name: "CLERK_STAFF_PREVIEW_SIGNUP_SUBJECT", value: preview.signup_subject };
  const api = findChange(plan, "api");
  const web = findChange(plan, "web");
  getContainer(api.after, "api").env.push(setting);
  assert.equal(verifyClerkPreviewPlan(plan, schema, preview).changedResources, 2);
  assert.throws(
    () => verifyClerkPreviewPlan(plan, schema, { ...preview, signup_subject: "user_OtherFixture" }),
    /S22_FULL_RUNTIME_CONFIGURATION_DENIED/u,
  );
  getContainer(web.after, "web").env.push(setting);
  assert.throws(
    () => verifyClerkPreviewPlan(plan, schema, preview),
    /S22_FULL_RUNTIME_CONFIGURATION_DENIED/u,
  );
  getContainer(web.after, "web").env.pop();

  api.before = structuredClone(api.after);
  getContainer(api.after, "api").env.pop();
  web.actions = ["no-op"];
  web.before = structuredClone(web.after);
  web.after_unknown = {};
  delete preview.signup_subject;
  assert.equal(verifyClerkPreviewPlan(plan, schema, preview).changedResources, 1);
});

test("allows only initial provisioning for the two private Clerk secret readers", () => {
  const plan = clerkPreviewFixture();
  for (const workload of ["api", "web"]) {
    const container = getContainer(findChange(plan, workload).after, workload);
    container.env = container.env.filter(({ name }) => !name.startsWith("CLERK_"));
  }
  plan.variables.clerk_staff_preview.value.secret_version = null;
  const project = "lead-agent-stg-739284";
  const region = "me-central1";
  plan.variables.project_id = { value: project };
  plan.variables.region = { value: region };
  const secret = { project, secret_id: clerkPreviewSecret };
  const create = (address, after) => ({
    address,
    mode: "managed",
    provider_name: provider,
    type: address.split(".")[0],
    change: { actions: ["create"], before: null, after, after_unknown: {}, replace_paths: [] },
  });
  plan.resource_changes.push(
    create("google_secret_manager_secret.clerk_staff_preview[0]", {
      ...secret,
      replication: [{ user_managed: [{ replicas: [{ location: region }] }] }],
    }),
    ...["api", "web"].map((name) =>
      create(`google_secret_manager_secret_iam_member.clerk_staff_preview["${name}"]`, {
        ...secret,
        role: "roles/secretmanager.secretAccessor",
        member: `serviceAccount:lead-agent-staging-${name}@${project}.iam.gserviceaccount.com`,
      }),
    ),
  );
  assert.equal(verifyFullRuntimeConfiguration(plan, schema).changedResources, 3);
  const secretOnly = structuredClone(plan);
  secretOnly.resource_changes = secretOnly.resource_changes.filter(
    ({ change }) => change.actions[0] !== "update",
  );
  assert.deepEqual(verifyClerkSecretPlan(secretOnly, schema, clerkPreviewIssuer), {
    managedResources: 3,
    changedResources: 0,
  });
  assert.throws(
    () => verifyClerkSecretPlan(plan, schema, clerkPreviewIssuer),
    /S22_FULL_RUNTIME_CONFIGURATION_DENIED/u,
  );
  assert.throws(
    () => verifyClerkSecretPlan(secretOnly, schema, "https://wrong.clerk.accounts.dev"),
    /S22_FULL_RUNTIME_CONFIGURATION_DENIED/u,
  );
  const computed = structuredClone(secretOnly);
  const container = computed.resource_changes.find(
    ({ address }) => address === "google_secret_manager_secret.clerk_staff_preview[0]",
  );
  container.change.after_unknown = { id: true, expire_time: true };
  computed.configuration = {
    root_module: {
      resources: [
        {
          address: "google_secret_manager_secret.clerk_staff_preview",
          expressions: { secret_id: { constant_value: clerkPreviewSecret } },
        },
      ],
    },
  };
  assert.equal(verifyClerkSecretPlan(computed, schema, clerkPreviewIssuer).managedResources, 3);
  computed.configuration.root_module.resources[0].expressions.expire_time = {
    references: ["var.unreviewed_expiry"],
  };
  assert.throws(
    () => verifyClerkSecretPlan(computed, schema, clerkPreviewIssuer),
    /S22_FULL_RUNTIME_CONFIGURATION_DENIED/u,
  );
  plan.resource_changes.at(-1).change.after.member = "allUsers";
  denied(plan);
});

test("the existing-owner pilot requires the new head and the same exact clinic on API and Web", () => {
  const head = "0034_clerk_first_owner_link";
  const organization = "0193f1a8-7f65-7c28-a434-a10796c46299";
  const plan = clerkPreviewFixture(head);
  plan.variables.project_id = { value: "lead-agent-stg-739284" };
  plan.variables.region = { value: "me-central1" };
  const worker = findChange(plan, "worker");
  worker.actions = ["no-op"];
  worker.after = structuredClone(worker.before);
  worker.after_unknown = {};
  const preview = plan.variables.clerk_staff_preview.value;
  preview.link_organization_id = organization;
  const name = "CLERK_STAFF_PREVIEW_LINK_ORGANIZATION_ID";
  const api = getContainer(findChange(plan, "api").after, "api");
  const web = getContainer(findChange(plan, "web").after, "web");
  api.env.push({ name, value: organization });
  web.env.push({ name, value: organization });
  assert.equal(verifyClerkPreviewPlan(plan, schema, preview).changedResources, 2);

  web.env.at(-1).value = "0193f1a8-7f65-7c28-a434-a10796c46298";
  assert.throws(
    () => verifyClerkPreviewPlan(plan, schema, preview),
    /S22_FULL_RUNTIME_CONFIGURATION_DENIED/u,
  );
  web.env.at(-1).value = organization;
  plan.variables.migration_head.value = "0033_first_owner_signup";
  assert.throws(
    () => verifyClerkPreviewPlan(plan, schema, preview),
    /S22_FULL_RUNTIME_CONFIGURATION_DENIED/u,
  );
});

test("allows reviewed recovery head with exact migration labels and all other configuration preserved", () => {
  assert.equal(verifyFullRuntimeConfiguration(recoveryFixture(), schema).changedResources, 4);
});
test("migration-first plan changes only the migrator and preserves the old application provenance", () => {
  const plan = recoveryFixture();
  plan.variables.migrator_git_commit_sha = plan.variables.git_commit_sha;
  plan.variables.migrator_deployment_timestamp = plan.variables.deployment_timestamp;
  for (const workload of ["api", "web", "worker"]) {
    const change = findChange(plan, workload);
    change.after = structuredClone(change.before);
    change.actions = ["no-op"];
    change.after_unknown = {};
  }
  assert.equal(verifyMigratorConfiguration(plan, schema).changedResources, 1);
  const assertDenied = (candidate) =>
    assert.throws(
      () => verifyMigratorConfiguration(candidate, schema),
      /S22_FULL_RUNTIME_CONFIGURATION_DENIED/u,
    );
  for (const workload of ["api", "web", "worker"]) {
    const candidate = structuredClone(plan);
    getContainer(findChange(candidate, workload).after, workload).image = "unreviewed";
    assertDenied(candidate);
  }
  const credentials = structuredClone(plan);
  getContainer(findChange(credentials, "migrator").after, "migrator").env.push({
    name: "UNREVIEWED_FLAG",
    value: "enabled",
  });
  assertDenied(credentials);
  const unknown = structuredClone(plan);
  findChange(unknown, "migrator").after_unknown = { template: true };
  assertDenied(unknown);
});
test("allows three application updates only when the recovery migrator is already exactly deployed", () => {
  const plan = recoveryFixture();
  const migrator = findChange(plan, "migrator");
  migrator.after.latest_revision = "ready-migrator";
  migrator.before = structuredClone(migrator.after);
  migrator.actions = ["no-op"];
  migrator.after_unknown = {};
  assert.equal(verifyFullRuntimeConfiguration(plan, schema).changedResources, 3);
  getContainer(migrator.after, "migrator").image = "wrong-image";
  migrator.before = structuredClone(migrator.after);
  denied(plan);
});
test("requires the exact preinstalled migrator before allowing 0033 application updates", () => {
  const plan = recoveryFixture("0033_first_owner_signup");
  denied(plan);
  const migrator = findChange(plan, "migrator");
  migrator.before = structuredClone(migrator.after);
  migrator.actions = ["no-op"];
  migrator.after_unknown = {};
  assert.equal(verifyFullRuntimeConfiguration(plan, schema).changedResources, 3);
  getContainer(migrator.after, "migrator").env.find(
    (entry) => entry.name === "DEPLOYMENT_MIGRATION_HEAD",
  ).value = "0032_s22_widget_recovery";
  migrator.before = structuredClone(migrator.after);
  denied(plan);
});
test("rejects arbitrary heads, misleading migration labels, inconsistent packaged heads and other missing updates", () => {
  for (const mutate of [
    (plan) => {
      plan.variables.migration_head.value = "0033_unreviewed";
    },
    (plan) => {
      findChange(plan, "api").after.labels["migration-head"] =
        "0031-s22-widget-inbound-route-management";
    },
    (plan) => {
      plan.variables.api_migration_head = { value: "0031_s22_widget_inbound_route_management" };
    },
    (plan) => {
      plan.variables.runtime_migration_head = { value: "0031_s22_widget_inbound_route_management" };
    },
    (plan) => {
      const change = findChange(plan, "web");
      change.before = structuredClone(change.after);
      change.actions = ["no-op"];
    },
  ]) {
    const plan = recoveryFixture();
    mutate(plan);
    denied(plan);
  }
});

test("allows only exact all-runtime provenance/images and reviewed Widget mode/session changes", () => {
  assert.deepEqual(verifyFullRuntimeConfiguration(fixture(), schema), {
    managedResources: 5,
    changedResources: 4,
  });
  for (const mode of ["paused", "booking"])
    assert.equal(verifyFullRuntimeConfiguration(fixture(mode), schema).changedResources, 4);
});
test("preserves configured secrets, memory, networks, commands, labels, and arbitrary environment", () => {
  for (const mutate of [
    (value) => {
      getContainer(value).env.find(
        (entry) => entry.name === "DATABASE_URL",
      ).value_source[0].secret_key_ref[0].secret = "other-secret";
    },
    (value) => {
      getContainer(value).resources[0].limits.memory = "1Gi";
    },
    (value) => {
      value.template[0].vpc_access[0].egress = "ALL_TRAFFIC";
    },
    (value) => {
      getContainer(value).args = ["run-other-command"];
    },
    (value) => {
      value.labels.environment = "other";
    },
    (value) => {
      getContainer(value).env.push({ name: "UNREVIEWED_FLAG", value: "enabled" });
    },
    (value) => {
      value.optional_computed = "changed-provider-default";
    },
  ]) {
    const plan = fixture();
    mutate(findChange(plan).after);
    denied(plan);
  }
});
test("rejects wrong, duplicate, absent, or inactive Widget session binding and wrong mode", () => {
  for (const mutate of [
    (env) => {
      env.find((entry) => entry.name === "AI_JOURNEY_WIDGET_SESSION_ID").value =
        "01923456-1234-7123-8123-123456789abd";
    },
    (env) => {
      env.push({ name: "AI_JOURNEY_WIDGET_SESSION_ID", value: sessionId });
    },
    (env) => {
      env.splice(
        env.findIndex((entry) => entry.name === "AI_JOURNEY_WIDGET_SESSION_ID"),
        1,
      );
    },
    (env) => {
      env.find((entry) => entry.name === "AI_JOURNEY_MODE").value = "booking";
    },
    (env) => {
      env.find((entry) => entry.name === "AI_JOURNEY_WIDGET_SESSION_ID").value_source = [
        { secret_key_ref: [{ secret: "unreviewed-binding", version: "latest" }] },
      ];
    },
  ]) {
    const plan = fixture();
    mutate(getContainer(findChange(plan).after).env);
    denied(plan);
  }
  const inactive = fixture("booking");
  getContainer(findChange(inactive).after).env.push({
    name: "AI_JOURNEY_WIDGET_SESSION_ID",
    value: sessionId,
  });
  denied(inactive);
  const wrongVersion = fixture();
  wrongVersion.variables.ai_journey_widget_session_id.value = sessionId.replace("-7123-", "-4123-");
  getContainer(findChange(wrongVersion).after).env.find(
    (entry) => entry.name === "AI_JOURNEY_WIDGET_SESSION_ID",
  ).value = wrongVersion.variables.ai_journey_widget_session_id.value;
  denied(wrongVersion);
});
test("binds each after image/provenance and excludes session variables from other workloads", () => {
  for (const workload of Object.keys(addresses)) {
    const plan = fixture();
    getContainer(findChange(plan, workload).after, workload).image = "unapproved-image";
    denied(plan);
  }
  for (const name of ["DEPLOYMENT_GIT_SHA", "DEPLOYMENT_TIMESTAMP", "DEPLOYMENT_MIGRATION_HEAD"]) {
    const plan = fixture();
    getContainer(findChange(plan, "api").after, "api").env.find(
      (entry) => entry.name === name,
    ).value = "wrong";
    denied(plan);
  }
  const apiSession = fixture();
  getContainer(findChange(apiSession, "api").after, "api").env.push({
    name: "AI_JOURNEY_WIDGET_SESSION_ID",
    value: sessionId,
  });
  denied(apiSession);
  const webDigest = fixture();
  getContainer(findChange(webDigest, "web").after, "web").env.push({
    name: "DEPLOYMENT_IMAGE_DIGEST",
    value: "unexpected-new-env",
  });
  denied(webDigest);
});
test("rejects configurable unknowns while allowing computed-only revision unknowns", () => {
  for (const after_unknown of [
    { template: [{ containers: [{ env: true }] }] },
    { template: [{ containers: [{ resources: [{ limits: true }] }] }] },
    { optional_computed: true },
  ]) {
    const plan = fixture();
    findChange(plan).after_unknown = after_unknown;
    denied(plan);
  }
});
test("rejects unrelated/no-op drift, replacement, creation, duplicate, missing, and foreign-provider resources", () => {
  for (const mutate of [
    (plan) => {
      plan.resource_changes.at(-1).change.after.tier = "larger-tier";
    },
    (plan) => {
      plan.resource_changes.at(-1).change.actions = ["update"];
    },
    (plan) => {
      findChange(plan).replace_paths = [["name"]];
    },
    (plan) => {
      findChange(plan).actions = ["delete", "create"];
    },
    (plan) => {
      findChange(plan).actions = ["create"];
    },
    (plan) => {
      plan.resource_changes.push(structuredClone(plan.resource_changes[0]));
    },
    (plan) => {
      plan.resource_changes.splice(0, 1);
    },
    (plan) => {
      plan.resource_changes[0].provider_name = "unapproved/provider";
    },
  ]) {
    const plan = fixture();
    mutate(plan);
    denied(plan);
  }
});
test("finite CLI failure never dumps the input", () => {
  const result = spawnSync(
    process.execPath,
    [".github/scripts/s22-full-runtime-config-check.mjs", "package.json", "package.json"],
    {
      encoding: "utf8",
      timeout: 5000,
    },
  );
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.equal(result.stderr.trim(), "S22_FULL_RUNTIME_CONFIGURATION_DENIED");
});
