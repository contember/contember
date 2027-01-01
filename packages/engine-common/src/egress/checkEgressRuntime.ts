/**
 * Refuses a runtime on which the guard cannot work: given a custom `lookup`, an https request crashes Bun 1.2, and Bun 1.3
 * verifies the certificate against the resolved address. `bunVersion` is `process.versions.bun`, undefined on Node.
 */
export const checkEgressRuntime = (bunVersion: string | undefined): void => {
	if (bunVersion === undefined) {
		return
	}
	const [major, minor] = bunVersion.split('.').map(Number)
	if (major < 1 || (major === 1 && minor < 4)) {
		throw new Error(`The egress guard (CONTEMBER_EGRESS_GUARD) needs Node.js or Bun 1.4 or newer, this is Bun ${bunVersion}`)
	}
}
