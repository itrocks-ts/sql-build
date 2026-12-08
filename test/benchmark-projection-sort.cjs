const assert                               = require('node:assert/strict')
const { mkdtempSync, rmSync, writeFileSync } = require('node:fs')
const { tmpdir }                           = require('node:os')
const { join, resolve }                    = require('node:path')
const { performance }                      = require('node:perf_hooks')
const { isMainThread, parentPort, Worker, workerData } = require('node:worker_threads')

const cases      = ['baseline', 'disabled', 'composed', 'tree']
const iterations = Number(process.env.BENCH_ITERATIONS ?? 20_000)
const rounds     = Number(process.env.BENCH_ROUNDS ?? 8)
const warmup     = Number(process.env.BENCH_WARMUP ?? 10_000)

function buildQueries(mode, baseline, fixture)
{
	if ((mode === 'composed') || (mode === 'tree')) {
		require('@itrocks/compose').compose(__dirname, {
			'@itrocks/sql-build:ProjectionSort': '@itrocks/tree-property/mysql-sort:MysqlSort'
		})
	}
	const { File }                        = require('@itrocks/class-file')
	const { Representative }              = require('@itrocks/class-view')
	const { bindSqlJoins }                 = require('@itrocks/framework/sql-relationships')
	const { toColumn }                    = require('@itrocks/rename')
	const { like }                        = require('@itrocks/sql-functions')
	const { Store }                       = require('@itrocks/store')
	const { Select, sqlBuildDependsOn } = require(mode === 'baseline' ? baseline : '@itrocks/sql-build')
	const { Ticket }                      = require(fixture)
	File(fixture)(Ticket)
	Representative('number', 'subject')(Ticket)
	Store('ticket')(Ticket)
	if (mode === 'tree') require('@itrocks/tree-property').Tree('parent')(Ticket.prototype, 'treePath')
	bindSqlJoins()
	sqlBuildDependsOn({ columnOf: property => toColumn(property.name) })

	const columns = ['treePath', 'description', { path: 'parent', objectFields: ['number', 'subject'] }]
	const where   = { subject: like('%example%') }
	const options = {
		limit: 50, offset: 100,
		orderBy: [{ path: 'description', descending: true }, { path: 'treePath' }, { path: 'number', descending: true }]
	}
	const build   = () => new Select(Ticket, columns, where, options).buildProjection()
	const sample  = build()
	assert.equal(sample.sql.startsWith('WITH RECURSIVE '), mode === 'tree')

	for (let index = 0; index < warmup; index ++) build()
	let   checksum = 0
	const start    = performance.now()
	for (let index = 0; index < iterations; index ++) checksum += build().sql.length
	const micros = (performance.now() - start) * 1_000 / iterations
	assert.equal(checksum, sample.sql.length * iterations)
	return { micros, sql: sample.sql, values: sample.values }
}

function quantile(samples, fraction)
{
	const ordered  = samples.toSorted((left, right) => left - right)
	const position = (ordered.length - 1) * fraction
	const lower    = Math.floor(position)
	return ordered[lower] + (ordered[Math.ceil(position)] - ordered[lower]) * (position - lower)
}

async function run(baseline)
{
	for (const value of [iterations, rounds, warmup]) assert.ok(Number.isSafeInteger(value) && (value > 0))
	const directory = mkdtempSync(join(tmpdir(), 'sql-build-benchmark-'))
	const fixture   = join(directory, 'ticket.cjs')
	const samples   = Object.fromEntries(cases.map(mode => [mode, []]))
	let   original

	try {
		writeFileSync(fixture, 'exports.Ticket = class Ticket {}\n')
		writeFileSync(join(directory, 'ticket.d.ts'), `import type { Binary } from '@itrocks/property-type'
export declare class Ticket {
	description: string
	number?: string
	parent?: Ticket
	subject: string
	treePath?: Binary
}
`)
		for (let round = 0; round < rounds; round ++) {
			for (let index = 0; index < cases.length; index ++) {
				const mode   = cases[(round + index) % cases.length]
				const result = await sample(mode, baseline, fixture)
				original ??= result
				if (mode !== 'tree') assert.equal(result.sql, original.sql)
				assert.deepEqual(result.values, original.values)
				samples[mode].push(result.micros)
			}
			console.log(`Round ${round + 1} (µs/query)`, Object.fromEntries(
				cases.map(mode => [mode, Number(samples[mode].at(-1).toFixed(2))])
			))
		}
	}
	finally {
		rmSync(directory, { recursive: true, force: true })
	}

	const baselineMedian = quantile(samples.baseline, 0.5)
	console.table(cases.map(mode => {
		const measurements = samples[mode]
		const median       = quantile(measurements, 0.5)
		return {
			case:         mode,
			'median µs':  median.toFixed(2),
			'p25 µs':     quantile(measurements, 0.25).toFixed(2),
			'p75 µs':     quantile(measurements, 0.75).toFixed(2),
			'Δ µs':       (median - baselineMedian).toFixed(2),
			'Δ %':        (100 * (median / baselineMedian - 1)).toFixed(1)
		}
	}))
}

function sample(mode, baseline, fixture)
{
	return new Promise((resolve, reject) => {
		const worker = new Worker(__filename, { workerData: { mode, baseline, fixture } })
		let   result
		worker.once('message', message => { result = message })
		worker.once('error', reject)
		worker.once('exit', code => {
			if (code || !result) reject(new Error(`${mode} benchmark worker exited with status ${code}`))
			else resolve(result)
		})
	})
}

if (isMainThread) {
	assert.ok(process.argv[2], 'Pass the compiled baseline sql-build.js as the first argument')
	run(resolve(process.argv[2])).catch(error => {
		console.error(error)
		process.exitCode = 1
	})
}
else {
	const { mode, baseline, fixture } = workerData
	parentPort.postMessage(buildQueries(mode, baseline, fixture))
}
