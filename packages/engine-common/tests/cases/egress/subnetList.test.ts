import { describe, expect, test } from 'bun:test'
import { AddressFamily, SubnetList } from '../../../src/egress/SubnetList'

describe('SubnetList', () => {
	const matches = (network: string, prefix: number, address: string) => {
		const familyOf = (it: string): AddressFamily => it.includes(':') ? 'ipv6' : 'ipv4'
		const list = new SubnetList()
		list.addSubnet(network, prefix, familyOf(network))
		return list.check(address, familyOf(address))
	}

	test.each<[string, number, string]>([
		['172.16.0.0', 12, '172.31.255.255'],
		['10.1.2.3', 32, '10.1.2.3'],
		['10.1.2.3', 8, '10.9.9.9'],
		['0.0.0.0', 0, '255.255.255.255'],
		['2000::', 3, '3fff:ffff:ffff:ffff:ffff:ffff:ffff:ffff'],
		['fe80::', 10, 'fe80::1%eth0'],
		['::1', 128, '0:0:0:0:0:0:0:1'],
		['1:2:3:4:5:6:7::', 112, '1:2:3:4:5:6:7:8'],
		['127.0.0.0', 8, '::ffff:127.0.0.1'],
		['127.0.0.0', 8, '::FFFF:7f00:1'],
		['::ffff:0:0', 96, '8.8.8.8'],
		['64:ff9b::', 96, '64:ff9b::127.0.0.1'],
	])('%s/%d contains %s', (network, prefix, address) => {
		expect(matches(network, prefix, address)).toBe(true)
	})

	test.each<[string, number, string]>([
		['172.16.0.0', 12, '172.32.0.0'],
		['172.16.0.0', 12, '172.15.255.255'],
		['10.1.2.3', 32, '10.1.2.4'],
		['2000::', 3, '4000::'],
		['::1', 128, '::'],
		['127.0.0.0', 8, '::127.0.0.1'],
		['fe80::', 10, 'fec0::1'],
	])('%s/%d does not contain %s', (network, prefix, address) => {
		expect(matches(network, prefix, address)).toBe(false)
	})
})
