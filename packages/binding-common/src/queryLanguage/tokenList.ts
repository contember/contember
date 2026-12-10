export namespace TokenRegExps {
	export const entityIdentifier = /[A-Z_]\w*/
	export const identifier = /[a-zA-Z_]\w*/

	export const dotSeparatedIdentifier = /^[a-zA-Z_]\w*(?:\.[a-zA-Z_]\w*)*$/
}
