// The actions of the schema IAM reads, as one list with their marks and as the lists the schema holds. A marked action
// stands in a list of its own, so an IAM that does not know the mark refuses the schema instead of dropping it.

import type { AppSchema } from './types'

/** An action a schema declares, with how a person holds it and whether an agent's grant must name it. */
export interface DeclaredAction {
	readonly action: string
	readonly description?: string
	readonly held?: 'relation'
	readonly consent?: 'explicit'
}

type ActionLists = Pick<AppSchema, 'actions' | 'relationActions' | 'consentActions'>

/** Every action `schema` declares, in the order of its lists. */
export function declaredActions({ actions, relationActions = [], consentActions = [] }: ActionLists): DeclaredAction[] {
	return [
		...actions,
		...relationActions.map((action): DeclaredAction => ({ ...action, held: 'relation' })),
		...consentActions.map((action): DeclaredAction => ({ ...action, consent: 'explicit' })),
	]
}

/** The names of the actions `schema` holds through a relation only, those an agent's grant must name among them. */
export function relationOnlyActions(schema: ActionLists): string[] {
	return declaredActions(schema).filter(({ held }) => held === 'relation').map(({ action }) => action)
}

/** The lists a schema holds `declared` in, each optional one absent when it would be empty. */
export function actionLists(declared: readonly DeclaredAction[]): ActionLists {
	const plain = ({ action, description }: DeclaredAction) => ({ action, ...(description === undefined ? {} : { description }) })
	const actions = declared.filter(({ held, consent }) => held === undefined && consent === undefined).map(plain)
	const relationActions = declared.filter(({ held, consent }) => held !== undefined && consent === undefined).map(plain)
	const consentActions = declared.filter(({ consent }) => consent !== undefined)
		.map((action) => ({ ...plain(action), ...(action.held === undefined ? {} : { held: action.held }) }))
	return {
		actions,
		...(relationActions.length === 0 ? {} : { relationActions }),
		...(consentActions.length === 0 ? {} : { consentActions }),
	}
}
