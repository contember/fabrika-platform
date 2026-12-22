import { Link } from '@buzola/router'
import type { RunDto } from '../../lib/api'
import { fmtAgo, fmtStamp, shortRef, shortSha } from '../../lib/format'
import { Clip } from '../Clip'
import { Icon } from '../Icon'
import { RunStatus } from '../Status'
import { EmptyState, Table } from '../Table'

export function RecentRunsSection({ appId, runs }: { appId: string; runs: readonly RunDto[] }) {
	return (
		<section>
			<div className="section-head">
				<Icon name="runs" size={15} />
				<h2>Recent runs</h2>
				<span className="spacer" />
				<Link to="apps/deploys" params={{ id: appId }} className="card-link">
					All runs
					<Icon name="chevron-right" size={13} />
				</Link>
			</div>
			<Table
				colSpan={5}
				isEmpty={runs.length === 0}
				empty={<EmptyState icon="runs" title="No runs for this app yet" body="Deploy an environment, or push to its trigger branch." />}
				head={
					<tr>
						<th>Status</th>
						<th>Env</th>
						<th className="grow">Ref</th>
						<th>Commit</th>
						<th>Started</th>
					</tr>
				}
			>
				{runs.map((run) => (
					<tr key={run.id} className="row-link">
						<td>
							<RunStatus status={run.status} />
						</td>
						<td>{run.env}</td>
						<td>
							<Clip code value={shortRef(run.ref)} />
						</td>
						<td>
							<Link to="runs/detail" params={{ id: run.id }} className="row-link-target" aria-label={`Run of ${shortSha(run.commitSha)}`}>
								<code>{shortSha(run.commitSha)}</code>
							</Link>
						</td>
						<td className="muted small nowrap" title={fmtStamp(run.createdAt)}>{fmtAgo(run.createdAt)}</td>
					</tr>
				))}
			</Table>
		</section>
	)
}
