import { qualified }            from './column-reference'
import type { ColumnSelection } from './query'
import type { ProjectionOrder } from './query'
import type { ProjectionQuery } from './query'

export type ProjectionSortContext = {
	alias:     string
	criterion: Readonly<ProjectionOrder>
	orderBy:   readonly Readonly<ProjectionOrder>[]
	project:   (columns: readonly ColumnSelection[]) => ProjectionQuery
	rootId:    string
	table:     unknown
}

export type ProjectionSortPlan = {
	append?:        readonly ProjectionOrder[]
	expression:     string
	hints?:         readonly string[]
	joins?:         readonly string[]
	recursiveCtes?: readonly string[]
}

export type ProjectionSortHandler  = (context: ProjectionSortContext) => ProjectionSortPlan | undefined
export type RegisterProjectionSort = (handler: ProjectionSortHandler) => void

let handlers: ProjectionSortHandler[] | undefined

export function prepareProjectionSort(
	table:       unknown,
	orderBy:     ProjectionOrder[],
	aliasPrefix: string,
	project:     ProjectionSortContext['project']
)
{
	if (!orderBy.length) return undefined
	if (!handlers) {
		// Resolve the public export after composition has installed its replacement.
		const { ProjectionSort } = require('./sql-build') as typeof import('./sql-build')
		const registered         = new Array<ProjectionSortHandler>()
		new ProjectionSort(handler => registered.push(handler))
		handlers = registered
	}
	const registered = handlers
	if (!registered.length) return undefined

	const context = { orderBy, project, rootId: qualified(`${aliasPrefix}t0`, 'id'), table }
	const plans   = orderBy.flatMap((criterion, index) => {
		const property = { ...context, alias: `${aliasPrefix}sort${index}`, criterion }
		for (const handler of registered) {
			const plan = handler(property)
			if (plan) return [{ path: criterion.path, ...plan }]
		}
		return []
	})
	if (!plans.length) return undefined

	const added = new Set(orderBy.map(order => order.path))
	const extra = plans.flatMap(plan => plan.append ?? []).filter(order => {
		if (added.has(order.path)) return false
		added.add(order.path)
		return true
	})
	orderBy.splice((orderBy.at(-1)?.path === 'id') ? orderBy.length - 1 : orderBy.length, 0, ...extra)
	const ctes  = plans.flatMap(plan => plan.recursiveCtes ?? [])
	const hints = new Set(plans.flatMap(plan => plan.hints ?? []))
	const joins = plans.flatMap(plan => plan.joins ?? [])

	return {
		expressions: new Map(plans.map(plan => [plan.path, plan.expression])),
		hints:       hints.size   ? ` /*+ ${[...hints].join(' ')} */`      : '',
		joins:       joins.length ? `\n${joins.join('\n')}`                : '',
		prefix:      ctes.length  ? `WITH RECURSIVE ${ctes.join(',\n')}\n` : ''
	}
}

export class ProjectionSort
{

	constructor(_register: RegisterProjectionSort) {}

}
