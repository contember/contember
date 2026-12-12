import { MembershipMatcher } from '@contember/engine-tenant-api'
import * as Typesafe from '@contember/typesafe'
import { Acl } from '@contember/schema'
import { HttpErrorResponse } from '../common/index.js'
import { ProjectMembershipFetcher } from './ProjectMembershipFetcher.js'
import { MembershipResolver, ParsedMembership } from '@contember/schema-utils'

const assumeMembershipHeader = 'x-contember-assume-membership'

interface HttpRequest {
	body?: unknown
	get(header: string): string
}

export class ProjectMembershipResolver {
	constructor(
		private readonly debug: boolean,
		private readonly projectMembershipFetcher: ProjectMembershipFetcher,
	) {
	}

	public async resolveMemberships({ request, acl, projectSlug, identity, forcePrimary = false }: {
		acl: Acl.Schema
		request: HttpRequest
		projectSlug: string
		identity: { identityId: string; personId?: string; roles?: readonly string[] }
		/** Read stored memberships from the tenant primary instead of its read replica. */
		forcePrimary?: boolean
	}): Promise<{ effective: readonly ParsedMembership[]; fetched: readonly Acl.Membership[] }> {
		const explicitMemberships = await this.projectMembershipFetcher.fetchMemberships(projectSlug, {
			id: identity.identityId,
			roles: identity.roles,
		}, { forcePrimary })

		const implicitRoles = Object.entries(acl.roles).filter(([, role]) => role.implicit).map(([name]) => name)

		const throwNotAllowed = () => {
			const errorMessage = this.debug
				? `You are not allowed to access project ${projectSlug}`
				: `Project ${projectSlug} NOT found`
			throw new HttpErrorResponse(404, errorMessage)
		}

		if (explicitMemberships.length === 0 && implicitRoles.length === 0) {
			throwNotAllowed()
		}

		const membershipResolver = new MembershipResolver()

		const assumedMemberships = this.readAssumedMemberships(request)
		if (assumedMemberships !== null) {
			if (assumedMemberships.length === 0) {
				throwNotAllowed()
			}

			const parsedMemberships = membershipResolver.resolve(acl, assumedMemberships, identity, true)
			if (parsedMemberships.errors.length > 0) {
				throw new HttpErrorResponse(
					400,
					`Invalid memberships in ${assumeMembershipHeader} header:\n`
						+ parsedMemberships.errors.map(it => JSON.stringify(it)).join('\n'),
				)
			}
			this.verifyAssumedRoles(explicitMemberships, acl, assumedMemberships)

			return { effective: parsedMemberships.memberships, fetched: explicitMemberships }
		}

		const explicitProjectRoles = explicitMemberships.map(it => it.role)
		const implicitMemberships = implicitRoles
			.filter(it => !explicitProjectRoles.includes(it))
			.map((role): Acl.Membership => ({ role, variables: [] }))

		return {
			// intentionally ignoring validation errors of stored memberships
			effective: membershipResolver.resolve(acl, [...explicitMemberships, ...implicitMemberships], identity, false).memberships,
			fetched: explicitMemberships,
		}
	}

	private readAssumedMemberships(req: HttpRequest): null | readonly Acl.Membership[] {
		const value = this.readAssumeMembershipJson(req)
		if (value === null) {
			return null
		}
		try {
			return assumeMembershipValueType(value).memberships
		} catch (e) {
			throw new HttpErrorResponse(400, `Invalid format of "assume membership": ${e instanceof Error ? e.message : String(e)}`)
		}
	}

	private readAssumeMembershipJson(req: HttpRequest): unknown {
		if (typeof req.body === 'object' && req.body !== null && 'assumeMembership' in req.body) {
			return req.body.assumeMembership
		}
		const value = req.get(assumeMembershipHeader).trim()
		if (value === '') {
			return null
		}
		try {
			return JSON.parse(value)
		} catch {
			throw new HttpErrorResponse(400, `Invalid JSON in ${assumeMembershipHeader} header`)
		}
	}

	private verifyAssumedRoles(explicitMemberships: readonly Acl.Membership[], acl: Acl.Schema, assumedMemberships: readonly Acl.Membership[]) {
		// A stored membership whose role the ACL no longer defines grants nothing, so it may assume nothing either.
		const membershipMatcher = new MembershipMatcher(explicitMemberships.map(it => ({
			...it,
			matchRule: Object.hasOwn(acl.roles, it.role) ? acl.roles[it.role].content?.assumeMembership ?? {} : {},
		})))

		for (const assumed of assumedMemberships) {
			if (!membershipMatcher.matches(assumed)) {
				throw new HttpErrorResponse(403, `You are not allow to assume membership ${JSON.stringify(assumed)}`)
			}
		}
	}
}

const assumeMembershipValueType = Typesafe.object({
	memberships: Typesafe.array(
		Typesafe.object({
			role: Typesafe.string,
			variables: Typesafe.array(
				Typesafe.object({
					name: Typesafe.string,
					values: Typesafe.array(Typesafe.string),
				}),
			),
		}),
	),
})
