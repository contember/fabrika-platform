// The platform proxy's manifest on AWS (the AWS idea's checklist, step 11, the commands' step): the platform's three apps
// (`generated/platform-proxy-manifest.ts`, rendered by `@fabrika/platform-artifacts` from the services' own contracts)
// on the installation's three hosts, as `installation-init`'s `httpsPlatformManifest` resolves them.
//
// - **Every host on one listener.** The platform balancer sends all three hosts to the proxy's one target group on
//   :8080, and the proxy routes by host (`packages/proxy/Dockerfile`). The template's per-app ports are Zerops'
//   subdomain listeners and play no part here.
// - **Upstreams by Service Connect name**: `iam:3000`, `control:3000` and `operations:3000`, the template's own, which
//   the services publish in the platform's namespace (`services.ts`).
// - **OAuth on, as https.** IAM's public origin is the authorization server; MCP authoring is the operator's choice.
//
// The manifest is baked into the proxy's image (`images.ts`): its bytes are what the image build fetches and checks by
// their SHA-256, and the digest is part of the image's tag, so new hosts build a new image. What the services derive
// from it (the console's table digest, IAM's OAuth configuration, Operations' resource) goes to their parameters
// (`parameters.ts`) in the same run.

import { type HttpsPlatformManifest, httpsPlatformManifest } from '@fabrika/installation-init'
import type { AwsPlatformPlan } from './apply'
import { PLATFORM_PROXY_MANIFEST_TEMPLATE } from './generated/platform-proxy-manifest'

/** The manifest an installation's proxy image is built with, and what the services derive from it. */
export type AwsPlatformManifest = HttpsPlatformManifest

/** The platform proxy's manifest on the installation's hosts, `mcp` saying whether MCP authoring is on. */
export function awsPlatformManifest(plan: Pick<AwsPlatformPlan, 'hosts'>, options: { readonly mcp: boolean }): AwsPlatformManifest {
	return httpsPlatformManifest(PLATFORM_PROXY_MANIFEST_TEMPLATE, plan.hosts, options)
}
