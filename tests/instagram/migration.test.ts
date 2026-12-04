import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { describe, expect, it } from "vitest";

const folder = new URL("../../packages/database/drizzle/", import.meta.url);
const sql = await readFile(new URL("0027_s11_instagram_identity_routing.sql", folder), "utf8");
const widgetRouteSql = await readFile(
  new URL("0031_s22_widget_inbound_route_management.sql", folder),
  "utf8",
);
describe("S11.B migration source invariants (real PostgreSQL proof is separate)", () => {
  it("keeps the shared Telegram-before-Instagram selector on existing identity columns", async () => {
    const telegram = await readFile(
      new URL("../../packages/database/src/repositories/telegram.ts", import.meta.url),
      "utf8",
    );
    const identities = await readFile(
      new URL("../../packages/database/src/schema/customer-records.ts", import.meta.url),
      "utf8",
    );
    expect(identities).not.toContain('"is_primary"');
    expect(telegram).not.toContain("is_primary");
    expect(telegram).toContain("order by created_at asc limit 1");
  });
  it("keeps all 27 historical SQL migrations byte-identical", async () => {
    const names = (await readdir(folder))
      .filter((name) => /^00(?:0[0-9]|1[0-9]|2[0-6])_.*\.sql$/u.test(name))
      .sort();
    expect(names).toHaveLength(27);
    const hash = createHash("sha256");
    for (const name of names) {
      hash.update(name);
      hash.update(await readFile(new URL(name, folder)));
    }
    expect(hash.digest("hex")).toBe(
      "c71cc9181168d470d930b96e9012db840b6f1937c82d8f132518ae0fe2beea87",
    );
  });
  it("has the approved S22 migration head, 52 business tables, and ordered history", async () => {
    const files = (await readdir(folder)).filter((name) => name.endsWith(".sql")).sort();
    expect(files.map((name) => name.slice(0, 4))).toEqual(
      Array.from({ length: 35 }, (_, index) => String(index).padStart(4, "0")),
    );
    expect(files.at(-1)).toBe("0034_clerk_first_owner_link.sql");
    for (const [name, expectedTables] of [
      ["0027", 51],
      ["0028", 51],
      ["0029", 52],
      ["0032", 52],
    ] as const) {
      const snapshot: unknown = JSON.parse(
        await readFile(new URL(`meta/${name}_snapshot.json`, folder), "utf8"),
      );
      if (
        typeof snapshot !== "object" ||
        snapshot === null ||
        !("tables" in snapshot) ||
        typeof snapshot.tables !== "object" ||
        snapshot.tables === null
      )
        throw new Error("Invalid snapshot");
      expect(Object.keys(snapshot.tables)).toHaveLength(expectedTables);
    }
    const journal: unknown = JSON.parse(
      await readFile(new URL("meta/_journal.json", folder), "utf8"),
    );
    if (
      typeof journal !== "object" ||
      journal === null ||
      !("entries" in journal) ||
      !Array.isArray(journal.entries)
    )
      throw new Error("Invalid journal");
    expect(journal.entries).toHaveLength(35);
    let previous = -1;
    const entries: readonly unknown[] = journal.entries;
    for (const [index, entry] of entries.entries()) {
      if (
        typeof entry !== "object" ||
        entry === null ||
        !("idx" in entry) ||
        entry.idx !== index ||
        !("tag" in entry) ||
        typeof entry.tag !== "string" ||
        !("when" in entry) ||
        typeof entry.when !== "number"
      )
        throw new Error("Invalid migration time");
      expect(`${entry.tag}.sql`).toBe(files[index]);
      expect(entry.when).toBeGreaterThan(previous);
      previous = entry.when;
    }
  });
  it("adds only narrow runtime Widget route functions without direct table access", () => {
    expect(widgetRouteSql.match(/CREATE FUNCTION app\./gu)).toHaveLength(2);
    expect(widgetRouteSql.match(/SECURITY DEFINER/gu)).toHaveLength(2);
    expect(widgetRouteSql.match(/SET search_path = pg_catalog/gu)).toHaveLength(2);
    expect(widgetRouteSql).toContain("channel_type = 'widget'");
    expect(widgetRouteSql).toContain("route_type = 'widget_key'");
    expect(widgetRouteSql).toContain("TO lead_agent_runtime");
    expect(widgetRouteSql).toContain("FROM PUBLIC, lead_agent_ingress");
    expect(widgetRouteSql).not.toMatch(
      /GRANT\s+(?:SELECT|INSERT|UPDATE|DELETE).*lead_agent_runtime|input_organization/isu,
    );
  });
  it("expands only the finite route and identity vocabulary and preserves same-tenant enforcement", () => {
    expect(sql).toContain("'widget_key', 'telegram_webhook', 'instagram_webhook'");
    expect(sql).toContain(
      "'widget_participant', 'telegram_user', 'instagram_user', 'phone', 'email'",
    );
    expect(sql).toContain(
      '"identity_type" <> \'instagram_user\' or "contact_identities"."channel_connection_id" is not null',
    );
    expect(sql).not.toMatch(
      /CREATE TABLE|DROP TABLE|CREATE TRIGGER|DISABLE ROW LEVEL|NO FORCE|input_organization|input_channel_type/iu,
    );
  });
  it("preserves the minimum exact resolver and adds only three IG-only definer mutations", () => {
    expect(sql.match(/CREATE FUNCTION app\./gu)).toHaveLength(3);
    expect(sql.match(/SECURITY DEFINER/gu)).toHaveLength(4);
    expect(sql.match(/SET search_path = pg_catalog/gu)).toHaveLength(4);
    expect(sql).toContain("CREATE OR REPLACE FUNCTION app.resolve_inbound_route");
    expect(sql).toContain("ROWS 1");
    expect(sql).toContain("STABLE");
    expect(sql).toContain("STRICT");
    expect(sql.match(/tenant_id uuid := app.current_organization_id\(\)/gu)).toHaveLength(3);
    expect(sql).toContain("channel_type = 'instagram'");
    expect(sql).toContain("route_key_hash = input_expected_route_key_hash");
    expect(sql).toContain("EXCEPTION WHEN unique_violation");
    expect(sql).not.toMatch(
      /EXECUTE\s+(?:format|pg_catalog)|GRANT\s+lead_agent_inbound_route_definer\s+TO\s+lead_agent_(?:runtime|ingress)/iu,
    );
    expect(sql.match(/OWNER TO lead_agent_inbound_route_definer/gu)).toHaveLength(3);
    expect(sql).toContain("FROM PUBLIC, lead_agent_runtime, lead_agent_ingress");
    expect(sql).toContain("FROM PUBLIC, lead_agent_ingress");
    expect(
      sql.indexOf("GRANT EXECUTE ON FUNCTION app.create_instagram_inbound_route"),
    ).toBeGreaterThan(sql.indexOf("ALTER FUNCTION app.create_instagram_inbound_route"));
  });
  it("bounds ownership transfer privileges while preserving role administration", () => {
    const nonInheritedIndex = sql.indexOf(
      "GRANT lead_agent_inbound_route_definer TO CURRENT_USER WITH INHERIT FALSE",
    );
    const setGrantIndex = sql.lastIndexOf(
      "GRANT lead_agent_inbound_route_definer TO CURRENT_USER WITH SET TRUE",
    );
    const grantIndex = sql.indexOf(
      "GRANT USAGE, CREATE ON SCHEMA app TO lead_agent_inbound_route_definer",
    );
    const firstOwnerIndex = sql.indexOf("OWNER TO lead_agent_inbound_route_definer");
    const lastOwnerIndex = sql.lastIndexOf("OWNER TO lead_agent_inbound_route_definer");
    const revokeIndex = sql.indexOf(
      "REVOKE CREATE ON SCHEMA app FROM lead_agent_inbound_route_definer",
    );
    const setRevokeIndex = sql.indexOf(
      "GRANT lead_agent_inbound_route_definer TO CURRENT_USER WITH SET FALSE",
    );
    expect(nonInheritedIndex).toBeGreaterThanOrEqual(0);
    expect(setGrantIndex).toBeGreaterThan(nonInheritedIndex);
    expect(grantIndex).toBeGreaterThan(setGrantIndex);
    expect(firstOwnerIndex).toBeGreaterThan(grantIndex);
    expect(revokeIndex).toBeGreaterThan(lastOwnerIndex);
    expect(setRevokeIndex).toBeGreaterThan(revokeIndex);
  });
  it("keeps repository routing behind the narrow functions and uses only existing identity columns", async () => {
    const repository = await readFile(
      new URL("../../packages/database/src/repositories/instagram.ts", import.meta.url),
      "utf8",
    );
    expect(repository).not.toMatch(
      /(?:insert into|update|delete from|from|join)\s+(?:public\.)?inbound_routes|is_primary/iu,
    );
    for (const name of ["create", "rotate", "disable"])
      expect(repository).toContain(`app.${name}_instagram_inbound_route`);
    expect(repository).toContain("identity_type='instagram_user'");
    expect(repository).toContain("organization_id=$1");
  });
  it("allows ContactIdentityAdded V2 without allowing arbitrary V2 event vocabulary", () => {
    expect(sql).toContain("'lead.reopened', 'contact.identity_added'");
    expect(sql).toContain(
      "\"event_type\" not in ('lead.reopened', 'contact.identity_added') and \"outbox_events\".\"schema_version\" = '1'",
    );
  });
});
