import { parseZeropsDescriptor } from './descriptor'
import type { FabrikaManifest } from './manifest'
import { placementIdentifier } from './runtime-placement'
import type { ZeropsRuntimeAllocationReceipt } from './runtime-placement'
import { ZEROPS_TRUSTED_STARTUP_MANIFEST_PATH } from './trusted-startup'

export interface ZeropsRuntimeRoleBuild {
	readonly role: 'trusted' | 'generated'
	readonly hostname: string
	readonly projectId: string
	readonly entrypoint: string
	readonly packageIdentity: string
	readonly files: readonly { readonly path: string; readonly sha256: string }[]
}

function record(value: unknown): Record<string, unknown> {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('zerops: invalid role build evidence')
	return Object.fromEntries(Object.entries(value))
}

/** Compiler-owned companion evidence is separate from the native Zerops descriptor schema. */
export function readZeropsRuntimeRoleBuilds(manifest: FabrikaManifest, allocation: ZeropsRuntimeAllocationReceipt, contents: string): {
	readonly trusted: ZeropsRuntimeRoleBuild
	readonly generated: ZeropsRuntimeRoleBuild
} {
	const { version, companionServiceRoles: entries } = record(JSON.parse(contents))
	const { zerops: setups } = parseZeropsDescriptor(manifest.target.sourceDescriptor.contents).document
	if (version !== 1 || !Array.isArray(entries) || entries.length !== 2 || !Array.isArray(setups) || setups.length !== 2) {
		throw new Error('zerops: missing role build evidence')
	}
	const parse = (role: 'trusted' | 'generated'): ZeropsRuntimeRoleBuild => {
		const matches = entries.map(record).filter(({ role: entryRole }) => entryRole === role)
		const entry = matches[0]
		if (matches.length !== 1 || !entry) throw new Error('zerops: duplicate role build evidence')
		const { hostname: rawHostname, projectId: rawProjectId, entrypoint, packageIdentity, files: listed } = entry
		const hostname = placementIdentifier(rawHostname), projectId = placementIdentifier(rawProjectId)
		if (
			hostname !== allocation.request.roles[role]
			|| projectId !== (role === 'trusted' ? allocation.request.trustedProjectId : allocation.request.executionProjectId)
			|| entrypoint !== `dist/${role}/entry.js` || typeof packageIdentity !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,127}$/.test(packageIdentity)
			|| !Array.isArray(listed) || listed.length === 0 || listed.length > 255
		) throw new Error('zerops: role build identity mismatch')
		const files = listed.map((value: unknown) => {
			const file = record(value)
			const { path, sha256 } = file
			if (Object.keys(file).length !== 2 || typeof path !== 'string' || typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sha256)) {
				throw new Error('zerops: invalid role file evidence')
			}
			return { path, sha256 }
		})
		if (
			new Set(files.map(file => file.path)).size !== files.length
			|| ['package.json', '.fabrika/build.ts', '.fabrika/runtime/config.ts', `.fabrika/runtime/${role}-entry.ts`].some(path =>
				!files.some(file => file.path === path)
			)
		) throw new Error('zerops: role build inputs missing')
		const selected = setups.map(record).filter(({ setup }) => setup === hostname)
		if (selected.length !== 1 || !selected[0]) throw new Error('zerops: role descriptor mismatch')
		const { build: rawBuild, run: rawRun } = selected[0]
		const build = record(rawBuild)
		const { buildCommands, deployFiles: rawDeployFiles } = build
		const { start } = record(rawRun)
		const deployFiles = JSON.stringify(rawDeployFiles)
		const validDeployFiles = role === 'trusted'
			? deployFiles === JSON.stringify(['dist/trusted', 'migrations'])
				|| deployFiles === JSON.stringify(['dist/trusted', 'migrations', ZEROPS_TRUSTED_STARTUP_MANIFEST_PATH])
			: deployFiles === JSON.stringify(['dist/generated'])
		if (
			JSON.stringify(buildCommands) !== JSON.stringify(['bun install', `bun .fabrika/build.ts ${role}`])
			|| !validDeployFiles
			|| start !== `bun ${entrypoint}` || 'buildFiles' in build
		) throw new Error('zerops: compiler role entrypoint does not match native build')
		return { role, hostname, projectId, entrypoint, packageIdentity, files }
	}
	return { trusted: parse('trusted'), generated: parse('generated') }
}
