import { buildRouteTree, createMemoryNavigationAdapter, Router } from '@buzola/router'
import { BuzolaProvider } from '@buzola/router/react'
import { describe, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import type { MailMessageDto } from '../lib/api'
import { MessageTable } from '../routes/mail/index'

const HELD: MailMessageDto = {
	id: 'msg-1',
	sender: 'notes@prod',
	recipientDomain: 'customer.example',
	state: 'held',
	ruleId: 'rule-1',
	decidedBy: null,
	attempts: 0,
	nextAttemptAt: null,
	providerMessageId: null,
	errorCode: null,
	createdAt: 1_800_000_000,
	updatedAt: 1_800_000_000,
}

function render(onDecided?: () => void): string {
	const router = new Router({
		routes: buildRouteTree([{ path: '/', component: () => null, isIndex: true }]),
		adapter: createMemoryNavigationAdapter(),
		pageRegistry: { mail: '/mail', 'mail/detail': '/mail/:id' },
	})
	return renderToStaticMarkup(
		<BuzolaProvider router={router}>
			<MessageTable messages={[HELD]} current={{}} {...(onDecided === undefined ? {} : { onDecided })} />
		</BuzolaProvider>,
	)
}

describe('a held message in the list', () => {
	test('offers Release and Drop in its row to a reader who manages mail, and stacks on a phone', () => {
		const html = render(() => {})
		expect(html).toContain('>Release</button>')
		expect(html).toContain('>Drop</button>')
		expect(html).toContain('stack-narrow')
	})

	test('offers nothing to a reader who only reads mail', () => {
		const html = render()
		expect(html).not.toContain('Release')
		expect(html).not.toContain('Drop')
		expect(html).not.toContain('stack-narrow')
	})
})
