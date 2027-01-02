/** IAM vocabulary shared by the Control runtime, its Access schema and the console. */

/** Durable IAM application id of the console — a deployed identity, not configuration branding (ADR-0024). */
export const CONTROL_APP_ID = 'vozka'

/**
 * The actions Control authorizes against. AWS-IAM-style dotted strings; IAM's `permits` matches
 * them (incl. `*` / `prefix.*` wildcards in granted roles).
 */
export const CONTROL_ACTIONS = Object.freeze({
	/** Trigger a deploy run (the manual "Deploy" button / triggerDeploy RPC). Scoped by app/environment. */
	DEPLOY_TRIGGER: 'deploy.trigger',
	/** Read deploy runs + their logs (run history API). Scoped by app/environment. */
	DEPLOY_READ: 'deploy.read',
	/** Manage the app registry (apps + app_envs CRUD, onboarding). Scoped by app (global to create). */
	APP_MANAGE: 'app.manage',
	/** Manage provider-owned deployment namespaces and their lifecycle. Global because namespaces may span apps. */
	NAMESPACE_MANAGE: 'namespace.manage',
	/**
	 * Manage SECRET VALUES + their references. Gates the app_secrets reference CRUD (scoped by app) AND
	 * writing/rotating/deleting the encrypted per-app/app-env VALUES in the vault. The value is
	 * write-only over the API; it is never returned. (Platform creds — the CF token, IAM
	 * provisioning creds — are fabrika's own Worker secrets, not managed through this action.)
	 */
	SECRET_MANAGE: 'secret.manage',
	/** Manage the platform GitHub source connection. Global because it changes control-wide credentials. */
	SOURCE_CONNECTION_MANAGE: 'source.connection.manage',
	/** Read the files of one's own Git workspaces on an authoring target (ADR-0049). Scoped by app/environment. */
	SOURCE_WORKSPACE_READ: 'source.workspace.read',
	/** Create Git workspaces and commit to them on an authoring target. Scoped by app/environment. */
	SOURCE_WORKSPACE_WRITE: 'source.workspace.write',
	/** Open a pull request from one's own workspace to the default branch. Scoped by app/environment. */
	SOURCE_PULL_REQUEST_CREATE: 'source.pull-request.create',
	/**
	 * Approve a widening of an environment's access and change its `protected` flag (ADR-0050). Outside `deploy.*`, so
	 * the operator role does not hold it; only a human user principal in the console may use it. Scoped by app/environment.
	 */
	ACCESS_APPROVE: 'access.approve',
	/**
	 * Ask a person to approve a change the caller cannot make itself, such as a grant or a key (ADR-0083 §8): only the
	 * right to create the request, checked on the requester's own token. Outside `deploy.*` and `access.approve`, so no
	 * role but `admin` holds it and no command-line preset carries it. Scoped by app/environment.
	 */
	ACCESS_REQUEST: 'access.request',
	/**
	 * List relayed mail and read its metadata. Scoped by app/environment for an application's messages; an installation
	 * sender's messages need a global grant.
	 */
	MAIL_READ: 'mail.read',
	/** Read a relayed message's recipient, subject and bodies. Global. */
	MAIL_CONTENT_READ: 'mail.content.read',
	/** Release or drop a held message, requeue a final one, and change the gate's rules. Global. */
	MAIL_MANAGE: 'mail.manage',
	/**
	 * Read an application environment's data as a metadata projection: sizes, counts, state and the backup list
	 * (ADR-0069 §2), and the keys of the files an erasure would delete for good without another copy (ADR-0113 §5). Scoped by app/environment.
	 */
	DATA_READ: 'data.read',
	/**
	 * Read row contents, exports, backup downloads and content fields of every tenant of an environment. Checked as a
	 * global grant only, so a grant scoped to an app never carries it: content is for the installation's operators.
	 */
	DATA_CONTENT_READ: 'data.content.read',
	/** Run maintenance transitions, backups and restores, and recover an interrupted operation. Scoped by app/environment. */
	DATA_MANAGE: 'data.manage',
	/**
	 * Replace an environment's rows with a dump made elsewhere (ADR-0099): who approves an import, or starts one from the
	 * console, holds it. Checked as a global grant only, and in no preset of the command-line client.
	 */
	DATA_CONTENT_WRITE: 'data.content.write',
	/**
	 * Fetch a one-time link to a database backup the provider stored, of the installation's own databases or of any
	 * application's, for a copy outside the installation's account. Checked as a global grant only: a backup holds every
	 * tenant, and a namespace's shared database every application of it. Nothing else reads with it.
	 */
	DATA_DUMP: 'data.dump',
})

/**
 * The actions Control checks only as a global grant, so a grant or a key scoped to an application never carries them.
 * Every other action is checked at an application scope, if not always.
 */
export const CONTROL_GLOBAL_ACTIONS: readonly string[] = Object.freeze([
	CONTROL_ACTIONS.NAMESPACE_MANAGE,
	CONTROL_ACTIONS.SOURCE_CONNECTION_MANAGE,
	CONTROL_ACTIONS.MAIL_CONTENT_READ,
	CONTROL_ACTIONS.MAIL_MANAGE,
	CONTROL_ACTIONS.DATA_CONTENT_READ,
	CONTROL_ACTIONS.DATA_CONTENT_WRITE,
	CONTROL_ACTIONS.DATA_DUMP,
])

/**
 * The scope dimensions Control authorizes within (flat + independent IAM semantics):
 *  - `app`         — scoped to one registered app (its `id`), across every environment.
 *  - `environment` — scoped to one environment name (e.g. only `stage`), across apps.
 * A grant with neither scope is global.
 */
export const CONTROL_SCOPES = Object.freeze({
	APP: 'app',
	ENVIRONMENT: 'environment',
})
