// The words of the approval as the dashboard sets them: a quoted name is code, and a text the words quote is shown whole.

import { describe, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { Words } from '../components/Words'

const html = (text: string) => renderToStaticMarkup(<Words text={text} />)

describe('Words', () => {
	test('sets a quoted name as code', () => {
		expect(html('Endpoint `api.get` becomes `x`')).toBe('Endpoint <code>api.get</code> becomes <code>x</code>')
	})

	test('shows an odd count of backticks as it is', () => {
		expect(html('Endpoint `api.get` ` x')).toBe('Endpoint `api.get` ` x')
	})

	test('shows an escaped backtick, whose text is a quotation, and still finds the names around it', () => {
		expect(html('the tool `get` says: with \\`\\` or \\`id\\`, not `set`')).toBe(
			'the tool <code>get</code> says: with \\`\\` or \\`id\\`, not <code>set</code>',
		)
	})
})
