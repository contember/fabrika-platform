// The run list's search example names an application the reader has, never an invented one.

import { describe, expect, test } from 'bun:test'
import { runsSearchPlaceholder } from '../routes/runs/index'

describe('run search example', () => {
	test("it is the newest listed run's application and environment", () => {
		expect(runsSearchPlaceholder([{ appId: 'notes', env: 'prod' }, { appId: 'crm', env: 'test' }])).toBe('app:notes env:prod')
	})

	test('with no run listed it shows the syntax alone', () => {
		expect(runsSearchPlaceholder([])).toBe('app:<name> env:<name>')
	})
})
