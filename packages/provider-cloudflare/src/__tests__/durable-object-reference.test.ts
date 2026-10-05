import { expect, test } from 'bun:test'
import { ServiceReference, Worker } from 'oblaka-iac'
import { DurableObjectReference } from '../durable-object-reference'

test('cross-script references use ServiceReference stage naming and preserve existing bindings and migration history', () => {
	for (const env of ['local', 'stage', 'production']) {
		const args = {
			env,
			binding: 'RUNTIME_PROXY_SELECTIONS',
			config: {
				migrations: [{ tag: 'v1', new_sqlite_classes: ['ExistingLocalObject'] }],
				durable_objects: { bindings: [{ name: 'EXISTING', class_name: 'ExistingLocalObject' }] },
			},
		}
		const reference = new DurableObjectReference({ scriptName: 'builder-hosted', className: 'NativeRuntimeProxySelection' })
		const before = JSON.stringify(args.config), config = reference.configureBinding(args)
		const service = new ServiceReference('builder-hosted').configureBinding(args).services?.[0]?.service
		expect(config.durable_objects?.bindings).toEqual([
			{ name: 'EXISTING', class_name: 'ExistingLocalObject' },
			{ name: 'RUNTIME_PROXY_SELECTIONS', class_name: 'NativeRuntimeProxySelection', script_name: service },
		])
		expect(config.migrations).toBe(args.config.migrations)
		expect(JSON.stringify(args.config)).toBe(before)
		expect('getId' in reference).toBe(false)
		expect('apply' in reference).toBe(false)
		expect('destroy' in reference).toBe(false)
		const worker = new Worker({
			name: 'control',
			dir: '.',
			main: './src/index.ts',
			compatibility_flags: [],
			bindings: { RUNTIME_PROXY_SELECTIONS: reference },
		})
		expect(worker.options.bindings.RUNTIME_PROXY_SELECTIONS).toBe(reference)
	}
})

test('cross-script references reject invalid owner scripts and export class names at authoring time', () => {
	for (const scriptName of ['', '../builder', 'builder/other', 'a'.repeat(64), 'builder worker', 'builder\n']) {
		expect(() => new DurableObjectReference({ scriptName, className: 'NativeRuntimeProxySelection' })).toThrow()
	}
	for (const className of ['', '../Object', 'Object.Class', '0Class', 'a'.repeat(129), 'Class\n']) {
		expect(() => new DurableObjectReference({ scriptName: 'builder-hosted', className })).toThrow()
	}
})
