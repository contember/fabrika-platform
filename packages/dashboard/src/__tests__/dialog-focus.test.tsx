// A confirmation opens with focus on Cancel, so Enter does not confirm a destructive act; the dialog can hold focus itself.

import { describe, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { ConfirmDialog } from '../components/ConfirmDialog'
import { Modal } from '../components/Modal'

describe('dialog focus', () => {
	test('a confirmation marks Cancel, never the confirm button, as the element that takes focus', () => {
		const html = renderToStaticMarkup(
			<ConfirmDialog title="Revoke your Admin" body="Revoke it?" confirmLabel="Revoke" onConfirm={async () => {}} onClose={() => {}} />,
		)
		const marked = [...html.matchAll(/<button[^>]*data-autofocus[^>]*>([^<]*)<\/button>/g)].map((match) => match[1])
		expect(marked).toEqual(['Cancel'])
	})

	test('a dialog with nothing marked can take focus itself', () => {
		const html = renderToStaticMarkup(<Modal title="Add a secret">body</Modal>)
		expect(html).toContain('role="dialog"')
		expect(html).toContain('tabindex="-1"')
	})
})
