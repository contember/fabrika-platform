import { Link } from '@buzola/router'
import { SURFACE_REACHES, type SurfaceNoteTopic, type SurfaceReach } from '@fabrika/control-contract'
import { type ShownNote, surfaceNotes } from '../../lib/access-changes'
import type { AppEnvDto, RunDto, SurfaceEndpointDto } from '../../lib/api'
import { fmtAgo, fmtStamp, shortSha } from '../../lib/format'
import { Chip } from '../Status'
import { Table } from '../Table'
import { Words } from '../Words'

const REACH_LABELS: Record<SurfaceReach, string> = {
	anyone: 'anyone',
	link: 'share links',
	app: 'other apps',
	machine: 'machines',
	human: 'signed-in people',
}

/** Notes that open an endpoint wider than its caller and requirement say; the rest stand in front of it. */
const WIDENING_TOPICS: readonly SurfaceNoteTopic[] = ['opaque-root', 'cross-origin', 'answers-file', 'takes-files', 'tool']

/** One endpoint's notes, split: what widens its exposure, and what stands in front of it without the framework's default limits. */
export function endpointFacts(endpoint: SurfaceEndpointDto): { widens: ShownNote[]; inFront: ShownNote[]; defaultLimits: ShownNote | null } {
	const notes = surfaceNotes(endpoint)
	// A Control that sent text alone gives no topic: such a note stays in view, where it was.
	const widens = notes.filter((note) => note.topic === undefined || WIDENING_TOPICS.includes(note.topic))
	const inFront = notes.filter((note) => note.topic !== undefined && !WIDENING_TOPICS.includes(note.topic) && note.default !== true)
	return { widens, inFront, defaultLimits: notes.find((note) => note.default === true) ?? null }
}

/** What one environment's published access serves to the outside, most exposed first. `published` names its deploy. */
export function SurfaceSection({ env, published = null }: { env: AppEnvDto; published?: RunDto | null }) {
	const defaults = env.surface.map((endpoint) => endpointFacts(endpoint).defaultLimits).find((note) => note !== null)
	return (
		<section>
			<div className="section-head">
				<h2>Endpoints</h2>
			</div>
			<p className="section-note">
				What {env.env} serves, by the most exposed caller that reaches each endpoint. The proxy refuses every other path.
				{defaults !== undefined && (
					<>
						{' '}Unless its row says otherwise, a procedure <Words text={defaults.text} />.
					</>
				)}
			</p>
			{env.surface.length > 0
				? <EnvironmentSurface env={env} published={published} />
				: env.publishedRunId === null
				? <p className="muted">Nothing is published on {env.env} yet.</p>
				: <p className="muted">The release published on {env.env} declares no endpoints the console can list.</p>}
		</section>
	)
}

/** A machine endpoint that also admits a signed-in person: its group says both, as its Requires column does. */
function withPeople(endpoint: SurfaceEndpointDto): boolean {
	return endpoint.reach === 'machine' && endpoint.callers.includes('human')
}

function reachLabel(endpoint: SurfaceEndpointDto): string {
	return withPeople(endpoint) ? 'machines and signed-in people' : REACH_LABELS[endpoint.reach]
}

/** `3 for anyone · 12 for signed-in people`, most exposed first, naming only the groups the surface has. */
export function surfaceSummary(surface: readonly SurfaceEndpointDto[]): string {
	const rank = (endpoint: SurfaceEndpointDto) => SURFACE_REACHES.indexOf(endpoint.reach) * 2 + (withPeople(endpoint) ? 0 : 1)
	const counts = new Map<string, number>()
	for (const endpoint of [...surface].sort((a, b) => rank(a) - rank(b))) {
		counts.set(reachLabel(endpoint), (counts.get(reachLabel(endpoint)) ?? 0) + 1)
	}
	return [...counts].map(([label, count]) => `${count} for ${label}`).join(' · ')
}

/** The caller groups that reach any of the endpoints, each named once: `other apps, machines and signed-in people`. */
function reachersInWords(endpoints: readonly SurfaceEndpointDto[]): string {
	const reaches = new Set<SurfaceReach>(endpoints.map((endpoint) => endpoint.reach))
	if (endpoints.some(withPeople)) reaches.add('human')
	return inWords(SURFACE_REACHES.filter((reach) => reaches.has(reach)).map((reach) => REACH_LABELS[reach]))
}

/** The reaches open to the public; their endpoints stay in view, the rest fold under a count. */
const PUBLIC_REACHES: readonly SurfaceReach[] = ['anyone', 'link']

function EnvironmentSurface({ env, published }: { env: AppEnvDto; published: RunDto | null }) {
	const open = env.surface.filter((endpoint) => PUBLIC_REACHES.includes(endpoint.reach))
	const rest = env.surface.filter((endpoint) => !PUBLIC_REACHES.includes(endpoint.reach))
	return (
		<>
			<p className="surface-summary">
				{env.domain !== null && <code>{env.domain}</code>}
				<span>
					{surfaceSummary(env.surface)}
					{env.publishedRunId !== null && (
						<>
							{', published by '}
							<Link to="runs/detail" params={{ id: env.publishedRunId }}>
								{published === null ? 'its deploy' : (
									<>
										the deploy of <code>{shortSha(published.commitSha)}</code>
									</>
								)}
							</Link>
							{published?.finishedAt != null && <span title={fmtStamp(published.finishedAt)}>{`, ${fmtAgo(published.finishedAt)}`}</span>}
						</>
					)}
				</span>
			</p>
			{open.length > 0 && <SurfaceTable endpoints={open} />}
			{rest.length > 0 && (
				<details className="surface">
					<summary>
						{open.length === 0 ? 'Show' : 'Show the other'} {rest.length === 1 ? '1 endpoint' : `${rest.length} endpoints`}, for {reachersInWords(rest)}
					</summary>
					<SurfaceTable endpoints={rest} />
				</details>
			)}
		</>
	)
}

/** `a`, `a and b`, `a, b and c`. */
function inWords(items: readonly string[]): string {
	return items.length <= 1 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`
}

function SurfaceTable({ endpoints }: { endpoints: readonly SurfaceEndpointDto[] }) {
	return (
		<Table
			colSpan={4}
			head={
				<tr>
					<th>Reached by</th>
					<th>Endpoint</th>
					<th>Requires</th>
					<th className="grow">Also allows</th>
				</tr>
			}
		>
			{endpoints.map((endpoint) => <SurfaceRow key={endpoint.id} endpoint={endpoint} />)}
		</Table>
	)
}

/** Notes in a row, one after another. */
function NoteList({ notes }: { notes: readonly ShownNote[] }) {
	return notes.map((note, index) => (
		<span key={`${index}:${note.text}`} className={note.topic === 'opaque-root' ? 'warn-text' : undefined}>
			{index > 0 && ' · '}
			<Words text={note.text} />
		</span>
	))
}

function SurfaceRow({ endpoint }: { endpoint: SurfaceEndpointDto }) {
	const { widens, inFront } = endpointFacts(endpoint)
	return (
		<tr>
			<td>
				<Chip accent={endpoint.reach === 'anyone'}>{reachLabel(endpoint)}</Chip>
			</td>
			<td>
				<code>
					{endpoint.method} {endpoint.path}
				</code>{' '}
				<span className="muted small">{endpoint.kind}</span>
			</td>
			<td className="wrap">
				{endpoint.requirement === null ? <span className="muted">nothing</span> : (
					<>
						<span className="muted small">{endpoint.callers.join(', ')}</span> <Words text={endpoint.requirement} />
					</>
				)}
				{inFront.length > 0 && (
					<div className="muted small">
						<NoteList notes={inFront} />
					</div>
				)}
			</td>
			<td>
				{widens.length === 0 ? <span className="muted">—</span> : <NoteList notes={widens} />}
			</td>
		</tr>
	)
}
