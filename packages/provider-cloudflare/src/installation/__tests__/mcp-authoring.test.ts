import { describe, expect, test } from 'bun:test'
import { cloudflareMcpAuthoring } from '../mcp-authoring'

describe('the MCP authoring switch on Cloudflare', () => {
	test('on is on; unset, blank and off are off; anything else is refused as malformed', () => {
		expect(cloudflareMcpAuthoring({ FABRIKA_PLATFORM_MCP_AUTHORING: 'on' })).toBe(true)
		expect(cloudflareMcpAuthoring({})).toBe(false)
		expect(cloudflareMcpAuthoring({ FABRIKA_PLATFORM_MCP_AUTHORING: ' ' })).toBe(false)
		expect(cloudflareMcpAuthoring({ FABRIKA_PLATFORM_MCP_AUTHORING: 'off' })).toBe(false)
		expect(() => cloudflareMcpAuthoring({ FABRIKA_PLATFORM_MCP_AUTHORING: 'yes' })).toThrow('FABRIKA_PLATFORM_MCP_AUTHORING must be on or off')
	})
})
