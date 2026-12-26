import { createPage, Link } from '@buzola/router'
import { useEffect, useState } from 'react'
import { api as iam } from '../../access/lib/api'
import { reloadable } from '../../components/Reloadable'
import { type Lamp, Status } from '../../components/Status'
import { api } from '../../lib/api'
import { visibleSettings } from '../../lib/console-access'
import { fmtDate } from '../../lib/format'
import { jurisdictionSummary } from '../../lib/jurisdiction'
import { backupSummary } from '../../lib/provider-backups'
import { consoleSession } from '../../lib/session'
import type { SettingsPage } from '../../lib/settings'
import { operationsClient } from '../../operations/client'

/** A tile's one-line state; null when it could not be read, so the tile shows its description only. */
export interface TileState {
	readonly lamp: Lamp
	readonly text: string
}

/**
 * Each tile's state, read after the page on its own, so a slow or refused service leaves that one tile without a
 * state instead of holding the page. Every read is one the tile's own page makes when it opens.
 */
const TILE_STATES: Partial<Record<SettingsPage['to'], () => Promise<TileState>>> = {
	namespaces: async () => {
		const { items } = await api.namespaces.list()
		const ready = items.filter((namespace) => namespace.state === 'ready').length
		const failed = items.filter((namespace) => namespace.state === 'failed').length
		if (items.length === 0) return { lamp: 'idle', text: 'None yet' }
		if (failed > 0) return { lamp: 'stop', text: `${failed} failed · ${ready} of ${items.length} ready` }
		return { lamp: ready === items.length ? 'ok' : 'run', text: `${ready} of ${items.length} ready` }
	},
	'settings/backups': async () => backupSummary(await api.providerBackups()),
	'settings/jurisdiction': async () => jurisdictionSummary(await api.dataJurisdiction.setting()),
	'settings/source': async () => {
		const { items, nextCursor, workflow } = await api.sourceConnection.list({ limit: 1 })
		// Control has no vault to keep an App's credentials in, so nothing can be connected.
		if (workflow?.state === 'unavailable') return { lamp: 'idle', text: 'Unavailable' }
		if (workflow?.state === 'repair-required') return { lamp: 'stop', text: 'Needs repair' }
		if (workflow !== null && workflow.state !== 'anonymous') return { lamp: 'run', text: 'Setup in progress' }
		const first = items[0]
		if (first === undefined) return { lamp: 'idle', text: 'Not connected' }
		if (first.state === 'repair-required') return { lamp: 'stop', text: 'Needs repair' }
		return { lamp: 'ok', text: `Connected · ${first.installation.accountLogin}${nextCursor === null ? '' : ' and more'}` }
	},
	'settings/branding': async () => {
		const { brand } = await iam.brand.get()
		return brand === null ? { lamp: 'idle', text: 'Default' } : { lamp: 'ok', text: 'Client logo set' }
	},
	'settings/passwords': async () => {
		const policy = await iam.passwordPolicy.get()
		return { lamp: policy.minLength < 8 ? 'stop' : 'ok', text: `At least ${policy.minLength} characters` }
	},
	'settings/email-sign-in': async () => {
		const { enabled, people } = await iam.emailSignIn.get()
		if (!enabled) return { lamp: 'idle', text: 'Off' }
		return { lamp: 'ok', text: people === null ? 'On' : `On · ${people.permitted} ${people.permitted === 1 ? 'person' : 'people'}` }
	},
	'settings/provisioning': async () => {
		const scim = await iam.scim.get()
		return scim.configured ? { lamp: 'ok', text: `On · token from ${fmtDate(scim.createdAt)}` } : { lamp: 'idle', text: 'Off' }
	},
	'access/external-apps': async () => {
		const { items } = await iam.externalApps.list()
		return { lamp: items.length === 0 ? 'idle' : 'ok', text: items.length === 1 ? '1 registered' : `${items.length} registered` }
	},
	'operations/sources': async () => {
		const { items } = await operationsClient.sources()
		return { lamp: items.length === 0 ? 'idle' : 'ok', text: items.length === 1 ? '1 source' : `${items.length} sources` }
	},
}

export default createPage()
	.loader(async () => {
		return { groups: visibleSettings(await consoleSession()) }
	})
	.route('/settings')
	.render(reloadable(({ data }) => (
		<>
			<div className="page-head">
				<h1>Settings</h1>
				<p className="hint">How this installation is set up. Each part is set once and changed rarely.</p>
			</div>
			{data.groups.map((group) => (
				<section key={group.label} aria-labelledby={`settings-${group.label}`}>
					<div className="section-head">
						<h2 id={`settings-${group.label}`}>{group.label}</h2>
					</div>
					<div className="tiles">
						{group.pages.map((page) => <SettingsTile key={page.to} page={page} />)}
					</div>
				</section>
			))}
		</>
	)))

function SettingsTile({ page }: { page: SettingsPage }) {
	const state = useTileState(page.to)
	return (
		<Link to={page.to} className="card tile">
			<div className="card-head">
				<h3>{page.title}</h3>
				<span className="spacer" />
				{state !== null && (
					<Status lamp={state.lamp} title={state.text}>
						<span className="truncate">{state.text}</span>
					</Status>
				)}
			</div>
			<div className="card-body">
				<p>{page.description}</p>
			</div>
		</Link>
	)
}

function useTileState(page: SettingsPage['to']): TileState | null {
	const [state, setState] = useState<TileState | null>(null)
	useEffect(() => {
		const read = TILE_STATES[page]
		if (read === undefined) return
		let cancelled = false
		read().then(
			(next) => {
				if (!cancelled) setState(next)
			},
			// A tile whose state could not be read still opens its page, which reports why.
			() => {},
		)
		return () => {
			cancelled = true
		}
	}, [page])
	return state
}
