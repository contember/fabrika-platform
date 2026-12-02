// MCP authoring on Cloudflare (ADR-0049 rule 9): what an authoring target of this provider is offered.
//
// Kept clear of `oblaka-iac`: `control.ts`, the `./runner` entry, imports it.

import type { ProviderAuthoring } from '@fabrika/provider-contract'

/**
 * The capability flag `deploy_stage` waits for. A workspace commit is unreviewed and written by an agent, so it may
 * reach the runner only through the isolated build (ADR-0086): built in a step that holds no credential, and deployed
 * as the built bundle without running the checkout's code. That build is not yet verified on a live Cloudflare
 * installation; the verification sets this to `true`. Until then Control refuses `deploy_stage` on Cloudflare with
 * `CLOUDFLARE_STAGE_DEPLOY_REFUSAL`; every other authoring tool, `apply_changes` and `create_pull_request` among them, is
 * served.
 */
export const CLOUDFLARE_ISOLATED_BUILD: boolean = false

/** The repository files that configure a Cloudflare deploy beside `fabrika.config.ts`, protected at any depth (ADR-0049 rule 6). */
export const CLOUDFLARE_PROTECTED_FILES: readonly string[] = ['wrangler.json', 'wrangler.jsonc', 'wrangler.toml']

/** The tool error an agent reads from `deploy_stage` until `CLOUDFLARE_ISOLATED_BUILD` is set. */
export const CLOUDFLARE_STAGE_DEPLOY_REFUSAL = 'deploy_stage is not available on this Cloudflare installation yet: its deploy runner '
	+ 'is not yet cleared to deploy an unreviewed commit. Your commits are on the '
	+ 'workspace branch; open a pull request with create_pull_request, and a person reviews, merges and deploys it.'

/** The authoring declaration of the Cloudflare control provider, by whether `deploy_stage` is served. */
export const cloudflareAuthoring = (isolatedBuild: boolean = CLOUDFLARE_ISOLATED_BUILD): ProviderAuthoring => ({
	protectedFiles: CLOUDFLARE_PROTECTED_FILES,
	...(isolatedBuild ? {} : { stageDeployRefusal: CLOUDFLARE_STAGE_DEPLOY_REFUSAL }),
})
