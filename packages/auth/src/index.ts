// @fabrika/auth — the app-facing IAM SDK (the only package published to npm).
//
// Depends ONLY on @fabrika/auth-core: the binding is typed as the `IamRpc` contract (so the SDK
// never imports the IAM service), and `can()`/`scopedTo()` reuse core's `permits`/`matchAction`.
//
// Enforcement lives in @fabrika/proxy (ADR-0007). Nothing exported here can evaluate a gate.

export { IamClient } from './client'
export { applyScope } from './scope'
// The typed HTTP errors + the per-resource authorization helper a per-path gate cannot express.
export { ForbiddenError, requirePermission, UnauthenticatedError } from './errors'
export type { HttpError } from './errors'
// Request-time surface: the single `createIam` entry point (verification + share-link redemption +
// the management methods) and the anonymous context an app sets on a request the proxy admitted
// through a `public` gate.
export { anonymousContext, createIam, Iam } from './iam'
export type { AuthFailure, AuthFailureReason, AuthResult, CreateIamOptions, IamEnv } from './iam'
// The shared middleware contract consumed by `@fabrika/app`. Owned here so an app pipeline needs no
// duplicate compatibility interface; the SDK itself no longer ships any middleware.
export type { AuthCarrier, Middleware } from './middleware'
// The HTTP transport for the SAME `IamRpc` contract, for a runtime with no Cloudflare service binding
// (a long-running Bun/Node process). Drops into anywhere a binding goes — `createIam`, `IamClient`,
// `env.IAM` — because the contract is unchanged and only the transport differs.
export { HttpIamDataAuthorityRpc } from './data-authority-http'
export type { HttpIamDataAuthorityRpcOptions } from './data-authority-http'
export { HttpIamDataAuthorityInspectionRpc } from './data-authority-inspection-http'
export type { HttpIamDataAuthorityInspectionRpcOptions } from './data-authority-inspection-http'
export { HttpIamDataAuthorityProvisioningRpc } from './data-authority-provisioning-http'
export type { HttpIamDataAuthorityProvisioningRpcOptions } from './data-authority-provisioning-http'
export { HttpIamDelegationRpc } from './delegation-http'
export type { HttpIamDelegationRpcOptions } from './delegation-http'
export { HttpIamDelegationRefreshRpc } from './delegation-refresh-http'
export type { HttpIamDelegationRefreshRpcOptions } from './delegation-refresh-http'
export { HttpIamRpc, IamTransportError } from './rpc-http'
export type { FetchLike, HttpIamRpcOptions } from './rpc-http'
// Local verification of the proxy-injected access token. `createIam` wires it for you; it is exported
// for an app that resolves a token outside the `Iam` surface.
export { PublicJwksReader } from './public-jwks'
export type { PublicJwksReaderOptions } from './public-jwks'
export { TokenVerifier } from './verify'
export type { VerifyResult } from './verify'
// Deploy-time helper: reconcile an app's declared AppSchema (authz vocabulary) into IAM (an
// HTTP admin call, NOT over the service binding). Import from a deploy/provisioning step.
export { reconcileSchema, ReconcileSchemaError } from './provision'
export type { ReconcileSchemaOptions } from './provision'
export type {
	AuthContext,
	IssuedJwt,
	IssuedKey,
	IssueFailure,
	IssueJwtRequest,
	IssueKeyRequest,
	ListPrincipalsFailure,
	PrincipalIdentity,
	PrincipalList,
	RevokedKey,
	RevokeFailure,
	VerifiedAuthContext,
} from './types'

// The header the proxy injects its verified token on. Re-exported so an app never spells it out.
export { PROXY_TOKEN_HEADER } from '@fabrika/auth-core'

// Re-export from core so apps need only depend on the SDK: DomainEvent (one event shape),
// IamRpc (the binding contract — apps type their `env.IAM` as IamRpc without importing core),
// Scope (the `{ type, value }` coordinate apps pass to `can()`), the AppSchema vocabulary types
// apps DECLARE in `fabrika.schema.ts` for `reconcileSchema()`, and the per-path gate types
// (`AppGates` & co.) apps DECLARE for the PROXY manifest — never for in-process enforcement.
export type {
	AppActionDef,
	AppGates,
	AppSchema,
	AppScopeDef,
	AuthContextAuthentication,
	AuthenticationProvenance,
	CredentialLocation,
	DataAuthorityCaller,
	DataAuthorityDispatchEffect,
	DataAuthorityEnrollmentMetadata,
	DataAuthorityProvisioningCaller,
	DataAuthorityResult,
	DataAuthoritySnapshot,
	DataAuthorityTarget,
	DelegateAccessInput,
	DelegateAccessResult,
	DelegatedPermission,
	DelegationRefreshCaller,
	DelegationRefreshCode,
	DelegationTarget,
	DelegationTargetPermission,
	DomainEvent,
	DownstreamDelegationGrant,
	EnrollDataAuthorityInspectionTargetInput,
	EnrollDataAuthorityInspectionTargetResult,
	EnrollDataAuthorityTargetInput,
	EnrollDataAuthorityTargetResult,
	EstablishDataAuthorityInput,
	GateKind,
	GateRule,
	IamDataAuthorityInspectionRpc,
	IamDataAuthorityProvisioningRpc,
	IamDataAuthorityRpc,
	IamDelegationRefreshRpc,
	IamDelegationRpc,
	IamRpc,
	InspectDataAuthorityEnrollmentInput,
	InspectDataAuthorityEnrollmentResult,
	PrepareDispatchAuthorityInput,
	PrincipalListItem,
	PublishedAuthoritySource,
	RefreshDataAuthorityInput,
	RefreshDelegationInput,
	RefreshDelegationResult,
	RoleDef,
	Scope,
	TokenAudienceProfile,
	VerifiedDataAuthorityEnrollment,
} from '@fabrika/auth-core'
