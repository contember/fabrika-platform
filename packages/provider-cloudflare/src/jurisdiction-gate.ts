// No imports: the release script loads this module to assert the gate (`release:validate`).

/**
 * The first framework release that asks for its Durable Objects in the jurisdiction the platform names (ADR-0113). An
 * older one ignores the variable and opens another, empty object outside, so its deploy is refused.
 */
export const OBJECT_JURISDICTION_SINCE = '0.9.0-dev.114'
