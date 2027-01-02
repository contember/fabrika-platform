import type {
	AssignMemberResult,
	CreateScopeResult,
	FindMemberResult,
	IamMemberChangesRpc,
	IamMembershipRpc,
	IamSignOutRpc,
	InvitationOptions,
	IssueLinkResult,
	ListAppMembersResult,
	ListMembersResult,
	MemberChangesResult,
	MembershipCaller,
	MemberTarget,
	RequestDelegationResult,
	RevokeLinkResult,
	RevokeMemberInput,
	RevokeMemberResult,
	Scope,
	SignOutInput,
	SignOutResult,
} from '@fabrika/auth-core'

/**
 * The caller a membership request is made for: the verified token the proxy injected on THIS request, and
 * the request's correlation id. IAM resolves the caller from the token and checks its live permissions; a
 * delegation grant is bound to the request id, so both calls of one request carry the same one.
 */
export interface MembershipRequestCaller {
	readonly credential: string
	readonly requestId: string
}

/** The transport to IAM: the membership operations, and the sign-outs and the question of who lost access where it knows them. */
export type IamMembershipBinding = IamMembershipRpc & Partial<IamSignOutRpc> & Partial<IamMemberChangesRpc>

/** The env `createIamMembership` reads; an application's `env` satisfies it structurally. */
export interface IamMembershipEnv {
	/** IAM's application entrypoint on Cloudflare, or `HttpIamRpc` off it. */
	IAM?: IamMembershipBinding
	FABRIKA_IAM_APP_ID?: string
}

/**
 * The SDK half of the membership operations. It REQUESTS, on the caller's behalf: IAM decides, generates
 * every value, writes every grant and issues every key. Nothing here mints, signs or names an actor, and
 * every result is IAM's answer as it came.
 */
export class IamMembership {
	constructor(
		private readonly binding: IamMembershipBinding,
		private readonly appId: string,
	) {}

	/**
	 * A single-use grant for one request to `endpoint`. IAM refuses it on every application transport (ADR-0022 rule 6):
	 * only the proxy obtains one, and the application spends the grant the proxy forwards.
	 */
	requestDelegation(caller: MembershipRequestCaller, endpoint: string): Promise<RequestDelegationResult> {
		return this.binding.requestDelegation({ ...this.caller(caller), endpoint })
	}

	/** A new value of `dimension`, with the caller granted the dimension's creator role in it. */
	createScope(caller: MembershipRequestCaller, delegation: string, dimension: string): Promise<CreateScopeResult> {
		return this.binding.createScope({ ...this.caller(caller), delegation, dimension })
	}

	/** `invitation` goes with an address only: its name of the person, label, message, locale and resend (`InvitationOptions`). */
	assignMember(
		caller: MembershipRequestCaller,
		delegation: string,
		scope: Scope,
		role: string,
		member: MemberTarget,
		invitation?: InvitationOptions,
	): Promise<AssignMemberResult> {
		return this.binding.assignMember({ ...this.caller(caller), delegation, scope, role, member, ...(invitation === undefined ? {} : { invitation }) })
	}

	revokeMember(caller: MembershipRequestCaller, delegation: string, scope: Scope, member: RevokeMemberInput['member']): Promise<RevokeMemberResult> {
		return this.binding.revokeMember({ ...this.caller(caller), delegation, scope, member })
	}

	listMembers(caller: MembershipRequestCaller, scope: Scope): Promise<ListMembersResult> {
		return this.binding.listMembers({ ...this.caller(caller), scope })
	}

	/** One page of the application's own people; `after` is the previous page's `next`. */
	listAppMembers(caller: MembershipRequestCaller, after?: string): Promise<ListAppMembersResult> {
		return this.binding.listAppMembers({ ...this.caller(caller), ...(after === undefined ? {} : { after }) })
	}

	/** One principal among the members of `scope`, for an endpoint of `action` on, in or below its dimension. */
	findMember(caller: MembershipRequestCaller, scope: Scope, principalId: string, action: string): Promise<FindMemberResult> {
		return this.binding.findMember({ ...this.caller(caller), scope, principalId, action })
	}

	/** A share link of `mount` for `chain[0]`; `chain` is the object and every value containing it, outward. */
	issueLink(caller: MembershipRequestCaller, mount: string, chain: Scope[], days: number): Promise<IssueLinkResult> {
		return this.binding.issueLink({ ...this.caller(caller), mount, chain, days })
	}

	revokeLink(caller: MembershipRequestCaller, id: string): Promise<RevokeLinkResult> {
		return this.binding.revokeLink({ ...this.caller(caller), id })
	}

	/** One page of the application's people and where their access stands, for the job that declares `memberChanges`. */
	memberChanges(caller: MembershipRequestCaller, since: number | null, after?: string): Promise<MemberChangesResult> {
		return this.binding.memberChanges?.({ ...this.caller(caller), since, ...(after === undefined ? {} : { after }) })
			?? Promise.reject(new Error('this IAM membership transport has no memberChanges'))
	}

	/** Whether the transport knows the sign-outs of ADR-0104 §6; one that predates them does not. */
	get signsOut(): boolean {
		return this.binding.signOut !== undefined
	}

	/** Ends every session the person of `request` holds in the installation, once per request id. */
	signOut(caller: MembershipRequestCaller, request: Omit<SignOutInput, keyof MembershipCaller>): Promise<SignOutResult> {
		const { id, principalId, requestedBy, requestedAt } = request
		if (this.binding.signOut === undefined) {
			return Promise.reject(new Error('the IAM transport signs nobody out'))
		}
		return this.binding.signOut({ ...this.caller(caller), id, principalId, requestedBy, requestedAt })
	}

	private caller(caller: MembershipRequestCaller): { app: string; credential: string; requestId: string } {
		return { app: this.appId, credential: caller.credential, requestId: caller.requestId }
	}
}

/** Build the membership client from the env. Throws when the app id or the binding is missing. */
export function createIamMembership(env: IamMembershipEnv, opts: { appId?: string } = {}): IamMembership {
	const appId = opts.appId ?? env.FABRIKA_IAM_APP_ID
	if (appId === undefined || appId === '') {
		throw new Error('createIamMembership: app id is required — pass opts.appId or set env.FABRIKA_IAM_APP_ID')
	}
	if (env.IAM === undefined) {
		throw new Error('createIamMembership: the IAM binding is missing (env.IAM)')
	}
	return new IamMembership(env.IAM, appId)
}
