// The form of a Resource Manager template deployed into one resource group: what each group's renderer answers
// (`template.ts` for the applications' group, `platform-template.ts` for the platform's) and the foundation nests.

export type Json = string | number | boolean | null | readonly Json[] | { readonly [key: string]: Json }

export type TemplateResource = { readonly [key: string]: Json }
export type TemplateOutputs = { readonly [name: string]: { readonly type: string; readonly value: Json } }

/** A template's parameters. A `securestring`'s value stays out of the deployment's history. */
export type TemplateParameters = {
	readonly [name: string]: { readonly type: 'string' | 'securestring'; readonly minLength?: number; readonly maxLength?: number }
}

// Type aliases, not interfaces, so a group's template is itself a `Json` value its deployment carries.
/** A template deployed into one resource group: each group's nested template. */
export type AzureGroupTemplate = {
	readonly $schema: string
	readonly contentVersion: string
	readonly parameters: TemplateParameters
	readonly resources: readonly TemplateResource[]
	readonly outputs: TemplateOutputs
}

export const GROUP_SCHEMA = 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#'
