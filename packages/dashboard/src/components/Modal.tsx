import type { ReactNode } from 'react'
import { useEffect, useRef, useState } from 'react'
import { Icon } from './Icon'

interface ModalProps {
	title: string
	children: ReactNode
	/** Called when the user dismisses via the backdrop, Escape, or the close button. */
	onClose?: () => void
	/** When true the modal can only be closed by an explicit action inside it. */
	blocking?: boolean
}

/**
 * A minimal centered modal with a backdrop. It takes focus when it opens: a field that asked for it (`autoFocus`) keeps
 * it, else the element marked `data-autofocus`, else the dialog itself, so Enter never acts on the page behind it. On
 * close, focus goes back to what held it before, unless the caller already moved it.
 */
export function Modal({ title, children, onClose, blocking }: ModalProps) {
	const dialog = useRef<HTMLDivElement>(null)
	// Read during the first render: by the time an effect runs, a child's `autoFocus` has already taken focus.
	const [opener] = useState(() => typeof document === 'undefined' ? null : document.activeElement)

	useEffect(() => {
		const node = dialog.current
		if (node === null) return
		if (!node.contains(document.activeElement)) (node.querySelector<HTMLElement>('[data-autofocus]') ?? node).focus()
		return () => {
			const current = document.activeElement
			const lost = current === null || current === document.body || node.contains(current)
			if (lost && opener instanceof HTMLElement && opener.isConnected) opener.focus()
		}
	}, [opener])

	useEffect(() => {
		if (blocking || !onClose) return
		function onKey(e: KeyboardEvent) {
			if (e.key === 'Escape') onClose?.()
		}
		window.addEventListener('keydown', onKey)
		return () => window.removeEventListener('keydown', onKey)
	}, [blocking, onClose])

	return (
		<div
			className="modal-backdrop"
			onClick={blocking ? undefined : onClose}
			role="presentation"
		>
			<div
				ref={dialog}
				className="modal"
				role="dialog"
				aria-modal="true"
				aria-label={title}
				tabIndex={-1}
				onClick={(e) => e.stopPropagation()}
			>
				<div className="modal-head">
					<h2>{title}</h2>
					{!blocking && onClose && (
						<button type="button" className="icon-btn" aria-label="Close" onClick={onClose}>
							<Icon name="close" size={15} />
						</button>
					)}
				</div>
				<div className="modal-body">{children}</div>
			</div>
		</div>
	)
}
