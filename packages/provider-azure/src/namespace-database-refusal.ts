// Why a namespace has no database server its applications can use, as the target records it (`databaseRefusal`) and as an
// operator reads it on the namespace's page and in a refused deploy.

/** What Control itself refuses of a server; any other code is Azure's own. */
const REFUSALS = {
	ServerGone: 'is gone and its data with it: restore it under the same name. Control makes no empty one in its place',
	ServerNotMade: "was asked for and Azure shows none: the resource group's activity log says why, or it only takes longer",
	ServerInOtherLocation: "exists in another location than the installation's",
	ServerInOtherSubnet: "is not in the applications' database subnet",
	ServerOfOtherAdministrator: "has another administrator than fabrika's",
	ServerDown: 'is stopped, disabled or being removed: start it in Azure',
} as const

export type AzureDatabaseRefusal = keyof typeof REFUSALS

const isRefusal = (code: string): code is AzureDatabaseRefusal => Object.hasOwn(REFUSALS, code)

/** The refusal in words, without a full stop. */
export const azureDatabaseRefusalText = (server: string, code: string): string =>
	isRefusal(code)
		? `the database server ${server} ${REFUSALS[code]}`
		: `Azure refused the database server ${server} (${code}): the code says why, for example a spent quota or a size this location does not offer`
