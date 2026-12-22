import { RpcError } from '@fabrika/app'
import type { ReactNode } from 'react'
import { useState } from 'react'
import { Modal } from './Modal'

interface ConfirmDialogProps {
	title: string
	/** Names the target of the destructive action. */
	body: ReactNode
	confirmLabel?: string
	onConfirm: () => Promise<void>
	onClose: () => void
	/** The message a failed confirm shows; by default an RPC error's own. */
	describeError?: (cause: unknown) => ReactNode
	/** `danger` (the default) for a destructive act; `primary` for a constructive decision, such as an approval. */
	tone?: 'danger' | 'primary'
}

/**
 * A small confirm dialog for revoke / disable / destructive actions, and for a decision that deserves a second look. It
 * opens with focus on Cancel, so Enter does not confirm.
 */
export function ConfirmDialog(
	{ title, body, confirmLabel = 'Confirm', onConfirm, onClose, describeError = rpcErrorMessage, tone = 'danger' }: ConfirmDialogProps,
) {
	const [busy, setBusy] = useState(false)
	const [error, setError] = useState<ReactNode>(null)

	async function confirm() {
		setBusy(true)
		setError(null)
		try {
			await onConfirm()
			onClose()
		} catch (cause) {
			setError(describeError(cause))
			setBusy(false)
		}
	}

	return (
		<Modal title={title} onClose={busy ? undefined : onClose}>
			<div className="confirm-body">{body}</div>
			{error !== null && <p className="error-text" role="alert">{error}</p>}
			<div className="modal-actions">
				<button type="button" onClick={onClose} disabled={busy} data-autofocus>Cancel</button>
				<button type="button" className={tone === 'danger' ? 'danger strong' : 'primary'} onClick={confirm} disabled={busy}>
					{busy ? 'Working…' : confirmLabel}
				</button>
			</div>
		</Modal>
	)
}

function rpcErrorMessage(cause: unknown): string {
	return cause instanceof RpcError ? cause.message : 'Action failed.'
}
