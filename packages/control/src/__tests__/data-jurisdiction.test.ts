import type { ControlProvider, ProviderDataJurisdictionReport } from '@fabrika/provider-contract'
import { describe, expect, test } from 'bun:test'
import { applicationExceptionsUseCase, dataJurisdictionSettingUseCase, readDataJurisdictionUseCase } from '../api/data-jurisdiction'
import { createHarness } from './helpers/harness'
import { zeropsProvider } from './helpers/workspaces'

const NOW = new Date('2026-12-26T12:00:00Z')
const signal = new AbortController().signal
const REPORT: ProviderDataJurisdictionReport = { jurisdiction: 'eu', exceptions: [], resources: [] }
const setting = () => ({ jurisdiction: 'eu', exceptions: [] })
const { repositories } = createHarness()
const base = { repositories, signal, now: () => NOW }

describe('dataJurisdiction.read', () => {
	test('answers what the provider reads, and says when it cannot tell', async () => {
		const provider: ControlProvider = {
			...zeropsProvider,
			dataJurisdiction: {
				setting,
				read: ({ now }) => Promise.resolve(now === NOW ? REPORT : { ...REPORT, jurisdiction: null }),
				exceptions: () => Promise.resolve([]),
			},
		}
		expect(await readDataJurisdictionUseCase({ ...base, provider })).toEqual({ provider: 'zerops', readAt: NOW.toISOString(), report: REPORT })
		expect(await dataJurisdictionSettingUseCase({ ...base, provider })).toEqual({ setting: setting() })
		expect(await dataJurisdictionSettingUseCase({ ...base, provider: zeropsProvider })).toEqual({ setting: null })
		expect((await readDataJurisdictionUseCase({ ...base, provider: zeropsProvider })).report).toBeNull()
		expect(await applicationExceptionsUseCase({ ...base, provider: zeropsProvider }, 'notes')).toEqual({ items: [] })
	})

	test("a failed read is a 502 without the provider's message", async () => {
		const read = () => Promise.reject(new Error('secret detail'))
		const provider: ControlProvider = { ...zeropsProvider, dataJurisdiction: { setting, read, exceptions: () => Promise.resolve([]) } }
		await expect(readDataJurisdictionUseCase({ ...base, provider })).rejects.toThrow('the zerops provider did not answer where the data lies')
	})
})
