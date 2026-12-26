import { createPage, Link } from '@buzola/router'
import { reloadable } from '../components/Reloadable'
import { Chip } from '../components/Status'
import { EmptyState, Table } from '../components/Table'
import { api, type DataEnvironmentDto } from '../lib/api'

// Where a data reader who cannot open the overview starts: the environments whose data Control lets them read, by name.

export default createPage()
	.loader(async () => ({ environments: (await api.data.environments()).items }))
	.route('/data')
	.render(reloadable(({ data }) => (
		<>
			<div className="page-head">
				<h1>Data</h1>
				<p className="hint">
					The environments whose data you may read: what each holds and admits, its backups and the operations the platform ran on it.
				</p>
			</div>
			<EnvironmentList environments={data.environments} />
		</>
	)))

export function EnvironmentList({ environments }: { environments: readonly DataEnvironmentDto[] }) {
	return (
		<Table
			isEmpty={environments.length === 0}
			empty={<EmptyState title="No environment to show" body="No environment exists yet where your roles let you read data." />}
			head={
				<tr>
					<th>Environment</th>
				</tr>
			}
		>
			{environments.map(({ appId, env }) => (
				<tr key={JSON.stringify([appId, env])} className="row-link">
					<td>
						<div className="ov-app-name">
							<Link to="apps/data" params={{ id: appId, env }} className="row-link-target">{appId}</Link>
							<Chip>{env}</Chip>
						</div>
					</td>
				</tr>
			))}
		</Table>
	)
}
