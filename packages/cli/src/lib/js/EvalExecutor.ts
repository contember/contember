import { createRequire } from 'node:module'
import { JsExecutor } from './JsExecutor.js'

// The global `require` does not exist in the ESM build.
const nodeRequire = createRequire(import.meta.url)

export class EvalExecutor implements JsExecutor {
	public async execute(code: string): Promise<unknown> {
		const fn = new Function('require', `var module = {}; ((module) => { ${code} })(module); return module`)
		return fn(nodeRequire).exports
	}
}
