import { IncomingMessage } from 'node:http'
import ipaddr from 'ipaddr.js'

function isPrivate(ip: string): boolean {
	let addr: ipaddr.IPv4 | ipaddr.IPv6
	try {
		addr = ipaddr.parse(ip)
	} catch {
		return false
	}

	const r = addr.range()
	if (r === 'ipv4Mapped') {
		const mapped = (addr as ipaddr.IPv6).toIPv4Address().range()
		return mapped === 'private' || mapped === 'loopback'
	}

	return r === 'private' // IPv4 RFC1918
		|| r === 'loopback' // 127.0.0.0/8, ::1
		|| r === 'uniqueLocal' // IPv6 fc00::/7
		|| r === 'linkLocal' // IPv6 fe80::/10
}

export function isInCIDR(ip: string, cidrs: readonly string[]): boolean {
	if (!cidrs || cidrs.length === 0) {
		return false
	}

	let addr: ipaddr.IPv4 | ipaddr.IPv6
	try {
		addr = ipaddr.parse(ip)
	} catch {
		return false
	}
	return cidrs.some(c => {
		try {
			const cidr = ipaddr.parseCIDR(c)
			if (addr.kind() === cidr[0].kind()) {
				return addr.match(cidr)
			}
			if (addr instanceof ipaddr.IPv6 && addr.isIPv4MappedAddress() && cidr[0] instanceof ipaddr.IPv4) {
				return addr.toIPv4Address().match(cidr)
			}
			return false
		} catch {
			return false
		}
	})
}

/**
 * Resolves the client IP from the socket peer and X-Forwarded-For.
 * `trustedProxies` set: only peers and hops inside those CIDRs are trusted, private networks are not.
 * Unset: loopback and private networks are trusted (the pre-existing default, kept for zero-config proxies).
 */
export function getClientIP(req: IncomingMessage, trustedProxies: readonly string[] | undefined): string {
	const isTrusted = trustedProxies === undefined ? isPrivate : (ip: string) => isInCIDR(ip, trustedProxies)
	const remote = req.socket.remoteAddress || ''

	if (!isTrusted(remote)) {
		return remote
	}

	const xffHeader = req.headers['x-forwarded-for']
	let xffList: string[] = []

	if (Array.isArray(xffHeader)) {
		xffHeader.forEach(h => xffList.push(...h.split(',').map(ip => ip.trim()).filter(Boolean)))
	} else if (typeof xffHeader === 'string') {
		xffList = xffHeader.split(',').map(ip => ip.trim()).filter(Boolean)
	}

	for (let i = xffList.length - 1; i >= 0; i--) {
		const ip = xffList[i]
		if (!isTrusted(ip)) {
			return ip
		}
	}

	return remote
}
