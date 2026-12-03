import {createProviderHttp, decimal, instant, JsonNumber, object, ProviderError, type Manifest} from '../../plugin-sdk/src/index.ts'
import {addDecimal, subtractDecimal} from '../../pricing/src/decimal.ts'
import {githubLoginPattern} from './billing.ts'

export type GitHubRepositoryUsageReport = {
  total:string
  unattributed:string
  repositories:{repository:string;amount:string}[]
  other:{amount:string;count:number}|null
  rows:number
}

const maxRows = 512
const maxRepositories = 20
const invalid = () => new ProviderError('invalid_response')

function label(value:unknown) {
  if (typeof value !== 'string' || value.length > 512) throw invalid()
  if (!value.trim()) return ''
  if (/[\x00-\x1f\x7f]/.test(value)) throw invalid()
  return value
}

function numeric(value:unknown) {
  if (!(value instanceof JsonNumber)) throw invalid()
  return decimal(value)
}

function repositoryName(value:unknown, organization:string) {
  if (value === undefined) return null
  const name = label(value)
  if (!name) return null
  const parts = name.split('/')
  if (name !== name.trim() || parts.length > 2 ||
      (parts.length === 2 && (parts[0]!.toLowerCase() !== organization || !parts[1]))) throw invalid()
  return name
}

function decodeReport(payload:unknown, date:string, organization:string):GitHubRepositoryUsageReport|null {
  const report = object(payload)
  // The documented report has a single, unpaged list. Additional envelope fields may signal a partial report.
  if (Object.keys(report).some(key => key !== 'usageItems' && key !== 'currency') ||
      (report.currency !== undefined && report.currency !== 'USD') || !Array.isArray(report.usageItems)) throw invalid()
  if (report.usageItems.length > maxRows) throw new ProviderError('response_too_large')
  if (!report.usageItems.length) return null

  let total = '0', unattributed = '0'
  const amounts = new Map<string,string>()
  for (const entry of report.usageItems) {
    const row = object(entry)
    if (row.date !== date || typeof row.organizationName !== 'string' || !githubLoginPattern.test(row.organizationName) ||
        row.organizationName.toLowerCase() !== organization || (row.currency !== undefined && row.currency !== 'USD') ||
        ![row.product,row.sku,row.unitType].every(label)) throw invalid()
    for (const value of [row.quantity,row.pricePerUnit,row.grossAmount,row.discountAmount]) numeric(value)
    const net = numeric(row.netAmount)
    const name = repositoryName(row.repositoryName,organization)
    total = addDecimal(total,net)
    if (name === null) unattributed = addDecimal(unattributed,net)
    else amounts.set(name,addDecimal(amounts.get(name) ?? '0',net))
  }

  const sorted = Array.from(amounts,([repository,amount]) => ({repository,amount})).sort((a,b) => {
    const difference = subtractDecimal(a.amount.replace(/^-/,''),b.amount.replace(/^-/,''))
    if (difference !== '0') return difference.startsWith('-') ? 1 : -1
    return a.repository < b.repository ? -1 : a.repository > b.repository ? 1 : 0
  })
  const remainder = sorted.slice(maxRepositories)
  const other = remainder.length ? {amount:remainder.reduce((sum,row) => addDecimal(sum,row.amount),'0'),count:remainder.length} : null
  return {total,unattributed,repositories:sorted.slice(0,maxRepositories),other,rows:report.usageItems.length}
}

export async function readGitHubRepositoryUsage(manifest:Manifest,credentials:Record<string,string>,date:string,
  fetcher:typeof fetch=fetch):Promise<GitHubRepositoryUsageReport|null> {
  if (manifest.id !== 'github' || manifest.allowedOrigins.length !== 1 || manifest.allowedOrigins[0] !== 'https://api.github.com') {
    throw new ProviderError('invalid_manifest')
  }
  if (!githubLoginPattern.test(credentials.organization ?? '') || credentials.username !== undefined) throw new ProviderError('invalid_credentials')
  instant(date + 'T00:00:00Z',true)
  const query = new URLSearchParams({year:date.slice(0,4),month:String(Number(date.slice(5,7))),day:String(Number(date.slice(8)))})
  const http = createProviderHttp(manifest,{auth:'github',path:'/organizations/{organization}/settings/billing/usage?' + query},credentials,fetcher)
  return decodeReport(await http.get(),date,credentials.organization!.toLowerCase())
}
