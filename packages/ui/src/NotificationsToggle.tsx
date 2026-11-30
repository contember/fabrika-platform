// The control that turns an application's notifications on and off in this browser (ADR-0088 §10). It asks for the
// permission only on a click, never on load; it shows notifications as on only when the browser's subscription is the
// caller's, so a person never sees "on" for a subscription that still wakes for someone else; on iOS it says the
// application must be on the Home Screen first. On load it replaces a subscription made with an older key.
//
// The kit depends on nothing of `@fabrika/app`, as `Challenge` takes its URL: the page passes the functions of
// `@fabrika/app/client` (`push={{ pushKeyOf, pushState, enablePush, disablePush, refreshPush }}`), whose shapes these
// types repeat.
import { useEffect, useState } from 'react'
import { Button } from './Button'

/** Where this browser stands, as `@fabrika/app/client`'s `pushState` answers it. */
export type PushState = 'unsupported' | 'install-first' | 'denied' | 'off' | 'on' | 'other'

/** The fixed notice's words in the person's language, which the platform's worker shows without a session. */
export interface PushWords {
	readonly name: string
	readonly notice: string
	readonly more: string
}

/** The functions of `@fabrika/app/client` the control calls. */
export interface PushClient {
	pushKeyOf(prefix: string): Promise<string | null>
	pushState(): Promise<PushState>
	enablePush(key: string, words: PushWords): Promise<PushState>
	disablePush(): Promise<PushState>
	refreshPush(key: string): Promise<void>
}

/** The control's texts, each with an English default. */
export interface NotificationsToggleStrings {
	readonly turnOn: string
	readonly turnOff: string
	readonly unsupported: string
	readonly installFirst: string
	readonly denied: string
}

const ENGLISH: NotificationsToggleStrings = {
	turnOn: 'Turn on notifications',
	turnOff: 'Turn off notifications',
	unsupported: 'This browser cannot show notifications.',
	installFirst: 'Add this application to the Home Screen to get notifications.',
	denied: 'Notifications are blocked in this browser’s settings.',
}

export interface NotificationsToggleProps {
	/** `@fabrika/app/client`'s push functions. */
	readonly push: PushClient
	/** The mount's prefix, whose `__fabrika-config.json` names the key to subscribe with: `'/'` for the root SPA. */
	readonly prefix: string
	/** What the platform's worker shows when there is no session to read with, in the person's language. */
	readonly words: PushWords
	readonly strings?: Partial<NotificationsToggleStrings>
}

export function NotificationsToggle({ push, prefix, words, strings }: NotificationsToggleProps) {
	const { pushKeyOf, pushState, enablePush, disablePush, refreshPush } = push
	const text = { ...ENGLISH, ...strings }
	const [key, setKey] = useState<string | null>(null)
	const [state, setState] = useState<PushState | null>(null)
	const [busy, setBusy] = useState(false)

	useEffect(() => {
		let live = true
		void (async () => {
			const found = await pushKeyOf(prefix).catch(() => null)
			if (found !== null) await refreshPush(found)
			const known = await pushState().catch((): PushState => 'off')
			if (!live) return
			setKey(found)
			setState(found === null && known !== 'install-first' ? 'unsupported' : known)
		})()
		return () => {
			live = false
		}
	}, [prefix])

	if (state === null) return null
	if (state === 'unsupported' || state === 'install-first' || state === 'denied') {
		const message = state === 'unsupported' ? text.unsupported : state === 'install-first' ? text.installFirst : text.denied
		return <p className="fui-notifications">{message}</p>
	}
	const on = state === 'on'
	const toggle = async () => {
		if (key === null) return
		setBusy(true)
		try {
			setState(on ? await disablePush() : await enablePush(key, words))
		} catch {
			setState(await pushState().catch((): PushState => 'off'))
		} finally {
			setBusy(false)
		}
	}
	return (
		<Button className="fui-notifications" variant="secondary" disabled={busy} onClick={() => void toggle()}>
			{on ? text.turnOff : text.turnOn}
		</Button>
	)
}
