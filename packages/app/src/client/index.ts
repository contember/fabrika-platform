// @fabrika/app/client — the typed client of a contract application, for its SPA and for scripts. Browser-safe.
// The language a page may leave for its proxy's next sign-in bounce (ADR-0077).
export { isLocale, type Locale, LOCALE_COOKIE, LOCALES } from '@fabrika/auth-core'
export { type PageCaller, parsePageCaller } from './caller'
export { connectLive, type ConnectLiveOptions, type PageConnection } from './connect-live'
export {
	type AttachmentProcedure,
	type CallOptions,
	challengeUrl,
	type ClientMount,
	type ClientOptions,
	type ClientTree,
	type ContractClient,
	createClient,
	createGroupClient,
	download,
	DownloadedFile,
	type DownloadInput,
	fetchFile,
	type FileProcedure,
	type GroupClient,
	type GroupMount,
	groupMount,
	type GroupsOf,
	type InputOf,
	type LinkClientOptions,
	type ProcedureCall,
	type ResultOf,
	type RpcMountName,
} from './contract'
export type { LiveState, LiveStatus } from './live'
export { rememberSignInLocale } from './locale'
export {
	joinRoom,
	type Online,
	type OnlineView,
	type PresenceOptions,
	type Present,
	type Room,
	type RoomName,
	roomOf,
	type RoomView,
	watchOnline,
} from './presence'
export { shareKey } from './share'
export { type BounceOption, RpcError, type RpcFetch } from './transport'
