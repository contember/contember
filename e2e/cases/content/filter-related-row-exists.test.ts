import { beforeAll, describe, expect, test } from 'bun:test'
import { createTester } from '../../src/tester'
import { AclDefinition as acl, createSchema, SchemaDefinition as def } from '@contember/schema-definition'

// A condition on a related row may lead back to the row it came from. Such a way back always finds a row, so it must
// neither match an album without photos nor hide one that has no cover.

namespace RelatedRowModel {
	export const orReader = acl.createRole('orReader')
	export const notReader = acl.createRole('notReader')
	export const coverReader = acl.createRole('coverReader')
	export const anyCoverReader = acl.createRole('anyCoverReader')
	const all = [orReader, notReader, coverReader, anyCoverReader]

	@acl.allow(all, { read: true })
	export class Gallery {
		slug = def.stringColumn().notNull().unique()
		albums = def.oneHasMany(Album, 'gallery')
	}

	@acl.allow(orReader, { when: { photos: { or: [{ album: { id: { isNull: true } } }, { isPublic: { eq: true } }] } }, read: true })
	@acl.allow(notReader, { when: { photos: { or: [{ not: { album: { id: { isNull: false } } } }, { isPublic: { eq: true } }] } }, read: true })
	@acl.allow([coverReader, anyCoverReader], { read: true })
	export class Album {
		slug = def.stringColumn().notNull().unique()
		gallery = def.manyHasOne(Gallery, 'albums')
		photos = def.oneHasMany(Photo, 'album')
		cover = def.oneHasOne(Cover, 'album')
	}

	@acl.allow(all, { read: true })
	export class Photo {
		isPublic = def.boolColumn()
		album = def.manyHasOne(Album, 'photos')
		tags = def.manyHasMany(Tag, 'photos')
	}

	@acl.allow(all, { read: true })
	export class Tag {
		photos = def.manyHasManyInverse(Photo, 'tags')
	}

	@acl.allow([orReader, notReader], { read: true })
	@acl.allow(coverReader, { when: { or: [{ album: { id: { isNull: false } } }, { isPublic: { eq: true } }] }, read: true })
	@acl.allow(anyCoverReader, { when: { id: { isNull: false } }, read: true })
	export class Cover {
		text = def.stringColumn()
		isPublic = def.boolColumn()
		album = def.oneHasOneInverse(Album, 'cover')
	}
}

describe.each([{ useExistsInHasManyFilter: true }, { useExistsInHasManyFilter: false }])(
	'a way back to the same row, useExistsInHasManyFilter: $useExistsInHasManyFilter',
	({ useExistsInHasManyFilter }) => {
		let tester: Awaited<ReturnType<typeof createTester>>
		const tokens = new Map<string, string>()

		beforeAll(async () => {
			tester = await createTester({ ...createSchema(RelatedRowModel), settings: { content: { useExistsInHasManyFilter } } })
			for (const role of ['orReader', 'notReader', 'coverReader', 'anyCoverReader']) {
				const email = `related-row-${role.toLowerCase()}-${useExistsInHasManyFilter}-${Date.now()}@example.com`
				const identityId = await tester.tenant.signUp(email)
				tokens.set(role, await tester.tenant.signIn(email))
				await tester.tenant.addProjectMember(identityId, tester.projectSlug, { role, variables: [] })
			}
			const response = await tester(`mutation {
				createGallery(data: { slug: "main", albums: [
					{ create: { slug: "empty" } }
					{ create: { slug: "private", photos: [{ create: { isPublic: false } }], cover: { create: { text: "x" } } } }
					{ create: { slug: "public", photos: [{ create: { isPublic: true, tags: [{ create: {} }] } }], cover: { create: {} } } }
				] }) { ok errorMessage }
			}`).expect(200)
			expect(response.body.data.createGallery).toEqual({ ok: true, errorMessage: null })
		})

		const read = async (role: string, query: string) => {
			const response = await tester(query, { authorizationToken: tokens.get(role) }).expect(200)
			return response.body.data
		}
		const slugs = (...values: string[]) => values.map(slug => ({ slug }))

		test.each(['orReader', 'notReader'])('a rule does not let through an album without photos, %s', async role => {
			expect(await read(role, `{ listAlbum(orderBy: [{ slug: asc }]) { slug } }`)).toEqual({ listAlbum: slugs('public') })
			expect(await read(role, `{ listGallery { albums(orderBy: [{ slug: asc }]) { slug } } }`)).toEqual({
				listGallery: [{ albums: slugs('public') }],
			})
		})

		test.each([
			['a photo that has the album', '{ photos: { album: { id: { isNull: false } } } }', ['private', 'public']],
			['a photo that has no album', '{ photos: { not: { album: { id: { isNull: false } } } } }', []],
			['no photo that has the album', '{ not: { photos: { album: { id: { isNull: false } } } } }', ['empty']],
			['any photo', '{ photos: { id: { not: { in: [] } } } }', ['private', 'public']],
			['a photo with a tag of any photo', '{ photos: { tags: { photos: { id: { not: { in: [] } } } } } }', ['public']],
			['a photo with a tag of no photo', '{ photos: { tags: { not: { photos: { id: { not: { in: [] } } } } } } }', []],
		])('%s', async (_, filter, expected) => {
			expect(await read('coverReader', `{ listAlbum(filter: ${filter}, orderBy: [{ slug: asc }]) { slug } }`)).toEqual({
				listAlbum: slugs(...expected),
			})
			expect(await read('coverReader', `{ listGallery { albums(filter: ${filter}, orderBy: [{ slug: asc }]) { slug } } }`)).toEqual({
				listGallery: [{ albums: slugs(...expected) }],
			})
		})

		test('no cover text, where the rule of the cover always holds', async () => {
			const filter = '{ cover: { text: { isNull: true } } }'
			expect(await read('coverReader', `{ listAlbum(filter: ${filter}, orderBy: [{ slug: asc }]) { slug } }`)).toEqual({
				listAlbum: slugs('empty', 'public'),
			})
			// Further from the queried row, a missing cover does not read as an empty one.
			expect(await read('coverReader', `{ listGallery { albums(filter: ${filter}, orderBy: [{ slug: asc }]) { slug } } }`)).toEqual({
				listGallery: [{ albums: slugs('public') }],
			})
			expect(await read('coverReader', `{ listGallery(filter: { albums: { and: [{ slug: { eq: "empty" } }, ${filter}] } }) { slug } }`)).toEqual({
				listGallery: [],
			})
		})

		test('a rule that only asks whether the cover exists is still a condition', async () => {
			const list = async (filter: string) => {
				const data = await read('anyCoverReader', `{ listAlbum(filter: ${filter}, orderBy: [{ slug: asc }]) { slug } }`)
				return data.listAlbum
			}
			expect(await list('{ not: { cover: { text: { eq: "x" } } } }')).toEqual(slugs('empty'))
			expect(await list('{ cover: { not: { text: { eq: "x" } } } }')).toEqual(slugs('empty'))
			expect(await list('{ cover: { text: { isNull: true } } }')).toEqual(slugs('public'))
		})
	},
)
