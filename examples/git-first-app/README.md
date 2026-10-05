# Git-first Bun/Postgres starter

An ordinary Bun HTTP server, PostgreSQL tables and SQL migrations. The application owns row authorization: every note query and mutation includes the verified user's `owner_id`. Knowing another note's UUID gives no access. Reads, updates and deletes of another user's note return the same 404 as a missing note. Request bodies cannot set an owner.

This is a **private workspace fixture**, built from this monorepo's exact-commit archive. It consumes the workspace `@fabrika/auth` implementation, including `PublicJwksReader`; it is not a standalone npm template. Its dependency versions match the existing workspaces. Frozen installs use the repository root lockfile; no fixture-local lockfile is used.

## Start locally

From the repository root, with workspace dependencies already available:

```bash
export NOTES_DATABASE_URL='postgresql://USER:PASSWORD@127.0.0.1:5432/notes'
export FABRIKA_IAM_ISSUER='https://YOUR-IAM-ORIGIN'
export NOTES_APP_ID='git-first-notes'
export FABRIKA_APP_ORIGIN='https://YOUR-WORKSPACE-PROXY-ORIGIN'
export PORT='3000'
# Optional: the workspace owner's real IAM principal id; the content is synthetic.
export NOTES_SEED_OWNER_ID='YOUR-IAM-PRINCIPAL-ID'

bun examples/git-first-app/src/migrate.ts
bun examples/git-first-app/src/server.ts
```

Use a dedicated application database. Migrations need DDL rights only in that database. The runtime requires no IAM RPC/admin key, proxy key, GitHub token, provider credential, production credential or platform database access.

The platform must register `git-first-notes`, reconcile `fabrika.schema.ts`, grant the owner the `author` role, and configure the existing authentication proxy using `fabrika.gates.ts` with upstream `notesapi:3000` (or the local server address). Register the proxy's public origin for IAM login handoff. Control injects `FABRIKA_APP_ORIGIN` from the stored `app_envs.public_origin` into the app service. Visit that proxy origin to log in and use the notes page. A bare request to the app receives 401 except at `GET /healthz`. There is no development identity or authentication bypass.

`FABRIKA_APP_ORIGIN` is a required, platform-managed coordinate, not a model-selected value or a value inferred from a request. It is reserved against application variable/secret collisions like `FABRIKA_IAM_ISSUER`. The stored public origin must be the exact canonical HTTPS origin, including any non-default port, without a trailing slash, path, query, fragment or credentials. HTTP is accepted only for actual loopback hosts (`localhost`, `127.0.0.1`, `[::1]`) used in local tests. Every mutation carrying an `Origin` header must match this configured origin exactly. The comparison does not use the private HTTP upstream URL or any `Forwarded`/`X-Forwarded-*` header. Authenticated non-browser clients may omit `Origin`.

The proxy alone evaluates gates and strips client-supplied identity headers. The application verifies the injected `X-Fabrika-Token` using `@fabrika/auth.TokenVerifier`, fetching the existing public IAM `/.well-known/jwks.json` endpoint without credentials. Signature, issuer, audience, expiry and claim parsing use the existing shared verifier. A rejected identity returns 401; unavailable verification returns 503. Only user principals with the required `notes.read` or `notes.write` permission proceed to owner-filtered queries. Even a globally granted action does not bypass ownership.

## HTTP interface

| Method | Path               | Behavior                                              |
| ------ | ------------------ | ----------------------------------------------------- |
| GET    | `/healthz`         | Anonymous process liveness; does not query PostgreSQL |
| GET    | `/`                | Authenticated notes UI                                |
| GET    | `/api/notes`       | Latest 100 notes owned by the caller                  |
| POST   | `/api/notes`       | Create `{ "title": "...", "body": "..." }`            |
| GET    | `/api/notes/:uuid` | Read an owned note                                    |
| PUT    | `/api/notes/:uuid` | Replace an owned note's title and body                |
| DELETE | `/api/notes/:uuid` | Delete an owned note                                  |

Mutation JSON accepts only `title` and `body`. The Bun server bounds request bodies to 64 KiB. The UI makes same-origin requests and renders note content as text.

## Database lifecycle

`src/migrate.ts` loads `migrations/NNNN_name.sql` in filename order. It holds a PostgreSQL transaction-scoped advisory lock while applying the batch. The service-owned `notes_schema_migrations` ledger identifies each migration by `(bundle='git-first-notes', filename)` and records its byte-exact SHA-256. Applied files cannot change; new files must append after the highest applied filename. Failed batches roll back their DDL and ledger writes together. SQL migrations must be transactional: do not add explicit transaction-control statements or `CREATE INDEX CONCURRENTLY`.

Migration filenames are permanent. Do not edit or delete applied migrations. Add forward-compatible migrations so an older application release can still run after a code rollback. Running older code leaves newer migration ledger entries intact; it does not roll back data.

When `NOTES_SEED_OWNER_ID` is set, migration startup inserts one synthetic welcome note owned by that real principal. A unique `welcome-v1` marker in `notes_seeds` makes the seed transactional and once-per-database, including concurrent starts. Editing or deleting the welcome note survives every restart. Changing the seed-owner setting does not transfer existing data or seed again. Omit the setting to leave a new database empty. There is no automatic reset command; an explicit platform reset must deliberately replace this preview's dataset.

## Platform-owned recipe and editing policy

Repository paths below are relative to the monorepo root. The platform must enforce this policy at its file-edit boundary; this README is not an enforcement mechanism.

**Model-writable:** ordinary files below `examples/git-first-app/src/` and append-only numbered `.sql` files directly below `examples/git-first-app/migrations/`. No symlinks, traversal or writes outside those roots. Existing migration files are immutable once the branch starts using its stable database. Application code, its tests and row authorization are editable; a backend defect can violate this application's permissions.

**Platform-owned and excluded from model edits:**

- `examples/git-first-app/zerops.yaml`
- `examples/git-first-app/fabrika.config.ts`
- `examples/git-first-app/fabrika.gates.ts`
- `examples/git-first-app/fabrika.schema.ts`
- `examples/git-first-app/package.json`
- `examples/git-first-app/tsconfig.json`
- `examples/git-first-app/README.md` and `.gitignore`
- All other repository paths, including root manifests/lockfile and workspace dependencies.

The committed recipe is `examples/git-first-app/zerops.yaml`, setup `notesapi`. Compute its SHA-256 over its exact UTF-8 bytes, without normalization:

```bash
sha256sum examples/git-first-app/zerops.yaml
```

Record the approved recipe path/digest alongside the source commit SHA. Deployment must verify the recipe bytes from that **exact commit's verified archive**, not from the current branch head or working tree. A recipe/config change is a platform-reviewed change with a new approved identity. Excluding all resource, gate, schema and dependency files from model writes is also required; hashing only the YAML does not pin those other files. Do not evaluate repository TypeScript configuration in a privileged service. The platform must use its approved resource/access configuration and supply the verified recipe to native Zerops build/deploy.

The YAML paths assume the **full monorepo archive** as the build root. It performs a frozen dependency install and bundles only the server and migration entrypoints for Bun. The runtime artifact contains their `dist` outputs and the SQL migration directory. `run.initCommands` migrates on every container start; readiness checks run after initialization. The platform injects `FABRIKA_IAM_ISSUER`, `FABRIKA_APP_ORIGIN` and optionally `NOTES_SEED_OWNER_ID` at service scope. The recipe sets the fixed app id and references only `notesdb`'s own TLS connection string/database name. `FABRIKA_APP_ORIGIN` comes from the allocated environment's stored public origin and cannot be overridden by model-controlled application variables or secrets.

Provision a separate Zerops project/network per workspace branch, with `envIsolation: service` on managed services. The approved resource config declares private `notesapi` and `notesdb`; the platform supplies the only public service, its authentication proxy. Keep IAM/provider/GitHub administrative credentials outside this network's app service. Reuse the project and database on subsequent commits. Provision once; do not reapply start-without-code to a live application. Deployment serialization, exact source/recipe verification and requested/head/active SHA tracking belong to Control/Source, not this app.

## Checks

From the repository root:

```bash
cpu-lease run -n 2 -- bun test examples/git-first-app/src
cpu-lease run -n 2 -- bunx --no-install tsc --noEmit -p examples/git-first-app/tsconfig.json
cpu-lease run -n 2 -- bun run --cwd examples/git-first-app build

FABRIKA_TEST_POSTGRES_URL='postgresql://USER:PASSWORD@127.0.0.1:5432/TEST_DB' \
  cpu-lease run -n 2 -- bun test examples/git-first-app/src/postgres.test.ts
```

The PostgreSQL test creates and drops a uniquely named schema in the supplied test database. It exercises the HTTP handler with real signed test tokens and real SQL: cross-user list/read/update/delete denial, owner-assignment rejection, owner success, concurrent migration and seed calls, restart persistence, checksum mismatch and failed-DDL rollback. Without the variable it skips explicitly; parser/auth unit tests are not evidence of PostgreSQL behavior. The signing keys and JWKS fixture exist only in test modules and are never used by the production server. These tests do not claim live proxy login or Zerops deployment acceptance.
