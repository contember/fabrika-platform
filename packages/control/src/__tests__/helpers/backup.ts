import { advanceDataOperation, type DataOperationDeps, type DataOperationOutcome, startBackup, type StartBackupInput } from '../../data-operations'

/** A backup a person starts, then driven the way the maintenance pass that owns it drives it. */
export async function takeBackup(deps: DataOperationDeps, input: StartBackupInput): Promise<DataOperationOutcome> {
	const recorded = await startBackup(deps, input)
	if (recorded.kind !== 'started') return recorded
	const driven = await advanceDataOperation(deps, recorded.operation.id)
	if (driven === null) throw new Error('the recorded backup vanished')
	return driven
}
