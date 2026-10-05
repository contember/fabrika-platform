# Hosted proxy artifact proof

## Build and attachment

From a clean Git checkout, after installing the locked dependencies and writing the approved manifest bytes:

```sh
bun run packages/proxy/src/build-hosted.ts ./proxy.manifest.json ./caddy.json ./fabrika-proxy
```

The hosted CLI uses `buildHostedDefaultCaddyConfigJson` for its configuration. The same exported function is the Control verifier's expected-config compiler:

- Auth upstream: `127.0.0.1:9000`.
- Public listeners: `:8080`, `:8082`, `:8083`, `:8084`, `:8085`, `:8086`.
- Private health listener: `:8081`, with the existing `/healthz` route.
- Trusted proxies: absent.
- Caddy admin: disabled.

The CLI does not accept runtime-selected configuration settings. The programmatic `buildHostedProxyArtifact` accepts explicit `caddyOptions`; its verifier must use those same privately approved options with `buildHostedCaddyConfigJson`. Both call the existing `buildCaddyConfig`; there is no second routing or gate generator.

Keep `caddy`, `fabrika-proxy`, `caddy.json`, and `packages/proxy/start.sh` in deployment files. Continue using `start.sh` as the runtime entrypoint. Never add 8081 to Zerops' published HTTP ports. The hosted binary does not need a deployed manifest file: it embeds the exact approved bytes and ignores runtime manifest-path overrides. Its IAM settings and loopback listener retain their existing contracts.

The build obtains the source SHA from the actual checkout's `HEAD`, refuses modified tracked files and untracked package/script sources, and checks the tracked checkout again after compilation. It checks Bun's actual module graph against Git blobs, rejecting ignored/untracked workspace inputs and source outside the checkout. Installed third-party modules remain governed by the locked installation. Environment-provided commit claims do not supply identity. A missing Git checkout cannot produce a hosted artifact. Existing legacy generation and `main.ts` builds remain supported without a hosted proof endpoint.

Compilation writes only to the temporary build directory. The executable and its matching configuration are published after every source check succeeds. Rejected source checks leave destination files untouched. Publication stages both files on their destination filesystems, then atomically replaces the configuration and executable in that order. If executable replacement fails, it restores the prior configuration or removes the newly created one. These are two filesystem renames, not an atomic pair; after an interruption between them, restarting with a mismatched pair makes the runtime's loaded-config comparison refuse proof and authorization.

If restoring the predecessor configuration also fails, `HostedProxyPublicationRollbackError` retains both filesystem errors and reports the preserved `previous.json` path through `recoveryPath` and its message. Cleanup leaves that configuration staging directory intact; cleanup failures are appended to the same error. When no predecessor existed, `recoveryPath` is `null`. Failed rollback remains an unsuccessful build. Recovery requires inspecting the current outputs and the preserved file; the builder does not automatically overwrite a newer configuration or accept the mismatched runtime as healthy. Normal publication and successful rollback still clean their staging directories.

## Loaded configuration and hashes

`start.sh` fixes `XDG_CONFIG_HOME` to the artifact root's `.config` directory and removes the previous `caddy/autosave.json` before starting either process. Stock Caddy writes its successfully loaded configuration there with admin disabled. The auth binary compares that actual autosave against the full configuration embedded at build time before accepting its first authorization request. A missing or mismatched autosave produces 503. Every artifact inspection repeats the comparison.

The public listener returns 404 for `/__fabrika/private/proxy-artifact`. Only the existing private health listener routes it to the loopback auth process. The private response has exactly these fields:

```ts
interface ProxyArtifactProof {
	format: 'fabrika-proxy-artifact-v1'
	state: 'verified'
	manifestJson: string
	proxyBuildCommitSha: string
	caddyConfigJson: string
}
```

The manifest hash is SHA-256 of the exact UTF-8 `manifestJson` bytes. The configuration hash is SHA-256 of `canonicalJson(jsonValueSchema.parse(JSON.parse(caddyConfigJson)))`, using the existing shared canonical encoder. Object keys are sorted; array order remains significant. The entire Caddy JSON is included: listeners, admin, logging/redaction, trusted proxies, health routes, forward-auth routes, header stripping and upstreams. No claimed metadata is excluded because no claimed identity/hash is stored in Caddy JSON. The response's configuration comes from the loaded autosave, while the expected configuration comes from the independent approved generator. This avoids a self-referential hash.

## Project-local trusted inspector

Import the public client and reader from `@fabrika/provider-zerops/proxy-artifact-inspector`:

```ts
createZeropsProxyArtifactInspector({
	api,
	resolvePrivateOrigin,
	buildExpectedCaddyConfig,
	fetch,
}).inspectProxy

createZeropsProxyArtifactReadHandler({
	binding: { namespaceId, projectId, proxyServiceId, proxyHostname },
	inspectorHostname,
	key: existingPrivateRolloutKey,
})
```

Mount the reader only on the existing trusted revision's private 8080 dispatcher. Its fixed request is:

- POST `http://<inspectorHostname>:8080/__fabrika/private/proxy-artifact-inspect`.
- Header `x-fabrika-rollout-key` carries the existing rollout key.
- JSON `{ namespaceId, projectId, proxyServiceId, proxyVersionId }`.

The binding is compiled operator configuration in `.fabrika/placement.json.proxyArtifactBinding`, included in the trusted role's checked file/hash inventory. A request cannot supply a URL or hostname. The reader performs only GET to its recorded proxy hostname, port 8081, at the fixed artifact path, with redirects refused and a 1 MiB response bound. It returns the actual proof DTO, not a health receipt.

Source resolves the trusted inspector from immutable source/allocation/native-version custody. It fences that exact trusted service/version and the requested proxy version around the read. Classic/null-candidate inspection uses the same recorded inspector lookup; absent or ambiguous custody is unknown, never a newest-history fallback.

The portable client accepts the selector's existing namespace/candidate/manifest/version/signal input. It does not inspect generated health. It independently checks the native proxy service, project, hostname and exact ACTIVE version before and after the read, compares the raw manifest and clean-checkout SHA, and recomputes the complete Caddy hash using the private expected-config callback. Wrong/missing proof, abort, redirect, oversized response and native drift all return `state: 'unknown'` with empty evidence fields. The provider has no dependency on the private proxy or Source packages.
