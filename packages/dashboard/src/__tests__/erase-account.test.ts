import { describe, expect, test } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { EraseConsequences } from '../access/components/user-detail/Account'

describe('erasing an account', () => {
	test('the confirmation names the account and says what goes and what stays', () => {
		const html = renderToStaticMarkup(createElement(EraseConsequences, { label: 'Ada Example' }))
		expect(html).toContain('<strong>Ada Example</strong>')
		expect(html).toContain('cannot be undone')
		expect(html).toContain('Access they gave to other people stays')
		expect(html).toContain('Keys and share links they issued for others stop working')
		expect(html).toContain('without their address, IP address and browser')
	})
})
