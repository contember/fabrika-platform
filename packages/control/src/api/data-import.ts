// `data.imports.upload` (ADR-0099): where a dump the environment did not take is uploaded before an import of it. Control
// assigns the dump id and hands three presigned PUT URLs into the environment's files bucket, under a key no deploy
// lists: the dump's data, its manifest, and the keys file of the stored files an import copies from another environment.
// The URLs are credentials: they go to the caller in the answer and nowhere else, never the audit row.

import { CONTROL_ACTIONS, type DataImportUploadDto } from '@fabrika/control-contract'
import { uuidv7 } from '@fabrika/platform'
import { approvedAccess, approvedSnapshot } from '../approval/snapshot'
import { importDumpKeys, importUploadEnds } from '../data-import'
import { recordedFilesLocation } from '../data-operations'
import { requireDataEnvironment } from './backup-schedule'
import { refuseOperatorDatabase } from './data-operation-result'
import type { DataUseCaseContext } from './data-operations'
import { fail } from './domain'

export async function dataImportUploadUseCase(
	c: DataUseCaseContext & { readonly signal: AbortSignal; readonly now?: () => number },
	input: { readonly appId: string; readonly env: string },
): Promise<DataImportUploadDto> {
	await requireDataEnvironment(c, CONTROL_ACTIONS.DATA_MANAGE, input.appId, input.env)
	const appEnv = await c.repositories.registry.getAppEnv(input.appId, input.env)
	if (appEnv === null) fail(404, 'app env not found')
	await refuseOperatorDatabase(c.repositories, input.appId, input.env)
	if (appEnv.protected === 1) fail(409, 'the environment is protected: no dump is imported into a protected environment')
	const files = c.files
	const uploads = c.dumpUploads
	if (files === undefined || uploads === undefined) fail(409, "this installation's provider takes no upload of a dump")
	const access = approvedAccess(approvedSnapshot(appEnv).snapshot)
	if (access === undefined) fail(409, 'the environment has no approved contract yet: deploy it first')
	const bucket = files.bucketName(input, await recordedFilesLocation(c, input))
	if (bucket === null) fail(409, "the environment's files bucket has no valid name")
	const dump = uuidv7()
	const expiresAt = importUploadEnds(dump)
	const seconds = Math.floor((expiresAt - (c.now ?? Date.now)()) / 1000)
	if (seconds <= 0) fail(500, 'the upload window closed before it was issued')
	const keys = importDumpKeys(dump)
	let urls: readonly [string, string, string]
	try {
		urls = await Promise.all([
			uploads.uploadUrl(bucket, keys.data, seconds, c.signal),
			uploads.uploadUrl(bucket, keys.manifest, seconds, c.signal),
			uploads.uploadUrl(bucket, keys.files, seconds, c.signal),
		])
	} catch {
		// The provider's error may quote what it signed with; only the fact leaves.
		fail(502, "the provider could not issue an upload into the environment's files bucket")
	}
	// Audited before the links leave, without them: links the audit did not record are never handed out, and die unused.
	await c.auth.audit({
		action: 'data.imports.upload',
		resourceType: 'app_env',
		resourceId: `${input.appId}/${input.env}`,
		metadata: { appId: input.appId, env: input.env, dump, expiresAt },
	})
	const [dataUrl, manifestUrl, filesUrl] = urls
	return { dump, dataUrl, manifestUrl, filesUrl, expiresAt, contractDigest: access.contractDigest }
}
