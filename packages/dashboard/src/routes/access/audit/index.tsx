import { createPage, Link, useNavigate } from '@buzola/router'
import type { AuditEventDto, PrincipalListItem } from '@fabrika/iam-contract'
import { useState } from 'react'
import { JsonView } from '../../../access/components/JsonView'
import { api } from '../../../access/lib/api'
import { AppName, useAppNames } from '../../../access/lib/app-names'
import { actorIdsToResolve, type AuditActor, auditActor, auditAgent, credentialLabel, resolveActors } from '../../../access/lib/audit-actors'
import { auditActionLabel, auditSubject, grantHolderIds, protectionChanges } from '../../../access/lib/audit-labels'
import { trimmedQueryValue } from '../../../access/lib/format'
import { Icon } from '../../../components/Icon'
import { QuerySearch } from '../../../components/QuerySearch'
import { reloadable } from '../../../components/Reloadable'
import { EmptyState, Table } from '../../../components/Table'
import { When } from '../../../components/When'
import { filtersReadAction, includesReads, READS_INCLUDED } from '../../../lib/iam'
import type { QueryLanguage } from '../../../lib/query-search'

const LIMIT = 50

interface FilterParams {
	resourceType?: string
	resourceId?: string
	principalId?: string
	subjectPrincipalId?: string
	action?: string
	requestId?: string
	reads?: string
}

export default createPage()
	.params({
		resourceType: '?string',
		resourceId: '?string',
		principalId: '?string',
		subjectPrincipalId: '?string',
		action: '?string',
		requestId: '?string',
		reads: '?string',
		before: '?string',
	})
	.loader(async ({ params }) => {
		const page = await api.audit.list({
			resourceType: trimmedQueryValue(params.resourceType),
			resourceId: trimmedQueryValue(params.resourceId),
			principalId: trimmedQueryValue(params.principalId),
			subjectPrincipalId: trimmedQueryValue(params.subjectPrincipalId),
			action: trimmedQueryValue(params.action),
			requestId: trimmedQueryValue(params.requestId),
			changesOnly: !includesReads(params),
			before: trimmedQueryValue(params.before),
			limit: LIMIT,
		})
		const ids = [...new Set([...actorIdsToResolve(page.items), ...grantHolderIds(page.items)])]
		const people = await resolveActors(ids, (principalId) => api.principals.get({ principalId }))
		return { page, people }
	})
	.route('/access/audit')
	.render(reloadable(({ params, data }) => {
		const navigate = useNavigate()
		const events = data.page.items
		const current: FilterParams = {
			resourceType: params.resourceType,
			resourceId: params.resourceId,
			principalId: params.principalId,
			subjectPrincipalId: params.subjectPrincipalId,
			action: params.action,
			requestId: params.requestId,
			reads: params.reads,
		}
		const reads = includesReads(params)

		function applyFilters(next: FilterParams) {
			// Reset the cursor whenever filters change.
			navigate('access/audit', { params: { ...next, before: undefined }, replace: true })
		}

		function nextPage() {
			if (data.page.nextCursor === null) return
			navigate('access/audit', { params: { ...current, before: data.page.nextCursor } })
		}

		return (
			<>
				<div className="page-head">
					<div className="page-head-row">
						<div>
							<h1>Audit</h1>
							<p className="hint">
								Every change IAM recorded, newest first. {reads ? "Administrators' reads are listed too." : "Administrators' reads are left out."}
							</p>
						</div>
						{/* The other half of the trail: what a credential was ALLOWED to do, not what an admin changed. */}
						<Link to="access/audit/auth-log" className="btn">
							<Icon name="lock" size={14} />
							Sign-in decisions
						</Link>
					</div>
				</div>

				<QuerySearch
					id="audit-search"
					language={AUDIT_QUERY}
					label="Search the audit log"
					filters={current}
					onApply={(filters) => applyFilters(filters)}
					placeholder="action:iam.grant.create resource:…"
					aside={filtersReadAction(current.action)
						? undefined
						: (
							<Link to="access/audit" params={{ ...current, reads: reads ? undefined : READS_INCLUDED }}>
								{reads ? 'Leave out reads' : 'Include reads'}
							</Link>
						)}
				/>

				<Table
					colSpan={5}
					isEmpty={events.length === 0}
					empty={<EmptyState title="No audit events match" body="Clear the filters, or widen the resource and action you are looking for." />}
					head={
						<tr>
							<th>When</th>
							<th>Actor</th>
							<th className="grow">What happened</th>
							<th>App</th>
							<th aria-label="Details" />
						</tr>
					}
				>
					{events.map((event) => <AuditRow key={event.id} event={event} people={data.people} current={current} />)}
				</Table>

				{(params.before !== undefined || data.page.nextCursor !== null) && (
					<div className="pager">
						{params.before !== undefined && <button type="button" onClick={() => applyFilters(current)}>First page</button>}
						<span className="pull" />
						{data.page.nextCursor !== null && <button type="button" onClick={nextPage}>Next page</button>}
					</div>
				)}
			</>
		)
	}))

/** IAM's audit filters as the search field's qualifiers, and whether reads are listed; the log has no text search. */
const AUDIT_QUERY: QueryLanguage<keyof FilterParams> = {
	qualifiers: [
		{ key: 'action', name: 'action' },
		{ key: 'resourceType', name: 'type', aliases: ['resource-type'] },
		{ key: 'resourceId', name: 'resource', aliases: ['resource-id'] },
		{ key: 'principalId', name: 'principal', aliases: ['principal-id', 'actor'] },
		{ key: 'subjectPrincipalId', name: 'subject', aliases: ['affected-user'] },
		{ key: 'requestId', name: 'request', aliases: ['request-id'] },
		{ key: 'reads', name: 'reads', values: [READS_INCLUDED] },
	],
	freeText: false,
}

/**
 * Who acted. Like every other value in the row, the name narrows the log to it (`principal:`); a person also has a
 * way to their page, beside the name, so the cell's main click does what the rest of the row does.
 */
export function ActorCell({ actor, current = {} }: { actor: AuditActor; current?: FilterParams }) {
	switch (actor.kind) {
		case 'credential':
			return <span title={`Credential ${actor.credentialId}`}>{credentialLabel(actor)}</span>
		case 'principal':
			return (
				<span className="linked-value">
					<Link
						to="access/audit"
						params={{ ...current, principalId: actor.principalId }}
						title={`Filter to ${actor.label} (${actor.principalId})`}
						className="filter-link"
					>
						<span>{actor.label}</span>
					</Link>
					{actor.isUser && (
						<Link
							to="access/users/detail"
							params={{ id: actor.principalId }}
							className="value-page"
							aria-label={`Open ${actor.label}`}
							title="Open this user"
						>
							<Icon name="arrow-right" size={12} />
						</Link>
					)}
				</span>
			)
		case 'label':
			return <>{actor.label}</>
	}
}

function AuditRow({ event, people, current }: { event: AuditEventDto; people: ReadonlyMap<string, PrincipalListItem>; current: FilterParams }) {
	const [open, setOpen] = useState(false)
	const subject = auditSubject(event, people, useAppNames())
	const rules = protectionChanges(event)
	const label = auditActionLabel(event.action, event.metadata)
	const agent = auditAgent(event)
	return (
		<>
			<tr>
				<td className="nowrap">
					<When at={event.createdAt} />
				</td>
				<td>
					<div className="cell-stack">
						<ActorCell actor={auditActor(event, people)} current={current} />
						{agent !== null && <span className="muted small">via {agent}</span>}
					</div>
				</td>
				<td>
					<div className="cell-stack">
						<Link to="access/audit" params={{ ...current, action: event.action }} title={`Filter to ${label}`} className="filter-link">
							{label}
						</Link>
						{subject !== null && <span className="muted small">{subject}</span>}
					</div>
				</td>
				<td>
					<AppName app={event.app} />
				</td>
				<td className="nowrap">
					<button type="button" className="link-btn small" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
						{open ? 'Hide details' : 'Details'}
					</button>
				</td>
			</tr>
			{open && (
				<tr className="detail-row">
					<td colSpan={5}>
						<div className="detail-grid">
							{rules.length > 0 && (
								<div className="wide">
									<h4>Rules changed</h4>
									<ul className="change-list">
										{rules.map((rule) => <li key={rule}>{rule}</li>)}
									</ul>
								</div>
							)}
							<div>
								<h4>Action</h4>
								<Link to="access/audit" params={{ ...current, action: event.action }} title="Filter to this action" className="filter-link">
									<code>{event.action}</code>
								</Link>
							</div>
							<div>
								<h4>Resource</h4>
								<Link
									to="access/audit"
									params={{ ...current, resourceType: event.resourceType }}
									title="Filter to this resource type"
									className="filter-link"
								>
									<code>{event.resourceType}</code>
								</Link>
								{event.resourceId !== null && (
									<>
										{' '}
										<Link
											to="access/audit"
											params={{ ...current, resourceType: event.resourceType, resourceId: event.resourceId }}
											title="Filter to this resource"
											className="filter-link"
										>
											<code className="small">{event.resourceId}</code>
										</Link>
									</>
								)}
							</div>
							<div>
								<h4>Request</h4>
								<Link to="access/audit" params={{ ...current, requestId: event.requestId }} title="Filter to this request" className="filter-link">
									<code className="small">{event.requestId}</code>
								</Link>
							</div>
							{agent !== null && (
								<div>
									<h4>Acted through</h4>
									<div className="cell-stack">
										<span>{agent}</span>
										<code className="small">{event.actorId}</code>
										<span className="muted small">An agent chooses its own name. Nothing checks it.</span>
									</div>
								</div>
							)}
							<div>
								<h4>Client</h4>
								<div className="cell-stack">
									{event.clientIp !== null ? <code className="small">{event.clientIp}</code> : <span className="muted">Address not seen</span>}
									{event.userAgent !== null && <span className="muted small">{event.userAgent}</span>}
								</div>
							</div>
							{event.diff != null && (
								<div className="wide">
									<h4>Recorded change</h4>
									<JsonView value={event.diff} />
								</div>
							)}
							{event.metadata != null && (
								<div className="wide">
									<h4>Recorded details</h4>
									<JsonView value={event.metadata} />
								</div>
							)}
						</div>
					</td>
				</tr>
			)}
		</>
	)
}
