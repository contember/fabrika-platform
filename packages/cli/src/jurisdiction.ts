// `fabrika platform jurisdiction`: where the installation's data lies (ADR-0113), as Control reads it from the provider.
// Unlike the other platform commands it loads no installation package: only Control knows every environment.

import type { DataJurisdictionResponse } from '@fabrika/control-contract'
import { z } from 'zod'
import { connectControl, type ControlClient } from './control.js'

export const JURISDICTION_USAGE = `fabrika platform jurisdiction — where the installation's data lies

Usage:
  fabrika platform jurisdiction [--url=<console origin>] [--json]

Prints the data jurisdiction the installation states in data-jurisdiction.json, each exception with its reason, author
and last day, and one row for every store under the installation's names:
<verdict> <resource> <jurisdiction> <app@env>.

The verdict is \`held\`, \`excepted\`, \`outside\` or \`unreadable\`; \`-\` while no jurisdiction is in force. \`unreadable\`
means Cloudflare did not answer, never that the store lies outside. Stores left behind by an environment that is no
longer registered are not listed. The command changes nothing. It reads every store
live through FABRIKA_CONTROL_KEY, which needs \`namespace.manage\` granted globally.
`

type Environment = Readonly<Record<string, string | undefined>>

/** One cell: a control character would break the row or drive the operator's terminal. */
const word = z.string().transform((text) => text.replace(/\p{Cc}+/gu, ' '))

/** The answer as printed: every text in it is a person's or the provider's. */
const responseSchema: z.ZodType<DataJurisdictionResponse, z.ZodTypeDef, unknown> = z.object({
	provider: word,
	readAt: word,
	report: z.object({
		jurisdiction: word.nullable(),
		exceptions: z.array(z.object({
			resource: word,
			reason: word,
			by: word,
			until: word,
			state: z.enum(['inForce', 'endsSoon', 'ended']),
			endOnlyWarns: z.boolean().optional(),
		})),
		resources: z.array(z.object({
			environment: z.object({ app: word, env: word }).nullable(),
			resource: word,
			place: z.discriminatedUnion('state', [
				z.object({ state: z.literal('read'), jurisdiction: word.nullable() }),
				z.object({ state: z.literal('unreadable'), reason: word }),
			]),
			judgement: z.enum(['held', 'excepted', 'refused']).nullable(),
		})),
	}).nullable(),
})

const STATES = { inForce: 'until', endsSoon: 'ends soon,', ended: 'ended' } as const

export const jurisdictionLines = ({ provider, report }: DataJurisdictionResponse): readonly string[] => {
	if (report === null) return [`the ${provider} provider cannot tell where the data lies`]
	return [
		report.jurisdiction === null ? 'this installation states no data jurisdiction' : `data jurisdiction: ${report.jurisdiction}`,
		...report.exceptions.map(({ resource, state, until, reason, by, endOnlyWarns }) =>
			`exception ${resource} ${STATES[state]} ${until}${state === 'ended' && endOnlyWarns === true ? ', deploys only warn' : ''}: ${reason} (${by})`
		),
		...report.resources.map(({ environment, resource, place, judgement }) => {
			const verdict = place.state === 'unreadable' ? 'unreadable' : judgement === 'refused' ? 'outside' : judgement ?? '-'
			const where = place.state === 'unreadable' ? place.reason : place.jurisdiction ?? 'none'
			return [verdict, resource, where, environment === null ? 'installation' : `${environment.app}@${environment.env}`].join('\t')
		}),
	]
}

export interface JurisdictionDependencies {
	readonly client?: Pick<ControlClient, 'dataJurisdiction'>
	readonly print?: (text: string) => void
}

export const runJurisdictionCli = async (
	argv: readonly string[],
	env: Environment = process.env,
	seams: JurisdictionDependencies = {},
): Promise<void> => {
	let url: string | undefined
	let json = false
	for (const arg of argv) {
		if (arg === '--json') json = true
		else if (arg.startsWith('--url=')) url = arg.slice('--url='.length)
		else throw new Error(`Unknown argument: ${arg}\n\n${JURISDICTION_USAGE}`)
	}
	const client = seams.client ?? connectControl(url, env)
	const parsed = responseSchema.safeParse(await client.dataJurisdiction.read())
	if (!parsed.success) throw new Error('Control answered an unexpected report')
	const print = seams.print ?? ((text: string) => console.info(text))
	print(json ? JSON.stringify(parsed.data, null, 2) : jurisdictionLines(parsed.data).join('\n'))
}
