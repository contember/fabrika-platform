// The generated isolation cases ask whether a handler and a table stay inside what a caller holds, however it holds it:
// each of their callers holds one action in one scope, and nothing else. An action held through a relation only (ADR-0103)
// has no such holder, so those cases boot the application as if every action were an ordinary one. `testKit` never does:
// there only a role with `via` and a row that names the caller give the action, as in production.

import type { AnyContract } from '../contract/define'
import { kitOriginOf, withKitOrigin } from '../contract/handled'
import { type ContractImplementation, contractImplementation } from '../implement/implement'

const copies = new WeakMap<object, AnyContract>()

/** `contract` without `relationActions`, one copy per contract; the contract itself when it declares none. */
export function directlyHeld(contract: AnyContract): AnyContract {
	const { relationActions, ...vocabulary } = contract.vocabulary
	if (relationActions === undefined) return contract
	const made = copies.get(contract)
	if (made !== undefined) return made
	const copy: AnyContract = Object.freeze({ ...contract, vocabulary: Object.freeze(vocabulary) })
	const origin = kitOriginOf(contract)
	if (origin !== undefined) withKitOrigin(copy, origin)
	copies.set(contract, copy)
	return copy
}

/** `app` serving `directlyHeld` of its contract; `app` itself when the contract declares no such action. */
export function servedDirectlyHeld(app: ContractImplementation<AnyContract>): ContractImplementation<AnyContract> {
	const contract = directlyHeld(app.contract)
	return contract === app.contract ? app : contractImplementation({ ...app, contract })
}
