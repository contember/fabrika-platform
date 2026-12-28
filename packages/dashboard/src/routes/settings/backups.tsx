import { createPage, Link } from '@buzola/router'
import { Icon } from '../../components/Icon'
import { reloadable } from '../../components/Reloadable'
import { SettingsBackLink } from '../../components/SettingsBackLink'
import { Status } from '../../components/Status'
import { Table } from '../../components/Table'
import { api, type ProviderBackupsResponse, type ProviderBackupStoreDto } from '../../lib/api'
import { fmtAgo, fmtBytes, fmtDate, fmtStamp } from '../../lib/format'
import { backupLabel, backupLamp, backupPlacements, isoSeconds, needsAttention } from '../../lib/provider-backups'

/**
 * The backups the installation's provider takes on its own of each database, read live. Restoring one is
 * the operator's, in the provider's own console; Fabrika takes none of these and restores none.
 */
export default createPage()
	.loader(async () => ({ backups: await api.providerBackups() }))
	.route('/settings/backups')
	.render(reloadable(({ data }) => (
		<>
			<div className="page-head">
				<SettingsBackLink />
				<h1>Provider backups</h1>
				<p className="hint">
					The backups the provider reports taking on its own of whole databases, and what it does not back up, read{' '}
					{fmtDate(isoSeconds(data.backups.readAt))}. Restoring one is done in the provider's console. The platform's own backups of an environment's data,
					and its restores, are on that application's Data tab.
				</p>
			</div>
			<ProviderBackupsView backups={data.backups} />
		</>
	)))

export function ProviderBackupsView({ backups }: { backups: ProviderBackupsResponse }) {
	if (backups.stores === null) {
		return (
			<p className="notice" role="status">
				<Icon name="lock" size={15} />
				<span>This installation's provider ({backups.provider}) reports no backups of its own here.</span>
			</p>
		)
	}
	const attention = backups.stores.filter(needsAttention)
	const unprotected = backups.stores.filter((store) => store.kind === 'objectStorage')
	return (
		<>
			{attention.length > 0 && (
				<p className="notice notice-bad" role="status">
					<Icon name="alert" size={15} />
					<span>
						{attention.length === 1 ? 'One database needs' : `${attention.length} databases need`} attention:{' '}
						{attention.map((store) => store.namespaceId === null ? store.name : `${store.name} (${store.namespaceId})`).join(', ')}.
					</span>
				</p>
			)}
			{unprotected.length > 0 && (
				<p className="notice" role="status">
					<Icon name="alert" size={15} />
					<span>
						The provider backs up no object storage: {unprotected.length === 1 ? 'one bucket has' : `${unprotected.length} buckets have`} no backup at all.
					</span>
				</p>
			)}
			{backupPlacements(backups.stores).map((placement) => (
				<section key={placement.namespaceId ?? ''} aria-label={placement.namespaceId === null ? 'Installation' : `Namespace ${placement.namespaceId}`}>
					<div className="section-head">
						<Icon name={placement.namespaceId === null ? 'shield' : 'bay'} size={15} />
						<h2>
							{placement.namespaceId === null
								? 'Installation'
								: (
									<>
										Namespace{' '}
										<Link to="namespaces/detail" params={{ id: placement.namespaceId }}>
											{placement.namespaceId}
										</Link>
									</>
								)}
						</h2>
					</div>
					<Table
						colSpan={4}
						head={
							<tr>
								<th>Store</th>
								<th>Status</th>
								<th>Newest backup</th>
								<th className="grow">Restore points</th>
							</tr>
						}
					>
						{placement.stores.map((store) => <StoreRow key={`${store.kind}:${store.name}`} store={store} />)}
					</Table>
				</section>
			))}
		</>
	)
}

function StoreRow({ store }: { store: ProviderBackupStoreDto }) {
	return (
		<tr>
			<td>
				<code>{store.name}</code>
				<div className="muted small">{store.kind === 'database' ? 'Database' : 'Object storage'}</div>
			</td>
			<td className="nowrap">
				<Status lamp={backupLamp(store.status)}>{backupLabel(store.status)}</Status>
				{store.status === 'overdue' && store.expectedSince !== null && (
					<div className="muted small">expected one since {fmtDate(isoSeconds(store.expectedSince))}</div>
				)}
				{store.status === 'overdue' && (
					<div className="small backup-next-step">Check the backup schedule and recent backup jobs of this store in the provider's console.</div>
				)}
			</td>
			<StoreDetail store={store} />
		</tr>
	)
}

function StoreDetail({ store }: { store: ProviderBackupStoreDto }) {
	if (store.status === 'notBackedUp') {
		return <td className="muted" colSpan={2}>Not covered by the provider's backups.</td>
	}
	if (store.status === 'unreadable') {
		return <td className="muted" colSpan={2}>{store.reason ?? 'The provider did not answer.'}</td>
	}
	return (
		<>
			<td className="nowrap">
				{store.newestAt === null ? <span className="muted">none</span> : (
					<>
						<span title={fmtStamp(isoSeconds(store.newestAt))}>{fmtAgo(isoSeconds(store.newestAt))}</span>
						{store.newestBytes !== null && <div className="muted small">{fmtBytes(store.newestBytes)}</div>}
					</>
				)}
			</td>
			<td>
				{store.count === 0 ? 'None' : `${store.count} ${store.count === 1 ? 'backup' : 'backups'}`}
				{store.oldestAt !== null && <>{' · '}oldest {fmtDate(isoSeconds(store.oldestAt))}</>}
				<div className="muted small">
					{store.schedule === null ? 'No schedule' : `Taken ${store.schedule}`}
					{store.retention !== null && <>; retention {store.retention}</>}
				</div>
			</td>
		</>
	)
}
