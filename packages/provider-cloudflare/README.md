# Cloudflare provider

Apps declare their native Oblaka graph through `defineApp({ resources })`. Config evaluation remains executable code in the deployment process.

## Trusted and generated runtime roles

An operator-authored app can declare:

```ts
runtimeRoles: {
	trusted: 'myapp-trusted-r1',
	generated: 'myapp-generated-r1',
}
```

The metadata is readonly and copied into a frozen object by `defineApp`. It identifies Workers in this exact graph:

```text
proxy
  APP -> trusted
           DB -> D1Database
           IAM -> ServiceReference('propustka-worker')  [optional]
           GENERATED -> generated
                          DATA -> ServiceReference(trustedName, 'Data')
  IAM -> ServiceReference('propustka-worker')
```

Trusted and generated Workers must disable routes, workers.dev and preview URLs. Generated declares exactly one binding, `DATA`, and no variables, assets or triggers. Its named `Data` binding does not expose the trusted default entrypoint. The trusted artifact must independently validate invocation capabilities on every data operation; graph validation does not implement that runtime authorization.

Worker and D1 names must use the app's `<appId>-` prefix. Worker names and normalized directories must be distinct. Each Worker has a contained relative `dir` and `main`; D1 migrations and asset paths are also bounded. The existing platform-adoption refusal and raw Worker-options allowlist apply to role graphs even under the platform deployment policy. Unknown resources and overridden native resource methods are refused.

Managed environment values and pipeline secrets target the trusted Worker. Environment names cannot shadow bindings or deployment credentials. Managed names cannot collide with trusted variables or pipeline declarations. An app without `runtimeRoles` keeps its deepest-`APP` targeting and existing deployment lifecycle.

## Rollout integration boundary

**Role-mode deployment currently fails before any build, provisioning, migration, secret write or route activation, including dry runs.** The legacy sequential deploy loop cannot provide the required rollout. Its bounded refusal is:

```text
cloudflare: trusted runtime rollout unavailable; bootstrap, private candidate probe and proxy cutover are required
```

Internal integration helpers are exported from their owning source modules:

- `plan.ts`: `resolveRuntimeGraph(root, runtimeRoles)` identifies the three Workers after rejecting Worker cycles and repeated declarations. Call `assertAuthoredGraph` with `appId` and `runtimeRoles` to validate the complete declaration.
- `plan.ts`: `orderRuntimeWorkerConfigs(graph, configs, env)` checks the final native config names and paths and returns generated, trusted, proxy order. This is artifact ordering, not a rollout executor.
- `provider.ts`: `credentialWorker(config, root)` selects the credential recipient; `withManagedEnvironment(config, root, run)` clones the graph with managed values on that recipient. Validate the authored graph before augmentation.

The next rollout coordinator must implement revision-specific trusted and generated Workers, a Data-only trusted bootstrap, generated deployment, full trusted deployment, a production private candidate probe, and proxy switch only after a successful probe. It must install trusted secrets before probing, preserve the previous deployment until the candidate is healthy, and enforce revision ownership and bounded retention. On-disk path and symlink checks must run against the final artifacts before consumption; the current execution refusal does not establish those future deployment checks.

Names with an app prefix and role metadata are declaration bounds, not an account ownership registry or a credential sandbox. Operator-owned compiler files and mutation policy must protect the graph, policy and runtime artifacts. Arbitrary repository code still runs beside the account credential on the existing deployment path; the outstanding custody boundary is tracked in project backlog 86.
