# @fabrika/installation-init

The operator-side mechanics a provider's platform commands need, in one place: flag and
environment reading, the outward-step confirmations, console formatting, child processes, the `gh` CLI, the GitHub Environment
write, the sidecar-repository scaffold and its tag rule, and the first-administrator sequence over
IAM's admin RPC. And the fabrika half of an installation (ADR-0011): the generated secrets, the environment
IAM, Control, Operations and the proxy read, the secrets file, the platform proxy manifest's template type and
its resolution, and MCP/OAuth.

It holds **no provider knowledge**. Which files a sidecar repository carries, what
its Environment holds, where a service's data lives, how a variable is written, and in which order an operator is
asked or a service deployed — all of that is `@fabrika/provider-{cloudflare,zerops}/installation`'s answer, and the
two are deliberately not mirror images
([ADR-0027](../../docs/decisions/0027-platform-deploy-is-as-wide-as-the-provider-needs.md)).

Public because both provider packages are, and
`scripts/release.ts validate` forbids a public package depending on a private one.

## Layout

- `options.ts` — `readFlag` / `readEnv` / `setting` / `requiredSetting`: a flag beats the environment
  variable beside it, a blank value is absent, a flag given twice is refused.
- `auth-methods.ts`: `readAuthMethods` (`--auth-methods`, or the `FABRIKA_IAM_OIDC_ENABLED` +
  `FABRIKA_IAM_PASSWORD_ENABLED` pair with an optional `FABRIKA_IAM_EMAIL_SIGN_IN_ENABLED`; a provider may pass the default
  it installs when neither is given), `requireMailForEmailSignIn` (ADR-0102: `email` never stands alone and needs a mail
  provider; its two settings are environment only and written only when given, but Cloudflare's `init`, whose GitHub Environment
  keeps what a run does not write, states all of them from `EMAIL_SIGN_IN_DEFAULTS`),
  `checkedOidcIssuer`, `refuseFlags`, and the OIDC flag and input names both installers read. The client secret's
  input, `FABRIKA_IAM_OIDC_CLIENT_SECRET`, is environment only.
- `confirmations.ts` — `confirmations` and `UNATTENDED_FLAG`: confirm on a TTY, `--yes` answers every
  confirmation, and no terminal without `--yes` is refused.
- `prompt.ts` — `confirm`, the only interactive question; a TTY only, a fresh readline per question.
- `checkout.ts` — `sidecarCheckoutDir` and `CHECKOUT_FLAG`: the sidecar checkout, refused inside
  another git repository.
- `log.ts` — the presentation layer. `step` / `info` / `detail` / `ok` / `warn` / `fail` / `action` / `url`.
- `shell.ts` — `run` / `capture` / `probe` over `Bun.spawn`; argv verbatim, never a shell.
- `gh.ts` — `hasGhCli` / `ghRepoExists`.
- `github-oidc.ts`: how a cloud tells the sidecar's workflow: the `sub` of GitHub's OIDC token customized to GitHub's
  numeric ids and the job's Environment (`GITHUB_SUBJECT_CLAIMS`, `githubJobSubject`), and the two `gh` calls for it.
- `environment.ts` — create the GitHub Environment (carrying its deployment-branch policy), write its
  secrets over `gh` stdin and its variables, and read what one holds: its variables, and the names of its secrets.
- `protection.ts` — the two hardening PUTs and the commands that apply them by hand.
- `scaffold.ts` — create or refresh a sidecar repository around a provider-supplied `materialize`.
- `admin.ts` — the first administrator: a typed `/admin/rpc` client over the provisioning key, and
  `ensureFirstAdministrator` — list-or-invite the mailbox, ensure the CROSS-APP `admin` grant, issue one
  enrollment. It returns the URL and never prints it. An installation without passwords but with single sign-on gets
  no enrollment (`single-sign-on`): the invited address signs in through the identity provider.
- `sidecar.ts`: the files of a sidecar whose workflow signs in through GitHub's OIDC tokens, and `runSidecarInit`, the
  order `init` makes one in. A provider brings its templates, what trusts the workflow in its cloud and the
  Environment's variables. AWS, Azure and Google Cloud use it; Zerops' sidecar holds a token as a secret and has its own.
- `platform-apps.ts`: `registerPlatformApps` writes the console's and IAM's own vocabulary into the installation's IAM,
  with `IamUnreachableError` for an IAM that gives no answer, and `reportFirstAdministrator` says what `admin.ts`
  found. AWS, Azure and Google Cloud use both; Zerops registers in its deploy and reports in its own log.
- `release.ts`: `checkedOutRelease`, the release a command brings the platform to: the clean checkout it runs from, never an
  option. Azure and Google Cloud use it.
- `release-archive.ts`: `releaseArchive`, the release's commit from the operator's checkout as a gzipped tar, with one more
  file beside it when a recipe reads one. Azure and Google Cloud build their images from it.
- `pin.ts` — `assertPinnedTag`: a sidecar pins a published tag, never a branch (ADR-0025).
- `secrets.ts` — the generators (`randomSecret`, `randomPxKey`, `generateSigningKeys`, `generateVaultKey`) and the seven
  values a container installation is seeded with (`generateInstallationSecrets`). Both providers generate through it.
- `secrets-file.ts` — `--secrets-file`: refused inside the checkout or when it exists, rendered as single-quoted
  shell assignments under the provider's header lines, created `0600` with `wx`.
- `service-environment.ts` — `installationServiceEnvironment` (every fabrika variable a bring-up places) and
  `deployedServiceEnvironment` (what a deploy derives from the hosts: the issuer, the IAM proxy secret, the console
  table digest, IAM's OAuth configuration), per service. The provider supplies where the data lives and the proxy's
  private IAM upstream, adds its own variables and writes them. `INSTALLATION_SECRET_VARIABLES` names the generated ones.
  IAM's sign-in switches and OIDC client are the bring-up's alone: a deploy writes none of them.
- `model.ts` — the installation model ([ADR-0092](../../docs/decisions/0092-the-installation-is-a-model-each-provider-renders.md)):
  the four services (artifact, ports, health, entry, jobs, calls, every variable by name and kind), the logical
  databases and buckets with their owners, the generated secrets with whether an upgrade may make one, and the public
  hosts. `platformInstallationModel` takes Control's entry points from the provider; `checkProviderVariables` checks a
  provider's own variables beside the model's. `model.test.ts` holds its names equal to what `service-environment.ts`
  writes. It names variables and holds no value but a fixed one.
- `proxy-manifest.ts` — the platform proxy manifest TEMPLATE type, `resolvePlatformProxyManifest` and
  `platformServiceTableDigest`. The template itself is a provider's generated data (its `installation/generated/`).
- `https-manifest.ts`: `httpsPlatformManifest`, that template on an installation's three https hosts behind one entry,
  with what the services derive from it. AWS and Azure bake it into their proxy's image.
- `mcp.ts` — IAM's `FABRIKA_IAM_OAUTH_CONFIG` (`platformIamOAuthConfig`: the composition's OAuth resources and the
  installation's hosts; no clients, which are rows in IAM's registry, ADR-0049, ADR-0089), the MCP authoring switch
  (`parseMcpAuthoring`; unset is off), and `refuseMcpClientsVariable`, the refusal every provider's deploy applies to the
  former client list `FABRIKA_PLATFORM_MCP_CLIENTS_JSON` before it deploys anything.

## Invariants

- **No command asks for a value.** Every input is a flag or an environment variable, credentials are
  environment only, and the only question is a confirmation before an outward step — so a pipeline or an
  agent drives every command with `--yes`.

- **NEVER print a secret VALUE.** `log.ts` deliberately has no helper that accepts
  one, so a careless caller cannot route a token through formatting. Secret values
  flow only into `gh` over stdin, a child's env, and whatever file the calling
  package chooses. `admin.ts` obeys the same rule from the other side: the enrollment
  URL is a credential in transit, so it is RETURNED to the caller and never logged,
  and no failure message quotes the provisioning key. A provider package that needs
  an exception (the Cloudflare vault KEK is printed once because losing it is
  unrecoverable) states it in its own CLAUDE.md.
- **A thrown error names the command and its exit code, never the child env and
  never the raw error object** — a clone URL can carry an embedded token.
- **A variable name in `service-environment.ts` is platform protocol.** An existing installation's next deploy
  writes what it returns, so a rename leaves the old variable behind and needs an upgrade step.
  `service-environment.test.ts` pins every service's names, for the bring-up and for a deploy.
- **Scaffold commits skip CI** (`[skip ci]`), so a push cannot deploy before the
  GitHub Environment exists. `init` dispatches the workflow explicitly, afterwards.
- **A repository this run created is hardened; an existing one is PROBED, never PUT
  to.** The sidecar holds the installation's whole credential set, so a fresh `main`
  gets branch protection (no force pushes, no deletions, `enforce_admins`, and NO
  required review — `platform upgrade` pushes to `main`). A blind PUT on an existing
  repository would replace stricter operator-set rules with ours, so that path only
  reads and reports. GitHub Free offers neither rule on a private repository: a
  403/404/422 WARNS, names the `gh api` command, and the install continues. Anything
  else is a real error and is rethrown — degrade only on a plan limit.
- **The Environment's deployment-branch policy is worth NOTHING without a branch
  rule.** `protected_branches` admits any branch that carries no protection rule, so
  the two outcomes are always reported together and the policy is never presented as
  sufficient on its own.
- **The environment PUT replaces the whole object**, so `createEnvironment` GETs it
  first and merges any existing `reviewers` / `wait_timer` into the body. Losing a
  reviewer an operator added by hand is a silent downgrade of the only rule that
  gates a deploy on a human.
- **A provider-neutral SEQUENCE over a published contract may live here; anything
  naming a provider's own coordinates may not.** `ensureFirstAdministrator` is a
  sequence — which `IamAdminRpcContract` procedures, in which order, and what makes a
  re-run change nothing — and every installation needs the same one, so duplicating it
  per provider would mean two places to get the cross-app grant wrong. What it does NOT
  know is where that IAM answers, which credential reaches it, or how an operator names
  either: `provider-zerops/src/installation/admin.ts` supplies all three. The line is the
  coordinates, not the call count — a helper that branches on which provider is calling
  it belongs in that provider's package whatever its size.
