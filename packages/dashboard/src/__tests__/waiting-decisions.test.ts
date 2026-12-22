import { describe, expect, test } from 'bun:test'
import {
	mayDecideDeploy,
	mayDecideGrant,
	mayDecideItem,
	waitingBreakdown,
	waitingDecisions,
	type WaitingDeploy,
	type WaitingGrant,
	type WaitingItem,
} from '../lib/waiting-decisions'

const ME = 'person-me'
const OTHER = 'person-other'
const NOW = 1_800_000_000

const deploy = (over: Partial<WaitingDeploy> = {}): WaitingDeploy => ({ run: { status: 'awaiting_approval' }, requesterMayApprove: true, ...over })
const askedBy = (id: string, type = 'user') => ({ principal: { id, type, label: id } })
const item = (over: Partial<WaitingItem> = {}): WaitingItem => ({
	state: 'pending',
	requesterMayApprove: true,
	requester: { personId: OTHER },
	...over,
})
const grant = (over: Partial<WaitingGrant> = {}): WaitingGrant => ({ status: 'pending', expiresAt: NOW + 3_600, requestedBy: OTHER, ...over })

describe('what waits for the viewer', () => {
	test("a parked deploy is the viewer's until they gave its first approval of two", () => {
		expect(mayDecideDeploy(deploy(), ME)).toBe(true)
		expect(mayDecideDeploy(deploy({ partialApproval: { principalId: ME, label: 'me', approvedAt: 1 } }), ME)).toBe(false)
		expect(mayDecideDeploy(deploy({ partialApproval: { principalId: OTHER, label: 'other', approvedAt: 1 } }), ME)).toBe(true)
		expect(mayDecideDeploy(deploy({ run: { status: 'running' } }), ME)).toBe(false)
	})

	test("a deploy asked for on the viewer's behalf is not theirs when its requester may not approve, as on its page", () => {
		expect(mayDecideDeploy(deploy({ request: askedBy(ME) }), ME)).toBe(true)
		expect(mayDecideDeploy(deploy({ request: askedBy(ME), requesterMayApprove: false }), ME)).toBe(false)
		expect(mayDecideDeploy(deploy({ request: askedBy(OTHER), requesterMayApprove: false }), ME)).toBe(true)
		// A service key's request has no person behind it: nobody may approve, anyone holding the right may refuse.
		expect(mayDecideDeploy(deploy({ request: askedBy('key-1', 'service'), requesterMayApprove: false }), ME)).toBe(true)
		const own = deploy({ request: askedBy(ME), requesterMayApprove: false })
		expect(waitingDecisions({ approvals: [own], requests: [], plans: [], grants: [] }, ME, NOW).total).toBe(0)
	})

	test('a request or plan the viewer asked for is not theirs when its requester may not approve', () => {
		expect(mayDecideItem(item(), ME)).toBe(true)
		expect(mayDecideItem(item({ requester: { personId: ME } }), ME)).toBe(true)
		expect(mayDecideItem(item({ requester: { personId: ME }, requesterMayApprove: false }), ME)).toBe(false)
		expect(mayDecideItem(item({ partialApproval: { principalId: ME } }), ME)).toBe(false)
		expect(mayDecideItem(item({ state: 'approved' }), ME)).toBe(false)
	})

	test('a viewer the console cannot name is offered every open item, and the service decides', () => {
		expect(mayDecideItem(item({ requester: { personId: ME }, requesterMayApprove: false }), null)).toBe(true)
		expect(mayDecideDeploy(deploy({ partialApproval: { principalId: ME, label: 'me', approvedAt: 1 } }), null)).toBe(true)
	})

	test("a grant request is another administrator's to decide, and only while it is open", () => {
		expect(mayDecideGrant(grant(), ME, NOW)).toBe(true)
		expect(mayDecideGrant(grant({ requestedBy: ME }), ME, NOW)).toBe(false)
		expect(mayDecideGrant(grant({ expiresAt: NOW - 1 }), ME, NOW)).toBe(false)
	})

	test('the count adds the kinds, and an unread grant list counts none without claiming none', () => {
		const waiting = waitingDecisions({ approvals: [deploy(), deploy()], requests: [item()], plans: [], grants: null }, ME, NOW)
		expect(waiting).toEqual({ deploys: 2, requests: 1, plans: 0, grants: null, total: 3 })
		expect(waitingBreakdown(waiting)).toBe('2 deploys · 1 request')
		expect(waitingBreakdown(waitingDecisions({ approvals: [], requests: [], plans: [item()], grants: [grant()] }, ME, NOW))).toBe('1 plan · 1 grant')
	})
})
