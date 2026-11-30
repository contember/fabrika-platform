// The installation's certificates: a request's token the same for the same host and of the form ACM takes; a
// certificate ACM describes as naming more than its host refused as one; a fresh request read again until ACM names
// its record; and the statuses an install waits for, goes on with, or refuses.

import { describe, expect, test } from 'bun:test'
import { fakeAws } from '../../__tests__/helpers/fake-aws'
import { ACM, acmPlatformCertificates, type Certificate } from '../../aws/acm'
import { AwsError } from '../../aws/json'
import { awsCertificatesIssued, type AwsCertificatesWhere, awsCertificateToken, checkedAwsCertificate, requestAwsCertificates } from '../certificates'

const ARN = 'arn:aws:acm:eu-central-1:123456789012:certificate/00000000-0000-4000-8000-000000000001'
const HOST = 'iam.example.com'
const RECORD = { name: '_a1.iam.example.com.', value: '_b2.abcdefgh.acm-validations.aws.' }

function where(describe: (arn: string) => Promise<Certificate | null>): AwsCertificatesWhere {
	return {
		accountId: '123456789012',
		region: 'eu-central-1',
		acm: {
			describeCertificate: describe,
			findCertificates: async () => [],
			requestCertificate: async () => ARN,
		},
		signal: new AbortController().signal,
	}
}

describe("the installation's certificates", () => {
	test("a request's token is the host's own, the same on every run, and of the form ACM takes", () => {
		expect(awsCertificateToken(HOST)).toBe(awsCertificateToken(HOST))
		expect(awsCertificateToken(HOST)).not.toBe(awsCertificateToken('control.example.com'))
		expect(awsCertificateToken(HOST)).toMatch(/^\w{1,32}$/)
	})

	test('a certificate ACM describes as naming more than its host, or a wildcard, is refused as one', async () => {
		const several = where(async () => {
			throw new AwsError('DescribeCertificate', 'invalid_answer', 200, null, false, 'SubjectAlternativeNames')
		})
		// The check it failed is named, so a live refusal says which.
		await expect(checkedAwsCertificate(several, 'iam', HOST, ARN)).rejects.toThrow(
			`--iam-certificate ${ARN} is not a certificate ACM issued for exactly iam.example.com (failed: SubjectAlternativeNames)`,
		)
		// Through the client: an imported certificate of the applications' host that also names Control's host, issued
		// and with no validation options, is refused by its flag before it could reach the applications' listener.
		const imported = fakeAws(ACM, {
			DescribeCertificate: () => ({
				Certificate: {
					CertificateArn: ARN,
					DomainName: 'apps.example.com',
					SubjectAlternativeNames: ['apps.example.com', 'control.example.com'],
					Status: 'ISSUED',
					Type: 'IMPORTED',
				},
			}),
		})
		await expect(
			checkedAwsCertificate({ ...where(async () => null), acm: acmPlatformCertificates(imported.options) }, 'apps', 'apps.example.com', ARN),
		).rejects.toThrow(`--apps-certificate ${ARN} is not a certificate ACM issued for exactly apps.example.com (failed: SubjectAlternativeNames)`)
		// Read outside a request (a rerun within the hour, an upgrade): an incomplete answer names its host and the rerun.
		const incomplete = where(async () => {
			throw new AwsError('DescribeCertificate', 'incomplete_answer', 200, null, true, 'absent: Type')
		})
		await expect(checkedAwsCertificate(incomplete, 'iam', HOST, ARN)).rejects.toThrow(
			`ACM has not yet said what --iam-certificate ${ARN} covers (absent: Type); it was requested for ${HOST} moments ago, so run the same command again`,
		)
		// Any other failure is ACM's own, passed on.
		const denied = where(async () => {
			throw new AwsError('DescribeCertificate', 'AccessDeniedException', 400, null, false)
		})
		await expect(checkedAwsCertificate(denied, 'iam', HOST, ARN)).rejects.toMatchObject({ code: 'AccessDeniedException' })
		await expect(checkedAwsCertificate(denied, 'iam', HOST, 'not-an-arn')).rejects.toThrow('--iam-certificate is not a certificate')
	})

	test('a fresh request is read again until ACM names its record', async () => {
		let reads = 0
		const slept: number[] = []
		const requested = await requestAwsCertificates(
			{
				...where(async () => ({
					arn: ARN,
					host: HOST,
					status: 'PENDING_VALIDATION',
					validation: ++reads < 3 ? null : RECORD,
					inUseBy: [],
				})),
				sleep: async (ms) => {
					slept.push(ms)
				},
				log: () => {},
			},
			[{ slot: 'iam', host: HOST, certificate: null }],
		)
		expect(requested.map((entry) => entry.certificate.validation)).toEqual([RECORD])
		expect(slept).toEqual([5_000, 5_000])
	})

	test('a fresh request ACM has not filled in yet is read again, through the client, and taken only whole', async () => {
		// A fixture that leaves out all three ACM fills in later (which one it left out on the live account is not known).
		let reads = 0
		const acm = fakeAws(ACM, {
			DescribeCertificate: () => ({
				Certificate: ++reads < 3
					? { CertificateArn: ARN, Status: 'PENDING_VALIDATION' }
					: {
						CertificateArn: ARN,
						DomainName: HOST,
						SubjectAlternativeNames: [HOST],
						Type: 'AMAZON_ISSUED',
						Status: 'PENDING_VALIDATION',
						DomainValidationOptions: [{ DomainName: HOST, ResourceRecord: { Name: RECORD.name, Type: 'CNAME', Value: RECORD.value } }],
					},
			}),
		})
		const slept: number[] = []
		const logged: string[] = []
		const requested = await requestAwsCertificates(
			{
				...where(async () => null),
				acm: { ...acmPlatformCertificates(acm.options), requestCertificate: async () => ARN },
				sleep: async (ms) => {
					slept.push(ms)
				},
				log: (line) => logged.push(line),
			},
			[{ slot: 'iam', host: HOST, certificate: null }],
		)
		expect(requested.map((entry) => entry.certificate)).toEqual([{
			arn: ARN,
			host: HOST,
			status: 'PENDING_VALIDATION',
			validation: RECORD,
			inUseBy: [],
		}])
		expect(slept).toEqual([5_000, 5_000])
		// Each incomplete read says what ACM left out, by field.
		expect(logged.filter((line) => line.includes('has not yet described'))).toEqual([
			`aws: ACM has not yet described the certificate for ${HOST} (absent: DomainName, SubjectAlternativeNames, Type); reading it again`,
			`aws: ACM has not yet described the certificate for ${HOST} (absent: DomainName, SubjectAlternativeNames, Type); reading it again`,
		])
		// One ACM never finishes is refused after exactly the twelve reads, naming the rerun that takes the same request.
		let neverReads = 0
		let neverSleeps = 0
		const never = await requestAwsCertificates(
			{
				...where(async () => {
					neverReads++
					throw new AwsError('DescribeCertificate', 'incomplete_answer', 200, null, true, 'absent: Type')
				}),
				sleep: async () => {
					neverSleeps++
				},
				log: () => {},
			},
			[{ slot: 'iam', host: HOST, certificate: null }],
		).then(() => 'taken', (error: unknown) => (error instanceof Error ? error.message : 'thrown'))
		expect(never).toContain('run the same command again, which takes this request')
		expect({ neverReads, neverSleeps }).toEqual({ neverReads: 12, neverSleeps: 11 })
	})

	test('issued goes on; pending names its record and waits; any other status is refused by its flag', () => {
		const lines: string[] = []
		const certificate = (status: Certificate['status'], validation: Certificate['validation'] = null): Certificate => ({
			arn: ARN,
			host: HOST,
			status,
			validation,
			inUseBy: [],
		})
		expect(awsCertificatesIssued([{ slot: 'iam', host: HOST, certificate: certificate('ISSUED') }], (line) => lines.push(line))).toBe(true)
		expect(awsCertificatesIssued([{ slot: 'iam', host: HOST, certificate: certificate('PENDING_VALIDATION', RECORD) }], (line) => lines.push(line)))
			.toBe(false)
		expect(lines).toEqual([`aws: iam.example.com: add the DNS record CNAME ${RECORD.name} -> ${RECORD.value}`])
		for (const status of ['EXPIRED', 'REVOKED', 'FAILED', 'VALIDATION_TIMED_OUT', 'INACTIVE'] satisfies Certificate['status'][]) {
			expect(() => awsCertificatesIssued([{ slot: 'iam', host: HOST, certificate: certificate(status) }], () => {})).toThrow(
				`is ${status}; name another with --iam-certificate`,
			)
		}
	})
})
