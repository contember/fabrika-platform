import type { AuditEventDto, PrincipalListItem } from '@fabrika/iam-contract'

/** Who an audit row says acted, as the page shows it. */
export type AuditActor =
	| { kind: 'credential'; credentialId: string; owner: string | null }
	| { kind: 'principal'; principalId: string; label: string; isUser: boolean }
	| { kind: 'label'; label: string }

/**
 * The principals a page of audit rows names by id alone. IAM writes no address into an audit row, so a user's label
 * there is its id; a service's is its key name already.
 */
export function actorIdsToResolve(events: readonly AuditEventDto[]): string[] {
	const ids = new Set<string>()
	for (const event of events) {
		if (event.credentialId === null && event.principalId !== null && event.principalLabel === event.principalId) {
			ids.add(event.principalId)
		}
	}
	return [...ids]
}

/** One lookup per distinct principal; one that cannot be read is left out and its rows keep the id. */
export async function resolveActors(
	principalIds: readonly string[],
	getPrincipal: (principalId: string) => Promise<PrincipalListItem>,
): Promise<Map<string, PrincipalListItem>> {
	const settled = await Promise.allSettled(principalIds.map(getPrincipal))
	const resolved = new Map<string, PrincipalListItem>()
	for (const result of settled) {
		if (result.status === 'fulfilled') resolved.set(result.value.id, result.value)
	}
	return resolved
}

export function auditActor(event: AuditEventDto, resolved: ReadonlyMap<string, PrincipalListItem>): AuditActor {
	if (event.credentialId !== null) {
		const owner = event.principalId === null ? null : resolved.get(event.principalId)?.label ?? event.principalLabel
		return { kind: 'credential', credentialId: event.credentialId, owner }
	}
	if (event.principalId === null) return { kind: 'label', label: event.principalLabel }
	const principal = resolved.get(event.principalId)
	if (principal === undefined) return { kind: 'principal', principalId: event.principalId, label: event.principalLabel, isUser: false }
	return { kind: 'principal', principalId: principal.id, label: principal.label, isUser: principal.type === 'user' }
}

/**
 * A credential in words: the key of the principal it belongs to, or one without an owner. That is a share link or a
 * standalone key an application issued (`IssueKeyInput` without a principal), and the event does not say which, so the
 * words do not either. It stays the credential's act, never the owner's own; its id is the tooltip.
 */
export function credentialLabel(actor: Extract<AuditActor, { kind: 'credential' }>): string {
	return actor.owner === null ? 'A credential without an owner' : `A key of ${actor.owner}`
}

/**
 * What the principal acted through, null when it acted itself. An agent chooses its own name and nothing checks it, so
 * the name is quoted, and isolated so that its characters cannot reorder the text around it. An IAM of an older release
 * sends no `actorId` at all, hence `==`.
 */
export function auditAgent(event: AuditEventDto): string | null {
	if (event.actorId == null) return null
	return event.actorLabel === null ? 'an unnamed agent' : `“\u2068${event.actorLabel}\u2069”`
}

/** The same actor identity in a compact feed, without a separate link to the person. */
export function auditActorLabel(event: AuditEventDto, resolved: ReadonlyMap<string, PrincipalListItem>): string {
	const actor = auditActor(event, resolved)
	const label = actor.kind === 'credential' ? credentialLabel(actor) : actor.label
	const agent = auditAgent(event)
	return agent === null ? label : `${label} via ${agent}`
}
