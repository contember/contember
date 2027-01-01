import { h } from 'preact'
import { Acl } from '@contember/schema'

const THROUGH_ONLY_TITLE = 'only through a relation'

export const SinglePermission = ({ predicate, value, throughOnly = false, note }: {
	predicate?: Acl.Predicate
	value: string
	throughOnly?: boolean
	note?: string
}) => {
	if (!predicate) {
		return <span class={'bg-red-500 text-white font-semibold px-0.5'}>{value}</span>
	}
	const throughClass = throughOnly ? ' underline decoration-dotted' : ''
	const title =
		[note, predicate === true ? undefined : predicate, throughOnly ? THROUGH_ONLY_TITLE : undefined].filter(it => it !== undefined).join(', ')
		|| undefined
	if (predicate === true) {
		return (
			<span class={'bg-green-600 text-white font-semibold px-0.5' + throughClass} title={title}>
				{value}
			</span>
		)
	}
	return (
		<span
			class={'bg-yellow-400 text-black font-semibold px-0.5' + throughClass}
			title={title}
		>
			{value}
		</span>
	)
}
