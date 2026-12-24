// Signing in by e-mail in the console: a person's Sign-in tab allows it, sends a link and withdraws it, and the installation's
// page lets every external person use it once the administrator confirmed how many there are.

import type { EmailSignInPolicyDto, EmailSignInState, PrincipalDetail } from '@fabrika/iam-contract'
import { afterAll, afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { byText, click, mount, type Mounted } from '../../../../ui/src/__tests__/dom'
import { EmailSignIn } from '../../access/components/user-detail/SignIn'
import { EmailSignInOverview } from '../../routes/settings/email-sign-in'

let mounted: Mounted | undefined
let calls: { method: string; input: unknown }[] = []
let answer: (method: string) => Response = () => Response.json({ result: { ok: true } })
const fetching = spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
	const call: { method: string; input: unknown } = JSON.parse(String(init?.body))
	calls.push({ method: call.method, input: call.input })
	return answer(call.method)
})
beforeEach(() => {
	calls = []
	answer = () => Response.json({ result: { ok: true } })
})
afterEach(async () => {
	await mounted?.unmount()
	mounted = undefined
})
afterAll(() => fetching.mockRestore())

function person(state: EmailSignInState, patch: Partial<PrincipalDetail> = {}): PrincipalDetail {
	return {
		id: 'p-ada',
		type: 'user',
		label: 'ada@partner.test',
		email: 'ada@partner.test',
		externalId: null,
		status: 'active',
		affiliation: 'external',
		createdAt: 1,
		bootstrapMailbox: false,
		grants: [{
			id: 'g-1',
			principalId: 'p-ada',
			roleKey: 'partner',
			permissions: null,
			scopeType: null,
			scopeValue: null,
			scopeValues: null,
			app: 'notes',
			grantedBy: null,
			expiresAt: null,
			createdAt: 1,
			dangling: false,
			roleName: 'Partner',
			rolePermissions: [],
			grantedByLabel: null,
			canManage: true,
		}],
		permissions: [],
		access: [],
		management: { account: true, passwordLinks: true, audit: true },
		activatedAt: 1,
		disabledAt: null,
		authentication: {
			oidc: { state: 'unavailable' },
			password: { state: 'unavailable', delivery: 'email', latestAction: null },
			email: { state, permitted: state === 'enabled' },
		},
		...patch,
	}
}

const button = (root: ParentNode, text: string) => byText(root, 'button', text, HTMLButtonElement)

async function show(principal: PrincipalDetail): Promise<HTMLElement> {
	mounted = await mount(<EmailSignIn principal={principal} apps={null} onDone={() => {}} />)
	return mounted.container
}

test('allows it, and sends nothing by that', async () => {
	const page = await show(person('disabled'))
	expect(page.textContent).not.toContain('Send sign-in link')
	await click(button(page, 'Allow e-mail sign-in'))
	expect(calls).toEqual([{ method: 'emailSignIn.enable', input: { principalId: 'p-ada' } }])
	expect(page.textContent).toContain('The person may now sign in by e-mail.')
})

test('sends an external person a link into their application, and says where it went', async () => {
	answer = () => Response.json({ result: { email: 'ada@partner.test', expiresAt: 1 } })
	const page = await show(person('enabled'))
	await click(button(page, 'Send sign-in link'))
	expect(calls).toEqual([{ method: 'emailSignIn.send', input: { principalId: 'p-ada', app: 'notes' } }])
	expect(page.textContent).toContain('A sign-in link was emailed to ada@partner.test.')
})

test('withdraws it only after a confirmation, and shows a refusal in IAM’s words', async () => {
	const page = await show(person('enabled'))
	await click(button(page, 'Withdraw e-mail sign-in'))
	expect(calls).toEqual([])
	await click(button(document.body, 'Withdraw'))
	expect(calls).toEqual([{ method: 'emailSignIn.disable', input: { principalId: 'p-ada' } }])

	answer = () => Response.json({ error: { type: 'conflict', message: 'too many sign-in links were sent; try again in 15 minutes' } }, { status: 429 })
	await click(button(page, 'Send sign-in link'))
	expect(page.textContent).toContain('too many sign-in links were sent')
})

test('a permission the installation’s setting keeps from working can still be withdrawn, and nothing else', async () => {
	for (const state of ['unavailable', 'external_only'] as const) {
		const held = person(state)
		const page = await show({ ...held, authentication: { ...held.authentication, email: { state, permitted: true } } })
		expect([...page.querySelectorAll('button')].map((each) => each.textContent)).toEqual(['Withdraw e-mail sign-in'])
		expect(button(page, 'Withdraw e-mail sign-in').disabled).toBe(false)
		await mounted?.unmount()
	}
})

test('a person the caller does not administer, or a disabled one, gets no action', async () => {
	const theirs = await show(person('enabled', { management: { account: false, passwordLinks: false, audit: false } }))
	for (const action of theirs.querySelectorAll('button')) expect(action.disabled).toBe(true)
	await mounted?.unmount()
	const disabled = await show(person('enabled', { status: 'disabled' }))
	expect(button(disabled, 'Send sign-in link').disabled).toBe(true)
	// Withdrawing narrows, so it stays.
	expect(button(disabled, 'Withdraw e-mail sign-in').disabled).toBe(false)
})

test('every external person at once: the number is confirmed, sent, and read again when IAM says it changed', async () => {
	const current: EmailSignInPolicyDto = { enabled: true, audience: 'external', sessionDays: 90, people: { permitted: 2, externalsWithout: 3 } }
	let reads = 0
	mounted = await mount(
		<EmailSignInOverview
			current={current}
			onChanged={() => {
				reads += 1
			}}
		/>,
	)
	const page = mounted.container
	expect(page.textContent).toContain('2 people may sign in by e-mail.')
	expect(page.textContent).toContain('A sign-in lasts 90 days after the person’s last visit')
	await click(button(page, 'Allow all external people (3)'))
	expect(calls).toEqual([])
	expect(document.body.textContent).toContain('3 external people')

	answer = () => Response.json({ error: { type: 'count_changed', message: 'the number of external people without it has changed' } }, { status: 409 })
	await click(button(document.body, 'Allow 3 people'))
	expect(calls).toEqual([{ method: 'emailSignIn.enableExternals', input: { expected: 3 } }])
	expect(document.body.textContent).toContain('the number of external people without it has changed')
	expect(reads).toBe(1)

	answer = () => Response.json({ result: { enabled: 3 } })
	await click(button(document.body, 'Allow 3 people'))
	expect(page.textContent).toContain('3 external people may now sign in by e-mail.')
	expect(reads).toBe(2)
})

test('with the method off, or for a user administrator, nobody is counted and nothing is offered', async () => {
	for (
		const current of [
			{ enabled: false, audience: 'external', sessionDays: 90, people: { permitted: 0, externalsWithout: 3 } },
			{ enabled: true, audience: 'external', sessionDays: 90, people: null },
		] satisfies EmailSignInPolicyDto[]
	) {
		mounted = await mount(<EmailSignInOverview current={current} onChanged={() => {}} />)
		expect(mounted.container.querySelectorAll('button')).toHaveLength(0)
		await mounted.unmount()
	}
	mounted = undefined
})
