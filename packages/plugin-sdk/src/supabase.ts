// The Management API documents twenty lowercase letters for a project path ref.
export const supabaseProjectRef = /^[a-z]{20}$/
export const supabaseOrganizationSlug = /^[\w-]{1,128}$/
export const supabaseProjectRoutes = {
  utilization:'/v1/projects/{projectId}/config/disk/util',
  services:'/v1/projects/{projectId}/analytics/endpoints/usage.api-counts?interval=1hr',
  requests:'/v1/projects/{projectId}/analytics/endpoints/usage.api-requests-count',
  disk:'/v1/projects/{projectId}/config/disk',
  autoscale:'/v1/projects/{projectId}/config/disk/autoscale',
  addons:'/v1/projects/{projectId}/billing/addons'
} as const

export function supabaseReadPath(path: string,projectId?: string) {
  if (projectId) return Object.values(supabaseProjectRoutes).some(route=>route===path) && supabaseProjectRef.test(projectId)
    ? path.replace('{projectId}',projectId) : undefined
  if (path==='/v1/organizations' || path==='/v1/projects') return path
  if (/^\/v1\/organizations\/[\w-]{1,128}(?:\/entitlements)?$/.test(path)) return path
  // Organization inventory has an explicit offset/count contract and a fixed sort.
  const match=/^\/v1\/organizations\/([\w-]{1,128})\/projects\?limit=(2|100)&offset=(0|[1-9]\d{0,15})&sort=created_asc$/.exec(path)
  if (match && Number.isSafeInteger(Number(match[3]))) return path
  return undefined
}
