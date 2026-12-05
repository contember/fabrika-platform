// The installation's balancers (the AWS idea's checklist, step 11), each in the balancers' own subnets of its side's
// network (`network.ts`: the applications' VPC and the platform's), from one stack the operator applies. Since
// ADR-0095 a new install has one, the applications', which serves the platform's hosts as well (`shared`, below); an
// earlier installation keeps two (`own`) until it migrates through `both`. With two:
//
// - **The applications' balancer.** Every namespace's hosts are served on its HTTPS listener (`host-rules.ts`), each
//   namespace's stack adding its rules and certificates. Its default action is a fixed answer, never a forward, so a
//   host no rule names reaches no namespace. Its group is the one each namespace proxy's group admits (`namespace.ts`).
//   Control's role reaches this listener (step 11's grants) and nothing of the other balancer.
// - **The platform's balancer.** IAM's, Control's and Operations' hosts, each forwarded by a rule of its own to the
//   platform proxy's target group; its default action is a fixed answer too. Apart from the applications', so no grant
//   of Control's role reaches a listener that routes the platform's hosts (decided 2026-11-26), and in the platform's
//   VPC with its target group, so no task of the applications' network, which Control places, can be one of its
//   targets (decided 2026-11-26: ECS joins a service to the target group it names with ECS's own role).
// - **Shared** (ADR-0095). The platform's three rules hold priorities 1 to 3 on the applications' listener, which no
//   namespace's rule takes (`AWS_RESERVED_RULE_PRIORITIES`) and Control's role may not change (`access.ts`). They forward
//   to a target group in the applications' VPC whose targets are the platform proxy's tasks in the platform's, over a
//   peering. Nothing keeps Control's role from naming that group in an application's service, so the guard reports and
//   removes any target that is not the proxy's (`balancer-guard.ts`): the accepted risk, detected, not prevented.
//
// Both keep `routing.http.xff_header_processing.mode` at `append`, written explicitly: a namespace proxy trusts the
// balancers' subnets, and only a balancer that appends its peer's address keeps that trust from being forged (with
// `preserve`, the caller's own header would reach the proxy as it sent it). Both drop header fields that are not valid
// HTTP, and answer plain HTTP with a redirect to HTTPS. Their groups admit the internet on 80 and 443 and reach only the
// tasks' subnets, on the proxies' ports.
//
// Each listener needs a default certificate, which a balancer serves to every client whose SNI matches no other: the
// platform's listener takes IAM's. The applications' listener takes a certificate of its own, for a host that is none of
// the platform's (`appsDefault`), never a platform host's: with one, the applications' balancer would complete TLS for
// that host, and a rule on its listener (which Control's role can write) would serve it. A client the default answers
// gets the fixed 404 either way. All four certificates are the operator's, validated before the stack is applied.
//
// UNVERIFIED: the resources' properties, the attribute keys and the security policy's name follow the CloudFormation and
// Elastic Load Balancing references; none was checked against an account.

import type { JsonValue } from '@fabrika/provider-contract'
import { CERTIFICATE_ARN, CERTIFICATE_HOST } from '../aws/acm'
import { TARGET_GROUP_ARN } from '../aws/ecs'
import { LISTENER_ARN, LISTENER_RULE_ARN } from '../aws/elb'
import { AWS_PROXY_HEALTH_PATH, AWS_PROXY_HEALTH_PORT, AWS_PROXY_PORT } from '../namespace'
import type { AwsStack } from '../stack'
import { type AwsNetworkOutputs, checkAwsNetworksApart } from './network'

/** The balancers' stack's name: under `fabrika-platform-`, which no grant of Control's role names. */
export const AWS_BALANCERS_STACK = 'fabrika-platform-balancers'
/**
 * The listeners' TLS policy: TLS 1.3 with the hybrid post-quantum key exchange groups (`X25519MLKEM768`,
 * `SecP256r1MLKEM768`, `SecP384r1MLKEM1024`) besides the classical ones, and TLS 1.2 with ECDHE AES-GCM ciphers only.
 * A client that offers no ML-KEM group gets a classical one, and a TLS 1.2 client a classical ECDHE: the post-quantum
 * groups are TLS 1.3's alone. Against the earlier `ELBSecurityPolicy-TLS13-1-2-2021-06` it adds those groups and drops
 * TLS 1.2's four CBC ciphers (`ECDHE-*-AES128-SHA256`, `ECDHE-*-AES256-SHA384`), so a TLS 1.2 client that offers nothing
 * but those is refused. It is the policy Elastic Load Balancing recommends. CloudFormation's own default, for a listener
 * that names none, is `ELBSecurityPolicy-2016-08`, so it is named here. A change of it on an existing listener is an
 * update in place ("Some interruptions" in CloudFormation's reference), never a replacement.
 */
export const AWS_TLS_POLICY = 'ELBSecurityPolicy-TLS13-1-2-Res-PQ-2025-09'

/**
 * Where the platform's hosts are served (ADR-0095): `own`, a balancer of the platform's own in its VPC (every release
 * before the shared one); `shared`, the applications' balancer, reaching the platform proxy over a peering; `both`, the
 * two at once, while the operator moves the platform's hosts from the first to the second. A new install is `shared`.
 */
export type AwsPlatformBalancer = 'own' | 'both' | 'shared'
export const AWS_PLATFORM_BALANCERS: readonly AwsPlatformBalancer[] = ['own', 'both', 'shared']

/** The platform's services behind its proxy, each at a host of its own. */
export type AwsPlatformService = 'iam' | 'control' | 'operations'
export const AWS_PLATFORM_SERVICES: readonly AwsPlatformService[] = ['iam', 'control', 'operations']
/** One value per platform service. */
export type AwsPlatformRecord<T> = Readonly<Record<AwsPlatformService, T>>

export interface AwsBalancersInput {
	/**
	 * Each side's network as AWS created it (`awsNetworkOutputs`): its balancers' subnets, and its tasks' ranges the
	 * group reaches. The applications' balancer in the applications' network, the platform's in the platform's.
	 */
	readonly apps: AwsNetworkOutputs
	readonly platform: AwsNetworkOutputs
	/** Each platform service's public host, lower-case. */
	readonly hosts: AwsPlatformRecord<string>
	/** Each platform host's issued ACM certificate, in the installation's region. */
	readonly certificates: AwsPlatformRecord<string>
	/**
	 * The applications' listener's default certificate and the host it is for: a host of its own (the applications'
	 * domain's, say), none of the platform's, so the applications' balancer never completes TLS for a platform host.
	 */
	readonly appsDefault: { readonly host: string; readonly certificate: string }
	/** Where the platform's hosts are served. */
	readonly platformBalancer: AwsPlatformBalancer
}

/** `input` as given, or an error naming the part of another form (never a value). */
export function checkAwsBalancersInput(input: AwsBalancersInput): AwsBalancersInput {
	checkAwsNetworksApart(input.apps, input.platform)
	const hosts = AWS_PLATFORM_SERVICES.map((service) => input.hosts[service])
	if (!hosts.every((host) => CERTIFICATE_HOST.test(host)) || new Set(hosts).size !== hosts.length) {
		throw new Error("aws: the platform's hosts are not three distinct lower-case host names")
	}
	const certificates = AWS_PLATFORM_SERVICES.map((service) => input.certificates[service])
	if (!certificates.every((arn) => CERTIFICATE_ARN.test(arn)) || new Set(certificates).size !== certificates.length) {
		throw new Error("aws: the platform's certificates are not three distinct ACM certificate ARNs")
	}
	const { appsDefault } = input
	if (
		!CERTIFICATE_HOST.test(appsDefault.host) || hosts.includes(appsDefault.host) || !CERTIFICATE_ARN.test(appsDefault.certificate)
		|| certificates.includes(appsDefault.certificate)
	) {
		throw new Error("aws: the applications' default certificate is not one of its own, for a host that is none of the platform's")
	}
	if (!AWS_PLATFORM_BALANCERS.includes(input.platformBalancer)) throw new Error("aws: the platform's balancer is none of own, both, shared")
	if (input.platformBalancer !== 'own' && (input.apps.routeTableId === undefined || input.platform.routeTableId === undefined)) {
		throw new Error("aws: the shared balancer needs both networks' route tables; apply the network stacks of this release first")
	}
	return input
}

const pascal = (service: AwsPlatformService): string => `${service.charAt(0).toUpperCase()}${service.slice(1)}`
const name = (value: string): JsonValue => [{ Key: 'Name', Value: value }]
const NOT_FOUND: JsonValue = {
	Type: 'fixed-response',
	FixedResponseConfig: { StatusCode: '404', ContentType: 'text/plain', MessageBody: 'Not found' },
}

/** The balancers' stack: both balancers, their groups and listeners, and the platform proxy's target group and rules. */
export function awsBalancersStack(input: AwsBalancersInput): AwsStack {
	const { hosts, certificates, appsDefault, platformBalancer } = checkAwsBalancersInput(input)
	const own = platformBalancer !== 'shared'
	const shared = platformBalancer !== 'own'
	const resources: Record<string, JsonValue> = {}
	const balancer = (prefix: 'Apps' | 'Platform', label: string, defaultCertificate: string): void => {
		// Each balancer in its own side's network: the platform's never in the applications' VPC.
		const network = prefix === 'Apps' ? input.apps : input.platform
		// The shared balancer reaches the platform proxy too, in the platform's tasks' subnets over the peering.
		const reached = prefix === 'Apps' && shared ? [...network.taskSubnetCidrs, ...input.platform.taskSubnetCidrs] : network.taskSubnetCidrs
		resources[`${prefix}BalancerGroup`] = {
			Type: 'AWS::EC2::SecurityGroup',
			Properties: {
				GroupDescription: `fabrika: the ${label} balancer`,
				VpcId: network.vpcId,
				SecurityGroupIngress: [80, 443].map((port) => ({
					IpProtocol: 'tcp',
					FromPort: port,
					ToPort: port,
					CidrIp: '0.0.0.0/0',
					Description: port === 80 ? 'redirected to HTTPS' : 'HTTPS',
				})),
				// The proxies alone, in the tasks' subnets: the public port and the health route's, each a rule of its own.
				SecurityGroupEgress: reached.flatMap((cidr) =>
					[AWS_PROXY_PORT, AWS_PROXY_HEALTH_PORT].map((port) => ({
						IpProtocol: 'tcp',
						FromPort: port,
						ToPort: port,
						CidrIp: cidr,
						Description: port === AWS_PROXY_PORT ? 'the proxies' : 'the proxies health checks',
					}))
				),
				Tags: name(`fabrika-${label}-balancer`),
			},
		}
		resources[`${prefix}Balancer`] = {
			Type: 'AWS::ElasticLoadBalancingV2::LoadBalancer',
			Properties: {
				Type: 'application',
				Scheme: 'internet-facing',
				IpAddressType: 'ipv4',
				Subnets: [...network.balancerSubnetIds],
				SecurityGroups: [{ Ref: `${prefix}BalancerGroup` }],
				LoadBalancerAttributes: [
					{ Key: 'routing.http.xff_header_processing.mode', Value: 'append' },
					{ Key: 'routing.http.drop_invalid_header_fields.enabled', Value: 'true' },
				],
				Tags: name(`fabrika-${label}`),
			},
		}
		resources[`${prefix}HttpsListener`] = {
			Type: 'AWS::ElasticLoadBalancingV2::Listener',
			Properties: {
				LoadBalancerArn: { Ref: `${prefix}Balancer` },
				Port: 443,
				Protocol: 'HTTPS',
				SslPolicy: AWS_TLS_POLICY,
				Certificates: [{ CertificateArn: defaultCertificate }],
				DefaultActions: [NOT_FOUND],
			},
		}
		resources[`${prefix}HttpListener`] = {
			Type: 'AWS::ElasticLoadBalancingV2::Listener',
			Properties: {
				LoadBalancerArn: { Ref: `${prefix}Balancer` },
				Port: 80,
				Protocol: 'HTTP',
				DefaultActions: [{ Type: 'redirect', RedirectConfig: { Protocol: 'HTTPS', Port: '443', StatusCode: 'HTTP_301' } }],
			},
		}
	}
	balancer('Apps', 'applications', appsDefault.certificate)
	const targetGroup = (logical: string, vpcId: string, label: string, healthCheck: Readonly<Record<string, JsonValue>>): void => {
		resources[logical] = {
			Type: 'AWS::ElasticLoadBalancingV2::TargetGroup',
			Properties: {
				TargetType: 'ip',
				Protocol: 'HTTP',
				Port: AWS_PROXY_PORT,
				VpcId: vpcId,
				HealthCheckProtocol: 'HTTP',
				HealthCheckPort: String(AWS_PROXY_HEALTH_PORT),
				HealthCheckPath: AWS_PROXY_HEALTH_PATH,
				Matcher: { HttpCode: '200' },
				...healthCheck,
				TargetGroupAttributes: [{ Key: 'deregistration_delay.timeout_seconds', Value: '30' }],
				Tags: name(label),
			},
		}
	}
	/** The platform's three rules on `listener`, at priorities 1 to 3, each with its host's certificate added to it. */
	const platformRules = (prefix: 'Platform' | 'Shared', listener: string, group: string): void => {
		AWS_PLATFORM_SERVICES.forEach((service, index) => {
			// The platform listener's default is IAM's certificate; the shared one's is the applications' own.
			const certificate = prefix === 'Platform' && service === 'iam' ? null : `${prefix}${pascal(service)}Certificate`
			if (certificate !== null) {
				resources[certificate] = {
					Type: 'AWS::ElasticLoadBalancingV2::ListenerCertificate',
					Properties: { ListenerArn: { Ref: listener }, Certificates: [{ CertificateArn: certificates[service] }] },
				}
			}
			resources[`${prefix}${pascal(service)}Rule`] = {
				Type: 'AWS::ElasticLoadBalancingV2::ListenerRule',
				...(certificate === null ? {} : { DependsOn: [certificate] }),
				Properties: {
					ListenerArn: { Ref: listener },
					Priority: index + 1,
					Conditions: [{ Field: 'host-header', HostHeaderConfig: { Values: [hosts[service]] } }],
					Actions: [{ Type: 'forward', TargetGroupArn: { Ref: group } }],
				},
			}
		})
	}
	if (own) {
		balancer('Platform', 'platform', certificates.iam)
		// The platform's VPC: no task of the applications' network is an address here.
		targetGroup('PlatformProxyTargetGroup', input.platform.vpcId, 'fabrika-platform-proxy', {})
		platformRules('Platform', 'PlatformHttpsListener', 'PlatformProxyTargetGroup')
	}
	if (shared) {
		// A target group is its balancer's VPC's, so the shared one sits in the applications' VPC; its targets are the
		// platform proxy's addresses in the platform's, over the peering, registered by the guard (`balancer-guard.ts`),
		// never by ECS. Nothing keeps Control's role from naming it in an application's service, so a target the guard
		// did not register is sent requests once it passes two health checks, 10 seconds, until the guard removes it
		// (ADR-0095's accepted risk). The check is that short because ECS does not wait for this group: a new proxy task
		// gets requests only once it passes, and the task it replaces is already stopping.
		targetGroup('SharedProxyTargetGroup', input.apps.vpcId, 'fabrika-platform-proxy-shared', {
			HealthCheckIntervalSeconds: 5,
			HealthCheckTimeoutSeconds: 4,
			HealthyThresholdCount: 2,
		})
		// Priorities 1 to 3: no namespace's rule takes one (`AWS_RESERVED_RULE_PRIORITIES`), so the listener evaluates the
		// platform's hosts first, and Control's role may not move, change or delete these three (`access.ts`).
		platformRules('Shared', 'AppsHttpsListener', 'SharedProxyTargetGroup')
		const appsRoutes = input.apps.routeTableId ?? ''
		const platformRoutes = input.platform.routeTableId ?? ''
		resources['Peering'] = {
			Type: 'AWS::EC2::VPCPeeringConnection',
			Properties: { VpcId: input.apps.vpcId, PeerVpcId: input.platform.vpcId, Tags: name('fabrika-shared-balancer') },
		}
		// The applications' VPC routes to the platform's tasks (one route table serves its tasks and its balancers), the
		// platform's back to the applications' balancers' subnets alone: an application's task gets no answer from the
		// platform's side even where a group would admit it, and the platform proxy's admits only those subnets.
		input.platform.taskSubnetCidrs.forEach((cidr, index) => {
			resources[`AppsPeeringRoute${index}`] = {
				Type: 'AWS::EC2::Route',
				Properties: { RouteTableId: appsRoutes, DestinationCidrBlock: cidr, VpcPeeringConnectionId: { Ref: 'Peering' } },
			}
		})
		input.apps.balancerSubnetCidrs.forEach((cidr, index) => {
			resources[`PlatformPeeringRoute${index}`] = {
				Type: 'AWS::EC2::Route',
				Properties: { RouteTableId: platformRoutes, DestinationCidrBlock: cidr, VpcPeeringConnectionId: { Ref: 'Peering' } },
			}
		})
	}
	const sharedRuleArns: JsonValue = { 'Fn::Join': [',', AWS_PLATFORM_SERVICES.map((service) => ({ Ref: `Shared${pascal(service)}Rule` }))] }
	return {
		stackName: AWS_BALANCERS_STACK,
		template: {
			AWSTemplateFormatVersion: '2010-09-09',
			Description: "fabrika: the installation's balancers",
			Resources: resources,
			Outputs: {
				AppsBalancerGroupId: { Value: { 'Fn::GetAtt': ['AppsBalancerGroup', 'GroupId'] } },
				AppsHttpsListenerArn: { Value: { Ref: 'AppsHttpsListener' } },
				AppsBalancerDnsName: { Value: { 'Fn::GetAtt': ['AppsBalancer', 'DNSName'] } },
				...(own
					? {
						PlatformBalancerGroupId: { Value: { 'Fn::GetAtt': ['PlatformBalancerGroup', 'GroupId'] } },
						PlatformProxyTargetGroupArn: { Value: { Ref: 'PlatformProxyTargetGroup' } },
						PlatformBalancerDnsName: { Value: { 'Fn::GetAtt': ['PlatformBalancer', 'DNSName'] } },
					}
					: {}),
				...(shared
					? { SharedProxyTargetGroupArn: { Value: { Ref: 'SharedProxyTargetGroup' } }, SharedRuleArns: { Value: sharedRuleArns } }
					: {}),
			},
		},
		tags: { 'fabrika:platform': 'balancers' },
	}
}

/** What the balancers' stack created under names AWS chose. */
export interface AwsBalancersOutputs {
	readonly appsBalancerGroupId: string
	readonly appsListenerArn: string
	/** Where the operator points every application's host (a CNAME). */
	readonly appsBalancerDnsName: string
	/** The platform balancer's, while it has one (`own` and `both`). */
	readonly platformBalancerGroupId?: string
	readonly platformProxyTargetGroupArn?: string
	/** Where the operator points the platform's three hosts while the platform has a balancer of its own. */
	readonly platformBalancerDnsName?: string
	/** The shared balancer's (`both` and `shared`): the platform proxy's target group there, and the platform's three rules. */
	readonly sharedProxyTargetGroupArn?: string
	readonly sharedRuleArns?: readonly string[]
}

const SECURITY_GROUP_ID = /^sg-[0-9a-f]{8,17}$/
/** A balancer's DNS name as Elastic Load Balancing gives it. */
const BALANCER_DNS_NAME = /^[a-z0-9][a-z0-9.-]{0,251}\.elb\.amazonaws\.com$/i

/** The balancers' outputs as the stack answers them, or an error naming the output of another form. */
export function awsBalancersOutputs(outputs: Readonly<Record<string, string>>): AwsBalancersOutputs {
	const read = (key: string, form: RegExp): string => {
		const value = outputs[key] ?? ''
		if (!form.test(value)) throw new Error(`aws: the balancers' stack's ${key} output is of another form`)
		return value
	}
	const own = outputs['PlatformBalancerDnsName'] !== undefined
	const shared = outputs['SharedProxyTargetGroupArn'] !== undefined
	if (!own && !shared) throw new Error("aws: the balancers' stack names neither the platform's balancer nor the shared one")
	const sharedRuleArns = shared ? (outputs['SharedRuleArns'] ?? '').split(',') : []
	if (shared && (sharedRuleArns.length !== AWS_PLATFORM_SERVICES.length || !sharedRuleArns.every((arn) => LISTENER_RULE_ARN.test(arn)))) {
		throw new Error("aws: the balancers' stack's SharedRuleArns output is of another form")
	}
	return {
		appsBalancerGroupId: read('AppsBalancerGroupId', SECURITY_GROUP_ID),
		appsListenerArn: read('AppsHttpsListenerArn', LISTENER_ARN),
		appsBalancerDnsName: read('AppsBalancerDnsName', BALANCER_DNS_NAME),
		...(own
			? {
				platformBalancerGroupId: read('PlatformBalancerGroupId', SECURITY_GROUP_ID),
				platformProxyTargetGroupArn: read('PlatformProxyTargetGroupArn', TARGET_GROUP_ARN),
				platformBalancerDnsName: read('PlatformBalancerDnsName', BALANCER_DNS_NAME),
			}
			: {}),
		...(shared ? { sharedProxyTargetGroupArn: read('SharedProxyTargetGroupArn', TARGET_GROUP_ARN), sharedRuleArns } : {}),
	}
}

/**
 * Where the operator points the platform's hosts: the platform's balancer while it is `own`; the shared one from `both`
 * on, which is the migration's step of moving them.
 */
export function awsPlatformHostsTarget(outputs: AwsBalancersOutputs, platformBalancer: AwsPlatformBalancer): string {
	return platformBalancer === 'own' ? outputs.platformBalancerDnsName ?? outputs.appsBalancerDnsName : outputs.appsBalancerDnsName
}

/**
 * Control's variables for the applications' balancer (`packages/control/src/aws/provider.ts`): the group each
 * namespace proxy admits, the listener every namespace's hosts go on, and the installation's own hosts, which no
 * namespace may take even on that listener: IAM's, Control's (the console's), Operations' and the applications' default
 * certificate's.
 */
export function awsBalancersEnvironment(
	outputs: AwsBalancersOutputs,
	input: Pick<AwsBalancersInput, 'hosts' | 'appsDefault'>,
): Readonly<Record<string, string>> {
	return {
		FABRIKA_AWS_BALANCER_SECURITY_GROUP: outputs.appsBalancerGroupId,
		FABRIKA_AWS_BALANCER_LISTENER: outputs.appsListenerArn,
		FABRIKA_AWS_INSTALLATION_HOSTS: awsInstallationHosts(input),
	}
}

/**
 * Control's `FABRIKA_AWS_INSTALLATION_HOSTS`: the three platform hosts and the applications' default, in that order.
 * A lost record's write-back compares the hosts it is named against it (`run.ts`).
 */
export function awsInstallationHosts(input: Pick<AwsBalancersInput, 'hosts' | 'appsDefault'>): string {
	return [...AWS_PLATFORM_SERVICES.map((service) => input.hosts[service]), input.appsDefault.host].join(',')
}
