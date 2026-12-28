import cloudflarePackage from '../package.json' with { type: 'json' }

/** The release this code is of: Control's in Control, the runner's in its image. Every package of a release has one version. */
export const PLATFORM_RELEASE: string = cloudflarePackage.version
