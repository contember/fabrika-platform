import { CONTROL_ACTIONS } from '@fabrika/control-contract'
import type { PrincipalListItem } from '@fabrika/iam-contract'
import { useEffect, useRef, useState } from 'react'
import { api, type AppDto } from '../../lib/api'
import { holdsAtApp } from '../../lib/console-access'
import { useConsoleAccess } from '../../lib/console-caller'
import { findPeople, type SignedInPrincipal } from '../../lib/iam'
import { offeredOwners, saveOwner } from '../../lib/owner'
import { useOwner } from '../app/OwnerName'
import { SearchField } from '../SearchField'

const PEOPLE_SHOWN = 20
const SEARCH_DELAY_MS = 200

/**
 * Who answers for the application. A caller IAM lists people to picks one; anyone else who manages the application may
 * still take it on themselves or remove the owner, and is offered no picker that could only fail.
 */
export function OwnerSection({ app, viewer, readsPeople, onDone }: {
	app: AppDto
	viewer: SignedInPrincipal | null
	readsPeople: boolean
	onDone: () => void
}) {
	const access = useConsoleAccess()
	const mayEdit = access === null || holdsAtApp(access, CONTROL_ACTIONS.APP_MANAGE, app.id)
	const ownerId = app.ownerId ?? null
	const owner = useOwner(ownerId)
	const [choosing, setChoosing] = useState(false)
	const [busy, setBusy] = useState(false)
	const [error, setError] = useState<string | null>(null)
	const chooseButton = useRef<HTMLButtonElement>(null)

	async function save(next: string | null) {
		setBusy(true)
		setError(null)
		const problem = await saveOwner(api, app.id, next)
		setBusy(false)
		setError(problem)
		if (problem !== null) return
		close()
		onDone()
	}

	function close() {
		setChoosing(false)
		setError(null)
		// The pressed control goes away with the change, and the focus with it.
		requestAnimationFrame(() => chooseButton.current?.focus())
	}

	return (
		<section>
			<div className="section-head">
				<h2>Owner</h2>
				<span className="spacer" />
				{mayEdit && !choosing && (
					<>
						{readsPeople && (
							<button
								ref={chooseButton}
								type="button"
								className="small"
								disabled={busy}
								aria-label={ownerId === null ? 'Choose owner' : 'Change owner'}
								onClick={() => setChoosing(true)}
							>
								{ownerId === null ? 'Choose' : 'Change'}
							</button>
						)}
						{viewer !== null && viewer.id !== ownerId && (
							<button type="button" className="small" disabled={busy} onClick={() => void save(viewer.id)}>Make me the owner</button>
						)}
						{ownerId !== null && (
							<button type="button" className="small" disabled={busy} aria-label="Remove owner" onClick={() => void save(null)}>Remove</button>
						)}
					</>
				)}
			</div>
			<p className="section-note">The person to ask about this application. Being its owner gives no rights.</p>
			{ownerId === null
				? <p className="muted">No owner</p>
				: owner?.kind === 'person'
				? (
					<p>
						<strong>{owner.label}</strong> {owner.email !== null && owner.email !== owner.label && <span className="muted">{owner.email}</span>}
						{owner.disabled && <span className="muted">· the account is disabled</span>}
					</p>
				)
				: (
					<p>
						<code>{ownerId}</code>{' '}
						<span className="muted">
							· {owner === null ? 'reading the name…' : owner.kind === 'gone' ? 'the account no longer exists' : 'the name is not readable'}
						</span>
					</p>
				)}
			{choosing && <OwnerPicker ownerId={ownerId} busy={busy} onChoose={(id) => void save(id)} onCancel={close} />}
			{error !== null && <div className="error-text small" role="alert">{error}</div>}
		</section>
	)
}

function OwnerPicker({ ownerId, busy, onChoose, onCancel }: {
	ownerId: string | null
	busy: boolean
	onChoose: (principalId: string) => void
	onCancel: () => void
}) {
	const [query, setQuery] = useState('')
	const [chosen, setChosen] = useState<string | null>(null)
	/** Undefined until IAM's first answer, null when it gave none. */
	const [people, setPeople] = useState<PrincipalListItem[] | null>()

	useEffect(() => {
		let live = true
		const timer = window.setTimeout(() => {
			void findPeople(query.trim(), PEOPLE_SHOWN).then((found) => {
				if (live) setPeople(found === null ? null : offeredOwners(found, ownerId))
			})
		}, SEARCH_DELAY_MS)
		return () => {
			live = false
			window.clearTimeout(timer)
		}
	}, [query, ownerId])

	const selected = people?.some((person) => person.id === chosen) === true ? chosen : null
	return (
		<form
			className="form wide"
			onSubmit={(event) => {
				event.preventDefault()
				if (selected !== null) onChoose(selected)
			}}
		>
			<fieldset className="scope-picker">
				<legend>New owner</legend>
				<div className="filters">
					<SearchField label="Find a person" value={query} onChange={setQuery}>
						<input type="search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Name or email" autoFocus />
					</SearchField>
				</div>
				<div className="scope-value-list">
					{people === undefined && <p className="hint" role="status">Reading people…</p>}
					{people === null && <p className="hint" role="alert">People could not be read. Try again later.</p>}
					{people?.length === 0 && <p className="hint">No other active person matches.</p>}
					{people?.map((person) => (
						<label key={person.id} className="checkbox" title={person.email ?? undefined}>
							<input type="radio" name="owner" checked={selected === person.id} onChange={() => setChosen(person.id)} />
							<span className="truncate">{person.label}</span>
							{person.email !== null && person.email !== person.label && <span className="truncate muted small">{person.email}</span>}
						</label>
					))}
				</div>
			</fieldset>
			<div className="row-actions">
				<button type="submit" className="primary small" disabled={busy || selected === null}>{busy ? 'Saving…' : 'Save'}</button>
				<button type="button" className="small" disabled={busy} onClick={onCancel}>Cancel</button>
			</div>
		</form>
	)
}
