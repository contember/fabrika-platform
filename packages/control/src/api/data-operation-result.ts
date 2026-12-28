import { type DataOperationDto, OPERATOR_DATABASE_REFUSAL } from '@fabrika/control-contract'
import type { ControlProvider, ProviderApprovedAccess, ProviderSuspension } from '@fabrika/provider-contract'
import { DATA_IMPORT_SINCE } from '../approval/floors'
import { approvedProviderAccess, approvedSnapshot } from '../approval/snapshot'
import { type DataOperationOutcome, type OpsUnavailable, toDataOperationDto } from '../data-operations'
import type { AppEnvRow, ControlRepositories } from '../db'
import { ControlApiError, fail } from './domain'

/** Why a restore or a relocation is refused where Control cannot run an operation's own deploy. */
export const NO_DEPLOYS = 'restores and relocations are unavailable: this composition does not deploy from a data operation'

/**
 * Why Control serves no data operation of an environment on Postgres through Hyperdrive (ADR-0065 §10): no ops channel
 * reaches its data, and its cluster is its operator's, who backs it up. A files relocation freezes the environment
 * through its object's maintenance barrier, which such an environment does not have either.
 */
export const OPERATOR_DATABASE =
	"the environment keeps its data in Postgres through Hyperdrive, which its operator runs and backs up: Control serves no data view, maintenance, backup, restore, import or files relocation of it; use the database's own tools and its provider's backups"

/**
 * Refuse, with a 409 of type `operator_database` in its own words, a data operation of an environment whose published
 * access keeps its data in Postgres, before any ops request: its transport holds no ops key for it and would answer
 * `no_channel`, whose words send the operator to a domain and a release that change nothing. An environment that does
 * not exist is the caller's.
 */
export async function refuseOperatorDatabase(repositories: Pick<ControlRepositories, 'registry'>, appId: string, env: string): Promise<void> {
	const row = await repositories.registry.getAppEnv(appId, env)
	if (row !== null && approvedSnapshot(row).snapshot.storage === 'postgres') throw operatorDatabase(OPERATOR_DATABASE)
}

/**
 * Why Control cannot take an environment on Postgres through Hyperdrive offline where its provider has no switch for it
 * (`ControlProvider.suspension`): suspension otherwise closes the environment's object through its ops channel and waits
 * for the object to acknowledge it (ADR-0069 §3), and such an environment has neither. What stops it then is the
 * operator's, in Cloudflare and in the cluster.
 */
export const OPERATOR_DATABASE_SUSPENSION =
	"the environment keeps its data in Postgres through Hyperdrive and has no ops channel, and this installation's provider cannot take it offline otherwise: to stop it serving, remove the application Worker's route or custom domain in Cloudflare and deploy nothing to the environment meanwhile, since a deploy routes it again; to stop its access to the data as well, disable in the cluster the login of the runtime role its Hyperdrive config names as its user (`ALTER ROLE dml_… NOLOGIN`, or `dm2_…`; both while a rotation is pending) and end that role's sessions, and enable it again before the environment serves or deploys: a deploy is refused while the runtime role the config names may not log in"

type SuspensionRow = Pick<AppEnvRow, 'app_id' | 'env' | 'published_run_id' | 'published_snapshot_json' | 'generation'>

/**
 * The provider's switch that takes this environment offline (`ProviderSuspension`), or null when its object's maintenance
 * or its namespace proxy does. An environment whose published access keeps its data in Postgres without a switch for it
 * is refused in its own words; one the switch covers but cannot serve, in the provider's. Before anything is recorded.
 */
export function suspensionSwitch(provider: Pick<ControlProvider, 'suspension'> | undefined, row: SuspensionRow): ProviderSuspension | null {
	const covering = coveringSwitch(provider, row)
	if (covering !== null) {
		const refusal = covering.suspension.refusal(covering.access)
		if (refusal !== null) fail(409, refusal)
		return covering.suspension
	}
	if (approvedSnapshot(row).snapshot.storage === 'postgres') throw operatorDatabase(OPERATOR_DATABASE_SUSPENSION)
	return null
}

/** The switch that took this environment offline, whatever its application's release now: what `resume` clears. */
export function resumedSwitch(provider: Pick<ControlProvider, 'suspension'> | undefined, row: SuspensionRow): ProviderSuspension | null {
	return coveringSwitch(provider, row)?.suspension ?? null
}

function coveringSwitch(
	provider: Pick<ControlProvider, 'suspension'> | undefined,
	row: SuspensionRow,
): { readonly suspension: ProviderSuspension; readonly access: ProviderApprovedAccess } | null {
	const suspension = provider?.suspension
	const { access } = approvedProviderAccess(row)
	return suspension === undefined || access === undefined || !suspension.covers(access) ? null : { suspension, access }
}

/** A 409 whose type tells a client the environment is on its operator's Postgres, which the console renders as such. */
function operatorDatabase(message: string): ControlApiError {
	return new ControlApiError(409, message, { type: OPERATOR_DATABASE_REFUSAL, data: { storage: 'postgres' } })
}

/** The refusal of a backup restore whose backup is not `succeeded`, at the start and when a request captures it. */
export const BACKUP_NOT_SUCCEEDED = 'that backup did not succeed: only a succeeded backup is restored'

/** The record as the operation left it: one the object left unanswered is still `running`, at its step. */
export function dataOperationResult(outcome: DataOperationOutcome): DataOperationDto {
	if (outcome.kind === 'busy') fail(409, 'a deploy or another data operation holds this environment')
	if (outcome.kind === 'driven' || outcome.kind === 'started') return toDataOperationDto(outcome.operation)
	if (outcome.reason === 'operation_running') fail(409, 'an operation of this environment is still running: recover it first')
	if (outcome.reason === 'not_recoverable') fail(409, 'that operation is not one this environment can recover')
	if (outcome.reason === 'superseded') fail(409, 'a newer operation of this environment supersedes that one')
	if (outcome.reason === 'not_open') fail(409, 'the environment is not open: open it first')
	if (outcome.reason === 'too_many_objects') fail(409, "the environment's object list is full (16 names): no clone can be listed")
	if (outcome.reason === 'nothing_deployed') fail(409, 'the environment has no succeeded deploy to redeploy')
	if (outcome.reason === 'no_deploys') fail(503, NO_DEPLOYS)
	if (outcome.reason === 'not_past') fail(400, 'the restore time must lie in the past')
	if (outcome.reason === 'no_relocation') fail(409, "this installation's provider has no files bucket Control can move or copy files between")
	if (outcome.reason === 'no_location_hint') fail(409, 'the installation names no location hint: there is nowhere to move the files bucket to')
	if (outcome.reason === 'already_at_location') fail(409, "the environment's files bucket already sits at the installation's location hint")
	if (outcome.reason === 'no_jurisdiction') {
		fail(409, 'the installation states no data jurisdiction in force: there is nowhere to move the environment to')
	}
	if (outcome.reason === 'already_in_jurisdiction') fail(409, "the environment's data already lies in a jurisdiction")
	if (outcome.reason === 'no_way_back') {
		fail(
			409,
			"no exception of data-jurisdiction.json lets the environment's objects and its files bucket lie where they are for at least another day, so a move that fails could not be taken back: add both, deploy the platform, then start the move",
		)
	}
	if (outcome.reason === 'nothing_migrated') {
		fail(409, "the environment's object holds no applied migration: open the application once, then start the move")
	}
	if (outcome.reason === 'move_unsettled') {
		fail(
			409,
			'a move of this environment into the data jurisdiction did not finish, and the database that would open may be the empty one: recover the move with resolution open first',
		)
	}
	if (outcome.reason === 'framework_without_jurisdiction') {
		fail(409, "the environment's application pins a framework release that cannot keep its data in a jurisdiction: raise its pin and deploy")
	}
	if (outcome.reason === 'invalid_bucket_name') fail(409, 'the new files bucket would not have a valid bucket name')
	if (outcome.reason === 'no_files_bucket') fail(409, 'the environment has no files bucket to move')
	if (outcome.reason === 'relocation_target_exists') {
		fail(409, 'a bucket of the name the files bucket would move to exists already: a person deletes it before the move')
	}
	if (outcome.reason === 'files_unavailable') fail(502, "the provider gave no usable answer about the environment's files bucket")
	if (outcome.reason === 'no_uploads') fail(409, "this installation's provider takes no upload of a dump")
	if (outcome.reason === 'protected') fail(409, 'the environment is protected: no dump is imported into a protected environment')
	if (outcome.reason === 'framework_too_old') {
		fail(
			409,
			`the environment's application pins a framework release before ${DATA_IMPORT_SINCE.text}, whose importer this needs: raise its pin and deploy`,
		)
	}
	if (outcome.reason === 'no_source_files') fail(409, 'the environment the stored files are copied from has no files bucket')
	if (outcome.reason === 'files_source_not_deployed') {
		fail(409, 'the environment the stored files are copied from was never deployed, so it holds no stored files of the application')
	}
	if (outcome.reason === 'files_same_bucket') fail(409, 'the environment the stored files are copied from has the same files bucket as this one')
	if (outcome.reason === 'files_keys_mismatch') {
		fail(409, 'the uploaded keys file of the stored files is not the one the import names: upload it again with the dump')
	}
	if (outcome.reason === 'files_keys_invalid') {
		fail(409, 'the uploaded keys file names a key that is no stored file or one the provider cannot name, or is not one ascending key per line')
	}
	if (outcome.reason === 'not_uploaded') fail(409, 'no manifest was uploaded for that dump: upload the data, then the manifest')
	if (outcome.reason === 'invalid_manifest') fail(409, 'the uploaded manifest does not parse as a dump manifest')
	if (outcome.reason === 'wrong_dump') fail(409, 'the uploaded manifest names another object or dump than Control assigned to the upload')
	if (outcome.reason === 'not_consistent') fail(409, 'the uploaded dump is not a consistent one')
	if (outcome.reason === 'digest_mismatch') fail(409, 'the uploaded manifest does not have the digest the import names')
	if (outcome.reason === 'ledger_mismatch') {
		fail(
			409,
			"the migrations of the dump or the backup are not the ones the environment's object applied: an import needs a database dumped at them, and a backup taken at other migrations is not restored",
		)
	}
	if (outcome.reason === 'backup_not_found') fail(404, 'that backup is not one of this environment')
	if (outcome.reason === 'backup_not_succeeded') fail(409, BACKUP_NOT_SUCCEEDED)
	if (outcome.reason === 'backup_expired') fail(409, 'that backup is past its 30-day retention: it is never restored')
	if (outcome.reason === 'backup_not_described') {
		fail(409, 'that backup is no longer in the files bucket as Control recorded it: its manifest is gone or does not describe it')
	}
	if (outcome.reason === 'backups_unreadable') fail(409, "this installation's provider cannot read a backup from the files bucket")
	failUnavailable(outcome.reason)
}

export function failUnavailable(reason: OpsUnavailable): never {
	if (reason === 'no_channel') fail(409, 'the environment has no ops channel: it needs a domain and a deploy at a release that serves one')
	if (reason === 'not_served') fail(409, "the environment's release does not serve this operation: deploy it at a release that does")
	fail(502, reason === 'channel_refused' ? "the environment's ops channel refused Control" : "the environment's object gave no usable answer")
}
