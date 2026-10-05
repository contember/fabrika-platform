import { ServiceReference } from 'oblaka-iac'

export interface DurableObjectReferenceOptions {
	readonly scriptName: string
	readonly className: string
}

export class DurableObjectReference {
	readonly options: DurableObjectReferenceOptions
	constructor(options: DurableObjectReferenceOptions) {
		if (options.scriptName.trim() !== options.scriptName || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(options.scriptName)) {
			throw new Error('invalid Durable Object owner script name')
		}
		if (options.className.trim() !== options.className || !/^[A-Za-z_$][A-Za-z0-9_$]{0,127}$/.test(options.className)) {
			throw new Error('invalid Durable Object class name')
		}
		this.options = Object.freeze({ ...options })
	}
	configureBinding(args: Parameters<ServiceReference['configureBinding']>[0]): ReturnType<ServiceReference['configureBinding']> {
		const scriptName = args.env === 'local' ? this.options.scriptName : `${args.env}-${this.options.scriptName}`
		return {
			...args.config,
			durable_objects: {
				...args.config.durable_objects,
				bindings: [...args.config.durable_objects?.bindings ?? [], {
					name: args.binding,
					class_name: this.options.className,
					script_name: scriptName,
				}],
			},
		}
	}
}
