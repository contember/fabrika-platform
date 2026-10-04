import { ExecutionContractError } from '@fabrika/provider-contract'
import { constants } from 'node:fs'
import { chmod, chown, lstat, mkdir, open } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import type { CheckInput, DockerExecutionConfig } from './schemas'

async function directory(path: string, create: boolean): Promise<void> {
	const absolute = resolve(path)
	let cursor = '/'
	for (const part of absolute.split('/').filter(Boolean)) {
		cursor = join(cursor, part)
		if (create) {
			try {
				await mkdir(cursor, { mode: 0o700 })
			} catch (error) {
				if (!(error instanceof Error) || !('code' in error) || error.code !== 'EEXIST') throw error
			}
		}
		const stat = await lstat(cursor)
		if (!stat.isDirectory() || stat.isSymbolicLink()) throw new ExecutionContractError('invalid-input')
	}
}

export function executionDirectory(config: DockerExecutionConfig, reference: string): string {
	return join(config.dataRoot, config.installationId, reference)
}

export async function stageFiles(config: DockerExecutionConfig, reference: string, input: CheckInput): Promise<void> {
	const root = executionDirectory(config, reference)
	await directory(root, true)
	await chmod(root, 0o755)
	await chmod(join(config.dataRoot, config.installationId), 0o755)
	const source = join(root, 'source')
	await directory(source, true)
	await chmod(source, 0o755)
	for (const file of input.files) {
		const path = join(source, file.path)
		await directory(dirname(path), true)
		await chmod(dirname(path), 0o755)
		if (file.path.startsWith('.fabrika/')) await chmod(join(source, '.fabrika'), 0o755)
		const fd = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o444)
		try {
			await fd.writeFile(file.content, 'utf8')
		} finally {
			await fd.close()
		}
	}
	const output = join(root, 'output')
	await directory(output, true)
	await chown(output, config.uid, config.gid)
	await chmod(output, 0o700)
}

export async function readOutput(config: DockerExecutionConfig, reference: string): Promise<Uint8Array> {
	const path = join(executionDirectory(config, reference), 'output', 'server.js')
	await directory(dirname(path), false)
	const fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
	try {
		const stat = await fd.stat()
		if (!stat.isFile() || stat.nlink !== 1 || stat.size < 1 || stat.size > 1_000_000) throw new ExecutionContractError('invalid-input')
		const bytes = new Uint8Array(stat.size)
		let offset = 0
		while (offset < bytes.length) {
			const result = await fd.read(bytes, offset, bytes.length - offset, offset)
			if (result.bytesRead === 0) throw new ExecutionContractError('invalid-input')
			offset += result.bytesRead
		}
		const extra = new Uint8Array(1)
		if ((await fd.read(extra, 0, 1, offset)).bytesRead !== 0) throw new ExecutionContractError('invalid-input')
		return bytes
	} finally {
		await fd.close()
	}
}
