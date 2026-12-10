// No imports: the release script loads this module to assert the gate (`release:validate`).

/**
 * The first framework release whose generated Cloudflare entry exports `FabrikaService` and `FabrikaServiceEgress`
 * (ADR-0097). From it every contract application's Worker carries the `v0002` migration that creates the class, so a
 * release at or above it must ship the class, and the gate must not name a release tagged without it.
 */
export const SERVICES_SINCE = '0.9.0-dev.91'
