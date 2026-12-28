import { describe, expect, test } from 'bun:test'
import { type DataJurisdiction, judgeJurisdiction, type JurisdictionException, parseDataJurisdiction } from '../data-jurisdiction'

const exception = (over: Partial<JurisdictionException> = {}): JurisdictionException => ({
	resource: 'r2_bucket:prod-notes-files',
	reason: 'Created before the setting',
	by: 'An Operator',
	until: '2027-01-31',
	...over,
})

const EU: DataJurisdiction = 'eu'

const file = (value: unknown): string => JSON.stringify(value)

describe('data-jurisdiction.json', () => {
	test('reads the jurisdiction with its exceptions, and an explicit end of it', () => {
		expect(parseDataJurisdiction(file({ jurisdiction: 'eu', exceptions: [exception()] }))).toEqual({ jurisdiction: 'eu', exceptions: [exception()] })
		expect(parseDataJurisdiction(file({ jurisdiction: null }))).toEqual({ jurisdiction: null, exceptions: [] })
	})

	test.each([
		['', 'is not JSON'],
		['{', 'is not JSON'],
		['[]', 'is not valid'],
		['{}', 'jurisdiction'],
		[file({ jurisdiction: 'us' }), 'jurisdiction'],
		[file({ jurisdiction: 'EU' }), 'jurisdiction'],
		[file({ jurisdiction: 'eu', exeptions: [] }), 'exeptions'],
		[file({ jurisdiction: 'eu', exceptions: [{ ...exception(), note: 'x' }] }), 'note'],
	])('refuses %p', (text, problem) => {
		expect(() => parseDataJurisdiction(text)).toThrow(problem)
	})

	test.each(['reason', 'by', 'until', 'resource'])('an exception without %s is refused', (field) => {
		const rest = Object.fromEntries(Object.entries(exception()).filter(([name]) => name !== field))
		expect(() => parseDataJurisdiction(file({ jurisdiction: 'eu', exceptions: [rest] }))).toThrow(`exceptions.0.${field}`)
	})

	test.each([{ reason: '  ' }, { reason: 'two\nlines' }, { by: '' }, { until: '2027-02-30' }, { until: '2027-1-1' }, { until: 'never' }])(
		'refuses an exception with %p',
		(over) => {
			expect(() => parseDataJurisdiction(file({ jurisdiction: 'eu', exceptions: [exception(over)] }))).toThrow('exceptions.0.')
		},
	)

	test('refuses a repeated field, of which JSON would keep only the last', () => {
		expect(() => parseDataJurisdiction('{"jurisdiction":"eu","jurisdiction":null}')).toThrow('repeats a field')
		const twice = file({ jurisdiction: 'eu', exceptions: [exception()] }).replace('"until":', '"until" : "2030-01-01","until":')
		expect(() => parseDataJurisdiction(twice)).toThrow('repeats a field')
		const quoted = exception({ reason: 'Ticket "until": see \\"by\\":' })
		expect(parseDataJurisdiction(file({ jurisdiction: 'eu', exceptions: [quoted] })).exceptions).toEqual([quoted])
	})

	test('refuses two exceptions of one resource, which would leave two end dates', () => {
		const text = file({ jurisdiction: 'eu', exceptions: [exception(), exception({ until: '2028-01-31' })] })
		expect(() => parseDataJurisdiction(text)).toThrow('repeats r2_bucket:prod-notes-files')
	})

	test.each([
		'd1_database:prod-fabrika-iam',
		'queue:prod-notes-mail',
		'kv_namespace:prod-notes-cache',
		'workflow:prod-notes-import',
		'container:prod-fabrika-deploy-runner',
		'durable_object:notes@prod',
		`durable_object:notes@prod/${'a1'.repeat(32)}`,
		'postgres:notes@prod',
		'email:postmark',
		'workers-logs',
	])('an exception may name %s', (resource) => {
		expect(parseDataJurisdiction(file({ jurisdiction: 'eu', exceptions: [exception({ resource })] })).exceptions).toHaveLength(1)
	})

	test.each([
		'traces',
		'workers-logs:prod',
		'r2_bucket:',
		'r2_bucket:*',
		'bucket:prod-notes-files',
		'durable_object:notes',
		'durable_object:*@*',
		'postgres:*@prod',
		'postgres:a/b@prod',
		'durable_object:notes@prod/abc',
		'postgres:notes@prod@x',
	])('an exception may not name %s', (resource) => {
		expect(() => parseDataJurisdiction(file({ jurisdiction: 'eu', exceptions: [exception({ resource })] }))).toThrow('names no resource')
	})
})

describe('the verdict on one resource', () => {
	const bucket = 'r2_bucket:prod-notes-files'
	const at = (day: string): Date => new Date(day)
	const now = at('2026-12-26T12:00:00Z')
	const setting = { jurisdiction: EU, exceptions: [exception()] }

	test('inside is held, with or without an exception', () => {
		expect(judgeJurisdiction(setting, bucket, 'eu', now)).toEqual({ kind: 'held' })
		expect(judgeJurisdiction({ ...setting, exceptions: [] }, bucket, 'eu', now)).toEqual({ kind: 'held' })
	})

	test.each([null, 'us', 'EU', ''])('%p without an exception of its own is refused', (actual) => {
		const other = judgeJurisdiction(setting, 'r2_bucket:prod-notes-files-2', actual, now)
		expect(other).toMatchObject({ kind: 'refused', message: expect.stringContaining('r2_bucket:prod-notes-files-2') })
	})

	test('an exception holds to the end of its last day and not a moment longer', () => {
		expect(judgeJurisdiction(setting, bucket, null, at('2027-01-31T23:59:59.999Z')).kind).toBe('excepted')
		expect(judgeJurisdiction(setting, bucket, null, at('2027-02-01T00:00:00Z'))).toMatchObject({
			kind: 'refused',
			message: expect.stringContaining('ended on 2027-01-31'),
		})
	})

	test('the end of the exception for the logs only warns; every other kind is refused', () => {
		const after = at('2027-02-01T00:00:00Z')
		const verdict = (resource: string) => judgeJurisdiction({ jurisdiction: EU, exceptions: [exception({ resource })] }, resource, null, after)
		expect(verdict('workers-logs')).toMatchObject({
			kind: 'excepted',
			warns: true,
			message: expect.stringContaining('Its exception ended on 2027-01-31 and stays in effect'),
		})
		for (
			const resource of [
				...['d1_database', 'r2_bucket', 'queue', 'kv_namespace', 'workflow', 'container'].map((kind) => `${kind}:prod-notes`),
				'durable_object:notes@prod',
				'postgres:notes@prod',
				'email:resend',
			]
		) expect(verdict(resource)).toMatchObject({ kind: 'refused', message: expect.stringContaining('ended on 2027-01-31') })
		// Nobody accepted it: no exception at all still refuses what may write logs.
		expect(judgeJurisdiction({ jurisdiction: EU, exceptions: [] }, 'workers-logs', null, after).kind).toBe('refused')
	})

	test('a time that is not one refuses', () => {
		expect(judgeJurisdiction(setting, bucket, null, at('nonsense')).kind).toBe('refused')
		expect(judgeJurisdiction({ jurisdiction: EU, exceptions: [exception({ until: '01/01/2020' })] }, bucket, null, now).kind).toBe('refused')
	})

	test('it says who allowed it and why, and warns in its last 30 days', () => {
		expect(judgeJurisdiction(setting, bucket, null, now)).toMatchObject({
			kind: 'excepted',
			warns: false,
			message: expect.stringContaining('Allowed until 2027-01-31: Created before the setting (An Operator)'),
		})
		expect(judgeJurisdiction(setting, bucket, null, at('2027-01-01T23:59:59Z'))).toMatchObject({ warns: false })
		expect(judgeJurisdiction(setting, bucket, null, at('2027-01-02T00:00:00Z'))).toMatchObject({ warns: true })
	})

	test("an environment's exception does not cover an object asked for by id", () => {
		const objects = { jurisdiction: EU, exceptions: [exception({ resource: 'durable_object:notes@prod' })] }
		expect(judgeJurisdiction(objects, 'durable_object:notes@prod', null, now).kind).toBe('excepted')
		expect(judgeJurisdiction(objects, `durable_object:notes@prod/${'a1'.repeat(32)}`, null, now).kind).toBe('refused')
	})
})
