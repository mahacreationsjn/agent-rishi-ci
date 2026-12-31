/**
 * The full SQLite schema (§6): one barrel over every `schema-*.ts` file. drizzle-kit reads the
 * `schema-*.ts` files directly (drizzle.config.ts); the app imports tables from here, and
 * `test/schema-barrel.test.ts` keeps this list complete.
 */
export * from "./schema-automations";
export * from "./schema-connections";
export * from "./schema-core";
export * from "./schema-execution";
export * from "./schema-factory";
export * from "./schema-folder-sync";
export * from "./schema-github";
export * from "./schema-memories";
export * from "./schema-orchestration";
export * from "./schema-ownership";
export * from "./schema-role-models";
export * from "./schema-runners";
export * from "./schema-search";
export * from "./schema-teams";
export * from "./schema-usage";
export * from "./schema-vault";
