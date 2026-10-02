# Resource token integration contract

## Issuer and verifier profile

IAM signs resource tokens with ES256 and a protected header of
`{ alg: TOKEN_ALG, kid, typ: RESOURCE_ACCESS_TOKEN_TYP }`.
`RESOURCE_ACCESS_TOKEN_TYP` is exactly `at+jwt`. Resource verification refuses a
missing or different `typ`. Native app-audience verification retains its existing
header compatibility.

`buildResourceAccessClaims(params: ResourceAccessTokenParams)` returns
`ResourceAccessTokenClaims`. Its required parameters are:

```ts
{
	iss: string
	app: string
	resource: string
	subject: string
	type: 'user' | 'service'
	label: string | null
	permissions: PermissionEntry[]
	issuedAt: number
	expiresAt: number
	authentication: Extract<AuthenticationProvenance, { kind: 'oauth' | 'delegation' }>
	clientId: string
	scopes: string[]
	tokenId: string
}
```

The signed standard claims are `iss`, `aud = resource`, `sub`, `iat`, `exp`,
`client_id = clientId`, `scope = scopes.join(' ')`, and `jti = tokenId`.
`app`, `perms`, `ptype`, `label`, and `authentication` are the Fabrika claims.
IAM must generate a fresh unique `tokenId` on each mint, including refresh and
delegation. The parser requires `jti`; uniqueness is the issuer's responsibility.

For an OAuth token:

```ts
const authentication: AuthenticationProvenance = {
	kind: 'oauth',
	clientId: managedClient.clientId,
	grantId: grant.id,
	scopes: grant.scopes,
	downstream: grant.downstream,
}

const claims = buildResourceAccessClaims({
	iss: issuer,
	app: resource.app,
	resource: resource.resource,
	subject: grant.principalId,
	type: 'user',
	label: principal.label,
	permissions: effectivePermissions,
	issuedAt: now,
	expiresAt,
	authentication,
	clientId: authentication.clientId,
	scopes: authentication.scopes,
	tokenId: uuidv7(),
})
```

The parser cross-checks `client_id` and the scope set against OAuth provenance.
For delegation originating from OAuth, these standard claims retain the source
OAuth client and scopes. For native session/credential delegation, `clientId`
must be `nativeDelegationClientId(sourceApp)` (`fabrika:<sourceApp>`), and `scopes`
must be the distinct actions in the signed delegation targets.

The proxy calls the shared JWKS verifier with:

```ts
await verifier.verify(token, {
	kind: 'resource',
	app: configuredApp.id,
	resource: configuredResource.resource,
})
```

The SDK uses the same profile through `createIam(env, { tokenAudience: profile })`.
Signature, issuer, resource audience, signed app coordinate, token type, standard
claims, provenance, and consent ceiling must all verify before exposing a context.

## Paired downstream authority

`DelegateAccessInput` adds mandatory `targets: DelegationTargetPermission[]`.
Each entry is `{ action, target: { appId, env } }`. The resulting signed
`authentication.kind = 'delegation'` carries the same exact targets, alongside
`delegationId`, `sourceApp`, and `source` provenance. No omitted value, wildcard,
global grant, or empty target list means unrestricted authority.

`VerifiedAuthContext.delegationTargets` exposes this list; `null` means no
delegated authority. `canDelegateTo(action, { appId, env })` checks one complete
pair. For example, A/stage and B/prod do not permit A/prod or B/stage. Control
must also check native `can()` permissions and its own current PR/merge/per-env
deploy policy. Native flat-scope `permits` semantics do not change.

OAuth provenance has mandatory `downstream: DownstreamDelegationGrant[]`; an
empty array means no downstream delegation. Each grant names one target service
`app`, its exact `resource`, scoped native `permissions`, and per-action paired
`targets`. `OAuthResourceDto.scopeGrants[].downstream` configures the available
ceiling for that source scope. IAM must persist the consent-approved ceiling in
`OAuthGrantDto.downstream` and copy that snapshot into signed provenance.
Unrelated current admin grants never enlarge it. Live target authorization can
only narrow it. `fitsDownstreamDelegationGrant(request, ceiling)` checks both
restrictions against the same ceiling record; the signed claim parser performs
this check again for OAuth-origin delegation.

## OAuth and managed CIMD boundaries

- Authorization `state` and `scope` are optional. Supplied bounded `state` is
  preserved exactly. `resolveOAuthAuthorizationScopes(scope, resource)` uses only
  configured `defaultScopes` when omitted; `null` requires `invalid_scope`.
- Explicit `resource` and S256 PKCE remain required.
- CIMD omission defaults `grant_types` to `authorization_code` and
  `response_types` to `code`. No refresh support is synthesized. Only public
  clients declaring `token_endpoint_auth_method: none` are accepted.
- `OAuthTokenResponse.refresh_token` is optional for auth-code-only clients.
- CIMD identifiers follow the current draft's HTTPS/path/no-dot-segments/no-userinfo/
  no-fragment rules. Query components are permitted but discouraged. Validation
  preserves the original identifier and redirect URI. Explicit `:443` and absent
  `:443` are different identities for exact allowlist comparison.
- Only operator-registered ChatGPT/Claude client URLs may be fetched. Check the
  exact allowlist before fetching; do not follow redirects or fetch URLs from
  metadata. Public-DNS enforcement is outside this bounded managed-client version.
- Revocation ignores unknown bounded string hints, while malformed non-string
  hints are refused.

CIMD reference: [current draft, sections 3–5](https://drafts.oauth.net/draft-ietf-oauth-client-id-metadata-document/draft-ietf-oauth-client-id-metadata-document.html).

## Migration from the initial Wave 0 seams

Resource issuers must add `clientId`, `scopes`, fresh `tokenId`, and the `at+jwt`
protected header. OAuth consent records and provenance must carry explicit
`downstream` snapshots. Delegation requests and signed provenance must carry
`targets`. OAuth resource config must define downstream ceilings and any desired
default scopes. Auth-code-only clients must not receive refresh tokens.

The existing `IamRpc` interface remains unchanged. IAM's Workers and HTTP
implementation, HTTP client, proxy profile selection, and Control effect checks
must adopt these contracts together before the new flow is enabled.
