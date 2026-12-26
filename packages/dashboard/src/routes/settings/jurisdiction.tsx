import { createPage, Link } from '@buzola/router'
import { Icon } from '../../components/Icon'
import { reloadable } from '../../components/Reloadable'
import { SettingsBackLink } from '../../components/SettingsBackLink'
import { Status } from '../../components/Status'
import { Table } from '../../components/Table'
import { api, type DataJurisdictionResponse } from '../../lib/api'
import { fmtDate } from '../../lib/format'
import { exceptionWording, type JurisdictionException, orderedResources, type PlacedResource, placementOf, PLACEMENTS } from '../../lib/jurisdiction'
import { isoSeconds } from '../../lib/provider-backups'

/** Where the installation's data must lie and where it lies (ADR-0113), read live. The console changes neither. */
export default createPage()
	.loader(async () => ({ answer: await api.dataJurisdiction.read() }))
	.route('/settings/jurisdiction')
	.render(reloadable(({ data }) => (
		<>
			<div className="page-head">
				<SettingsBackLink />
				<h1>Data jurisdiction</h1>
				<p className="hint">
					Where the provider says each store lies, read {fmtDate(isoSeconds(data.answer.readAt))}. The jurisdiction and its exceptions are set in{' '}
					<code>data-jurisdiction.json</code> of the installation's repository.
				</p>
			</div>
			<DataJurisdictionView answer={data.answer} />
		</>
	)))

export function DataJurisdictionView({ answer: { provider, report } }: { answer: DataJurisdictionResponse }) {
	if (report === null) {
		return (
			<p className="notice" role="status">
				<Icon name="globe" size={15} />
				<span>This installation's provider ({provider}) cannot tell where the data lies.</span>
			</p>
		)
	}
	const outside = report.resources.filter((resource) => placementOf(resource) === 'outside').length
	return (
		<>
			{report.jurisdiction === null
				? (
					<p className="notice" role="status">
						<Icon name="globe" size={15} />
						<span>This installation states no data jurisdiction, so no deploy is refused for where its data lies.</span>
					</p>
				)
				: (
					<p className={outside > 0 ? 'notice notice-bad' : 'notice'} role="status">
						<Icon name={outside > 0 ? 'alert' : 'globe'} size={15} />
						<span>
							Data is stored in <code>{report.jurisdiction}</code>, except as listed below.
							{outside > 0
								&& ` ${outside === 1 ? 'One store lies' : `${outside} stores lie`} outside without an exception: the next deploy that binds it is refused.`}
						</span>
					</p>
				)}
			{report.exceptions.length > 0 && <Exceptions exceptions={report.exceptions} />}
			<section aria-label="Stores">
				<div className="section-head">
					<Icon name="globe" size={15} />
					<h2>Stores</h2>
				</div>
				<Table
					colSpan={4}
					isEmpty={report.resources.length === 0}
					empty="The provider lists no store of this installation."
					head={
						<tr>
							<th className="grow">Store</th>
							<th>Belongs to</th>
							<th>Jurisdiction</th>
							<th>State</th>
						</tr>
					}
				>
					{orderedResources(report.resources).map((resource) => <ResourceRow key={resource.resource} resource={resource} />)}
				</Table>
			</section>
			{report.jurisdiction !== null && <NotPromised />}
		</>
	)
}

function Exceptions({ exceptions }: { exceptions: readonly JurisdictionException[] }) {
	return (
		<section aria-label="Exceptions">
			<div className="section-head">
				<Icon name="clock" size={15} />
				<h2>Exceptions</h2>
			</div>
			<Table
				colSpan={4}
				head={
					<tr>
						<th>What</th>
						<th className="grow">Reason</th>
						<th>Allowed by</th>
						<th>End</th>
					</tr>
				}
			>
				{exceptions.map((exception) => {
					const { lamp, text } = exceptionWording(exception)
					return (
						<tr key={exception.resource}>
							<td>
								<code>{exception.resource}</code>
							</td>
							<td>{exception.reason}</td>
							<td>{exception.by}</td>
							<td className="nowrap">
								<Status lamp={lamp}>{text}</Status>
							</td>
						</tr>
					)
				})}
			</Table>
		</section>
	)
}

function ResourceRow({ resource }: { resource: PlacedResource }) {
	const { lamp, label } = PLACEMENTS[placementOf(resource)]
	const { environment, place } = resource
	return (
		<tr>
			<td>
				<code>{resource.resource}</code>
				{place.state === 'unreadable' && <div className="muted small">{place.reason}</div>}
			</td>
			<td>
				{environment === null ? 'Installation' : (
					<>
						<Link to="apps/detail" params={{ id: environment.app }}>{environment.app}</Link> {environment.env}
					</>
				)}
			</td>
			<td>{place.state === 'unreadable' ? <span className="muted">Unknown</span> : place.jurisdiction ?? 'None'}</td>
			<td className="nowrap">
				<Status lamp={lamp}>{label}</Status>
			</td>
		</tr>
	)
}

/** The same limits as in the operator's reference (`docs/reference/provider-bundles.md`). */
function NotPromised() {
	return (
		<section aria-label="What the jurisdiction does not cover">
			<div className="section-head">
				<Icon name="alert" size={15} />
				<h2>What this does not cover</h2>
			</div>
			<ul>
				<li>Stores left behind by an environment that is no longer registered: they are not listed here.</li>
				<li>Processing: requests are served from the data centre nearest the visitor.</li>
				<li>Ids of Durable Objects, which Cloudflare logs outside for billing and debugging.</li>
				<li>Code, secrets and static files, which are deployed worldwide.</li>
				<li>What an application sends elsewhere itself.</li>
				<li>Who may be compelled to hand data over: a jurisdiction is about place, not about the provider's owner.</li>
			</ul>
		</section>
	)
}
