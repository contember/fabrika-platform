// No imports: the release script loads this module to assert the gate (`release:validate`).

/**
 * The first framework release whose application runs on Postgres through Hyperdrive on Cloudflare (ADR-0065): its
 * `@fabrika/app/cloudflare-postgres` entry and job object, and the CLI's `fabrika app build --database=postgres`.
 * Control and the deploy refuse a Postgres environment whose application pins an older release, because its entry
 * would run on the Durable Object's SQLite while the platform migrates Postgres. `release:validate` refuses a release at
 * or above it whose framework source lacks that runtime, a release below it that already holds it, and the gate naming a
 * release tagged without it.
 */
export const POSTGRES_DATABASE_SINCE = '0.9.0-dev.113'

/**
 * The first release whose Control and runner read the access snapshot's `storage: 'postgres'` and `provisioningSecret`
 * without writing them, and whose Control refuses a candidate whose storage differs from the publication: the first of
 * the two releases of the road. A platform rolled back from `POSTGRES_DATABASE_SINCE` lands on a release below it, so
 * `release:validate` refuses this gate unless it sorts strictly below `POSTGRES_DATABASE_SINCE`, a release at or above it
 * whose source lacks the reading, and the gate naming a release tagged without it.
 */
export const STORAGE_FIELD_SINCE = '0.9.0-dev.111'
