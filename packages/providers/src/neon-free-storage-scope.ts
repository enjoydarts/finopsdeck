import {fetchNeonOrgScopePage,instant,object,ProviderError,type Manifest} from '../../plugin-sdk/src/index.ts'
import {neonAccountCredentials,neonInventoryPage} from './neon-account.ts'
import {neonExactInstant} from './neon-time.ts'

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i

// https://neon.com/api_spec/release/v2.json (MemberWithUser and MemberUserInfo)
// Active accounts omit user.deactivated_at. Check the caller's user_id, separate from the membership id.
function hasActiveAdmin(payload:unknown,accountId:string,orgId:string,observedAt:string):boolean {
  const {members} = object(payload)
  if (!Array.isArray(members)) return false
  const memberIds = new Set<string>()
  const userIds = new Set<string>()
  let found = false
  for (const entry of members) {
    const row = object(entry)
    const member = object(row.member)
    const user = object(row.user)
    if (member.org_id !== orgId || typeof member.id !== 'string' || !uuid.test(member.id) ||
      typeof member.user_id !== 'string' || !uuid.test(member.user_id) ||
      memberIds.has(member.id.toLowerCase()) || userIds.has(member.user_id.toLowerCase())) return false
    memberIds.add(member.id.toLowerCase())
    userIds.add(member.user_id.toLowerCase())
    if (member.user_id !== accountId) continue
    if (member.role !== 'admin' || Object.hasOwn(user,'deactivated_at') || typeof user.email !== 'string' || !user.email.trim()) return false
    if (member.joined_at !== undefined && neonExactInstant(member.joined_at).slice(0,-1) > observedAt.slice(0,-1)) return false
    found = true
  }
  return found
}

// https://neon.com/docs/reference/api/users/get-auth-details
// https://neon.com/docs/manage/api-keys#types-of-api-keys
// https://neon.com/docs/manage/user-permissions#organization-roles
// A project-scoped organization key reaches only one project. Use the same key's first inventory
// page for this proof. Free storage has already read that page during inventory discovery.
export async function readNeonOrgScopeWitnesses(manifest:Manifest,account:Record<string,string>,observedAt:string,
  fetcher:typeof fetch,matchingFirstPageCount?:number):Promise<{id:string;createdAt:string}[]|null> {
  const orgId = account.organizationId!
  const auth = await fetchNeonOrgScopePage(manifest,account,'auth',fetcher)
  if (!auth || typeof auth !== 'object' || !('auth_method' in auth) || !('account_id' in auth) ||
    typeof auth.account_id !== 'string') return null
  const orgKey = auth.auth_method === 'api_key_org'
  if (orgKey) {
    if (auth.account_id !== orgId) return null
    if (matchingFirstPageCount !== undefined) return matchingFirstPageCount >= 2 ? [] : null
  } else if (auth.auth_method !== 'api_key_user' || !uuid.test(auth.account_id)) return null

  const proof = await fetchNeonOrgScopePage(manifest,account,orgKey ? 'projects' : 'members',fetcher)
  try {
    if (!orgKey) return hasActiveAdmin(proof,auth.account_id,orgId,neonExactInstant(observedAt)) ? [] : null
    const page = object(proof)
    const {neonMatchedProjects} = neonInventoryPage(page,orgId,2)
    if (neonMatchedProjects !== 2 || !Array.isArray(page.projects)) return null
    return page.projects.map(raw => {
      const project = object(raw)
      const id = project.id as string // Validated by neonInventoryPage.
      return {id,createdAt:neonExactInstant(project.created_at)}
    })
  } catch (error) {
    // Incomplete identity fields cannot establish scope. HTTP errors from the reads above propagate.
    if (error instanceof ProviderError && error.code === 'invalid_response') return null
    throw error
  }
}

export async function verifyNeonFreeStorageOrgScope(manifest:Manifest,credentials:Record<string,string>,
  matchingFirstPageCount:number,observedAt:string,fetcher:typeof fetch = fetch):Promise<boolean> {
  try {
    if (!Number.isSafeInteger(matchingFirstPageCount) || matchingFirstPageCount < 0) return false
    instant(observedAt,true)
    const account = neonAccountCredentials(manifest,credentials)
    return (await readNeonOrgScopeWitnesses(manifest,account,observedAt,fetcher,matchingFirstPageCount)) !== null
  } catch {
    // A failed optional check leaves project readings available without asserting organization-wide coverage.
    return false
  }
}
