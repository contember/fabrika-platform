// No imports: the release script loads this module to assert the gate (`release:validate`).

/**
 * The first framework release whose application runs on Postgres through Hyperdrive on Cloudflare (ADR-0065): its
 * `@fabrika/app/cloudflare-postgres` entry and job object, and the CLI's `fabrika app build --database=postgres`.
 * Control and the deploy refuse a Postgres environment whose application pins an older release, because its entry
 * would run on the Durable Object's SQLite while the platform migrates Postgres. `release:validate` refuses a release at
 * or above it whose framework source lacks that runtime, and the gate naming a release tagged without it.
 */
export const POSTGRES_DATABASE_SINCE = '0.9.0-dev.112'
