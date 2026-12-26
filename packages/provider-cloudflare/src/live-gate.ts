// No imports: the release script loads this module to assert the gate (`release:validate`).

/**
 * The first framework release whose generated Cloudflare entries export `FabrikaLiveObject`, the hub of an environment's
 * live connections (ADR-0105). From it every contract application's Worker carries the `v0003` migration that creates
 * the class, so a release at or above it must ship the class, and the gate must not name a release tagged without it.
 */
export const LIVE_SINCE = '0.9.0-dev.115'
