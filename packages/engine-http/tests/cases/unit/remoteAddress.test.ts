import { expect, test } from 'bun:test'
import { IncomingMessage } from 'node:http'
import { getClientIP, isInCIDR } from '../../../src/utils/remoteAddress.js'

const req = (remoteAddress: string | undefined, xff?: string | string[]): IncomingMessage => ({
	socket: { remoteAddress },
	headers: xff === undefined ? {} : { 'x-forwarded-for': xff },
} as unknown as IncomingMessage)

const PUBLIC = '203.0.113.10'
const PUBLIC_2 = '198.51.100.5'
// CONTEMBER_HTTP_TRUSTED_PROXIES not set
const UNSET = undefined

test('direct public client: returns socket ip and ignores X-Forwarded-For (anti-spoof)', () => {
	// Attacker connecting directly cannot fake their IP via XFF.
	expect(getClientIP(req(PUBLIC, '8.8.8.8'), UNSET)).toBe(PUBLIC)
})

test('loopback IPv6 proxy: honors X-Forwarded-For', () => {
	expect(getClientIP(req('::1', PUBLIC), UNSET)).toBe(PUBLIC)
})

test('loopback IPv4 proxy: honors X-Forwarded-For', () => {
	expect(getClientIP(req('127.0.0.1', PUBLIC), UNSET)).toBe(PUBLIC)
})

test('loopback in 127.0.0.0/8 (not just 127.0.0.1): honors X-Forwarded-For', () => {
	expect(getClientIP(req('127.5.6.7', PUBLIC), UNSET)).toBe(PUBLIC)
})

test('ipv4-mapped loopback proxy: honors X-Forwarded-For', () => {
	expect(getClientIP(req('::ffff:127.0.0.1', PUBLIC), UNSET)).toBe(PUBLIC)
})

test('ipv4-mapped private proxy: honors X-Forwarded-For', () => {
	expect(getClientIP(req('::ffff:10.0.0.1', PUBLIC), UNSET)).toBe(PUBLIC)
})

test('private RFC1918 proxy: honors X-Forwarded-For', () => {
	expect(getClientIP(req('10.0.0.1', PUBLIC), UNSET)).toBe(PUBLIC)
})

test('IPv6 unique-local proxy: honors X-Forwarded-For', () => {
	expect(getClientIP(req('fc00::1', PUBLIC), UNSET)).toBe(PUBLIC)
})

test('IPv6 link-local proxy: honors X-Forwarded-For', () => {
	expect(getClientIP(req('fe80::1', PUBLIC), UNSET)).toBe(PUBLIC)
})

test('spoofed public IP on the left of a real client: returns rightmost public (anti-spoof)', () => {
	// Trusted proxy appends the real client IP to the right; the leftmost is attacker-controlled.
	expect(getClientIP(req('::1', `8.8.8.8, ${PUBLIC}`), UNSET)).toBe(PUBLIC)
})

test('skips trailing private hops and returns rightmost public', () => {
	expect(getClientIP(req('10.0.0.1', `${PUBLIC}, 10.0.0.2, 192.168.0.1`), UNSET)).toBe(PUBLIC)
})

test('no X-Forwarded-For with loopback socket: falls back to socket ip', () => {
	expect(getClientIP(req('::1'), UNSET)).toBe('::1')
})

test('X-Forwarded-For with only private entries: falls back to socket remote', () => {
	expect(getClientIP(req('10.0.0.1', '10.0.0.2, 192.168.0.1'), UNSET)).toBe('10.0.0.1')
})

test('whitespace and empty entries are tolerated', () => {
	expect(getClientIP(req('::1', `  , ${PUBLIC} ,  `), UNSET)).toBe(PUBLIC)
})

test('array X-Forwarded-For header is flattened', () => {
	expect(getClientIP(req('::1', ['8.8.8.8', PUBLIC]), UNSET)).toBe(PUBLIC)
})

test('missing socket remote address: returns empty string', () => {
	expect(getClientIP(req(undefined, PUBLIC), UNSET)).toBe('')
})

test('trustedProxies: public proxy in CIDR is trusted and X-Forwarded-For is honored', () => {
	expect(getClientIP(req('203.0.113.1', PUBLIC_2), ['203.0.113.0/24'])).toBe(PUBLIC_2)
})

test('trustedProxies: IPv4-mapped IPv6 proxy matches an IPv4 CIDR', () => {
	expect(getClientIP(req('::ffff:203.0.113.1', PUBLIC_2), ['203.0.113.0/24'])).toBe(PUBLIC_2)
})

test('trustedProxies: IPv4-mapped IPv6 proxy still matches an explicit IPv6 CIDR', () => {
	expect(isInCIDR('::ffff:203.0.113.1', ['::ffff:203.0.113.0/120'])).toBe(true)
})

test('trustedProxies: native IPv4 peer does not match an IPv4-mapped IPv6 CIDR', () => {
	expect(isInCIDR('203.0.113.1', ['::ffff:203.0.113.0/120'])).toBe(false)
})

test('trustedProxies: entries in the CIDR are skipped while scanning the chain', () => {
	// 8.8.8.8 is the real client; 203.0.113.1 is a trusted proxy hop inside the CIDR.
	expect(getClientIP(req('203.0.113.2', '8.8.8.8, 203.0.113.1'), ['203.0.113.0/24'])).toBe('8.8.8.8')
})

test('trustedProxies: invalid CIDR entry is ignored, not thrown, and trusts nothing', () => {
	expect(getClientIP(req('::1', PUBLIC), ['not-a-cidr'])).toBe('::1')
})

// Shared network: once proxies are configured, a private peer outside them must not choose its client IP.
const INGRESS = ['10.10.0.0/16']

test('trustedProxies set: private peer outside the list cannot set the client IP via X-Forwarded-For', () => {
	expect(getClientIP(req('10.20.0.7', PUBLIC), INGRESS)).toBe('10.20.0.7')
	expect(getClientIP(req('192.168.1.5', PUBLIC), INGRESS)).toBe('192.168.1.5')
	expect(getClientIP(req('fc00::1', PUBLIC), INGRESS)).toBe('fc00::1')
	expect(getClientIP(req('::ffff:10.20.0.7', PUBLIC), INGRESS)).toBe('::ffff:10.20.0.7')
})

test('trustedProxies set: loopback is not implicitly trusted', () => {
	expect(getClientIP(req('127.0.0.1', PUBLIC), INGRESS)).toBe('127.0.0.1')
	expect(getClientIP(req('::1', PUBLIC), INGRESS)).toBe('::1')
})

test('trustedProxies set: peer inside the list sets the client IP via X-Forwarded-For', () => {
	expect(getClientIP(req('10.10.3.4', PUBLIC), INGRESS)).toBe(PUBLIC)
	expect(getClientIP(req('::ffff:10.10.3.4', PUBLIC), INGRESS)).toBe(PUBLIC)
})

test('trustedProxies set: an untrusted private hop in the chain is the client, not skipped', () => {
	// The trusted ingress saw 10.20.0.7 (another workload) connect to it; that workload is the client.
	expect(getClientIP(req('10.10.3.4', `${PUBLIC}, 10.20.0.7`), INGRESS)).toBe('10.20.0.7')
})

test('trustedProxies set: trusted hops are skipped while scanning the chain', () => {
	expect(getClientIP(req('10.10.3.4', `8.8.8.8, ${PUBLIC}, 10.10.9.9`), INGRESS)).toBe(PUBLIC)
})

test('trustedProxies set: chain made only of trusted hops falls back to the peer', () => {
	expect(getClientIP(req('10.10.3.4', '10.10.9.9'), INGRESS)).toBe('10.10.3.4')
})

test('trustedProxies set to loopback: a local sidecar proxy is trusted only when listed', () => {
	expect(getClientIP(req('127.0.0.6', PUBLIC), ['127.0.0.0/8', '::1/128'])).toBe(PUBLIC)
})
