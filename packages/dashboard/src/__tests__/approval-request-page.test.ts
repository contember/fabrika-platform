// The approval request page (ADR-0083 §8): who asks and through what, the kind's description with the agent's text
// escaped and marked, and buttons only while a person can still decide.

import { buildRouteTree, createMemoryNavigationAdapter, Router } from '@buzola/router'
import { BuzolaProvider } from '@buzola/router/react'
import { describe, expect, test } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { ApprovalRequestDto } from '../lib/api'
import { fmtDate } from '../lib/format'
import { ApprovalRequestView, decidedRequestText, RequestDecision, RequestOutcome } from '../routes/approvals/requests/detail'

const NOW = 1_800_000_000

const REQUEST: ApprovalRequestDto = {
	id: '01a15abc-0000-7000-8000-000000000001',
	kind: 'test.notes.put',
	category: 'secrets',
	appId: 'intake',
	env: 'prod',
	state: 'pending',
	url: 'https://console.example.test/approvals/requests/01a15abc-0000-7000-8000-000000000001',
	requester: {
		principal: { id: 'user-ana', type: 'user', label: 'Ana' },
		credential: 'oauth',
		clientId: 'https://agent.example.test/<b>client</b>',
		grantId: 'grant-1',
		personId: 'user-ana',
	},
	description: {
		summary: [{ text: 'Set the note ', agent: false }, { text: '<img src=x onerror=alert(1)>', agent: true }],
		facts: [{ label: 'Note', value: { text: '<script>bad()</script>', agent: true } }],
	},
	described: true,
	inputDigest: `sha256:${'a'.repeat(64)}`,
	approvers: 1,
	requesterMayApprove: true,
	stepUp: 'none',
	deadline: NOW + 3600,
	createdAt: NOW - 60,
	updatedAt: NOW - 60,
}

function view(request: ApprovalRequestDto): string {
	const router = new Router({
		routes: buildRouteTree([{ path: '/', component: () => null, isIndex: true }]),
		adapter: createMemoryNavigationAdapter(),
		pageRegistry: { 'runs/detail': '/runs/:id' },
	})
	return renderToStaticMarkup(createElement(BuzolaProvider, { router }, createElement(ApprovalRequestView, { request })))
}

function decision(request: ApprovalRequestDto, me: string | null): string {
	return renderToStaticMarkup(createElement(RequestDecision, { request, me, now: NOW, onDone: () => {} }))
}

describe('whose turn the decision plate names', () => {
	test('another reader is asked to decide', () => {
		expect(decision(REQUEST, 'user-bo')).toContain('Needs your decision')
	})

	test('a key requester, who may read the request without the right to decide, is never told it is their turn', () => {
		const byKey: ApprovalRequestDto = { ...REQUEST, requester: { ...REQUEST.requester, credential: 'key' } }
		const html = decision(byKey, 'user-ana')
		expect(html).toContain('You asked, an approver decides')
		expect(html).not.toContain('Needs your decision')
		expect(decision({ ...byKey, requesterMayApprove: false }, 'user-ana')).toContain('You asked, another person decides')
	})

	test('one who asked in the console is told to decide only when they may', () => {
		const inConsole: ApprovalRequestDto = { ...REQUEST, requester: { ...REQUEST.requester, credential: 'console' } }
		expect(decision(inConsole, 'user-ana')).toContain('Needs your decision')
		expect(decision({ ...inConsole, decideRefusal: 'you do not hold access.approve' }, 'user-ana')).not.toContain('Needs your decision')
		expect(decision({ ...inConsole, requesterMayApprove: false }, 'user-ana')).toContain('You asked, another person decides')
		expect(view(inConsole)).toContain('asks in the console')
	})

	test("the person behind an agent's request reads it in the console only with the right to decide, so it is their turn", () => {
		expect(decision(REQUEST, 'user-ana')).toContain('Needs your decision')
		expect(decision({ ...REQUEST, requesterMayApprove: false }, 'user-ana')).toContain('You asked, another person decides')
	})

	test('the first of two approvers waits for a second person', () => {
		const html = decision({ ...REQUEST, approvers: 2, partialApproval: { principalId: 'user-bo', label: 'Bo', at: NOW - 30 } }, 'user-bo')
		expect(html).toContain('You approved, a second person decides')
		expect(html).not.toContain('Needs your decision')
	})

	test('after an approval that completed it, the notice says what became of the request, failure included', () => {
		expect(decidedRequestText('approved', 'executing')).toBe('Approved. It is being carried out now.')
		expect(decidedRequestText('approved', 'failed')).toContain('carrying it out failed')
		expect(decidedRequestText('approved', 'stale')).toContain('changed nothing')
		expect(decidedRequestText('refused', 'rejected')).toBe('Refused. Nothing it asks for happens.')
	})

	test('an expired request still answers on the plate the head points at', () => {
		const html = decision({ ...REQUEST, deadline: NOW - 1 }, 'user-bo')
		expect(html).toContain('id="decision"')
		expect(html).toContain('so it expired and changes nothing')
	})
})

describe('the approval request page', () => {
	test('the agent text is escaped and marked as the agent’s, Fabrika’s own words are not', () => {
		const html = view(REQUEST)
		expect(html).toContain('<strong>Ana</strong> asks through an agent')
		expect(html).toContain(
			'Set the note <span class="agent-text" title="Written by the agent, not by Fabrika">&lt;img src=x onerror=alert(1)&gt;</span>',
		)
		expect(html).toContain('&lt;script&gt;bad()&lt;/script&gt;')
		expect(html).toContain('&lt;b&gt;client&lt;/b&gt;')
		expect(html).not.toContain('<img')
		expect(html).not.toContain('<script')
		expect(html).toContain('<strong>intake</strong> · <strong>prod</strong>')
		expect(html).toContain('Decide by')
	})

	test('a time in the description is formatted as the page formats its other dates, in the summary and in a fact', () => {
		const at = NOW + 7 * 86_400
		const iso = new Date(at * 1000).toISOString()
		const html = view({
			...REQUEST,
			description: {
				summary: [{ text: 'Grant role staff until ', agent: false }, { text: iso, agent: false, at }],
				facts: [{ label: 'Expires', value: { text: iso, agent: false, at } }],
			},
		})
		expect(html).not.toContain(iso)
		expect(html.split(fmtDate(at)).length - 1).toBe(2)
	})

	test('a request of several steps shows each in order, whole, with closer-review lines first, and the button counts them', () => {
		const steps: ApprovalRequestDto = {
			...REQUEST,
			description: {
				...REQUEST.description,
				steps: [
					{
						summary: [{ text: 'Register ', agent: false }, { text: '<i>intake</i>', agent: true }],
						facts: [{ label: 'Domain', value: { text: 'intake.example.test', agent: true } }],
						warnings: [{ text: 'The domain serves people outside', agent: false }],
					},
					{
						summary: [{ text: 'Deploy the first version', agent: false }],
						facts: [],
						access: [
							{ effect: 'widens', line: 'Plain line' },
							{ effect: 'widens', line: 'Line to look at', review: 'closer', reason: 'anyone-calls' },
						],
					},
				],
			},
		}
		const html = view(steps)
		const places = [
			'&lt;i&gt;intake&lt;/i&gt;',
			'The domain serves people outside',
			'intake.example.test',
			'Deploy the first version',
			'Line to look at',
			'Plain line',
		]
			.map((text) => html.indexOf(text))
		expect(places.every((place) => place >= 0)).toBe(true)
		expect(places).toEqual([...places].sort((a, b) => a - b))
		expect(html).not.toContain('<details')
		expect(decision(steps, 'user-bo')).toContain('>Approve all 2 steps</button>')
		expect(html).not.toContain('Done')
	})

	test('after it ran, each step says what became of it', () => {
		const ran = (['done', 'failed', 'not-started'] as const).map((outcome) => ({
			summary: [{ text: `Step ${outcome}`, agent: false }],
			facts: [],
			outcome,
		}))
		const html = view({ ...REQUEST, state: 'failed', description: { ...REQUEST.description, steps: ran } })
		for (const text of ['Done', 'Failed', 'Not started']) expect(html).toContain(text)
		const started = view({
			...REQUEST,
			state: 'executed',
			description: {
				...REQUEST.description,
				steps: [{ summary: [{ text: 'Deploy', agent: false }], facts: [], outcome: 'done', runId: 'run-1' }],
			},
		})
		expect(started).toContain('/runs/run-1')
		expect(started).toContain('Started')
		expect(started).not.toContain('Done')
	})

	test('a key says so and names no agent', () => {
		const html = view({
			...REQUEST,
			requester: { principal: { id: 'svc-ci', type: 'service', label: 'ci' }, credential: 'key', personId: null },
		})
		expect(html).toContain('asks with a service key')
		expect(html).not.toContain('Agent <span')
	})

	test('a pending request offers both buttons to an approver', () => {
		const html = decision(REQUEST, 'user-bo')
		expect(html).toContain('>Approve</button>')
		expect(html).toContain('>Refuse</button>')
	})

	test('past the deadline there is no button', () => {
		const html = decision({ ...REQUEST, deadline: NOW }, 'user-bo')
		expect(html).not.toContain('<button')
		expect(html).toContain('expired')
	})

	test('the first of two approvers waits for a second person and may still refuse', () => {
		const html = decision({ ...REQUEST, approvers: 2, partialApproval: { principalId: 'user-bo', label: 'Bo', at: NOW - 10 } }, 'user-bo')
		expect(html).toContain('Waiting for a second person')
		expect(html).not.toContain('>Approve</button>')
		expect(html).toContain('>Refuse</button>')
	})

	test('a second person completes a two-person approval', () => {
		const html = decision({ ...REQUEST, approvers: 2, partialApproval: { principalId: 'user-bo', label: 'Bo', at: NOW - 10 } }, 'user-cy')
		expect(html).toContain('1 of 2 approvals given, by Bo')
		expect(html).toContain('>Approve</button>')
	})

	test("a decision that takes a passkey says so before either button, and that it is confirmed on IAM's page", () => {
		const html = decision({ ...REQUEST, stepUp: 'webauthn' }, 'user-bo')
		expect(html).toContain('Deciding this request takes one of your passkeys')
		expect(html).toContain('the console links to IAM&#x27;s page, where you confirm it with a passkey')
		expect(html).toContain('>Approve</button>')
		expect(html).not.toContain('Open the passkey check')
		expect(decision(REQUEST, 'user-bo')).not.toContain('passkey')
	})

	test('the requester’s own person may only refuse where the environment says so', () => {
		const html = decision({ ...REQUEST, requesterMayApprove: false }, 'user-ana')
		expect(html).not.toContain('>Approve</button>')
		expect(html).toContain('>Refuse</button>')
	})

	test('a request this Control cannot describe offers only Refuse, and says why', () => {
		const html = decision({ ...REQUEST, described: false }, 'user-bo')
		expect(html).not.toContain('>Approve</button>')
		expect(html).toContain('>Refuse</button>')
		expect(html).toContain('This Control cannot show what the request does, so it cannot be approved here.')
		expect(html).not.toContain('Approving carries it out')
	})

	test('an executed request shows its result, escaped', () => {
		const html = renderToStaticMarkup(
			createElement(RequestOutcome, {
				request: { ...REQUEST, state: 'executed', operationId: 'op-1', result: { note: '<i>x</i>' } },
			}),
		)
		expect(html).toContain('It was done.')
		expect(html).toContain('&lt;i&gt;x&lt;/i&gt;')
		expect(html).toContain('op-1')
	})

	test("an agent's grant shows the role with what it holds, as the approval pages summarize a role", () => {
		const html = view({
			...REQUEST,
			kind: 'iam.grants.create',
			category: 'agent-grants',
			description: {
				...REQUEST.description,
				role: {
					role: 'editor',
					scope: 'workspace',
					assignableBy: ['owner'],
					creatorOf: [],
					external: false,
					actions: ['notes.read', 'notes.write'],
					via: [{ relation: 'author', dimension: 'note', actions: ['notes.delete'], conferredBy: [] }],
				},
			},
		})
		expect(html).toContain('editor')
		expect(html).toContain('in each workspace, assigned by owner · 3 actions')
		expect(html).toContain('notes.read, notes.write')
		expect(html).toContain('notes.delete through author')
	})

	test("an agent's grant that IAM holds for a second administrator says so", () => {
		const router = new Router({
			routes: buildRouteTree([{ path: '/', component: () => null, isIndex: true }]),
			adapter: createMemoryNavigationAdapter(),
			pageRegistry: { approvals: '/approvals' },
		})
		const request: ApprovalRequestDto = {
			...REQUEST,
			kind: 'iam.grants.create',
			state: 'executed',
			result: { grantRequest: { id: 'gr-1', status: 'pending' } },
		}
		const html = renderToStaticMarkup(createElement(BuzolaProvider, { router }, createElement(RequestOutcome, { request })))
		expect(html).toContain('another administrator of the application approves it')
		expect(html).toContain('href="/approvals"')
		// Nothing is granted yet, so the page does not also say it was done.
		expect(html).not.toContain('It was done.')
	})

	test("a key an agent asks for shows who asks, the label as the agent's, the thumbprint, and a warning set apart", () => {
		const html = view({
			...REQUEST,
			kind: 'iam.apiKeys.provision',
			category: 'credentials',
			env: '*',
			description: {
				summary: [{ text: 'Issue a key labelled ', agent: false }, { text: '<b>ci</b>', agent: true }],
				facts: [
					{ label: 'Label', value: { text: '<b>ci</b>', agent: true } },
					{ label: 'Actions', value: { text: 'deploy.trigger, secret.manage (beyond the requester)', agent: false } },
					{ label: 'Thumbprint', value: { text: 'NzbLsXh8uDCcd-6MNwXF4W_7noWXFZAfHkxZsRGC9Xs', agent: false } },
				],
				warnings: [{ text: 'The key would hold actions the agent that asks does not hold at intake: secret.manage.', agent: false }],
			},
		})
		expect(html).toContain('<strong>Ana</strong> asks through an agent')
		expect(html).toContain('<span class="agent-text" title="Written by the agent, not by Fabrika">&lt;b&gt;ci&lt;/b&gt;</span>')
		expect(html).toContain('secret.manage (beyond the requester)')
		expect(html).toContain('NzbLsXh8uDCcd-6MNwXF4W_7noWXFZAfHkxZsRGC9Xs')
		expect(html).toContain('<p class="notice notice-bad">The key would hold actions the agent that asks does not hold at intake: secret.manage.</p>')
		expect(html).toContain('<strong>every environment</strong>')
	})

	test('an issued key says where it is, never what it is', () => {
		const outcome = (delivery: ApprovalRequestDto['delivery']) =>
			renderToStaticMarkup(
				createElement(RequestOutcome, {
					request: {
						...REQUEST,
						kind: 'iam.apiKeys.provision',
						category: 'credentials',
						state: 'executed',
						...(delivery === undefined ? {} : { delivery }),
					},
				}),
			)
		const deadline = NOW + 3600
		const waiting = outcome({ state: 'waiting', deadline })
		expect(waiting).toContain('waits for the agent to fetch it once')
		expect(waiting).toContain(fmtDate(deadline))
		expect(waiting).not.toContain('It was done.')
		expect(outcome({ state: 'fetched', deadline })).toContain('the agent fetched it')
		expect(outcome({ state: 'expired', deadline })).toContain('is revoking it in IAM')
		expect(outcome({ state: 'revoked', deadline })).toContain('revoked it in IAM')
	})

	test('a stale request says why it did not run', () => {
		const html = renderToStaticMarkup(
			createElement(RequestOutcome, { request: { ...REQUEST, state: 'stale', error: 'what the request acts on changed' } }),
		)
		expect(html).toContain('what the request acts on changed')
		expect(html).toContain('not carried out')
	})
})
