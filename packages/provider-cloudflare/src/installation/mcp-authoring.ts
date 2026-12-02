import { MCP_AUTHORING_VARIABLE, parseMcpAuthoring, readEnv } from '@fabrika/installation-init'

/**
 * The MCP authoring switch (ADR-0089 §4) of a Cloudflare installation, read where it enters a stage: IAM's, which
 * registers the console's `/mcp` as an OAuth resource, and the control plane's, whose proxy publishes the `/mcp` row and
 * whose Worker serves it. Both read the same variable, so the two stages agree. Unset is off; anything but `on` or `off`
 * is refused.
 */
export const cloudflareMcpAuthoring = (env: Readonly<Record<string, string | undefined>>): boolean =>
	parseMcpAuthoring(readEnv(env, MCP_AUTHORING_VARIABLE), MCP_AUTHORING_VARIABLE) === true
