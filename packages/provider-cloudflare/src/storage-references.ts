import type { ServiceReference } from 'oblaka-iac'

type BindingInput = Parameters<ServiceReference['configureBinding']>[0]
type BindingConfiguration = ReturnType<ServiceReference['configureBinding']>

export interface D1DatabaseReferenceOptions {
	readonly id: string
	readonly name: string
}

export class D1DatabaseReference {
	readonly options: D1DatabaseReferenceOptions
	constructor(options: D1DatabaseReferenceOptions) {
		if (options.id.length !== 36 || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(options.id)) {
			throw new Error('invalid existing D1 database ID')
		}
		if (options.name.trim() !== options.name || !/^[a-z0-9][a-z0-9-]{0,127}$/.test(options.name)) {
			throw new Error('invalid existing D1 database name')
		}
		this.options = Object.freeze({ ...options })
	}
	configureBinding(args: BindingInput): BindingConfiguration {
		return {
			...args.config,
			d1_databases: [...args.config.d1_databases ?? [], {
				binding: args.binding,
				database_id: this.options.id,
				database_name: this.options.name,
			}],
		}
	}
}

export interface R2BucketReferenceOptions {
	readonly name: string
}

export class R2BucketReference {
	readonly options: R2BucketReferenceOptions
	constructor(options: R2BucketReferenceOptions) {
		if (options.name.trim() !== options.name || !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(options.name)) {
			throw new Error('invalid existing R2 bucket name')
		}
		this.options = Object.freeze({ ...options })
	}
	configureBinding(args: BindingInput): BindingConfiguration {
		return { ...args.config, r2_buckets: [...args.config.r2_buckets ?? [], { binding: args.binding, bucket_name: this.options.name }] }
	}
}
