import {decimal,fetchNeonBranchPage,instant,JsonNumber,neonBranchPageSize,object,ProviderError,type Manifest} from '../../plugin-sdk/src/index.ts'

type Branch = {id:string;name:string;logicalBytes:string}
type ProjectStorage = {reading:{usedBytes:string;branches:Branch[]}|null;retryAt?:number}
const branchStates = new Set<unknown>(['init','resetting','ready','archived'])
const maxLogicalBytes = 9_223_372_036_854_775_807n

function branchReading(value:unknown,projectId:string):Branch {
  const branch = object(value)
  const {id,name,logical_size} = branch
  // Branch.recovery is supplied only for deleted branches. An archived branch is still queryable.
  if (branch.project_id !== projectId || typeof id !== 'string' || !/^br-[a-z0-9-]{1,57}$/.test(id) ||
    typeof name !== 'string' || !name.trim() || name.length > 256 || /[\u0000-\u001f\u007f]/.test(name) ||
    (branch.current_state !== undefined && !branchStates.has(branch.current_state)) ||
    branch.recovery !== undefined || !(logical_size instanceof JsonNumber)) throw new ProviderError('invalid_response')
  const bytes = decimal(logical_size,true)
  if (BigInt(bytes) > maxLogicalBytes) throw new ProviderError('invalid_response')
  return {id,name,logicalBytes:bytes}
}

// https://neon.com/docs/introduction/usage-calculations#branch-storage
// https://neon.com/docs/reference/api/branches/list-project-branches
export async function readNeonFreeProjectStorage(manifest:Manifest,credentials:Record<string,string>,resourceId:string,
  observedAt:string,fetcher:typeof fetch,maxPages:number):Promise<ProjectStorage> {
  instant(observedAt,true)
  const project = /^project\/([a-z0-9-]{1,60})$/.exec(resourceId)
  if (!project || !Number.isInteger(maxPages) || maxPages < 0 || maxPages > 6) throw new ProviderError('invalid_response')

  const projectId = project[1]!
  const branches = new Map<string,Branch>()
  const cursors = new Set<string>()
  let cursor:string|undefined
  let total = 0n
  try {
    for (let page = 0; page < maxPages; page++) {
      const data = object(await fetchNeonBranchPage(manifest,credentials,projectId,fetcher,cursor))
      if (Object.keys(data).some(key=>!['branches','annotations','pagination'].includes(key)) ||
        !Array.isArray(data.branches) || !data.branches.length || data.branches.length > neonBranchPageSize) return {reading:null}
      for (const value of data.branches) {
        const branch = branchReading(value,projectId)
        if (branches.has(branch.id)) return {reading:null}
        branches.set(branch.id,branch)
        total += BigInt(branch.logicalBytes)
      }
      const pagination = data.pagination === undefined ? {} : object(data.pagination)
      if (Object.keys(pagination).some(key=>!['next','sort_by','sort_order'].includes(key)) ||
        (pagination.sort_by !== undefined && pagination.sort_by !== 'created_at') ||
        (pagination.sort_order !== undefined && pagination.sort_order !== 'asc' && pagination.sort_order !== 'ASC')) return {reading:null}
      if (pagination.next === undefined) {
        if (data.branches.length === neonBranchPageSize) return {reading:null}
        return {reading:{usedBytes:String(total),branches:[...branches.values()]}}
      }
      if (typeof pagination.next !== 'string' || !pagination.next || cursors.has(pagination.next)) return {reading:null}
      cursor = pagination.next
      cursors.add(cursor)
    }
  } catch (error) {
    if (!(error instanceof ProviderError) || error.code === 'invalid_manifest' || error.code === 'invalid_credentials') throw error
    if (error.retryAt !== undefined) return {reading:null,retryAt:error.retryAt}
  }
  return {reading:null}
}
