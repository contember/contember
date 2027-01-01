import { describe, expect, test } from 'bun:test'
import { Acl } from '@contember/schema'
import { c, createSchema } from '../../../src/index.js'

const editor = c.createRole('editor')

type Rule = Parameters<typeof c.Allow<{ title: unknown; category: unknown; cover: unknown; tags: unknown; comments: unknown }, typeof editor>>[1]

const createOperations = (...rules: Rule[]): Acl.EntityPermissions => {
	class Article {
		title = c.stringColumn()
		category = c.manyHasOne(Category, 'articles')
		cover = c.oneHasOne(Cover, 'article')
		tags = c.manyHasMany(Tag, 'articles')
		comments = c.oneHasMany(Comment, 'article')
	}
	rules.forEach(rule => c.Allow(editor, rule)(Article))

	class Category {
		articles = c.oneHasMany(Article, 'category')
	}
	class Cover {
		article = c.oneHasOneInverse(Article, 'cover')
	}
	class Tag {
		articles = c.manyHasManyInverse(Article, 'tags')
	}
	class Comment {
		article = c.manyHasOne(Article, 'comments')
	}
	return createSchema({ editor, Article, Category, Cover, Tag, Comment }).acl.roles.editor.entities.Article
}

const draft = { title: { eq: 'draft' } }
const open = { title: { eq: 'open' } }

describe('link in an ACL definition', () => {
	test('of all relations is the same as none', () => {
		const without = createOperations({ when: draft, update: true })
		expect(createOperations({ when: draft, update: true, link: true })).toStrictEqual(without)
		expect(createOperations({ when: draft, update: true, link: ['category', 'cover'] })).toStrictEqual(without)
		expect(without.operations).not.toHaveProperty('updateExceptLink')
	})

	test('moves the other relations with a key to updateExceptLink', () => {
		expect(createOperations({ update: true, link: ['cover'] }).operations).toStrictEqual({
			update: { title: true, cover: true, tags: true, comments: true },
			updateExceptLink: { category: true },
		})
	})

	test('gives nothing to a field which is not in update', () => {
		expect(createOperations({ update: ['title', 'cover'], link: ['category'] }).operations).toStrictEqual({
			update: { title: true },
			updateExceptLink: { cover: true },
		})
	})

	test('takes nothing from another rule', () => {
		expect(createOperations({ update: ['category'], link: [] }, { update: ['category'] }).operations).toStrictEqual({ update: { category: true } })
		expect(createOperations({ when: draft, update: ['category'], link: [] }, { when: open, update: ['category'] })).toStrictEqual({
			predicates: { title_eq_draft: draft, title_eq_open: open },
			operations: { update: { category: 'title_eq_open' }, updateExceptLink: { category: 'title_eq_draft' } },
		})
	})

	test('of a through rule stays in the through bucket', () => {
		expect(createOperations({ through: true, update: ['title', 'category'], link: [] }).operations).toStrictEqual({
			noRoot: ['update'],
			update: { title: true },
			through: { updateExceptLink: { category: true } },
		})
		expect(createOperations({ update: ['category'], link: [] }, { through: true, update: ['category'] }).operations).toStrictEqual({
			updateExceptLink: { category: true },
			through: { update: { category: true } },
		})
	})

	test('does not change what canUpdate refers to', () => {
		class Cover {
			title = c.stringColumn()
			article = c.oneHasOneInverse(Article, 'cover')
		}
		c.Allow(editor, { when: { article: c.canUpdate('cover') }, update: true })(Cover)
		class Article {
			title = c.stringColumn()
			cover = c.oneHasOne(Cover, 'article')
		}
		c.Allow(editor, { when: draft, update: ['cover'], link: [] })(Article)
		const { predicates } = createSchema({ editor, Article, Cover }).acl.roles.editor.entities.Cover
		expect(Object.values(predicates)).toStrictEqual([{ article: draft }])
	})

	test('is refused without update and with an unknown field', () => {
		expect(() => createOperations({ read: true, link: [] })).toThrow('An ACL definition of entity "Article" has "link" without "update".')
		// @ts-expect-error no such field
		expect(() => createOperations({ update: true, link: ['categry'] })).toThrow(
			'Field "categry" does not exist on entity "Article" in link ACL definition.',
		)
	})
})
