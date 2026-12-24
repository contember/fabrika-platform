import type { AuthContext } from '@fabrika/auth'
import { CONTROL_ACTIONS, type FleetDto, type FleetEnvironmentDto, type FleetRunDto, type FleetSandboxesDto } from '@fabrika/control-contract'
import type { ControlProvider } from '@fabrika/provider-contract'
import { frameworkStanding, PLATFORM_WINDOW, windowFloor } from '../approval/readers'
import type { ControlRepositories, FleetEnvironmentRow, FleetSandboxesRow, FleetWorkspacesRow } from '../db'

export interface FleetUseCaseContext {
	readonly repositories: Pick<ControlRepositories, 'fleet'>
	readonly provider: Pick<ControlProvider, 'id' | 'dataOperations' | 'databaseExports'>
	readonly auth: Pick<AuthContext, 'can'>
}

/**
 * Every environment of the installation in one answer. The caller holds each action it needs globally, so no row is
 * filtered; one without a global `data.read` is answered no `backup`.
 */
export async function listFleetUseCase(c: FleetUseCaseContext): Promise<FleetDto> {
	const { fleet } = c.repositories
	const [environments, sandboxes, workspaces, orphanedSandboxHosts] = await Promise.all([
		fleet.listEnvironments(),
		fleet.countSandboxes(),
		fleet.countWorkspaces(),
		fleet.listOrphanedSandboxHosts(),
	])
	const sandboxesOf = byCoordinates(sandboxes)
	const workspacesOf = byCoordinates(workspaces)
	const readsData = c.auth.can(CONTROL_ACTIONS.DATA_READ)
	return {
		platform: { release: PLATFORM_WINDOW.platform, floor: windowFloor() },
		items: environments.map((row) => ({
			...toFleetEnvironmentDto(row, sandboxesOf(row), workspacesOf(row)),
			...(readsData ? { backup: toFleetBackupDto(c.provider, row) } : {}),
		})),
		orphanedSandboxHosts,
	}
}

/** An environment on Postgres through Hyperdrive (`published_storage`); any other value is the provider's default. */
const POSTGRES_STORAGE: Pick<FleetEnvironmentDto, 'storage'> = { storage: 'postgres' }

interface Coordinates {
	readonly app_id: string
	readonly env: string
}

function byCoordinates<T extends Coordinates>(rows: readonly T[]): (at: Coordinates) => T | undefined {
	const key = (at: Coordinates) => `${at.app_id}:${at.env}`
	const map = new Map(rows.map((row) => [key(row), row]))
	return (at) => map.get(key(at))
}

function toFleetEnvironmentDto(
	row: FleetEnvironmentRow,
	sandboxes: FleetSandboxesRow | undefined,
	workspaces: FleetWorkspacesRow | undefined,
): FleetEnvironmentDto {
	return {
		appId: row.app_id,
		env: row.env,
		kind: row.kind,
		domain: row.domain,
		publicOrigin: row.public_origin,
		protected: row.protected === 1,
		authoring: row.authoring === 1,
		ownerId: row.owner_id,
		namespaceId: row.namespace_id,
		createdAt: row.created_at,
		...(row.suspended_at === null ? {} : { suspendedAt: row.suspended_at }),
		...(row.published_storage === 'postgres' ? POSTGRES_STORAGE : {}),
		published: toFleetRunDto(row.published_id, row.published_commit_sha, row.published_actor, row.published_finished_at),
		lastRelease: toFleetRunDto(row.released_id, row.released_commit_sha, row.released_actor, row.released_finished_at),
		framework: row.published_framework === null
			? null
			: { release: row.published_framework, standing: frameworkStanding(row.published_framework) },
		sandboxes: row.kind === 'dev' ? toFleetSandboxesDto(sandboxes) : null,
		workspaces: { open: workspaces?.open ?? 0, oldestCreatedAt: workspaces?.oldest_created_at ?? null },
	}
}

/** `daily` is the schedule's `due` (`backups.ts`) without what the published contract decides, whose snapshot this list does not read. */
function toFleetBackupDto(provider: FleetUseCaseContext['provider'], row: FleetEnvironmentRow): FleetEnvironmentDto['backup'] {
	// On Postgres through Hyperdrive the cluster is its operator's, who backs it up; Control takes none (`storage` says so).
	if (provider.dataOperations === undefined || row.provider !== provider.id || row.published_storage === 'postgres') return null
	return {
		lastSucceededAt: row.backup_finished_at,
		daily: provider.databaseExports !== undefined && row.backup_daily !== 0 && row.domain !== null && row.domain !== '' && row.published_id !== null,
	}
}

function toFleetRunDto(runId: string | null, commitSha: string | null, actor: string | null, finishedAt: number | null): FleetRunDto | null {
	return runId === null ? null : { runId, commitSha, actor, finishedAt }
}

function toFleetSandboxesDto(row: FleetSandboxesRow | undefined): FleetSandboxesDto {
	return {
		creating: row?.creating ?? 0,
		ready: row?.ready ?? 0,
		removing: row?.removing ?? 0,
		parked: row?.parked ?? 0,
		oldestActivityAt: row?.oldest_activity_at ?? null,
	}
}
