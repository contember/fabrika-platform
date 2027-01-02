import type {
	ApproveDeviceAuthorizationInput,
	ApproveDeviceAuthorizationResult,
	AssertIdentityInput,
	AssertIdentityResult,
	AssignMemberInput,
	AssignMemberResult,
	AuditInput,
	CancelIdentificationInput,
	CancelIdentificationResult,
	CreateScopeInput,
	CreateScopeResult,
	DenyDeviceAuthorizationResult,
	ExchangeAuthCodeInput,
	ExchangeAuthCodeResult,
	FindMemberInput,
	FindMemberResult,
	IamGrantRpc,
	IamHandoffRpc,
	IamMemberChangesRpc,
	IamMembershipRpc,
	IamRevocationRpc,
	IamRpc,
	IamSignInSignalsRpc,
	IamSignOutRpc,
	IamTerminalRpc,
	InspectDeviceAuthorizationInput,
	InspectDeviceAuthorizationResult,
	InspectIdentificationInput,
	InspectIdentificationResult,
	IssueKeyInput,
	IssueKeyResult,
	IssueLinkInput,
	IssueLinkResult,
	Jwks,
	ListAppMembersInput,
	ListAppMembersResult,
	ListMembersInput,
	ListMembersResult,
	ListOwnDeviceAuthorizationsInput,
	ListOwnDeviceAuthorizationsResult,
	ListPrincipalsInput,
	ListPrincipalsResult,
	MemberChangesInput,
	MemberChangesResult,
	MembershipFailure,
	MintFromGrantInput,
	MintFromGrantResult,
	MintFromKeyInput,
	MintFromKeyResult,
	MintTokenInput,
	MintTokenResult,
	RequestDelegationInput,
	RequestDelegationResult,
	RevocationsInput,
	RevocationsResult,
	RevokeKeyInput,
	RevokeKeyResult,
	RevokeLinkInput,
	RevokeLinkResult,
	RevokeMemberInput,
	RevokeMemberResult,
	SignInSignalsInput,
	SignInSignalsResult,
	SignOutInput,
	SignOutResult,
	TerminalFailure,
} from '@fabrika/auth-core'
import { EmailDeliveryError, type EmailSender, pickEmailEnvironment } from '@fabrika/email'
import { cloudflareBindingEmailProviders, type SendEmailBinding } from '@fabrika/email/cloudflare-binding'
import { installationMailSender, PLATFORM_MAIL_CAPABILITIES } from '@fabrika/email/platform'
import { builtinEmailProviders } from '@fabrika/email/providers'
import argon2Wasm from '@phi-ag/argon2/argon2.wasm'
import { WorkerEntrypoint } from 'cloudflare:workers'
import { createIamApp } from './app'
import { bindingApp, isApplicationWorkerBinding } from './binding-identity'
import { runIamMaintenance } from './cron'
import { createIamRepositories } from './db'
import type { Env } from './env'
import { type PasswordHashingRuntime, PBKDF2_SHA256_WORKERS_MAX_ITERATIONS, wasmArgon2idEngine } from './password-crypto'
import { createIamRpc } from './rpc'

/**
 * The Worker's password hashing. workerd compiles no WebAssembly from bytes at run time, so the module arrives compiled,
 * as wrangler bundles a `.wasm` import, and is instantiated on the first derivation of the isolate.
 */
const WORKER_PASSWORD_HASHING: PasswordHashingRuntime = {
	argon2id: wasmArgon2idEngine(() => new WebAssembly.Instance(argon2Wasm)),
	pbkdf2MaxIterations: PBKDF2_SHA256_WORKERS_MAX_ITERATIONS,
}

/**
 * The IAM Worker — the CLOUDFLARE entrypoint, and nothing more. Two `WorkerEntrypoint`s, reached over
 * `env.IAM` service bindings, which do not traverse any public edge: `PropustkaApplication`, the
 * subset an application calls, and the default export `Propustka`, which adds key issuing, device
 * approval, `fetch()` (`/admin/*` + `/auth/*`) and the cron for platform components.
 *
 * There is no logic here. Every method delegates: the RPC surface to `createIamRpc` (src/rpc.ts),
 * `fetch` to `workerApp`, `scheduled` to `runIamMaintenance` (src/cron.ts) — the same
 * three functions the Bun entrypoint (src/node/server.ts) calls. This file's whole job is to bind
 * `cloudflare:workers` to them, and it is the ONLY file in the package that imports it: the Bun
 * process must never load this module, and it must never load `bun:*`/`node:*`.
 * `src/__tests__/entrypoint-isolation.test.ts` walks both import graphs and enforces exactly that.
 *
 * `this.ctx` (an `ExecutionContext`) satisfies `RequestContext` structurally, so it is passed
 * straight through with no adapter.
 */

/**
 * The composition facts this root supplies: which headers carry the client address and the request id.
 *
 * IAM's Worker holds its OWN Custom Domain — it is not behind a proxy Worker — so the hop in front of
 * it is Cloudflare's edge, which writes `CF-Connecting-IP` and `cf-ray` on every request and replaces
 * a caller's. No proxy strips `X-Request-Id` here, so it is caller-chosen and never trusted. See
 * `src/client-address.ts` and `src/request-id.ts` for why IAM refuses to pick either itself.
 */
const workerApp = createIamApp({ clientAddressHeader: 'CF-Connecting-IP', requestIdHeader: 'cf-ray' })
export interface WorkerBindings extends
	Omit<
		Env,
		'DB' | 'REPOSITORIES' | 'FABRIKA_IAM_SIGNING_KEYS' | 'FABRIKA_IAM_PROVISIONING_KEY' | 'EMAIL_CONFIG' | 'EMAIL_PROVIDERS' | 'PASSWORD_HASHING'
	>
{
	DB: D1Database
	FABRIKA_IAM_SIGNING_KEYS?: string
	FABRIKA_IAM_PROVISIONING_KEY?: string
	/** Control's public origin: with a provider and the provisioning key, IAM's mail goes through Control's relay. */
	FABRIKA_CONTROL_URL?: string
	/**
	 * Cloudflare Email Service's `send_email` binding (`SEND_EMAIL_BINDING`), declared only while the installation's
	 * provider is `cloudflare-binding`: IAM's own transport then needs no API token.
	 */
	FABRIKA_EMAIL?: SendEmailBinding
	/** The mail transport's vars and secrets, whichever provider they name. */
	[emailVariable: `FABRIKA_EMAIL_${string}`]: string | undefined
}

/** IAM's relay sender per bindings object, built once; absent where IAM sends with its own provider. */
const relayByBindings = new WeakMap<WorkerBindings, EmailSender | undefined>()

/**
 * The sender to Control's mail relay, when IAM knows Control's origin and holds the provisioning key; `buildServices`
 * uses it only while a provider is configured, as on Zerops. The relay knows IAM by `installationMailKey` of the
 * provisioning key, the secret both Workers hold (Zerops derives it from `FABRIKA_IAM_RPC_KEY`, which a Cloudflare
 * installation has none of).
 */
function relaySender(bindings: WorkerBindings): EmailSender | undefined {
	if (relayByBindings.has(bindings)) return relayByBindings.get(bindings)
	const url = bindings.FABRIKA_CONTROL_URL?.trim() ?? ''
	const secret = bindings.FABRIKA_IAM_PROVISIONING_KEY?.trim() ?? ''
	const sender = url === '' || secret === '' ? undefined : url.startsWith('https://') ? installationMailSender({ url, secret }) : cleartextRelay
	relayByBindings.set(bindings, sender)
	return sender
}

/**
 * What a Worker does with an `http:` Control origin (the deploy refuses one; a var edited by hand can still be one): it
 * never sends the relay key in cleartext across the internet, and the refusal sends the message with IAM's own provider.
 */
const cleartextRelay: EmailSender = {
	capabilities: PLATFORM_MAIL_CAPABILITIES,
	send: () => Promise.reject(new EmailDeliveryError('Platform mail URL is not an https origin', { code: 'invalid_configuration' })),
}

/** Present native Worker bindings as the runtime-neutral IAM environment. */
export function iamEnv(bindings: WorkerBindings): Env {
	const relay = relaySender(bindings)
	return {
		...bindings,
		DB: bindings.DB,
		REPOSITORIES: createIamRepositories(bindings.DB),
		FABRIKA_IAM_SIGNING_KEYS: bindings.FABRIKA_IAM_SIGNING_KEYS ?? '',
		FABRIKA_IAM_PROVISIONING_KEY: bindings.FABRIKA_IAM_PROVISIONING_KEY ?? '',
		EMAIL_CONFIG: pickEmailEnvironment(bindings),
		EMAIL_PROVIDERS: { ...builtinEmailProviders, ...cloudflareBindingEmailProviders(bindings.FABRIKA_EMAIL) },
		PASSWORD_HASHING: WORKER_PASSWORD_HASHING,
		...(relay === undefined ? {} : { PLATFORM_EMAIL_SENDER: relay }),
	}
}

const NOT_ALLOWED: TerminalFailure = { ok: false, reason: 'not_allowed' }
const DELEGATION_NOT_ALLOWED: MembershipFailure = { ok: false, reason: 'not_allowed' }
const MEMBER_CHANGES_NOT_ALLOWED: MembershipFailure = { ok: false, reason: 'not_allowed' }
const GRANT_NOT_ALLOWED: MintFromGrantResult = { ok: false, reason: 'invalid_grant' }
const REVOCATIONS_NOT_ALLOWED: RevocationsResult = { ok: false, reason: 'not_allowed' }

/** Every call builds its surface from the Worker's own bindings; see `PropustkaApplication` for why it is no getter. */
function iamRpc(
	bindings: WorkerBindings,
	ctx: ExecutionContext,
):
	& IamRpc
	& IamHandoffRpc
	& IamGrantRpc
	& IamRevocationRpc
	& IamMembershipRpc
	& IamMemberChangesRpc
	& IamSignOutRpc
	& IamTerminalRpc
	& IamSignInSignalsRpc
{
	return createIamRpc(iamEnv(bindings), ctx)
}

/**
 * What an application's Workers call over `IAM`: the proxy mints and redeems, the SDK verifies, lists and
 * audits, and the framework requests membership operations on its caller's behalf and identifies people at terminals.
 * An identification operation is pinned to the application named by the binding's `props` (`binding-identity.ts`).
 */
export type IamApplicationRpc =
	& Pick<IamRpc, 'getJwks' | 'mintToken' | 'mintFromKey' | 'listPrincipals' | 'audit'>
	& IamHandoffRpc
	& IamGrantRpc
	& IamRevocationRpc
	& IamMembershipRpc
	& IamMemberChangesRpc
	& IamSignOutRpc
	& IamTerminalRpc

/**
 * The entrypoint every application Worker and its proxy bind (`@fabrika/provider-cloudflare` refuses any
 * other). It holds no getter or field: workerd serves every prototype member over RPC, and a getter
 * returning the env or the RPC object would hand a caller IAM's secrets and every method withheld here.
 */
export class PropustkaApplication extends WorkerEntrypoint<WorkerBindings> implements IamApplicationRpc {
	mintToken(input: MintTokenInput): Promise<MintTokenResult> {
		return iamRpc(this.env, this.ctx).mintToken(input)
	}

	mintFromKey(input: MintFromKeyInput): Promise<MintFromKeyResult> {
		return iamRpc(this.env, this.ctx).mintFromKey(input)
	}

	/** Cross-host handoff redemption (ADR-0022), absent from `IamRpc`: the proxy Worker narrows this binding structurally. */
	exchangeAuthCode(input: ExchangeAuthCodeInput): Promise<ExchangeAuthCodeResult> {
		return iamRpc(this.env, this.ctx).exchangeAuthCode(input)
	}

	/** An agent's grant exchanged for its person's token (ADR-0090); like a delegation grant, only the proxy obtains one. */
	mintFromGrant(input: MintFromGrantInput): Promise<MintFromGrantResult> {
		return isApplicationWorkerBinding(this.ctx) ? Promise.resolve(GRANT_NOT_ALLOWED) : iamRpc(this.env, this.ctx).mintFromGrant(input)
	}

	/** The proxy's revocation feed (ADR-0022); like an agent's grant, the proxy's alone, never an application's. */
	revocations(input: RevocationsInput): Promise<RevocationsResult> {
		return isApplicationWorkerBinding(this.ctx) ? Promise.resolve(REVOCATIONS_NOT_ALLOWED) : iamRpc(this.env, this.ctx).revocations(input)
	}

	getJwks(): Promise<Jwks> {
		return iamRpc(this.env, this.ctx).getJwks()
	}

	audit(event: AuditInput): Promise<void> {
		return iamRpc(this.env, this.ctx).audit(event)
	}

	listPrincipals(input: ListPrincipalsInput): Promise<ListPrincipalsResult> {
		return iamRpc(this.env, this.ctx).listPrincipals(input)
	}

	// The method stays for every framework release's binding check; only the proxy obtains a grant (ADR-0022 rule 6).
	requestDelegation(input: RequestDelegationInput): Promise<RequestDelegationResult> {
		return isApplicationWorkerBinding(this.ctx) ? Promise.resolve(DELEGATION_NOT_ALLOWED) : iamRpc(this.env, this.ctx).requestDelegation(input)
	}

	createScope(input: CreateScopeInput): Promise<CreateScopeResult> {
		return iamRpc(this.env, this.ctx).createScope(input)
	}

	assignMember(input: AssignMemberInput): Promise<AssignMemberResult> {
		return iamRpc(this.env, this.ctx).assignMember(input)
	}

	revokeMember(input: RevokeMemberInput): Promise<RevokeMemberResult> {
		return iamRpc(this.env, this.ctx).revokeMember(input)
	}

	listMembers(input: ListMembersInput): Promise<ListMembersResult> {
		return iamRpc(this.env, this.ctx).listMembers(input)
	}

	listAppMembers(input: ListAppMembersInput): Promise<ListAppMembersResult> {
		return iamRpc(this.env, this.ctx).listAppMembers(input)
	}

	findMember(input: FindMemberInput): Promise<FindMemberResult> {
		return iamRpc(this.env, this.ctx).findMember(input)
	}

	issueLink(input: IssueLinkInput): Promise<IssueLinkResult> {
		return iamRpc(this.env, this.ctx).issueLink(input)
	}

	revokeLink(input: RevokeLinkInput): Promise<RevokeLinkResult> {
		return iamRpc(this.env, this.ctx).revokeLink(input)
	}

	/** Pinned like the identification operations below: a job's credential alone never says which deployment presents it. */
	memberChanges(input: MemberChangesInput): Promise<MemberChangesResult> {
		return bindingApp(this.ctx) === input.app ? iamRpc(this.env, this.ctx).memberChanges(input) : Promise.resolve(MEMBER_CHANGES_NOT_ALLOWED)
	}

	signOut(input: SignOutInput): Promise<SignOutResult> {
		return iamRpc(this.env, this.ctx).signOut(input)
	}

	// The identification operations are pinned to the application whose deployment holds the binding, as the membership
	// transport pins its key's (ADR-0067 §3): a credential's audience proves nothing about who calls.
	inspectIdentification(input: InspectIdentificationInput): Promise<InspectIdentificationResult> {
		return bindingApp(this.ctx) === input.app ? iamRpc(this.env, this.ctx).inspectIdentification(input) : Promise.resolve(NOT_ALLOWED)
	}

	assertIdentity(input: AssertIdentityInput): Promise<AssertIdentityResult> {
		return bindingApp(this.ctx) === input.app ? iamRpc(this.env, this.ctx).assertIdentity(input) : Promise.resolve(NOT_ALLOWED)
	}

	cancelIdentification(input: CancelIdentificationInput): Promise<CancelIdentificationResult> {
		return bindingApp(this.ctx) === input.app ? iamRpc(this.env, this.ctx).cancelIdentification(input) : Promise.resolve(NOT_ALLOWED)
	}
}

/** The default export: the whole `IamRpc`, `/admin/*` + `/auth/*`, and the cron. Only platform components bind it. */
export class Propustka extends PropustkaApplication implements IamRpc, IamHandoffRpc, IamSignInSignalsRpc {
	inspectDeviceAuthorization(input: InspectDeviceAuthorizationInput): Promise<InspectDeviceAuthorizationResult> {
		return iamRpc(this.env, this.ctx).inspectDeviceAuthorization(input)
	}

	approveDeviceAuthorization(input: ApproveDeviceAuthorizationInput): Promise<ApproveDeviceAuthorizationResult> {
		return iamRpc(this.env, this.ctx).approveDeviceAuthorization(input)
	}

	denyDeviceAuthorization(input: InspectDeviceAuthorizationInput): Promise<DenyDeviceAuthorizationResult> {
		return iamRpc(this.env, this.ctx).denyDeviceAuthorization(input)
	}

	listOwnDeviceAuthorizations(input: ListOwnDeviceAuthorizationsInput): Promise<ListOwnDeviceAuthorizationsResult> {
		return iamRpc(this.env, this.ctx).listOwnDeviceAuthorizations(input)
	}

	revokeKey(input: RevokeKeyInput): Promise<RevokeKeyResult> {
		return iamRpc(this.env, this.ctx).revokeKey(input)
	}

	issueKey(input: IssueKeyInput): Promise<IssueKeyResult> {
		return iamRpc(this.env, this.ctx).issueKey(input)
	}

	/** Operations' security alerts; never on `PropustkaApplication`, which every application binds. */
	signInSignals(input: SignInSignalsInput): Promise<SignInSignalsResult> {
		return iamRpc(this.env, this.ctx).signInSignals(input)
	}

	override fetch(request: Request): Promise<Response> {
		return workerApp.fetch(request, iamEnv(this.env), this.ctx)
	}

	/**
	 * Daily cron (see `triggers.crons`): prune old auth-log and password-transient rows.
	 * `WorkerEntrypoint.scheduled` receives only the controller; `env`/`ctx` come from `this`.
	 */
	override scheduled(_controller: ScheduledController): Promise<void> {
		runIamMaintenance(iamEnv(this.env), this.ctx)
		return Promise.resolve()
	}
}

export default Propustka
