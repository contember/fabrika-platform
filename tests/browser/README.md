# Operations browser tests

These Opice scenarios drive the built unified console and the Zerops notes
example through the real local composition. They use PostgreSQL, SeaweedFS, IAM,
Control, Operations, both auth proxies, and the same-origin Operations gateway.

Every request is authorized by the proxy against the same gates a deployed
installation uses, and each application verifies only the token the proxy
injected. Nothing in the composition synthesises a principal.

## Run

Install dependencies and Chromium once:

```bash
bun install --frozen-lockfile
bunx playwright install chromium
```

Run a tier from a clean stack:

```bash
bun run test:browser                         # critical
bun run test:browser -- --tier standard     # critical + standard
bun run test:browser -- --tier extended     # all scenarios
```

`test:browser` resets the browser composition, creates fresh IAM sessions and
scenario fixtures, forces Opice to discard cached sessions, runs the selected
tier, and removes the composition and volumes in `finally`. Reporting to the
endpoint in `opice.config.json` is best-effort. The executable test result is
authoritative when no reporting service is running locally.

For authoring or a focused diagnostic, keep one prepared stack running:

```bash
bun run browser:reset
OPICE_AUTH_REFRESH=1 bun test --path-ignore-patterns=__opice-no-ignore__ tests/browser/three-plane-navigation.test.ts
bun run browser:down -- --volumes
```

The stack runs on this checkout's ports (`FABRIKA_LOCAL_PORT_BASE`, default
18080; see `docs/reference/local-development.md`), and the scenarios read their
origins from `@fabrika/local-stack/ports`, so a second worktree runs the suite on
its own base: `FABRIKA_LOCAL_PORT_BASE=18090 bun run browser:reset`, then the
`bun test` above without the variable. The `FABRIKA_BROWSER_*` origin variables
still override a scenario's origin.

Do not run `browser:reset` while another scenario uses the shared stack. A reset
invalidates every IAM session. Always use `OPICE_AUTH_REFRESH=1` after a reset.

## Fixtures and isolation

- `admin` can use the unified console and both Operations sources.
- `operations-notes` is scoped to the `browser-notes` application and can see
  only `Browser Notes / test`.
- `admin` and `operations-notes` are signed in through the real handoff: the
  seeded IAM login goes on `iam.fabrika.localhost`, and one protected navigation
  per application host starts a browser-bound handoff and redeems a single-use
  code into that host's own `__Host-px_session`. `browser-auth.ts` does this once
  per role; `@fabrika/local-stack`'s `registerLocalApps` is what makes IAM willing
  to issue the codes.
- `anonymous` has no session cookie on any host. The browser composition runs IAM
  with `LOCAL_DEV_LOGIN` off, so an anonymous browser stays anonymous and the
  proxy's refusal is observable; the developer stack (`local:up`) keeps the bypass
  on.
- A scenario learns which principal it is signed in as with
  `readBrowserPrincipal()` from `support/fixtures.ts`. There is no token in the
  browser to read it from — the proxy injects that server-side.
- Mutating scenarios create uniquely marked issues. They must not assert global
  table counts or rely on scenario order.
- The `notes-agent-change` seed deploys Notes at its pinned commit and parks the
  agent change commit for approval. Its scenario approves that run, so it runs once
  per stack: rerun it after `browser:reset`.
- The Notes onboarding scenarios create their own people through IAM's admin
  surface (`createPasswordPerson`) under fresh mailboxes. IAM mails every link,
  and the stack captures the mail in `packages/local-stack/.state/mail/`; a
  scenario reads the person's newest message with `waitForMail` and opens its
  link (`actionLinkOf`). Notes declares `locale: 'cs'`, so its sign-in pages and
  its e-mails are Czech; an administrator's action keeps no application, so its
  e-mail and pages are English. `notes-forgot-password` resets a password from
  Notes' sign-in; `notes-guest-invitation` has a `staff` member invite a new
  mailbox as an external `guest` of two workspaces through `people.guests.invite`,
  and the staff member's own browser is refused the creating form.
  `notes-email-sign-in` recreates IAM with signing in by e-mail on
  (`setEmailSignIn`) and off again in its cleanup: a guest enters an invitation
  without a password, signs in with a code, and signs a second browser out.
- `Hidden sibling / secret` is the negative access-control witness. Never expose
  its identifiers, release, health data, DSN, or alert target in output.

Sessions, public ingest configuration, local databases, reports, screenshots,
and videos stay in ignored local state. Test code must never print credentials
or secret values.

## Failures

Opice can write an offline HTML report with `--report=<file>` and browser video
with `--video=<directory>`. These paths are ignored by Git. Preserve a failing
artifact until diagnosis is complete, then remove it with the browser stack.

The outage scenario owns its Operations stop/start cycle. Its cleanup must
restart Operations and wait for health even when an assertion fails.
`notes-email-sign-in` recreates IAM twice, for its setting. No other scenario may
stop a shared service.

See [invariants.md](./invariants.md) for acceptance properties and
[legacy-poplach-inventory.md](./legacy-poplach-inventory.md) for the source-suite
mapping.
