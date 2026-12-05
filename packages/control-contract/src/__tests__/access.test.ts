import { type PermissionEntry, permits } from '@fabrika/auth-core'
import { describe, expect, test } from 'bun:test'
import { CONTROL_ACTIONS, CONTROL_SCOPES } from '../access'
import { CONTROL_CLI_PRESET_PARAMETER, CONTROL_CLI_RESOURCES, CONTROL_RPC_PATH, controlCliPresetPaths } from '../cli-access'

const crm = { type: CONTROL_SCOPES.APP, value: 'crm' }
const scopedToCrm = (action: string): PermissionEntry => ({ action, scope: crm, source: 'grant' })
const global = (action: string): PermissionEntry => ({ action, scope: null, source: 'grant' })

describe('the data actions (ADR-0069 §2)', () => {
	test('an owner scoped to one application reads its metadata and runs its operations', () => {
		const owner = [scopedToCrm(CONTROL_ACTIONS.DATA_READ), scopedToCrm(CONTROL_ACTIONS.DATA_MANAGE)]
		expect(permits(owner, CONTROL_ACTIONS.DATA_READ, crm)).toBe(true)
		expect(permits(owner, CONTROL_ACTIONS.DATA_MANAGE, crm)).toBe(true)
		expect(permits(owner, CONTROL_ACTIONS.DATA_READ, { type: CONTROL_SCOPES.APP, value: 'billing' })).toBe(false)
	})

	test('data.content.read is checked as a global grant, so a grant scoped to one application never carries it', () => {
		for (const grant of [scopedToCrm(CONTROL_ACTIONS.DATA_CONTENT_READ), scopedToCrm('data.*'), scopedToCrm('*')]) {
			expect(permits([grant], CONTROL_ACTIONS.DATA_CONTENT_READ)).toBe(false)
		}
		expect(permits([global(CONTROL_ACTIONS.DATA_CONTENT_READ)], CONTROL_ACTIONS.DATA_CONTENT_READ)).toBe(true)
	})

	test('data.dump is checked as a global grant, is implied by no other data action, and no command-line preset carries it', () => {
		for (const grant of [scopedToCrm(CONTROL_ACTIONS.DATA_DUMP), scopedToCrm('data.*'), scopedToCrm('*')]) {
			expect(permits([grant], CONTROL_ACTIONS.DATA_DUMP)).toBe(false)
		}
		expect(permits([global(CONTROL_ACTIONS.DATA_DUMP)], CONTROL_ACTIONS.DATA_DUMP)).toBe(true)
		const others = [CONTROL_ACTIONS.DATA_READ, CONTROL_ACTIONS.DATA_MANAGE, CONTROL_ACTIONS.DATA_CONTENT_READ].map(global)
		expect(permits(others, CONTROL_ACTIONS.DATA_DUMP)).toBe(false)
		expect(permits([global(CONTROL_ACTIONS.DATA_DUMP)], CONTROL_ACTIONS.DATA_CONTENT_READ)).toBe(false)
		for (const resource of CONTROL_CLI_RESOURCES) {
			for (const grant of resource.grants) expect(grant.actions).not.toContain(CONTROL_ACTIONS.DATA_DUMP)
		}
	})

	test('data.content.read is its own action: data.read does not imply it', () => {
		expect(permits([global(CONTROL_ACTIONS.DATA_READ), global(CONTROL_ACTIONS.DATA_MANAGE)], CONTROL_ACTIONS.DATA_CONTENT_READ)).toBe(false)
	})
})

describe('the approval actions (ADR-0050 §5, ADR-0083 §8)', () => {
	test('neither access.approve nor access.request is under deploy.* or the other, no preset carries access.approve, and only `request` carries access.request', () => {
		const deployer = [global('deploy.*'), global('operations.*')]
		for (const action of [CONTROL_ACTIONS.ACCESS_APPROVE, CONTROL_ACTIONS.ACCESS_REQUEST]) {
			expect(permits(deployer, action, crm)).toBe(false)
			expect(permits([global('*')], action, crm)).toBe(true)
		}
		for (const resource of CONTROL_CLI_RESOURCES) {
			for (const grant of resource.grants) {
				expect(grant.actions).not.toContain(CONTROL_ACTIONS.ACCESS_APPROVE)
				if (grant.scope !== 'request') expect(grant.actions).not.toContain(CONTROL_ACTIONS.ACCESS_REQUEST)
			}
		}
		expect(permits([global(CONTROL_ACTIONS.ACCESS_REQUEST)], CONTROL_ACTIONS.ACCESS_APPROVE, crm)).toBe(false)
		expect(permits([global(CONTROL_ACTIONS.ACCESS_APPROVE)], CONTROL_ACTIONS.ACCESS_REQUEST, crm)).toBe(false)
	})
})

describe('the command-line presets (ADR-0049 rule 2)', () => {
	const grantsOf = (preset: string) =>
		CONTROL_CLI_RESOURCES.flatMap((resource) =>
			resource.grants.filter((grant) => grant.scope === preset).map((grant) => ({ path: resource.path, grant }))
		)

	test("`data` holds exactly data.read and data.manage, at one application, on the console's RPC alone", () => {
		expect(grantsOf('data')).toEqual([
			{
				path: CONTROL_RPC_PATH,
				grant: { scope: 'data', parameter: CONTROL_CLI_PRESET_PARAMETER, actions: [CONTROL_ACTIONS.DATA_READ, CONTROL_ACTIONS.DATA_MANAGE] },
			},
		])
		expect(controlCliPresetPaths('data')).toEqual([CONTROL_RPC_PATH])
	})

	test("`request` holds access.request alone, at one application, on the console's RPC alone", () => {
		expect(grantsOf('request')).toEqual([
			{ path: CONTROL_RPC_PATH, grant: { scope: 'request', parameter: CONTROL_CLI_PRESET_PARAMETER, actions: [CONTROL_ACTIONS.ACCESS_REQUEST] } },
		])
		expect(controlCliPresetPaths('request')).toEqual([CONTROL_RPC_PATH])
	})

	test('only `data` carries data.manage, and no preset carries data content', () => {
		for (const resource of CONTROL_CLI_RESOURCES) {
			for (const grant of resource.grants) {
				expect(grant.actions).not.toContain(CONTROL_ACTIONS.DATA_CONTENT_READ)
				if (grant.scope !== 'data') expect(grant.actions).not.toContain(CONTROL_ACTIONS.DATA_MANAGE)
			}
		}
	})
})
