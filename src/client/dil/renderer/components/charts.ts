/**
 * Charts, drawn as SVG with no library.
 *
 * Accepts both dialects:
 *   legacy  — `data=[{label,value}]`              (hand-written demos)
 *   shimmed — `data` + `series[]` + `xAxis.dataKey` (what `<Chart content>` lowers to)
 *
 * The SVG is laid out in real pixels (measured container width), so text and strokes
 * are never stretched; a ResizeObserver redraws on width changes.
 *
 * A chart is **patched, never rebuilt**. Every bar, point, line and slice is one DOM
 * node for the life of the view, and a revision only moves its geometry attributes —
 * so dragging a slider from 5 to 50 is one node travelling between two heights, not
 * fifty fresh nodes each replaying `dil-grow` from zero. The entry animation is
 * therefore attached to a node at creation and dropped when it finishes; leaving it
 * on the class would re-arm itself on every revision and read as a flicker.
 *
 * The parts that carry no motion — grid lines, axis labels, legend — are still
 * rebuilt, but only when what they say changes, so a data revision touches nothing
 * but the marks.
 *
 * Two host-side adjustments: the observer comes from the view's own window (a
 * `ResizeObserver` from another realm throws on a node it does not know), and it is
 * disconnected through the patcher's teardown list, because in a long conversation a
 * view is destroyed far more often than a page is closed.
 * @module dsh-intelligent-ui/client/dil/renderer/components/charts
 */

import type { DilContext, DilHandle, DilProps } from '../../types.ts'
import { applyCommon, currentDocument, currentWindow, el } from '../dom.ts'

/** SVG namespace; `createElement` would produce inert HTML elements. */
const NS = 'http://www.w3.org/2000/svg'

const PALETTE: readonly string[] = [
	'var(--dil-chart-1)',
	'var(--dil-chart-2)',
	'var(--dil-chart-3)',
	'var(--dil-chart-4)',
	'var(--dil-chart-5)'
]

/** One data series, normalized out of whatever dialect the model wrote. */
interface DilSeries {
	dataKey: string
	type?: string
	label?: string
	valuePrefix?: string
	valueSuffix?: string
}

function fmtNumber(value: unknown): string {
	const n = Number(value)
	if (!Number.isFinite(n)) return String(value ?? '')
	const abs = Math.abs(n)
	if (abs >= 1e8) return (n / 1e8).toFixed(1).replace(/\.0$/u, '') + '亿'
	if (abs >= 1e4) return (n / 1e4).toFixed(1).replace(/\.0$/u, '') + '万'
	return n.toLocaleString('en-US', { maximumFractionDigits: 2 })
}

function fmtValue(value: unknown, series: DilSeries): string {
	return (series.valuePrefix ?? '') + fmtNumber(value) + (series.valueSuffix ?? '')
}

/** "Nice" axis ticks: 4–6 steps of 1/2/2.5/5 × 10^k covering [lo, hi]. */
function niceTicks(low: number, high: number): number[] {
	const lo = low
	let hi = high
	if (lo === hi) hi = lo + 1
	const raw = (hi - lo) / 4
	const magnitude = 10 ** Math.floor(Math.log10(raw))
	const step = [1, 2, 2.5, 5, 10].map((multiple) => multiple * magnitude).find((candidate) => candidate >= raw) ?? raw
	const start = Math.floor(lo / step) * step
	const ticks: number[] = []
	for (let tick = start; tick <= hi + step * 1e-9; tick += step) ticks.push(Number(tick.toFixed(10)))
	const last = ticks[ticks.length - 1]
	if (last !== undefined && last < hi) ticks.push(last + step)
	return ticks
}

function normalizeSeries(entry: unknown, fallbackType: unknown): DilSeries {
	const source = (entry ?? {}) as Record<string, unknown>
	const dataKey = source.dataKey ?? source.key ?? 'value'
	return {
		dataKey: String(dataKey),
		type: source.type === undefined ? (fallbackType === undefined ? undefined : String(fallbackType)) : String(source.type),
		...(source.label === undefined ? {} : { label: String(source.label) }),
		...(source.valuePrefix === undefined ? {} : { valuePrefix: String(source.valuePrefix) }),
		...(source.valueSuffix === undefined ? {} : { valueSuffix: String(source.valueSuffix) })
	}
}

/** Normalize the two accepted data dialects into rows, series and the x key. */
function model(props: DilProps): { rows: DilProps[]; series: DilSeries[]; xKey: string } {
	const rows: DilProps[] = Array.isArray(props.data) ? (props.data as DilProps[]) : []
	const raw = Array.isArray(props.series) && props.series.length > 0
		? (props.series as unknown[])
		: [{ dataKey: 'value', type: props.type || 'bar' }]
	const series = raw.map((entry) => normalizeSeries(entry, props.type || 'bar'))
	let xKey = props.xAxis && typeof props.xAxis === 'object'
		? (props.xAxis as { dataKey?: unknown }).dataKey
		: typeof props.xAxis === 'string' ? props.xAxis : null
	if (!xKey) xKey = rows[0] && rows[0].label != null ? 'label' : 'name'
	return { rows, series, xKey: String(xKey) }
}

/** Create one SVG element in the view's document. */
function svg<K extends keyof SVGElementTagNameMap>(tag: K): SVGElementTagNameMap[K] {
	return currentDocument().createElementNS(NS, tag) as SVGElementTagNameMap[K]
}

/** One keyed mark: the identity that survives a revision. */
interface Keyed {
	key: string
}

/**
 * A layer of keyed marks: pulled from the map when the key comes back, created on
 * first sight, removed when the key disappears. Order is append-only — SVG marks here
 * never overlap, so paint order does not need to be restated.
 */
class Layer<S extends Keyed> {
	private readonly nodes = new Map<string, Element>()

	constructor(
		private readonly parent: Element,
		private readonly create: () => Element,
		private readonly paint: (node: Element, shape: S, entering: boolean) => void
	) {}

	apply(shapes: readonly S[]): void {
		const seen = new Set<string>()
		for (const shape of shapes) {
			seen.add(shape.key)
			let node = this.nodes.get(shape.key)
			const entering = node === undefined
			if (node === undefined) {
				node = this.create()
				node.setAttribute('data-dil-key', shape.key)
				this.nodes.set(shape.key, node)
				this.parent.appendChild(node)
			}
			this.paint(node, shape, entering)
		}
		for (const [key, node] of [...this.nodes]) {
			if (seen.has(key)) continue
			node.remove()
			this.nodes.delete(key)
		}
	}
}

/** Replace a mark's tooltip without churning the node. */
function setTitle(node: Element, text: string): void {
	let title: Element | undefined
	for (const child of node.children) {
		if (child.tagName === 'title') {
			title = child
			break
		}
	}
	if (title === undefined) {
		title = svg('title')
		node.insertBefore(title, node.firstChild)
	}
	if (title.textContent !== text) title.textContent = text
}

/** Play the grow-in once, on the node that was just created. */
function enter(node: Element): void {
	node.classList.add('dil-chart-bar-enter')
	node.addEventListener('animationend', () => { node.classList.remove('dil-chart-bar-enter') }, { once: true })
}

interface BarShape {
	key: string
	x: number
	y: number
	w: number
	h: number
	tone: string
	tip: string
}

interface LineShape {
	key: string
	d: string
	tone: string
}

interface DotShape {
	key: string
	cx: number
	cy: number
	tone: string
	tip: string
}

function paintBar(node: Element, bar: BarShape, entering: boolean): void {
	node.setAttribute('class', 'dil-chart-bar')
	node.setAttribute('x', bar.x.toFixed(1))
	node.setAttribute('y', bar.y.toFixed(1))
	node.setAttribute('width', bar.w.toFixed(1))
	node.setAttribute('height', bar.h.toFixed(1))
	node.setAttribute('rx', '4')
	node.setAttribute('fill', bar.tone)
	setTitle(node, bar.tip)
	if (entering) enter(node)
}

function paintLine(node: Element, line: LineShape, entering: boolean): void {
	node.setAttribute('class', 'dil-chart-line')
	node.setAttribute('d', line.d)
	node.setAttribute('fill', 'none')
	node.setAttribute('stroke', line.tone)
	if (entering) node.setAttribute('data-dil-fresh', '')
}

function paintDot(node: Element, dot: DotShape, entering: boolean): void {
	node.setAttribute('class', 'dil-chart-dot')
	node.setAttribute('cx', dot.cx.toFixed(1))
	node.setAttribute('cy', dot.cy.toFixed(1))
	node.setAttribute('r', '3.5')
	node.setAttribute('fill', dot.tone)
	setTitle(node, dot.tip)
	if (entering) node.setAttribute('data-dil-fresh', '')
}

function drawTicks(layer: Element, ticks: readonly number[], y: (value: number) => number, w: number, pad: { l: number; r: number }): void {
	layer.replaceChildren()
	for (const tick of ticks) {
		const line = svg('line')
		line.setAttribute('x1', String(pad.l))
		line.setAttribute('x2', String(w - pad.r))
		line.setAttribute('y1', y(tick).toFixed(1))
		line.setAttribute('y2', y(tick).toFixed(1))
		line.setAttribute('class', tick === 0 ? 'dil-chart-grid dil-chart-zero' : 'dil-chart-grid')
		const label = svg('text')
		label.setAttribute('x', String(pad.l - 8))
		label.setAttribute('y', y(tick).toFixed(1))
		label.setAttribute('class', 'dil-chart-axis')
		label.setAttribute('text-anchor', 'end')
		label.setAttribute('dominant-baseline', 'middle')
		label.textContent = fmtNumber(tick)
		layer.append(line, label)
	}
}

function drawAxis(layer: Element, rows: readonly DilProps[], xKey: string, x: (index: number) => number, height: number, stride: number): void {
	layer.replaceChildren()
	for (let index = 0; index < rows.length; index += 1) {
		if (index % stride) continue
		const label = svg('text')
		label.setAttribute('x', x(index).toFixed(1))
		label.setAttribute('y', String(height - 8))
		label.setAttribute('class', 'dil-chart-axis')
		label.setAttribute('text-anchor', 'middle')
		label.textContent = String(rows[index]?.[xKey] ?? '')
		layer.append(label)
	}
}

function drawLegend(node: HTMLElement, series: readonly DilSeries[]): void {
	node.replaceChildren()
	if (series.length < 2 && !series[0]?.label) return
	series.forEach((entry, index) => {
		const item = currentDocument().createElement('span')
		const swatch = currentDocument().createElement('i')
		swatch.style.background = PALETTE[index % PALETTE.length]!
		item.append(swatch, currentDocument().createTextNode(entry.label ?? entry.dataKey))
		node.append(item)
	})
}

/** What a chart factory exposes to the handle wrapper. */
interface ChartView {
	node: HTMLElement
	render(props: DilProps, width: number): void
}

function cartesianView(): ChartView {
	const node = el('div', 'dil-chart')
	const legend = el('div', 'dil-chart-legend')
	const svgNode = svg('svg')
	svgNode.setAttribute('class', 'dil-chart-svg')
	svgNode.setAttribute('role', 'img')
	const tickLayer = svg('g')
	const axisLayer = svg('g')
	const markLayer = svg('g')
	svgNode.append(tickLayer, axisLayer, markLayer)
	node.append(legend, svgNode)

	let legendKey = ''
	let tickKey = ''
	let axisKey = ''

	const bars = new Layer<BarShape>(markLayer, () => svg('rect'), paintBar)
	const lines = new Layer<LineShape>(markLayer, () => svg('path'), paintLine)
	const dots = new Layer<DotShape>(markLayer, () => svg('circle'), paintDot)

	function render(props: DilProps, width: number): void {
		const { rows, series, xKey } = model(props)
		const height = typeof props.height === 'number' ? props.height : 220
		const w = Math.max(240, width)
		const pad = { l: 48, r: 12, t: 12, b: 28 }
		const plotW = w - pad.l - pad.r
		const plotH = height - pad.t - pad.b

		svgNode.setAttribute('width', String(w))
		svgNode.setAttribute('height', String(height))
		svgNode.setAttribute('viewBox', `0 0 ${w} ${height}`)

		const values = rows.flatMap((row) => series.map((entry) => Number(row[entry.dataKey]))).filter(Number.isFinite)
		const ticks = niceTicks(Math.min(0, ...values), Math.max(0, ...values, 1))
		const lo = ticks[0] ?? 0
		const hi = ticks[ticks.length - 1] ?? 1
		const y = (value: number): number => pad.t + plotH - ((value - lo) / (hi - lo || 1)) * plotH
		const band = plotW / Math.max(1, rows.length)
		const x = (index: number): number => pad.l + band * index + band / 2

		// Chrome carries no motion: rebuild it, but only when its text changes.
		const nextTickKey = `${w}x${height}:${ticks.join(',')}`
		if (nextTickKey !== tickKey) {
			tickKey = nextTickKey
			drawTicks(tickLayer, ticks, y, w, pad)
		}
		const stride = Math.max(1, Math.ceil((rows.length * 64) / plotW))
		const nextAxisKey = `${rows.length}:${xKey}:${stride}:${rows.map((row) => String(row[xKey])).join('|')}`
		if (nextAxisKey !== axisKey) {
			axisKey = nextAxisKey
			drawAxis(axisLayer, rows, xKey, x, height, stride)
		}
		const nextLegendKey = series.length > 1 || series[0]?.label
			? series.map((entry) => `${entry.dataKey}|${entry.label ?? ''}`).join('~')
			: ''
		if (nextLegendKey !== legendKey) {
			legendKey = nextLegendKey
			drawLegend(legend, series)
		}

		// Marks are patched in place, which is what makes a revision animate.
		const barShapes: BarShape[] = []
		const lineShapes: LineShape[] = []
		const dotShapes: DotShape[] = []
		const barSeries = series.filter((entry) => (entry.type ?? 'bar') === 'bar')
		const barW = Math.max(4, Math.min(40, (band * 0.64) / Math.max(1, barSeries.length)))
		series.forEach((entry, seriesIndex) => {
			const tone = PALETTE[seriesIndex % PALETTE.length]!
			const tip = (row: DilProps, value: unknown): string =>
				`${String(row[xKey])} · ${entry.label ?? entry.dataKey}：${fmtValue(value, entry)}`
			if ((entry.type ?? 'bar') === 'line' || entry.type === 'scatter') {
				const points = rows.map((row, index) => [x(index), y(Number(row[entry.dataKey]) || 0)] as const)
				if (entry.type !== 'scatter') {
					const d = points.map(([px, py], index) => `${index ? 'L' : 'M'}${px.toFixed(1)} ${py.toFixed(1)}`).join('')
					lineShapes.push({ key: `l${seriesIndex}`, d, tone })
				}
				if (props.showDots !== false || entry.type === 'scatter') {
					rows.forEach((row, index) => {
						const point = points[index]!
						dotShapes.push({
							key: `d${seriesIndex}:${index}`,
							cx: point[0],
							cy: point[1],
							tone,
							tip: tip(row, row[entry.dataKey])
						})
					})
				}
				return
			}
			const barIndex = barSeries.indexOf(entry)
			rows.forEach((row, index) => {
				const value = Number(row[entry.dataKey]) || 0
				const bx = x(index) - (barW * barSeries.length) / 2 + barIndex * barW + 1
				const top = y(Math.max(value, 0))
				const h = Math.max(1, y(Math.min(value, 0)) - top)
				barShapes.push({ key: `b${seriesIndex}:${index}`, x: bx, y: top, w: barW - 2, h, tone, tip: tip(row, value) })
			})
		})
		bars.apply(barShapes)
		lines.apply(lineShapes)
		dots.apply(dotShapes)
	}

	return { node, render }
}

interface SliceShape {
	key: string
	d: string
	tone: string
	tip: string
}

interface PieRow {
	key: string
	label: string
	value: number
	pct: number
	tone: string
}

function paintSlice(node: Element, slice: SliceShape, entering: boolean): void {
	node.setAttribute('class', 'dil-chart-slice')
	node.setAttribute('d', slice.d)
	node.setAttribute('fill', slice.tone)
	node.setAttribute('fill-rule', 'evenodd')
	setTitle(node, slice.tip)
	if (entering) node.setAttribute('data-dil-fresh', '')
}

function paintPieRow(node: Element, row: PieRow, entering: boolean): void {
	if (entering) {
		node.append(
			currentDocument().createElement('i'),
			currentDocument().createElement('span'),
			currentDocument().createElement('b'),
			currentDocument().createElement('em')
		)
	}
	const [swatch, label, value, pct] = [...node.children] as [HTMLElement, HTMLElement, HTMLElement, HTMLElement]
	swatch.style.background = row.tone
	label.textContent = row.label
	value.textContent = fmtNumber(row.value)
	pct.textContent = `${row.pct}%`
}

function pieView(): ChartView {
	const node = el('div', 'dil-pie')
	const svgNode = svg('svg')
	svgNode.setAttribute('viewBox', '0 0 160 160')
	svgNode.setAttribute('width', '160')
	svgNode.setAttribute('height', '160')
	svgNode.setAttribute('role', 'img')
	const markLayer = svg('g')
	svgNode.append(markLayer)
	const legendBox = el('div', 'dil-pie-legend')
	node.append(svgNode, legendBox)

	const slices = new Layer<SliceShape>(markLayer, () => svg('path'), paintSlice)
	const rowsLayer = new Layer<PieRow>(legendBox, () => currentDocument().createElement('div'), paintPieRow)

	function render(props: DilProps): void {
		const rows: DilProps[] = Array.isArray(props.data) ? (props.data as DilProps[]) : []
		const valueKey = (Array.isArray(props.series) && (props.series as { dataKey?: unknown }[])[0]?.dataKey) || 'value'
		const nameKey = typeof props.xAxis === 'string' ? props.xAxis : rows[0] && rows[0].label != null ? 'label' : 'name'
		const items = rows.map((row) => ({
			label: String(row[String(nameKey)] ?? row.label ?? ''),
			value: Math.max(0, Number(row[String(valueKey)]) || 0)
		}))
		const total = items.reduce((sum, item) => sum + item.value, 0) || 1
		const radius = 70
		const inner = 44 // donut hole
		let angle = -Math.PI / 2
		const shapes: SliceShape[] = []
		const rowShapes: PieRow[] = []
		items.forEach((item, index) => {
			const sweep = (item.value / total) * Math.PI * 2
			const a0 = angle
			const a1 = angle + Math.max(sweep - 0.012, 0.001)
			angle += sweep
			const point = (rad: number, a: number): string => `${(80 + rad * Math.cos(a)).toFixed(2)} ${(80 + rad * Math.sin(a)).toFixed(2)}`
			const large = a1 - a0 > Math.PI ? 1 : 0
			const d = sweep >= Math.PI * 2 - 1e-6
				? `M${point(radius, 0)}A${radius} ${radius} 0 1 1 ${point(radius, Math.PI)}A${radius} ${radius} 0 1 1 ${point(radius, 0)}M${point(inner, 0)}A${inner} ${inner} 0 1 0 ${point(inner, Math.PI)}A${inner} ${inner} 0 1 0 ${point(inner, 0)}Z`
				: `M${point(radius, a0)}A${radius} ${radius} 0 ${large} 1 ${point(radius, a1)}L${point(inner, a1)}A${inner} ${inner} 0 ${large} 0 ${point(inner, a0)}Z`
			const tone = PALETTE[index % PALETTE.length]!
			shapes.push({ key: `s${index}`, d, tone, tip: `${item.label}：${fmtNumber(item.value)}` })
			rowShapes.push({ key: `s${index}`, label: item.label, value: item.value, pct: Math.round((item.value / total) * 100), tone })
		})
		slices.apply(shapes)
		rowsLayer.apply(rowShapes)
	}

	return { node, render }
}

function chartFactory(makeView: () => ChartView) {
	return (props: DilProps, ctx?: DilContext): DilHandle => {
		const view = makeView()
		let sig: string | null = null
		let latest = props
		let width = 0
		const redraw = (): void => {
			const next = JSON.stringify([latest.data, latest.series, latest.xAxis, latest.height, latest.type, latest.showDots, width])
			if (next === sig) return
			sig = next
			view.render(latest, width)
		}
		function update(p: DilProps): void {
			applyCommon(view.node, p)
			latest = p
			width = view.node.clientWidth || width || 560
			redraw()
		}
		const Observer = currentWindow().ResizeObserver
		if (typeof Observer === 'function') {
			const observer = new Observer((entries) => {
				const entry = entries[0]
				if (!entry) return
				const next = Math.round(entry.contentRect.width)
				if (next && Math.abs(next - width) > 2) {
					width = next
					redraw()
				}
			})
			observer.observe(view.node)
			ctx?.onTeardown?.(() => observer.disconnect())
		}
		update(props)
		return { node: view.node, update }
	}
}

export default {
	chart: chartFactory(cartesianView),
	'pie-chart': chartFactory(pieView)
}

export { fmtNumber, niceTicks }
