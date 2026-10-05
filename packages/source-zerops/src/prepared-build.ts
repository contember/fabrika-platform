import { readZeropsRuntimeRoleBuilds } from '@fabrika/provider-zerops'
import type { ZeropsRuntimeAllocationReceipt } from '@fabrika/provider-zerops'
import { createHash } from 'node:crypto'
import { SourceMutationError } from './mutation-store'
import type { ZeropsCheckedCompilation } from './prepared-artifact'
import { safeRepositoryPath } from './tar'

export function validatePreparedRoleBuilds(evidence: ZeropsCheckedCompilation, allocation: ZeropsRuntimeAllocationReceipt) {
	const metadata = evidence.compiledFiles.find(file => file.path === '.fabrika/companion-services.json')
	if (!metadata) throw new SourceMutationError('refused')
	const roles = readZeropsRuntimeRoleBuilds(evidence.manifest, allocation, metadata.content)
	const files = [...evidence.compiledFiles, ...evidence.revision.files]
	if (new Set(files.map(file => file.path)).size !== files.length) throw new SourceMutationError('refused')
	for (const role of [roles.trusted, roles.generated]) {
		for (const expected of role.files) {
			const file = files.find(file => file.path === expected.path)
			if (!file || !safeRepositoryPath(expected.path) || createHash('sha256').update(file.content).digest('hex') !== expected.sha256) {
				throw new SourceMutationError('refused')
			}
			if (role.role === 'generated' && (expected.path === evidence.data.migration.path || /trusted|candidate-probe/.test(expected.path))) {
				throw new SourceMutationError('forbidden')
			}
			if (role.role === 'trusted' && (evidence.modelPaths.includes(expected.path) || /generated/.test(expected.path))) {
				throw new SourceMutationError('forbidden')
			}
		}
		const packageFile = files.find(file => file.path === 'package.json')
		if (!packageFile) throw new SourceMutationError('refused')
		const manifest: unknown = JSON.parse(packageFile.content)
		if (
			typeof manifest !== 'object' || manifest === null || Reflect.get(manifest, 'name') !== role.packageIdentity
			|| Reflect.get(manifest, 'type') !== 'module'
		) throw new SourceMutationError('refused')
	}
	if (!roles.trusted.files.some(file => file.path === evidence.data.migration.path && file.sha256 === evidence.data.migration.sha256)) {
		throw new SourceMutationError('refused')
	}
	return roles
}
