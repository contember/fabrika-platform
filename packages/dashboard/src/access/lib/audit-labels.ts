import { parseAppEnvironmentId } from '@fabrika/auth-core'
import { ALL_ENVIRONMENTS, APPROVAL_MODES, type ApprovalMode, POLICY_CATEGORIES } from '@fabrika/control-contract'
import { type AuditEventDto, IAM_APP_ID, type PrincipalListItem } from '@fabrika/iam-contract'
import { z } from 'zod'
import { categoryLabel, modeLabel } from '../../lib/environment-protection'

const ACTION_LABELS = new Map<string, string>([
	['iam.admin.access', 'Administration request'],
	['iam.principal.invite', 'Account created by an administrator'],
	['iam.principal.create', 'Account created'],
	['iam.principal.activate', 'First sign-in by e-mail'],
	['iam.principal.bootstrap', 'Bootstrap account created'],
	['iam.principal.claim', 'Organization identity linked'],
	['iam.principal.refresh', 'Identity updated from the organization'],
	['iam.principal.disable', 'Account disabled'],
	['iam.principal.enable', 'Account enabled'],
	['iam.principal.promote', 'Account made internal'],
	['iam.grant.create', 'Access added'],
	['iam.grant.update', 'Access updated'],
	['iam.grant.revoke', 'Access removed'],
	['iam.grant.request', 'Access change requested'],
	['iam.grant.request.reject', 'Access change request rejected'],
	['iam.grant_approval.set', 'Grant approvals mirrored from Control'],
	['iam.policy.create', 'Policy created'],
	['iam.policy.update', 'Policy updated'],
	['iam.policy.delete', 'Policy deleted'],
	['iam.apikey.create', 'API key issued'],
	['iam.apikey.rotate', 'API key rotated'],
	['iam.apikey.revoke', 'API key revoked'],
	['iam.credential.create', 'Credential issued'],
	['iam.credential.revoke', 'Credential revoked'],
	['iam.scope.create', 'Scope created'],
	['iam.member.assign', 'Membership assigned'],
	['iam.member.revoke', 'Membership removed'],
	['iam.member.invite', 'Invitation created'],
	['iam.member.reinvite', 'Invitation renewed'],
	['iam.member.uninvite', 'Invitation withdrawn'],
	['iam.member.accept', 'Invitation accepted'],
	['iam.link.issue', 'Sign-in link issued'],
	['iam.link.revoke', 'Sign-in link revoked'],
	['iam.password.enrollment.issue', 'Password setup link issued'],
	['iam.password.enrollment.complete', 'Password set'],
	['iam.password.enrollment.delivery_failed', 'Password setup email failed'],
	['iam.password.reset.issue', 'Password reset link issued'],
	['iam.password.reset.complete', 'Password reset completed'],
	['iam.password.reset.delivery_failed', 'Password reset email failed'],
	['iam.mail.relay_fallback', "Email sent past Control's mail relay"],
	['iam.password.disable', 'Password sign-in disabled'],
	['iam.email_sign_in.enable', 'E-mail sign-in allowed'],
	['iam.email_sign_in.enable_externals', 'E-mail sign-in allowed for every external person'],
	['iam.email_sign_in.disable', 'E-mail sign-in withdrawn'],
	['iam.email_sign_in.send', 'Sign-in link sent'],
	['iam.email_sign_in.delivery_failed', 'Sign-in link could not be sent'],
	['iam.password.rehash', 'Password hash upgraded'],
	['iam.second_factor.enrol', 'Two-step sign-in turned on'],
	['iam.second_factor.recovery_code.use', 'Recovery code used to sign in'],
	['iam.second_factor.throttle', 'Two-step sign-in blocked after wrong codes'],
	['iam.second_factor.reset', 'Two-step sign-in reset'],
	['iam.passkey.register', 'Passkey added'],
	['iam.passkey.remove', 'Passkey removed'],
	['iam.passkey.reset', 'Passkeys reset'],
	['iam.password_policy.update', 'Minimum password length changed'],
	['iam.terminal.enrol', 'Terminal enrolled'],
	['iam.terminal.profile.update', 'Terminal settings changed'],
	['iam.terminal.revoke', 'Terminal revoked'],
	['iam.scope_values.read', 'Scope values read from the application'],
	['iam.session.revoke', 'Browser session ended'],
	['iam.session.revoke_all', 'All browser sign-ins ended'],
	['iam.oauth.grant.create', 'Client authorized'],
	['iam.oauth.grant.revoke', 'Connected client disconnected'],
	['iam.app.schema.reconcile', 'Access schema reconciled'],
	['iam.app.return-origins.set', 'Return origins set'],
	['iam.workload.key.issue', 'Workload key issued'],
	['iam.workload.key.revoke', 'Workload key revoked'],
	['iam.membership-key.issue', 'Membership transport key issued'],
	['iam.brand.update', 'Installation branding updated'],
	['iam.scim.token.rotate', 'Provisioning token created'],
	['iam.scim.token.revoke', 'Provisioning token removed'],
	['iam.scim.user.update', 'Account updated by the identity provider'],
	['iam.scim.user.delete', 'Account deleted by the identity provider'],
	['iam.external_app.put', 'External application saved'],
	['iam.external_app.delete', 'External application deleted'],
	['iam.oauth_client.put', 'Authoring client saved'],
	['iam.oauth_client.delete', 'Authoring client removed'],
	['iam.oauth_registry.import', 'OAuth client list imported'],
])

/** Control's own events: its use cases audit through IAM. A label says only what the event alone proves. */
const CONTROL_ACTION_LABELS = new Map<string, string>([
	['app.create', 'Application registered'],
	['app.update', 'Application source changed'],
	['app.owner.set', 'Application owner changed'],
	['app.delete', 'Application deleted'],
	['app.env.upsert', 'Environment saved'],
	['app.env.delete', 'Environment deleted'],
	['app.env.suspend', 'Environment taken offline'],
	['app.env.resume', 'Environment back online'],
	['app.env.mcp', 'Tools for AI agents changed'],
	['app.env.token_key.rotate', 'Token key rotation requested'],
	['app.secret.set', 'Secret set'],
	['app.secret.upsert', 'Secret set'],
	['app.secret.rotate', 'Secret rotated'],
	['app.secret.delete', 'Secret deleted'],
	['app.var.upsert', 'Variable set'],
	['app.var.delete', 'Variable deleted'],
	['deploy.trigger', 'Deploy started'],
	['access.approve', 'Approval decided'],
	['access.protect', 'Approval rules changed'],
	['data.backups.schedule', 'Daily backups changed'],
	['namespace.create', 'Namespace created'],
	['namespace.adopt', 'Namespace adopted'],
	['namespace.reconcile', 'Namespace repair queued'],
	['namespace.republish', 'Namespace proxy republished'],
	['namespace.update', 'Namespace changed'],
	['namespace.remove', 'Namespace removed'],
	['namespace.claims.release', 'Namespace resources released'],
	['source.connection.start', 'Source connection started'],
	['source.connection.handoff', 'Source connection handed to GitHub'],
	['source.connection.connected', 'Source connection connected'],
	['source.connection.cancel', 'Source connection cancelled'],
	['source.connection.discard', 'Source connection setup discarded'],
	['source.connection.repair', 'Source connection repair attempted'],
	['source.connection.reconcile', 'Source connection checked'],
	['source.workspace.create', 'Agent workspace created'],
	['source.workspace.commit', 'Agent workspace changed'],
	['source.workspace.abandon', 'Agent workspace abandoned'],
	['source.pull-request.create', 'Pull request opened'],
	['dev.bind', 'Dev sandbox started'],
	['dev.checks', 'Dev sandbox checks requested'],
	['dev.reset', 'Dev sandbox reset'],
])

/** An approved request's execution, audited under its procedure with the state it ended in. */
const APPROVED_REQUEST_LABELS = new Map<string, string>([
	['apps.update', 'Approved request: application source changed'],
	['apps.environments.put', 'Approved request: environment saved'],
	['apps.environments.rotateTokenKey', 'Approved request: token key rotation'],
	['apps.environments.suspend', 'Approved request: environment taken offline'],
	['apps.environments.resume', 'Approved request: environment back online'],
	['apps.secrets.put', 'Approved request: secret set'],
	['apps.secrets.delete', 'Approved request: secret deleted'],
	['vault.set', 'Approved request: secret set'],
	['vault.rotate', 'Approved request: secret rotated'],
	['vault.delete', 'Approved request: secret deleted'],
	['apps.variables.put', 'Approved request: variable set'],
	['apps.variables.delete', 'Approved request: variable deleted'],
	['data.backups.setSchedule', 'Approved request: daily backups changed'],
	['data.start', 'Approved request: data operation'],
	['data.recover', 'Approved request: data recovery'],
	['iam.grants.create', 'Approved request: agent access'],
	['people', 'Approved request: people and their roles'],
	['policy', 'Approved request: named policy'],
	['policy.delete', 'Approved request: deletion of a named policy'],
	['apps.environments.delete', 'Approved request: environment deleted'],
	['apps.delete', 'Approved request: application deleted'],
	['apps.environments.setMcp', 'Approved request: tools for AI agents'],
	['namespaces.create', 'Approved request: deployment namespace created'],
	['namespaces.adopt', 'Approved request: deployment namespace taken over'],
	['namespaces.update', 'Approved request: deployment namespace changed'],
	['mail.rules.set', 'Approved request: mail rule set'],
	['mail.rules.remove', 'Approved request: mail rule removed'],
	['mail.messages.release', 'Approved request: held message released'],
	['mail.messages.requeue', 'Approved request: message sent again'],
	['operations.alerts.set', 'Approved request: alert set'],
	['operations.channels.set', 'Approved request: alert webhook set'],
	['operations.channels.remove', 'Approved request: alert webhook removed'],
	['operations.healthChecks.set', 'Approved request: health check set'],
	['operations.healthChecks.remove', 'Approved request: health check removed'],
	['iam.apiKeys.provision', 'Approved request: API key'],
])

/**
 * The fields of a Control event's metadata a label or a subject reads, each parsed on its own, so one of another type
 * does not drop the rest. `state` means what the action makes it: a request execution's or a data operation's.
 */
const controlMetadata = z.object({
	appId: z.string().optional().catch(undefined),
	env: z.string().optional().catch(undefined),
	decision: z.enum(['approve', 'reject']).optional().catch(undefined),
	partial: z.boolean().optional().catch(undefined),
	cancelled: z.boolean().optional().catch(undefined),
	requested: z.boolean().optional().catch(undefined),
	daily: z.boolean().optional().catch(undefined),
	from: z.boolean().optional().catch(undefined),
	to: z.boolean().optional().catch(undefined),
	mcp: z.string().optional().catch(undefined),
	previous: z.string().optional().catch(undefined),
	state: z.string().optional().catch(undefined),
})

type ControlMetadata = z.infer<typeof controlMetadata>

function parseControlMetadata(metadata: unknown): ControlMetadata {
	const parsed = controlMetadata.safeParse(metadata)
	return parsed.success ? parsed.data : {}
}

/** A label that depends on what the event did, where its metadata says; `null` falls back to the action's own. */
function controlOutcomeLabel(action: string, label: string, metadata: ControlMetadata): string | null {
	switch (action) {
		case 'deploy.trigger':
			if (metadata.cancelled === true) return 'Deploy cancelled'
			return metadata.requested === true ? 'Deploy requested' : null
		case 'access.approve':
			if (metadata.decision === 'reject') return 'Change rejected'
			if (metadata.decision === 'approve') return metadata.partial === true ? 'Change approved by the first of two' : 'Change approved'
			return null
		case 'access.protect':
			if (metadata.from === false && metadata.to === true) return 'Approval turned on'
			if (metadata.from === true && metadata.to === false) return 'Approval turned off'
			return null
		case 'app.env.mcp':
			// A repeated call publishes the same setting again.
			if (metadata.mcp !== undefined && metadata.mcp === metadata.previous) return 'Tools for AI agents published again'
			if (metadata.mcp === 'off') return 'Tools for AI agents turned off'
			return metadata.mcp === 'cli' ? 'Tools for AI agents turned on' : null
		case 'data.backups.schedule':
			return metadata.daily === undefined ? null : metadata.daily ? 'Daily backups turned on' : 'Daily backups turned off'
		// Audited before the use case answers; the data operation's state says whether the mode took effect.
		case 'app.env.suspend':
			if (metadata.state === 'failed') return 'Taking the environment offline failed'
			return metadata.state === 'running' ? 'Environment going offline, not yet confirmed' : null
		case 'app.env.resume':
			if (metadata.state === 'failed') return 'Bringing the environment back online failed'
			return metadata.state === 'running' ? 'Environment coming back online, not yet confirmed' : null
	}
	if (!APPROVED_REQUEST_LABELS.has(action)) return null
	if (metadata.state === 'failed') return `${label} (failed)`
	if (metadata.state === 'unknown') return `${label} (outcome unknown)`
	return null
}

/** What an audit row's `resourceType` names, in the console's words; a type not listed here reads with spaces for underscores. */
const RESOURCE_TYPE_LABELS: ReadonlyMap<string, string> = new Map([
	['app', 'application'],
	['app_env', 'environment'],
	['app_secret', 'secret'],
	['app_var', 'variable'],
	['approval_plan', 'approval plan'],
	['approval_request', 'approval request'],
	['admin_route', 'admin route'],
	['credential', 'credential'],
	['deployment_namespace', 'namespace'],
	['external_app', 'external application'],
	['grant', 'grant'],
	['grant_request', 'access request'],
	['installation_brand', 'branding'],
	['membership', 'group membership'],
	['membership_transport_key', 'group sync key'],
	['oauth_client', 'connected client'],
	['oauth_grant', 'client sign-in'],
	['password_policy', 'password policy'],
	['principal', 'account'],
	['run', 'deploy run'],
	['scim_token', 'directory sync token'],
	['session', 'session'],
	['source_connection', 'source connection'],
	['terminal', 'terminal'],
	['workspace', 'workspace'],
])

export function resourceTypeLabel(resourceType: string): string {
	return RESOURCE_TYPE_LABELS.get(resourceType) ?? resourceType.replaceAll('_', ' ')
}

/** The resources whose id Control writes as `<app>/<env>` or `<app>/<env or *>/<name>`. */
const CONTROL_RESOURCE_PARTS: ReadonlyMap<string, number> = new Map([['app_env', 2], ['app_secret', 3], ['app_var', 3]])

/**
 * What a Control event was about, in the console's words: `notes / prod`, `notes / all environments · API_KEY`. Read
 * from the id of an environment, a secret or a variable, else from the application and environment its metadata names;
 * `null` when it names neither, and the caller shows the id.
 */
export function controlAuditSubject(event: { resourceType: string; resourceId: string | null; metadata: unknown }): string | null {
	const parts = CONTROL_RESOURCE_PARTS.get(event.resourceType)
	const fromId = parts === undefined || event.resourceId === null ? [] : event.resourceId.split('/')
	const [appId, env, name] = fromId
	if (fromId.length === parts && fromId.every((part) => part !== '') && appId !== undefined && env !== undefined) return subject(appId, env, name)
	const metadata = parseControlMetadata(event.metadata)
	return metadata.appId === undefined ? null : subject(metadata.appId, metadata.env)
}

function subject(appId: string, env?: string, name?: string): string {
	const where = env === undefined ? appId : `${appId} / ${env === ALL_ENVIRONMENTS ? 'all environments' : env}`
	return name === undefined ? where : `${where} · ${name}`
}

/**
 * Why IAM revoked OAuth grants: a change to the client registry (ADR-0089), one record per change; or the passkey that
 * confirmed an agent grant gone, one record per grant.
 */
const REVOCATION_LABELS = new Map<string, string>([
	['client_removed', 'Sign-ins revoked: client removed'],
	['resource_changed', 'Sign-ins revoked: resource changed'],
	['application_removed', 'Sign-ins revoked: application deleted'],
	['passkey_reset', 'Connected client disconnected: passkeys reset'],
	['passkey_removed', 'Connected client disconnected: passkey removed'],
])

function metadataReason(metadata: unknown): string | null {
	if (typeof metadata !== 'object' || metadata === null) return null
	const reason: unknown = Reflect.get(metadata, 'reason')
	return typeof reason === 'string' ? reason : null
}

/** Audit actions are open-ended. Preserve an unknown code so it can still be found in the audit log. */
export function auditActionLabel(action: string, metadata?: unknown): string {
	if (action === 'iam.oauth.grant.revoke') {
		const reason = metadataReason(metadata)
		const label = reason === null ? undefined : REVOCATION_LABELS.get(reason)
		if (label !== undefined) return label
	}
	const control = CONTROL_ACTION_LABELS.get(action) ?? APPROVED_REQUEST_LABELS.get(action)
	if (control !== undefined) return controlOutcomeLabel(action, control, parseControlMetadata(metadata)) ?? control
	return ACTION_LABELS.get(action) ?? action
}

/**
 * A grant change's record names its holder, role, application and scope (IAM's `iam.grant.*`, ADR-0085: `scopeValues`
 * when the grant has several). Each field is parsed on its own, so one of another type does not drop the rest.
 */
const grantMetadata = z.object({
	principalId: z.string().optional().catch(undefined),
	roleKey: z.string().nullable().optional().catch(undefined),
	permissions: z.array(z.unknown()).nullable().optional().catch(undefined),
	scopeType: z.string().nullable().optional().catch(undefined),
	scopeValue: z.string().nullable().optional().catch(undefined),
	scopeValues: z.array(z.string()).optional().catch(undefined),
	app: z.string().nullable().optional().catch(undefined),
})

const GRANT_ACTIONS: ReadonlySet<string> = new Set([
	'iam.grant.create',
	'iam.grant.update',
	'iam.grant.revoke',
	'iam.grant.request',
	'iam.grant.request.reject',
])

type GrantEvent = Pick<AuditEventDto, 'action' | 'app' | 'metadata'>

function parseGrantMetadata(event: GrantEvent) {
	if (!GRANT_ACTIONS.has(event.action)) return null
	const parsed = grantMetadata.safeParse(event.metadata)
	return parsed.success ? parsed.data : null
}

/** The people grant changes name as their holder, for the page to look up beside its actors. */
export function grantHolderIds(events: readonly GrantEvent[]): string[] {
	const ids = new Set<string>()
	for (const event of events) {
		const holder = parseGrantMetadata(event)?.principalId
		if (holder !== undefined) ids.add(holder)
	}
	return [...ids]
}

/** `notes@prod` as `notes / prod`; an installation service keeps its id. */
/** An IAM application id in words: its display name where `names` has one (the console's app reads "Console"), else the id. */
export function iamAppText(app: string, names: ReadonlyMap<string, string> = new Map()): string {
	const named = names.get(app)
	if (named !== undefined) return named
	const parsed = parseAppEnvironmentId(app)
	return parsed === null ? app : `${parsed.app} / ${parsed.env}`
}

/**
 * What a grant change was about, in words: `Admin at notes / prod for Alice`, `editor in project p1 at notes / prod for
 * Alice`. Null for any other event, and for a grant record that names neither a role nor a holder.
 */
export function grantSubject(
	event: GrantEvent,
	people: ReadonlyMap<string, PrincipalListItem>,
	names: ReadonlyMap<string, string> = new Map(),
): string | null {
	const metadata = parseGrantMetadata(event)
	if (metadata === null) return null
	const role = metadata.roleKey === 'admin'
		? 'Admin'
		: typeof metadata.roleKey === 'string'
		? metadata.roleKey
		: metadata.permissions != null
		? 'custom permissions'
		: null
	const holder = metadata.principalId === undefined ? null : people.get(metadata.principalId)?.label ?? metadata.principalId
	if (role === null && holder === null) return null
	const values = metadata.scopeValues ?? (typeof metadata.scopeValue === 'string' ? [metadata.scopeValue] : [])
	const scope = typeof metadata.scopeType === 'string' && values.length > 0 ? ` in ${metadata.scopeType} ${values.join(', ')}` : ''
	// A delegated change records under its application; an administrator's under IAM's own id, which names no place.
	const app = metadata.app === null
		? 'every application'
		: metadata.app !== undefined
		? iamAppText(metadata.app, names)
		: event.app === IAM_APP_ID
		? null
		: iamAppText(event.app, names)
	return `${role ?? 'Access'}${scope}${app === null ? '' : ` at ${app}`}${holder === null ? '' : ` for ${holder}`}`
}

/** An approval-rules change records the whole policy and settings before and after (`access.protect`). */
const protectionMetadata = z.object({
	policyFrom: z.record(z.string(), z.unknown()).optional().catch(undefined),
	policyTo: z.record(z.string(), z.unknown()).optional().catch(undefined),
	settingsFrom: z.record(z.string(), z.unknown()).optional().catch(undefined),
	settingsTo: z.record(z.string(), z.unknown()).optional().catch(undefined),
})

function approvalMode(value: unknown): ApprovalMode | null {
	return APPROVAL_MODES.find((mode) => mode === value) ?? null
}

/**
 * Which rules an approval-rules change changed: one line per category whose mode moved, then one for the settings
 * beside them. Empty for any other event, and for a record from before Control wrote the policy into it.
 */
export function protectionChanges(event: Pick<AuditEventDto, 'action' | 'metadata'>): string[] {
	if (event.action !== 'access.protect') return []
	const parsed = protectionMetadata.safeParse(event.metadata)
	if (!parsed.success) return []
	const { policyFrom, policyTo, settingsFrom, settingsTo } = parsed.data
	const lines: string[] = []
	if (policyFrom !== undefined && policyTo !== undefined) {
		for (const category of POLICY_CATEGORIES) {
			const from = approvalMode(policyFrom[category])
			const to = approvalMode(policyTo[category])
			if (from !== null && to !== null && from !== to) lines.push(`${categoryLabel(category)}: ${modeLabel(from)} → ${modeLabel(to)}`)
		}
	}
	if (settingsFrom !== undefined && settingsTo !== undefined && JSON.stringify(settingsFrom) !== JSON.stringify(settingsTo)) {
		const hoursFrom = settingsFrom['requestTtlHours']
		const hoursTo = settingsTo['requestTtlHours']
		const otherFrom = JSON.stringify({ ...settingsFrom, requestTtlHours: null })
		const otherTo = JSON.stringify({ ...settingsTo, requestTtlHours: null })
		if (typeof hoursFrom === 'number' && typeof hoursTo === 'number' && hoursFrom !== hoursTo) {
			lines.push(`Hours a request waits for a decision: ${hoursFrom} h → ${hoursTo} h`)
		}
		if (otherFrom !== otherTo) lines.push('Other approval settings')
	}
	return lines
}

/**
 * What an event was about, in words, for a feed: a Control event's application and environment (with the first rule an
 * approval-rules change changed), or a grant change's role, place and holder. Null when the event names neither, and
 * the caller shows what it has.
 */
export function auditSubject(
	event: AuditEventDto,
	people: ReadonlyMap<string, PrincipalListItem>,
	names: ReadonlyMap<string, string> = new Map(),
): string | null {
	const grant = grantSubject(event, people, names)
	if (grant !== null) return grant
	const where = controlAuditSubject(event)
	const [first, ...rest] = protectionChanges(event)
	if (first === undefined) return where
	const change = rest.length === 0 ? first : `${first} (and ${rest.length} more)`
	return where === null ? change : `${where} · ${change}`
}
