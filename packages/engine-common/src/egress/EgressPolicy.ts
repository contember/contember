import { isIP, isIPv4 } from 'node:net'
import { SubnetList } from './SubnetList'

export type EgressAddressClass =
	| 'unspecified'
	| 'private'
	| 'shared'
	| 'loopback'
	| 'link-local'
	| 'protocol-assignment'
	| 'documentation'
	| '6to4'
	| 'benchmarking'
	| 'multicast'
	| 'reserved'
	| 'ipv4-mapped'
	| 'nat64'
	| 'unique-local'
	| 'non-global'

// IPv4 special-purpose ranges (IANA), each with the class a refusal reports.
const SPECIAL_PURPOSE_IPV4: readonly [string, number, EgressAddressClass][] = [
	['0.0.0.0', 8, 'unspecified'],
	['10.0.0.0', 8, 'private'],
	['100.64.0.0', 10, 'shared'],
	['127.0.0.0', 8, 'loopback'],
	['169.254.0.0', 16, 'link-local'],
	['172.16.0.0', 12, 'private'],
	['192.0.0.0', 24, 'protocol-assignment'],
	['192.0.2.0', 24, 'documentation'],
	['192.88.99.0', 24, '6to4'],
	['192.168.0.0', 16, 'private'],
	['198.18.0.0', 15, 'benchmarking'],
	['198.51.100.0', 24, 'documentation'],
	['203.0.113.0', 24, 'documentation'],
	['224.0.0.0', 4, 'multicast'],
	['240.0.0.0', 4, 'reserved'],
]

// Only global unicast (2000::/3) is reachable; within it, protocol assignments (incl. Teredo), documentation and
// 6to4 (which embeds an arbitrary IPv4 address) are refused too. Everything outside 2000::/3 — unspecified, loopback,
// IPv4-mapped, NAT64, unique-local, link-local, multicast — never passes.
const GLOBAL_UNICAST_IPV6: readonly [string, number] = ['2000::', 3]
const SPECIAL_PURPOSE_IPV6: readonly [string, number, EgressAddressClass][] = [
	['2001::', 23, 'protocol-assignment'],
	['2001:db8::', 32, 'documentation'],
	['2002::', 16, '6to4'],
	['3fff::', 20, 'documentation'],
]
// Classes of the IPv6 space outside global unicast; anything else there is reported as `non-global`.
const NON_GLOBAL_IPV6: readonly [string, number, EgressAddressClass][] = [
	['::', 128, 'unspecified'],
	['::1', 128, 'loopback'],
	['::ffff:0:0', 96, 'ipv4-mapped'],
	['64:ff9b::', 96, 'nat64'],
	['64:ff9b:1::', 48, 'nat64'],
	['fc00::', 7, 'unique-local'],
	['fe80::', 10, 'link-local'],
	['ff00::', 8, 'multicast'],
]

// Cloud instance and task metadata endpoints (AWS, GCP, Azure; ECS; AWS over IPv6), also embedded in NAT64 and 6to4:
// refused like any non-public address, but reported apart because reaching one means a credential theft attempt.
const METADATA_NETWORKS: readonly [string, number][] = [
	['169.254.169.254', 32],
	['169.254.170.2', 32],
	['fd00:ec2::254', 128],
	['64:ff9b::a9fe:a9fe', 128],
	['64:ff9b::a9fe:aa02', 128],
	['2002:a9fe:a9fe::', 48],
	['2002:a9fe:aa02::', 48],
]

/** A host name as refusals and the allowlist compare it: lower case, without IPv6 brackets or a trailing dot. */
export const normalizeHost = (host: string): string => host.toLowerCase().replace(/^\[(.*)]$/, '$1').replace(/\.$/, '')

const ipFamily = (address: string): 'ipv4' | 'ipv6' | null => {
	const version = isIP(address)
	return version === 4 ? 'ipv4' : version === 6 ? 'ipv6' : null
}

/**
 * Why the guard refused a request; stable codes that log alerts match on. `invalid-config` is raised only for the
 * allowlist at startup, never for a request.
 */
export type EgressRefusalReason =
	| 'scheme'
	| 'credentials'
	| 'invalid-url'
	| 'private-address'
	| 'metadata-address'
	| 'unresolved'
	| 'redirect'
	| 'unexpected-status'
	| 'invalid-config'

export interface EgressRefusal {
	readonly reason: EgressRefusalReason
	/** Host name of the refused URL, without port, path or query. */
	readonly host?: string
	/** The refused resolved (or literal) address. */
	readonly address?: string
	readonly addressClass?: EgressAddressClass
}

export class EgressError extends Error {
	constructor(message: string, public readonly refusal: EgressRefusal) {
		super(message)
	}
}

export interface EgressPolicyConfig {
	/** Allows `http://` URLs; otherwise only `https://` is fetched. */
	readonly allowHttp: boolean
	/** Host names, addresses and CIDR ranges exempt from the non-public address check. */
	readonly allowlist: readonly string[]
}

/**
 * Which URLs the engine may fetch on behalf of a tenant: `https://` only (unless `allowHttp`), never a special-purpose
 * address unless allow-listed. Checked per connection (on the resolved address), so DNS rebinding cannot bypass it.
 */
export class EgressPolicy {
	private readonly specialPurpose = new SubnetList()
	private readonly classes = new Map<EgressAddressClass, SubnetList>()
	private readonly metadata = new SubnetList()
	private readonly globalUnicastIpv6 = new SubnetList()
	private readonly allowedNetworks = new SubnetList()
	private readonly allowedHosts: ReadonlySet<string>
	private readonly allowHttp: boolean

	constructor(config: EgressPolicyConfig) {
		// An IPv4-mapped IPv6 address matches the IPv4 rules too, so it reports the class of the address it embeds.
		for (const [network, prefix, addressClass] of SPECIAL_PURPOSE_IPV4) {
			this.specialPurpose.addSubnet(network, prefix, 'ipv4')
			this.classList(addressClass).addSubnet(network, prefix, 'ipv4')
		}
		for (const [network, prefix, addressClass] of SPECIAL_PURPOSE_IPV6) {
			this.specialPurpose.addSubnet(network, prefix, 'ipv6')
			this.classList(addressClass).addSubnet(network, prefix, 'ipv6')
		}
		for (const [network, prefix, addressClass] of NON_GLOBAL_IPV6) {
			this.classList(addressClass).addSubnet(network, prefix, 'ipv6')
		}
		for (const [network, prefix] of METADATA_NETWORKS) {
			this.metadata.addSubnet(network, prefix, isIPv4(network) ? 'ipv4' : 'ipv6')
		}
		this.globalUnicastIpv6.addSubnet(GLOBAL_UNICAST_IPV6[0], GLOBAL_UNICAST_IPV6[1], 'ipv6')

		const allowedHosts = new Set<string>()
		for (const entry of config.allowlist) {
			const [network, prefixText, ...rest] = entry.trim().split('/')
			const family = ipFamily(network)
			if (family === null) {
				if (prefixText !== undefined || network === '') {
					throw new EgressError(`Invalid egress allowlist entry ${entry}`, { reason: 'invalid-config' })
				}
				allowedHosts.add(normalizeHost(network))
				continue
			}
			const maxPrefix = family === 'ipv4' ? 32 : 128
			if (rest.length > 0 || (prefixText !== undefined && !/^\d{1,3}$/.test(prefixText))) {
				throw new EgressError(`Invalid egress allowlist entry ${entry}`, { reason: 'invalid-config' })
			}
			const prefix = prefixText === undefined ? maxPrefix : Number(prefixText)
			if (prefix > maxPrefix) {
				throw new EgressError(`Invalid egress allowlist entry ${entry}`, { reason: 'invalid-config' })
			}
			this.allowedNetworks.addSubnet(network, prefix, family)
		}
		this.allowedHosts = allowedHosts
		this.allowHttp = config.allowHttp
	}

	/** Throws unless the URL may be fetched; an IP-literal host is checked here because no lookup will run for it. */
	public checkUrl(url: URL): void {
		const host = normalizeHost(url.hostname)
		if (url.username !== '' || url.password !== '') {
			throw new EgressError('Outgoing request URLs must not carry credentials', { reason: 'credentials', host })
		}
		if (url.protocol !== 'https:' && !(url.protocol === 'http:' && this.allowHttp)) {
			throw new EgressError(`Only https:// URLs are allowed, got ${url.protocol}//${host}`, { reason: 'scheme', host })
		}
		if (ipFamily(host) !== null) {
			this.checkAddress(host, host)
		}
	}

	/** Throws unless a connection to `address`, resolved from `host`, is allowed. */
	public checkAddress(host: string, address: string): void {
		const normalizedHost = normalizeHost(host)
		if (this.allowedHosts.has(normalizedHost)) {
			return
		}
		const family = ipFamily(address)
		if (family === null) {
			throw new EgressError(`Invalid address ${address} for ${normalizedHost}`, { reason: 'unresolved', host: normalizedHost, address })
		}
		if (this.allowedNetworks.check(address, family)) {
			return
		}
		const isPublic = isIPv4(address)
			? !this.specialPurpose.check(address, 'ipv4')
			: this.globalUnicastIpv6.check(address, 'ipv6') && !this.specialPurpose.check(address, 'ipv6')
		if (!isPublic) {
			throw new EgressError(`${normalizedHost} resolves to the non-public address ${address}`, {
				reason: this.metadata.check(address, family) ? 'metadata-address' : 'private-address',
				host: normalizedHost,
				address,
				addressClass: this.classify(address, family),
			})
		}
	}

	private classify(address: string, family: 'ipv4' | 'ipv6'): EgressAddressClass {
		for (const [addressClass, list] of this.classes) {
			if (list.check(address, family)) {
				return addressClass
			}
		}
		return 'non-global'
	}

	private classList(addressClass: EgressAddressClass): SubnetList {
		const existing = this.classes.get(addressClass)
		if (existing) {
			return existing
		}
		const list = new SubnetList()
		this.classes.set(addressClass, list)
		return list
	}
}
