import type {MetricDefinition} from './metric-definitions.ts'
import {ProviderError, type Manifest, type MetricKind} from './types.ts'

const chartTypes = ['line', 'bar', 'point'] as const
export type DashboardChart = typeof chartTypes[number]

const standardSections = ['billing', 'balance', 'usage', 'resources', 'limits'] as const
const sectionLabels = [
  ...standardSections, 'other', 'workers', 'd1', 'r2', 'kv', 'workersAi',
  'vectorize', 'images', 'stream', 'redis', 'upstashVector', 'upstashSearch', 'qstash', 'activity'
] as const
export type DashboardSectionLabel = typeof sectionLabels[number]

export interface DashboardMetricDefinition {
  readonly id: string
  readonly chart: DashboardChart
  readonly grain: MetricDefinition['grain']
}

export interface DashboardSectionDefinition {
  readonly id: string
  readonly label: DashboardSectionLabel
  readonly metrics: readonly DashboardMetricDefinition[]
}

export interface ProviderDashboardDefinition {
  readonly sections: readonly DashboardSectionDefinition[]
}

interface DashboardSectionLayout {
  readonly id: string
  readonly label: DashboardSectionLabel
  readonly metricIds?: readonly string[]
  readonly serviceKeys?: readonly string[]
}

export interface ProviderDashboardLayout {
  readonly sections?: readonly DashboardSectionLayout[]
  readonly charts?: Readonly<Record<string, DashboardChart>>
}

function defaultSection(kind: MetricKind, metric: MetricDefinition) {
  if (kind === 'cost') return 'billing'
  if (kind === 'balance') return 'balance'
  if (kind === 'limit') return 'limits'
  if (kind === 'gauge' && (metric.scope === 'resource' || metric.scope === 'project')) return 'resources'
  return 'usage'
}

function defaultChart(kind: MetricKind, metric: MetricDefinition): DashboardChart {
  if (metric.semantic === 'status') return 'point'
  if (kind === 'balance') return 'line'
  if (metric.semantic === 'delta' || metric.semantic === 'money') {
    const periodic = metric.grain !== 'instant' && metric.grain !== 'unknown'
    return periodic && metric.capabilities.history ? 'bar' : 'point'
  }
  return 'line'
}

/** Use the SDK definition for series semantics and the manifest kind for the default section. */
export function createProviderDashboard(
  definitions: readonly MetricDefinition[],
  manifestMetrics: Manifest['metrics'],
  layout: ProviderDashboardLayout = {}
): ProviderDashboardDefinition {
  const kinds = new Map(manifestMetrics.map(({id, kind}) => [id, kind]))
  const metrics = new Map(definitions.map(metric => [metric.key, metric]))
  if (kinds.size !== manifestMetrics.length || metrics.size !== definitions.length || kinds.size !== metrics.size ||
      definitions.some(({key}) => !kinds.has(key))) {
    throw new ProviderError('invalid_manifest')
  }

  const chartOverrides = new Map(Object.entries(layout.charts ?? {}))
  for (const [id, chart] of chartOverrides) {
    if (!metrics.has(id) || !chartTypes.includes(chart)) throw new ProviderError('invalid_manifest')
  }

  const sections = new Map<string, {id: string; label: DashboardSectionLabel; metrics: DashboardMetricDefinition[]}>()
  const assignedMetrics = new Set<string>()
  const serviceSections = new Map<string, string>()
  const serviceKeys = new Set(definitions.map(metric => metric.serviceKey))

  function placeMetric(sectionId: string, metric: MetricDefinition) {
    if (assignedMetrics.has(metric.key)) throw new ProviderError('invalid_manifest')
    assignedMetrics.add(metric.key)
    sections.get(sectionId)!.metrics.push({
      id: metric.key,
      chart: chartOverrides.get(metric.key) ?? defaultChart(kinds.get(metric.key)!, metric),
      grain: metric.grain
    })
  }

  for (const {id, label, metricIds = [], serviceKeys: services = []} of layout.sections ?? []) {
    if (typeof id !== 'string' || !/^[a-z][a-z0-9-]*$/.test(id) || id === 'other' ||
        sections.has(id) || !sectionLabels.includes(label)) {
      throw new ProviderError('invalid_manifest')
    }
    sections.set(id, {id, label, metrics:[]})
    for (const service of services) {
      if (!serviceKeys.has(service) || serviceSections.has(service)) throw new ProviderError('invalid_manifest')
      serviceSections.set(service, id)
    }
    for (const metricId of metricIds) {
      const metric = metrics.get(metricId)
      if (!metric) throw new ProviderError('invalid_manifest')
      placeMetric(id, metric)
    }
  }

  for (const id of standardSections) {
    if (!sections.has(id)) sections.set(id, {id, label:id, metrics:[]})
  }
  for (const metric of definitions) {
    if (assignedMetrics.has(metric.key)) continue
    placeMetric(serviceSections.get(metric.serviceKey) ?? defaultSection(kinds.get(metric.key)!, metric), metric)
  }

  return {sections:[...sections.values()].filter(section => section.metrics.length > 0)}
}
