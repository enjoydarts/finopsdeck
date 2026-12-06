import {fetchNeonFreeStorageScopePage,instant,object,type Manifest} from '../../plugin-sdk/src/index.ts'
import {neonAccountCredentials} from './neon-account.ts'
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
// The caller counts distinct projects whose org_id matches on the same key's first inventory page.
// A project-scoped key can access only one project. An org-wide key reaches all its organization's projects.
export async function verifyNeonFreeStorageOrgScope(manifest:Manifest,credentials:Record<string,string>,
  matchingFirstPageCount:number,observedAt:string,fetcher:typeof fetch = fetch):Promise<boolean> {
  try {
    if (!Number.isSafeInteger(matchingFirstPageCount) || matchingFirstPageCount < 0) return false
    instant(observedAt,true)
    const account = neonAccountCredentials(manifest,credentials)
    const orgId = account.organizationId!
    const auth = object(await fetchNeonFreeStorageScopePage(manifest,account,'auth',fetcher))
    if (auth.auth_method === 'api_key_org') return auth.account_id === orgId && matchingFirstPageCount >= 2
    if (auth.auth_method !== 'api_key_user' || typeof auth.account_id !== 'string' || !uuid.test(auth.account_id)) return false
    const members = await fetchNeonFreeStorageScopePage(manifest,account,'members',fetcher)
    return hasActiveAdmin(members,auth.account_id,orgId,neonExactInstant(observedAt))
  } catch {
    // A failed optional check leaves project readings available without asserting organization-wide coverage.
    return false
  }
}
