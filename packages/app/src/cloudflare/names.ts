// The names the Cloudflare provider and the application's Worker share (ADR-0065); `@fabrika/app/build` exports them.

/** The Durable Object class the Cloudflare entry exports: one object per application environment runs it (ADR-0065). */
export const CLOUDFLARE_APPLICATION_CLASS = 'FabrikaApplication'

/** The binding through which the application's Worker reaches its object. */
export const CLOUDFLARE_APPLICATION_BINDING = 'FABRIKA_APPLICATION'

/** The R2 bucket binding of the environment's stored files. */
export const CLOUDFLARE_FILES_BINDING = 'FABRIKA_FILES'

/**
 * The Workers Assets binding the SPA and link mounts serve their files from. Its directory mirrors the request paths:
 * the mount `/admin` serves `<directory>/admin/…`, the root mount `<directory>/…`.
 */
export const CLOUDFLARE_ASSETS_BINDING = 'ASSETS'

/**
 * The Cloudflare version metadata binding (`version_metadata`): the id of the Worker version that runs, which a migration
 * record names (ADR-0069 §3).
 */
export const CLOUDFLARE_VERSION_BINDING = 'FABRIKA_VERSION'

/** The Durable Object class whose container runs the application's private service (ADR-0097). */
export const CLOUDFLARE_SERVICE_CLASS = 'FabrikaService'

/** The binding through which the application's object reaches its service's instances. */
export const CLOUDFLARE_SERVICE_BINDING = 'FABRIKA_SERVICE'

/** The named entrypoint a service's declared egress is intercepted to: the gate that forwards only to declared origins. */
export const CLOUDFLARE_SERVICE_EGRESS_ENTRYPOINT = 'FabrikaServiceEgress'

/** The Durable Object class that holds the live connections of an environment's pages (ADR-0105). */
export const CLOUDFLARE_LIVE_CLASS = 'FabrikaLiveObject'

/** The binding through which the Worker and the application reach it. */
export const CLOUDFLARE_LIVE_BINDING = 'FABRIKA_LIVE'

/**
 * The Hyperdrive binding through which the Worker and the job object of an application on Postgres reach its database
 * (`@fabrika/app/cloudflare-postgres`). Its `connectionString` is a credential: nothing logs it.
 */
export const CLOUDFLARE_DATABASE_BINDING = 'FABRIKA_DATABASE'
