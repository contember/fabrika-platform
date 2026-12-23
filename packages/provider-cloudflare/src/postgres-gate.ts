// No imports: the release script loads this module to assert the gate (`release:validate`).

/**
 * The first framework release whose generated Cloudflare entry runs an application on Postgres through Hyperdrive
 * (`cloudflare-postgres`, ADR-0065). Control refuses a Postgres environment whose application pins an older release,
 * because its entry would run on the Durable Object's SQLite while the platform migrates Postgres. The release process
 * sets it to the release that ships that entry, and the gate must not name a release tagged without it.
 */
export const POSTGRES_DATABASE_SINCE = '0.9.0-dev.112'
