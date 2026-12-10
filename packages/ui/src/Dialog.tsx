import { type KeyboardEvent, type MouseEvent, type PointerEvent, type ReactNode, useEffect, useId, useRef } from 'react'
import { Button } from './Button'
import { classNames } from './class-names'

const FOCUSABLE = [
	'a[href]',
	'button:not([disabled])',
	'input:not([disabled]):not([type="hidden"])',
	'select:not([disabled])',
	'textarea:not([disabled])',
	'[tabindex]:not([tabindex="-1"])',
].join(',')

function focusableIn(root: HTMLElement): HTMLElement[] {
	return [...root.querySelectorAll<HTMLElement>(FOCUSABLE)]
}

// Open modals, counted so a nested dialog's close keeps the page locked while its parent stays open.
let scrollLocks = 0

function lockScroll(): () => void {
	const root = document.documentElement
	scrollLocks += 1
	if (scrollLocks === 1) {
		// A scrollbar that takes room keeps it while hidden, so the page behind the modal does not reflow; an overlay one takes none.
		if (window.innerWidth > root.clientWidth) root.classList.add('fui-scroll-locked--gutter')
		root.classList.add('fui-scroll-locked')
	}
	return () => {
		scrollLocks -= 1
		if (scrollLocks === 0) root.classList.remove('fui-scroll-locked', 'fui-scroll-locked--gutter')
	}
}

/** How far a pointer travels toward the edge before a side panel closes, in CSS pixels. */
const SWIPE_CLOSE_DISTANCE = 48

export interface DialogProps {
	readonly open: boolean
	readonly title: ReactNode
	readonly description?: ReactNode
	readonly onClose: () => void
	readonly children?: ReactNode
	readonly actions?: ReactNode
	readonly closeLabel?: string
	readonly className?: string
	/** The dialog element's id, for a control that names it in `aria-controls`. */
	readonly id?: string
	/** `left`: a full-height panel along the left edge that also closes on a swipe to the left. */
	readonly placement?: 'center' | 'left'
}

/**
 * A modal dialog rendered in place over a fixed overlay; it traps focus and gives it back on close, and the page
 * behind it does not scroll while it is open.
 */
export function Dialog(
	{ open, title, description, onClose, children, actions, closeLabel = 'Close', className, id: dialogId, placement = 'center' }: DialogProps,
) {
	const dialogRef = useRef<HTMLDivElement>(null)
	const swipeStart = useRef<{ readonly x: number; readonly y: number } | null>(null)
	const id = useId()
	const titleId = `${id}-title`
	const descriptionId = description === undefined ? undefined : `${id}-description`

	useEffect(() => {
		if (!open) return
		const opener = document.activeElement
		const dialog = dialogRef.current
		if (dialog) (focusableIn(dialog)[0] ?? dialog).focus()
		const unlock = lockScroll()
		return () => {
			unlock()
			if (opener instanceof HTMLElement && opener.isConnected) opener.focus()
		}
	}, [open])

	if (!open) return null

	const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
		if (event.key === 'Escape') {
			event.stopPropagation()
			onClose()
			return
		}
		if (event.key !== 'Tab') return
		const dialog = event.currentTarget
		const focusable = focusableIn(dialog)
		const first = focusable[0]
		const last = focusable.at(-1)
		if (first === undefined || last === undefined) {
			event.preventDefault()
			dialog.focus()
			return
		}
		const active = document.activeElement
		if (event.shiftKey && (active === first || active === dialog)) {
			event.preventDefault()
			last.focus()
		} else if (!event.shiftKey && active === last) {
			event.preventDefault()
			first.focus()
		}
	}

	const handleOverlayClick = (event: MouseEvent<HTMLDivElement>) => {
		if (event.target === event.currentTarget) onClose()
	}

	// A side panel closes on a swipe toward its edge: mostly horizontal, at least SWIPE_CLOSE_DISTANCE long.
	const handlePointerDown = (event: PointerEvent<HTMLDivElement>) => {
		swipeStart.current = placement === 'left' ? { x: event.clientX, y: event.clientY } : null
	}
	const handlePointerUp = (event: PointerEvent<HTMLDivElement>) => {
		const start = swipeStart.current
		swipeStart.current = null
		if (start === null) return
		const dx = event.clientX - start.x
		const dy = event.clientY - start.y
		if (dx <= -SWIPE_CLOSE_DISTANCE && Math.abs(dx) > 2 * Math.abs(dy)) onClose()
	}

	return (
		<div className={classNames('fui-dialog-overlay', placement === 'left' && 'fui-dialog-overlay--left')} onClick={handleOverlayClick}>
			<div
				ref={dialogRef}
				id={dialogId}
				className={classNames('fui-dialog', placement === 'left' && 'fui-dialog--left', className)}
				role="dialog"
				aria-modal="true"
				aria-labelledby={titleId}
				aria-describedby={descriptionId}
				tabIndex={-1}
				onKeyDown={handleKeyDown}
				onPointerDown={handlePointerDown}
				onPointerUp={handlePointerUp}
				onPointerCancel={() => {
					swipeStart.current = null
				}}
			>
				<div className="fui-dialog__header">
					<h2 className="fui-dialog__title" id={titleId}>
						{title}
					</h2>
					<button type="button" className="fui-dialog__close" aria-label={closeLabel} onClick={onClose}>
						<span aria-hidden="true">×</span>
					</button>
				</div>
				{description !== undefined && (
					<p className="fui-dialog__description" id={descriptionId}>
						{description}
					</p>
				)}
				{children !== undefined && <div className="fui-dialog__body">{children}</div>}
				{actions !== undefined && <div className="fui-dialog__actions">{actions}</div>}
			</div>
		</div>
	)
}

export interface ConfirmDialogProps {
	readonly open: boolean
	readonly title: ReactNode
	readonly message: ReactNode
	readonly confirmLabel: string
	readonly cancelLabel?: string
	readonly tone?: 'primary' | 'danger'
	/** The confirmed work is running: the confirm button spins and the dialog cannot be dismissed. */
	readonly pending?: boolean
	readonly onConfirm: () => void
	readonly onCancel: () => void
	readonly closeLabel?: string
}

export function ConfirmDialog({
	open,
	title,
	message,
	confirmLabel,
	cancelLabel = 'Cancel',
	tone = 'primary',
	pending = false,
	onConfirm,
	onCancel,
	closeLabel,
}: ConfirmDialogProps) {
	const close = () => {
		if (!pending) onCancel()
	}
	return (
		<Dialog
			open={open}
			title={title}
			description={message}
			onClose={close}
			closeLabel={closeLabel}
			actions={
				<>
					<Button onClick={close} disabled={pending}>
						{cancelLabel}
					</Button>
					<Button variant={tone} loading={pending} onClick={onConfirm}>
						{confirmLabel}
					</Button>
				</>
			}
		/>
	)
}
