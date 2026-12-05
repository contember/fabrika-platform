// The installation's two balancers: the applications' (a fixed default answer, the listener namespaces' rules go on)
// and the platform's (a rule per platform host to the platform proxy), both appending X-Forwarded-For, reaching only the
// tasks' subnets, in the balancers' own subnets; their outputs read back, and the variables Control takes.

import { describe, expect, test } from 'bun:test'
import { checkInstallationBalancer } from '../../namespace'
import {
	AWS_BALANCERS_STACK,
	AWS_TLS_POLICY,
	awsBalancersEnvironment,
	type AwsBalancersInput,
	awsBalancersOutputs,
	awsBalancersStack,
	awsPlatformHostsTarget,
	checkAwsBalancersInput,
} from '../balancers'
import { AWS_DEFAULT_PLATFORM_VPC_CIDR, type AwsNetworkLayout, awsNetworkLayout, awsNetworkOutputs } from '../network'

const certificate = (n: number) => `arn:aws:acm:eu-central-1:123456789012:certificate/00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const LISTENER = 'arn:aws:elasticloadbalancing:eu-central-1:123456789012:listener/app/fabrika-apps/0123456789abcdef/fedcba9876543210'
const TARGET_GROUP = 'arn:aws:elasticloadbalancing:eu-central-1:123456789012:targetgroup/fabri-Platf-1A2B3C4D/0123456789abcdef'
const layout = awsNetworkLayout()
const platformLayout = awsNetworkLayout(AWS_DEFAULT_PLATFORM_VPC_CIDR)
const APPS_BALANCER_SUBNETS = ['subnet-0123456789abcdef2', 'subnet-0123456789abcdef3']
const PLATFORM_BALANCER_SUBNETS = ['subnet-0123456789abcdef6', 'subnet-0123456789abcdef7']
const input: AwsBalancersInput = {
	apps: awsNetworkOutputs({
		VpcId: 'vpc-0123456789abcdef0',
		VpcCidr: '10.80.0.0/16',
		TaskSubnetIds: 'subnet-0123456789abcdef0,subnet-0123456789abcdef1',
		TaskSubnetCidrs: '10.80.0.0/20,10.80.16.0/20',
		BalancerSubnetIds: APPS_BALANCER_SUBNETS.join(','),
		BalancerSubnetCidrs: '10.80.240.0/24,10.80.241.0/24',
		PublicRouteTableId: 'rtb-0123456789abcdef0',
	}),
	platform: awsNetworkOutputs({
		VpcId: 'vpc-0123456789abcdef9',
		VpcCidr: '10.81.0.0/16',
		TaskSubnetIds: 'subnet-0123456789abcdef4,subnet-0123456789abcdef5',
		TaskSubnetCidrs: '10.81.0.0/20,10.81.16.0/20',
		BalancerSubnetIds: PLATFORM_BALANCER_SUBNETS.join(','),
		BalancerSubnetCidrs: '10.81.240.0/24,10.81.241.0/24',
		PublicRouteTableId: 'rtb-0123456789abcdef9',
	}),
	hosts: { iam: 'iam.example.com', control: 'control.example.com', operations: 'operations.example.com' },
	certificates: { iam: certificate(1), control: certificate(2), operations: certificate(3) },
	appsDefault: { host: 'apps.example.com', certificate: certificate(4) },
	platformBalancer: 'own',
}
const RULE = (n: number) =>
	`arn:aws:elasticloadbalancing:eu-central-1:123456789012:listener-rule/app/fabrika-apps/0123456789abcdef/fedcba9876543210/00000000000000${n}0`
const SHARED_GROUP = 'arn:aws:elasticloadbalancing:eu-central-1:123456789012:targetgroup/fabri-Share-1A2B3C4D/0123456789abcdef'
const OUTPUTS = {
	AppsBalancerGroupId: 'sg-0123456789abcdef1',
	AppsHttpsListenerArn: LISTENER,
	AppsBalancerDnsName: 'fabrika-apps-1234567890.eu-central-1.elb.amazonaws.com',
	PlatformBalancerGroupId: 'sg-0123456789abcdef2',
	PlatformProxyTargetGroupArn: TARGET_GROUP,
	PlatformBalancerDnsName: 'fabrika-platform-1234567890.eu-central-1.elb.amazonaws.com',
}

describe("the installation's balancers", () => {
	const template = JSON.parse(JSON.stringify(awsBalancersStack(input).template))
	const resources = template.Resources

	test("both are internet-facing in the balancers' own subnets, append X-Forwarded-For and drop invalid header fields", () => {
		expect(awsBalancersStack(input).stackName).toBe(AWS_BALANCERS_STACK)
		for (const [prefix, subnets] of [['Apps', APPS_BALANCER_SUBNETS], ['Platform', PLATFORM_BALANCER_SUBNETS]] satisfies [string, string[]][]) {
			expect(resources[`${prefix}Balancer`].Properties).toMatchObject({
				Type: 'application',
				Scheme: 'internet-facing',
				Subnets: subnets,
				SecurityGroups: [{ Ref: `${prefix}BalancerGroup` }],
				LoadBalancerAttributes: [
					{ Key: 'routing.http.xff_header_processing.mode', Value: 'append' },
					{ Key: 'routing.http.drop_invalid_header_fields.enabled', Value: 'true' },
				],
			})
		}
	})

	test("their groups admit the internet on 80 and 443, and reach only the tasks' subnets on the proxies' ports", () => {
		for (
			const [prefix, side, vpc] of [['Apps', layout, 'vpc-0123456789abcdef0'], ['Platform', platformLayout, 'vpc-0123456789abcdef9']] satisfies [
				string,
				AwsNetworkLayout,
				string,
			][]
		) {
			const group = resources[`${prefix}BalancerGroup`].Properties
			expect(group.VpcId).toBe(vpc)
			expect(group.SecurityGroupIngress.map((rule: { FromPort: number; CidrIp: string }) => [rule.FromPort, rule.CidrIp])).toEqual([
				[80, '0.0.0.0/0'],
				[443, '0.0.0.0/0'],
			])
			// One rule per port, never a range that would open whatever lies between them; each into its own side's tasks.
			expect(group.SecurityGroupEgress).toEqual(side.taskSubnetCidrs.flatMap((cidr) => [
				{ IpProtocol: 'tcp', FromPort: 8080, ToPort: 8080, CidrIp: cidr, Description: 'the proxies' },
				{ IpProtocol: 'tcp', FromPort: 8081, ToPort: 8081, CidrIp: cidr, Description: 'the proxies health checks' },
			]))
		}
	})

	test('the HTTPS listeners take the post-quantum policy, which offers hybrid ML-KEM key exchange on TLS 1.3', () => {
		expect(AWS_TLS_POLICY).toBe('ELBSecurityPolicy-TLS13-1-2-Res-PQ-2025-09')
	})

	test('every listener answers a host nothing names with a fixed 404, never a forward; HTTP redirects to HTTPS', () => {
		for (const [prefix, defaultCertificate] of [['Apps', certificate(4)], ['Platform', certificate(1)]]) {
			expect(resources[`${prefix}HttpsListener`].Properties).toMatchObject({
				Port: 443,
				Protocol: 'HTTPS',
				SslPolicy: AWS_TLS_POLICY,
				Certificates: [{ CertificateArn: defaultCertificate }],
				DefaultActions: [{ Type: 'fixed-response', FixedResponseConfig: { StatusCode: '404' } }],
			})
			expect(resources[`${prefix}HttpListener`].Properties.DefaultActions).toEqual([
				{ Type: 'redirect', RedirectConfig: { Protocol: 'HTTPS', Port: '443', StatusCode: 'HTTP_301' } },
			])
		}
		// Nothing on the applications' listener but its default: the namespaces' stacks add their own rules.
		const appsRules = Object.values(resources).filter((resource) => JSON.stringify(resource).includes('"Ref":"AppsHttpsListener"'))
		expect(appsRules).toEqual([])
	})

	test("the platform's listener forwards each platform host alone to the platform proxy, with its certificate on first", () => {
		expect(resources.PlatformIamRule).toEqual({
			Type: 'AWS::ElasticLoadBalancingV2::ListenerRule',
			Properties: {
				ListenerArn: { Ref: 'PlatformHttpsListener' },
				Priority: 1,
				Conditions: [{ Field: 'host-header', HostHeaderConfig: { Values: ['iam.example.com'] } }],
				Actions: [{ Type: 'forward', TargetGroupArn: { Ref: 'PlatformProxyTargetGroup' } }],
			},
		})
		expect(resources.PlatformOperationsRule.DependsOn).toEqual(['PlatformOperationsCertificate'])
		expect(resources.PlatformOperationsRule.Properties.Priority).toBe(3)
		expect(resources.PlatformControlCertificate.Properties).toEqual({
			ListenerArn: { Ref: 'PlatformHttpsListener' },
			Certificates: [{ CertificateArn: certificate(2) }],
		})
		expect(resources.PlatformIamCertificate).toBeUndefined()
		// In the platform's VPC: no task of the applications' network, which Control places, is an address of it.
		expect(resources.PlatformProxyTargetGroup.Properties).toMatchObject({
			TargetType: 'ip',
			Port: 8080,
			VpcId: 'vpc-0123456789abcdef9',
			HealthCheckPort: '8081',
			HealthCheckPath: '/healthz',
		})
	})

	test("the two networks must be apart: the platform's balancer never shares the applications' VPC range", () => {
		expect(() => checkAwsBalancersInput({ ...input, platform: input.apps })).toThrow('overlap')
	})

	test('hosts or certificates of another form, or one twice, are refused', () => {
		expect(() => checkAwsBalancersInput({ ...input, hosts: { ...input.hosts, control: 'Control.example.com' } })).toThrow('hosts')
		expect(() => checkAwsBalancersInput({ ...input, hosts: { ...input.hosts, control: 'iam.example.com' } })).toThrow('hosts')
		expect(() => checkAwsBalancersInput({ ...input, certificates: { ...input.certificates, control: certificate(1) } })).toThrow('certificates')
		expect(() => checkAwsBalancersInput({ ...input, certificates: { ...input.certificates, control: 'arn:aws:s3:::bucket' } })).toThrow('certificates')
	})

	test("the applications' listener never takes a platform host's certificate, nor a default for a platform host", () => {
		// A balancer serves its default to every client whose SNI matches no other: a platform host's there would let the
		// applications' balancer complete TLS for that host.
		const appsCertificates = JSON.stringify(resources.AppsHttpsListener.Properties.Certificates)
		for (const platformCertificate of Object.values(input.certificates)) expect(appsCertificates).not.toContain(platformCertificate)
		for (const certificate of Object.values(input.certificates)) {
			expect(() => checkAwsBalancersInput({ ...input, appsDefault: { ...input.appsDefault, certificate } })).toThrow("applications' default")
		}
		expect(() => checkAwsBalancersInput({ ...input, appsDefault: { ...input.appsDefault, host: 'iam.example.com' } })).toThrow("applications' default")
		expect(() => checkAwsBalancersInput({ ...input, appsDefault: { ...input.appsDefault, host: 'Apps.example.com' } })).toThrow("applications' default")
	})

	test("the outputs are read back, and Control's variables pass its own check of the applications' balancer", () => {
		const outputs = awsBalancersOutputs(OUTPUTS)
		expect(outputs.appsListenerArn).toBe(LISTENER)
		expect(() => awsBalancersOutputs({ ...OUTPUTS, AppsHttpsListenerArn: TARGET_GROUP })).toThrow('AppsHttpsListenerArn')
		expect(() => awsBalancersOutputs({ ...OUTPUTS, PlatformBalancerDnsName: 'example.com' })).toThrow('PlatformBalancerDnsName')
		const environment = awsBalancersEnvironment(outputs, input)
		expect(environment).toEqual({
			FABRIKA_AWS_BALANCER_SECURITY_GROUP: 'sg-0123456789abcdef1',
			FABRIKA_AWS_BALANCER_LISTENER: LISTENER,
			// The applications' default certificate's host too: no namespace takes it.
			FABRIKA_AWS_INSTALLATION_HOSTS: 'iam.example.com,control.example.com,operations.example.com,apps.example.com',
		})
		expect(
			checkInstallationBalancer({
				securityGroupId: outputs.appsBalancerGroupId,
				vpcCidr: layout.vpcCidr,
				listenerArn: outputs.appsListenerArn,
				installationHosts: (environment['FABRIKA_AWS_INSTALLATION_HOSTS'] ?? '').split(','),
				balancerSubnetCidrs: layout.balancerSubnetCidrs,
			}).listenerArn,
		).toBe(LISTENER)
	})
})

describe('one balancer for the platform and the applications (ADR-0095)', () => {
	const of = (platformBalancer: AwsBalancersInput['platformBalancer']) =>
		JSON.parse(JSON.stringify(awsBalancersStack({ ...input, platformBalancer }).template))
	const shared = of('shared')
	const resources = shared.Resources

	test('shared: no platform balancer, group or target group of its own', () => {
		for (const logical of ['PlatformBalancer', 'PlatformBalancerGroup', 'PlatformHttpsListener', 'PlatformProxyTargetGroup', 'PlatformIamRule']) {
			expect(resources[logical]).toBeUndefined()
		}
		expect(Object.keys(shared.Outputs).sort()).toEqual(
			['AppsBalancerDnsName', 'AppsBalancerGroupId', 'AppsHttpsListenerArn', 'SharedProxyTargetGroupArn', 'SharedRuleArns'],
		)
	})

	test("the platform's rules take priorities 1 to 3 on the applications' listener, each its host alone, its certificate on first", () => {
		const services = ['Iam', 'Control', 'Operations']
		const hosts = ['iam.example.com', 'control.example.com', 'operations.example.com']
		services.forEach((service, index) => {
			expect(resources[`Shared${service}Rule`]).toEqual({
				Type: 'AWS::ElasticLoadBalancingV2::ListenerRule',
				DependsOn: [`Shared${service}Certificate`],
				Properties: {
					ListenerArn: { Ref: 'AppsHttpsListener' },
					Priority: index + 1,
					Conditions: [{ Field: 'host-header', HostHeaderConfig: { Values: [hosts[index]] } }],
					Actions: [{ Type: 'forward', TargetGroupArn: { Ref: 'SharedProxyTargetGroup' } }],
				},
			})
			expect(resources[`Shared${service}Certificate`].Properties).toEqual({
				ListenerArn: { Ref: 'AppsHttpsListener' },
				Certificates: [{ CertificateArn: certificate(index + 1) }],
			})
		})
		// The listener's default stays the applications' own: no platform host's certificate is its fallback.
		expect(resources.AppsHttpsListener.Properties.Certificates).toEqual([{ CertificateArn: certificate(4) }])
	})

	test("the platform proxy's target group is in the applications' VPC, with a short health check", () => {
		expect(resources.SharedProxyTargetGroup.Properties).toMatchObject({
			TargetType: 'ip',
			Port: 8080,
			VpcId: 'vpc-0123456789abcdef0',
			HealthCheckPort: '8081',
			HealthCheckIntervalSeconds: 5,
			HealthyThresholdCount: 2,
		})
	})

	test("a peering routes the applications' VPC to the platform's tasks, and the platform's back to the balancers' subnets alone", () => {
		expect(resources.Peering.Properties).toMatchObject({ VpcId: 'vpc-0123456789abcdef0', PeerVpcId: 'vpc-0123456789abcdef9' })
		const all: Record<string, { Type: string; Properties: unknown }> = resources
		const routes = Object.entries(all).filter(([, resource]) => resource.Type === 'AWS::EC2::Route')
		expect(routes.map(([logical, resource]) => [logical, resource.Properties]))
			.toEqual([
				['AppsPeeringRoute0', {
					RouteTableId: 'rtb-0123456789abcdef0',
					DestinationCidrBlock: '10.81.0.0/20',
					VpcPeeringConnectionId: { Ref: 'Peering' },
				}],
				['AppsPeeringRoute1', {
					RouteTableId: 'rtb-0123456789abcdef0',
					DestinationCidrBlock: '10.81.16.0/20',
					VpcPeeringConnectionId: { Ref: 'Peering' },
				}],
				['PlatformPeeringRoute0', {
					RouteTableId: 'rtb-0123456789abcdef9',
					DestinationCidrBlock: '10.80.240.0/24',
					VpcPeeringConnectionId: { Ref: 'Peering' },
				}],
				['PlatformPeeringRoute1', {
					RouteTableId: 'rtb-0123456789abcdef9',
					DestinationCidrBlock: '10.80.241.0/24',
					VpcPeeringConnectionId: { Ref: 'Peering' },
				}],
			])
		// The shared balancer's group reaches the platform's tasks too, on the proxy's two ports.
		const reached = resources.AppsBalancerGroup.Properties.SecurityGroupEgress.map((rule: { CidrIp: string }) => rule.CidrIp)
		expect([...new Set(reached)]).toEqual(['10.80.0.0/20', '10.80.16.0/20', '10.81.0.0/20', '10.81.16.0/20'])
	})

	test('both: the platform keeps its balancer beside the shared one, while its hosts move', () => {
		const both = of('both')
		expect(both.Resources.PlatformBalancer).toBeDefined()
		expect(both.Resources.PlatformIamRule).toBeDefined()
		expect(both.Resources.SharedIamRule).toBeDefined()
		expect(both.Outputs.PlatformBalancerDnsName).toBeDefined()
		expect(both.Outputs.SharedRuleArns).toBeDefined()
		// `own` is the earlier stack, unchanged: nothing shared.
		const own = of('own')
		expect(Object.keys(own.Resources).filter((logical) => logical.startsWith('Shared') || logical.includes('Peering'))).toEqual([])
	})

	test("the shared balancer needs both networks' route tables, which an earlier network stack does not output", () => {
		const { routeTableId: _, ...apps } = input.apps
		expect(() => checkAwsBalancersInput({ ...input, apps, platformBalancer: 'both' })).toThrow('route tables')
		expect(() => checkAwsBalancersInput({ ...input, apps, platformBalancer: 'own' })).not.toThrow()
	})

	test('the outputs of each shape are read back; the hosts go to the shared balancer from both on', () => {
		const sharedOutputs = {
			AppsBalancerGroupId: OUTPUTS.AppsBalancerGroupId,
			AppsHttpsListenerArn: LISTENER,
			AppsBalancerDnsName: OUTPUTS.AppsBalancerDnsName,
			SharedProxyTargetGroupArn: SHARED_GROUP,
			SharedRuleArns: [RULE(1), RULE(2), RULE(3)].join(','),
		}
		const read = awsBalancersOutputs(sharedOutputs)
		expect(read.sharedRuleArns).toEqual([RULE(1), RULE(2), RULE(3)])
		expect(read.platformBalancerDnsName).toBeUndefined()
		expect(awsPlatformHostsTarget(read, 'shared')).toBe(OUTPUTS.AppsBalancerDnsName)
		const both = awsBalancersOutputs({ ...OUTPUTS, ...sharedOutputs })
		expect(awsPlatformHostsTarget(both, 'both')).toBe(OUTPUTS.AppsBalancerDnsName)
		expect(awsPlatformHostsTarget(awsBalancersOutputs(OUTPUTS), 'own')).toBe(OUTPUTS.PlatformBalancerDnsName)
		expect(() => awsBalancersOutputs({ ...sharedOutputs, SharedRuleArns: RULE(1) })).toThrow('SharedRuleArns')
		const { SharedProxyTargetGroupArn: _, SharedRuleArns: __, ...neither } = sharedOutputs
		expect(() => awsBalancersOutputs(neither)).toThrow('neither')
	})
})
