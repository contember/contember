export type AddressFamily = 'ipv4' | 'ipv6'

/**
 * The subnet part of `net.BlockList`, with the same matching (an IPv4 address and its IPv4-mapped IPv6 form are equal).
 * Bun 1.2, which runs the tests and the Bun images of this release line, ships `net.BlockList` as a stub that never matches.
 */
export class SubnetList {
	private readonly subnets: { network: bigint; hostBits: bigint }[] = []

	public addSubnet(network: string, prefix: number, family: AddressFamily): void {
		const hostBits = BigInt((family === 'ipv4' ? 32 : 128) - prefix)
		this.subnets.push({ network: parseAddress(network, family) >> hostBits, hostBits })
	}

	public check(address: string, family: AddressFamily): boolean {
		const value = parseAddress(address, family)
		return this.subnets.some(it => value >> it.hostBits === it.network)
	}
}

/** An address already accepted by `net.isIP` as 128 bits, an IPv4 one in its IPv4-mapped form. */
const parseAddress = (address: string, family: AddressFamily): bigint => {
	if (family === 'ipv4') {
		return parseGroups([0, 0, 0, 0, 0, 0xffff, ...parseDottedQuad(address)])
	}
	const [withoutZone] = address.split('%')
	const lastColon = withoutZone.lastIndexOf(':')
	const quad = withoutZone.slice(lastColon + 1)
	const text = quad.includes('.')
		? withoutZone.slice(0, lastColon + 1) + parseDottedQuad(quad).map(it => it.toString(16)).join(':')
		: withoutZone
	const [head, tail] = text.split('::').map(half => half === '' ? [] : half.split(':').map(it => parseInt(it, 16)))
	return parseGroups(tail === undefined ? head : [...head, ...new Array<number>(8 - head.length - tail.length).fill(0), ...tail])
}

const parseDottedQuad = (address: string): [number, number] => {
	const [a, b, c, d] = address.split('.').map(Number)
	return [a * 256 + b, c * 256 + d]
}

const parseGroups = (groups: number[]): bigint => groups.reduce((acc, group) => (acc << BigInt(16)) | BigInt(group), BigInt(0))
