import { describe, expect, test } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { DiscardSetupConsequences } from '../routes/settings/source'

describe('discarding a setup that needs repair', () => {
	test('says what is deleted and that the App stays on GitHub', () => {
		const html = renderToStaticMarkup(createElement(DiscardSetupConsequences, { appSlug: 'example-org-fabrika' }))
		expect(html).toContain('App key and webhook secret it stored are deleted')
		expect(html).toContain('The App <strong>example-org-fabrika</strong> stays on GitHub')
	})

	test('says so too when the setup never learned its App', () => {
		const html = renderToStaticMarkup(createElement(DiscardSetupConsequences, { appSlug: null }))
		expect(html).toContain('If GitHub already created an App for it, the App stays on GitHub')
	})
})
