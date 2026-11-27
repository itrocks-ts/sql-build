import { AND }                from '@itrocks/sql-functions'
import { isNotNull }          from '@itrocks/sql-functions'
import { isNull }             from '@itrocks/sql-functions'
import { LogicalFunction }    from '@itrocks/sql-functions'
import { OR }                 from '@itrocks/sql-functions'
import { SqlFunction }        from '@itrocks/sql-functions'
import { Join }               from '@itrocks/sql-join'
import { JoinMode }           from '@itrocks/sql-join'
import { Joins }              from '@itrocks/sql-join'
import { RelationshipGraph }  from '@itrocks/sql-join'
import { columnReferenceSql } from './column-reference'
import { qualified }          from './column-reference'
import { depends }            from './dependencies'
import { graphReference }     from './graph-reference'
import { ProjectionError }    from './projection-error'
import { SqlQuery }           from './query'
import { WhereConditions }    from './query'

type Scope<T, C> = {
	children: Map<string, Scope<T, C>>
	conditions: [string, unknown][]
	joins: Join<T | undefined, C>[]
}

function checksNull(value: unknown): boolean
{
	return value instanceof SqlFunction && (value.name === isNull.name || value.name === isNotNull.name)
}

export class Where<TableDefinition = unknown, ColumnDefinition = unknown>
{

	readonly conditions: WhereConditions
	readonly joins:      Joins<TableDefinition, ColumnDefinition>

	constructor(
		tableDefinition: TableDefinition,
		conditions:      WhereConditions = {},
		joins = new Joins<TableDefinition, ColumnDefinition>(tableDefinition)
	)
	{
		this.conditions = conditions
		this.joins      = joins
	}

	build(): SqlQuery
	{
		const values: unknown[] = []
		const sql = this.logical(
			this.conditions, 'AND', (path, value) => {
				const join = checksNull(value) ? this.joins.add(path) : null
				if (!join) return this.predicate(columnReferenceSql(this.joins, path), value, values)
				const column = join.rightColumn === 'id' && join.leftColumn !== 'id'
					? qualified(join.leftAlias, join.leftColumn)
					: qualified(join.rightAlias, 'id')
				return this.predicate(column, value, values)
			}
		)
		if ((this.conditions[AND] !== undefined) || (this.conditions[OR] !== undefined)) {
			for (const join of this.joins.getOrderedJoins()) {
				join.mode = JoinMode.left
			}
		}
		return {
			sql: sql ? `WHERE ${sql.startsWith('(') ? sql.slice(1, -1) : sql}` : '',
			values
		}
	}

	buildGraph(graph: RelationshipGraph<TableDefinition, ColumnDefinition>, rootIds?: readonly unknown[])
		: SqlQuery & { joins: readonly Join<TableDefinition | undefined, ColumnDefinition>[] }
	{
		const logical = (this.conditions[AND] !== undefined) || (this.conditions[OR] !== undefined)
		const root: Scope<TableDefinition, ColumnDefinition> = { children: new Map(), conditions: [], joins: [] }
		const scopes = new Map<string, Scope<TableDefinition, ColumnDefinition>>([['', root]])
		for (const node of graph.getPaths().values()) {
			const parent = scopes.get(node.parentPath) ?? root
			if (node.multiplicity === 'unknown') throw new ProjectionError('unsupported-selection', node.path)
			if (node.relationship?.multiplicity === 'many') {
				// A link row alone is not a related object: its target must exist inside this scope.
				const joins = node.joins.map(join => new Join({ ...join, mode: JoinMode.inner }))
				const scope = { children: new Map(), conditions: [], joins }
				parent.children.set(node.path, scope)
				scopes.set(node.path, scope)
			}
			else {
				parent.joins.push(...node.joins.map(
					join => logical ? new Join({ ...join, mode: JoinMode.left }) : join)
				)
				scopes.set(node.path, parent)
			}
		}
		const values: unknown[] = []
		const scoped = (conditions: WhereConditions): string => {
			for (const scope of new Set(scopes.values())) {
				scope.conditions = []
			}
			for (const [path, value] of Object.entries(conditions)) {
				const reference  = graphReference(graph, path)
				const scope      = reference.node ? scopes.get(reference.node.path)! : root
				const relation   = reference.node?.relationship
				const foreignKey = checksNull(value) && !path.endsWith('.id') && relation?.multiplicity === 'one'
					&& !relation.through && relation.rightColumn === 'id' && relation.leftColumn !== 'id'
				const column = foreignKey ? qualified(reference.node!.joins[0].leftAlias, relation.leftColumn) : reference.sql
				scope.conditions.push([column, value])
			}
			const render = (scope: Scope<TableDefinition, ColumnDefinition>): string[] => {
				const parts = scope.conditions.map(([column, value]) => this.predicate(column, value, values))
				for (const child of scope.children.values()) {
					const conditions = render(child)
					if (!conditions.length) continue
					const [first, ...joins] = child.joins
					conditions.unshift(`${first.leftSql()} = ${first.rightSql()}`)
					const from = `${depends.quoteIdentifier(first.rightTable)} AS ${depends.quoteIdentifier(first.rightAlias)}`
					parts.push(`EXISTS (SELECT 1 FROM ${from}`
						+ joins.map(join => `\n${join.toSql()}`).join('') + `\nWHERE ${conditions.join(' AND ')})`)
				}
				return parts
			}
			return render(root).join(' AND ')
		}
		const sql   = this.logical(this.conditions, 'AND', (path, value) => scoped({ [path]: value }), scoped)
		const parts = sql ? [sql] : []
		if (rootIds !== undefined) {
			const ids = [...new Set(rootIds)]
			const placeholders = ids.map(id => {
				values.push(id)
				return depends.placeholderOf(values.length)
			})
			parts.push(ids.length ? `${graphReference(graph, 'id').sql} IN (${placeholders.join(', ')})` : '1 = 0')
		}
		return { joins: root.joins, sql: parts.length ? `WHERE ${parts.join(' AND ')}` : '', values }
	}

	private join(parts: string[], operator: 'AND' | 'OR'): string
	{
		if (!parts.length) return ''
		return (parts.length === 1)
			? parts[0]
			: `(${parts.join(` ${operator} `)})`
	}

	private logical(
		conditions: WhereConditions,
		operator: 'AND' | 'OR',
		predicate: (path: string, value: unknown) => string,
		conjunction?: (conditions: WhereConditions) => string
	): string
	{
		const flat  = (conjunction && (operator === 'AND')) ? conjunction(conditions) : undefined
		const parts = (flat === undefined)
			? Object.entries(conditions).map(([path, value]) => predicate(path, value))
			: (flat ? [flat] : [])
		for (const key of [AND, OR] as const) {
			const group = conditions[key]
			if (group === undefined) continue
			const mode = (key === AND) ? 'AND' : 'OR'
			const sql  = Array.isArray(group)
				? this.join(group.map(child => this.logical(child, 'AND', predicate, conjunction)), mode)
				: this.logical(group as WhereConditions, mode, predicate, conjunction)
			parts.push(sql || ((mode === 'AND') ? '1 = 1' : '1 = 0'))
		}
		return this.join(parts, operator)
	}

	private predicate(column: string, value: unknown, values: unknown[]): string
	{
		if (value instanceof LogicalFunction) {
			return this.join(value.operands.map(operand => this.predicate(column, operand, values)), value.operator)
				|| ((value.operator === 'AND') ? '1 = 1' : '1 = 0')
		}
		if (Array.isArray(value)) {
			if (!value.length) return '1 = 0'
			const placeholders = value.map(operand => {
				values.push(operand)
				return depends.placeholderOf(values.length)
			})
			return `${column} IN (${placeholders.join(', ')})`
		}
		if (value === null) return `${column} IS NULL`
		if (value instanceof SqlFunction) {
			const query = value.build(depends.placeholderOf, values.length)
			values.push(...query.values)
			return column + query.sql
		}
		values.push(value)
		return `${column} = ${depends.placeholderOf(values.length)}`
	}

	toSql(): string
	{
		return this.build().sql
	}

	toString(): string
	{
		return this.toSql()
	}

}
