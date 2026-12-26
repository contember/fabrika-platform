import { CLOUDFLARE_SERVICE_CLASS } from '@fabrika/app/build'
import type { ContractArtifact } from '@fabrika/auth-core'
import { DurableObject } from 'oblaka-iac'
import type { DataJurisdiction } from './data-jurisdiction'

type ObjectBinding = DurableObject['configureBinding']

export type ServiceInstanceType = 'lite' | 'basic' | 'standard-1' | 'standard-2' | 'standard-3' | 'standard-4'

/**
 * Cloudflare's named instance types, smallest first, with what each gives (wrangler's `ContainerApp.instance_type`). A
 * custom size is an enterprise plan's, so a declared size maps to the smallest named type that covers it.
 */
const INSTANCE_TYPES: readonly { readonly type: ServiceInstanceType; readonly vcpu: number; readonly memoryMib: number }[] = [
	{ type: 'lite', vcpu: 1 / 16, memoryMib: 256 },
	{ type: 'basic', vcpu: 1 / 4, memoryMib: 1024 },
	{ type: 'standard-1', vcpu: 1 / 2, memoryMib: 4096 },
	{ type: 'standard-2', vcpu: 1, memoryMib: 6144 },
	{ type: 'standard-3', vcpu: 2, memoryMib: 8192 },
	{ type: 'standard-4', vcpu: 4, memoryMib: 12288 },
]

/** The `containers` entry the platform writes for a declared service, field for field (ADR-0097 §5). */
export interface ServiceContainerEntry {
	readonly class_name: typeof CLOUDFLARE_SERVICE_CLASS
	/** `<app>-service` under the run's remote environment: `<prefix><env>-<app>-service`. */
	readonly name: string
	readonly image: string
	readonly instance_type: ServiceInstanceType
	readonly max_instances: number
	/** Where its instances may run, on an installation with a data jurisdiction (ADR-0113). */
	readonly constraints?: { readonly jurisdiction: DataJurisdiction }
}

/** The service object of a release that serves services, and the container of the service the contract declares, if any. */
export interface ServiceRuntime {
	readonly container: ServiceContainerEntry | null
}

/** The name of an application's container before oblaka's environment prefix. */
export const serviceContainerName = (appId: string): string => `${appId}-service`

/** The smallest named instance type that gives at least the declared vCPUs and memory. */
export const serviceInstanceType = (vcpu: number | null, memoryMib: number | null): ServiceInstanceType => {
	const fits = INSTANCE_TYPES.find((candidate) => candidate.vcpu >= (vcpu ?? 0) && candidate.memoryMib >= (memoryMib ?? 0))
	// Unreachable for a parsed contract: `serviceProblem` caps both at the largest named type.
	if (fits === undefined) throw new Error(`cloudflare: no instance type gives ${vcpu} vCPUs and ${memoryMib} MiB`)
	return fits.type
}

/**
 * The service runtime the platform writes for `contract`: always the object, and the container of its one declared
 * service under the remote name `remoteContainer` (the caller's `remoteName` of `serviceContainerName`).
 */
export const serviceRuntime = (
	contract: ContractArtifact,
	remoteContainer: string,
	jurisdiction: DataJurisdiction | null,
): ServiceRuntime => {
	const [service] = Object.values(contract.services ?? {})
	if (service === undefined) return { container: null }
	return {
		container: {
			class_name: CLOUDFLARE_SERVICE_CLASS,
			name: remoteContainer,
			image: service.image,
			instance_type: serviceInstanceType(service.vcpu, service.memoryMib),
			max_instances: service.maxInstances,
			...(jurisdiction === null ? {} : { constraints: { jurisdiction } }),
		},
	}
}

/**
 * The `FABRIKA_SERVICE` binding: the object of the platform's `FabrikaService` class, and the container entry of the
 * declared service. Bound right after `FABRIKA_APPLICATION`, so oblaka numbers its migration `v0002`.
 */
export class ServiceObjectBinding implements Pick<DurableObject, 'configureBinding'> {
	readonly #container: ServiceContainerEntry | null

	constructor(runtime: ServiceRuntime) {
		this.#container = runtime.container
	}

	configureBinding(args: Parameters<ObjectBinding>[0]): ReturnType<ObjectBinding> {
		const config = new DurableObject({ name: CLOUDFLARE_SERVICE_CLASS, className: CLOUDFLARE_SERVICE_CLASS }).configureBinding(args)
		if (this.#container === null) return config
		return { ...config, containers: [...(config.containers ?? []), { ...this.#container }] }
	}
}
