import { previousUtcDay } from './time.ts'
import { ProviderError } from './types.ts'
import { instant, object } from './validation.ts'

// Oracle's commercial OC1 region identifiers. Other realms use different signing identities and domains.
const regions = [
  'af-casablanca-1','af-johannesburg-1','ap-batam-1','ap-chuncheon-1','ap-hyderabad-1','ap-kulai-2',
  'ap-melbourne-1','ap-mumbai-1','ap-osaka-1','ap-seoul-1','ap-singapore-1','ap-singapore-2','ap-sydney-1',
  'ap-tokyo-1','ca-montreal-1','ca-toronto-1','eu-amsterdam-1','eu-frankfurt-1','eu-madrid-1','eu-madrid-3',
  'eu-marseille-1','eu-milan-1','eu-paris-1','eu-stockholm-1','eu-turin-1','eu-zurich-1','il-jerusalem-1',
  'me-abudhabi-1','me-dubai-1','me-jeddah-1','me-riyadh-1','mx-monterrey-1','mx-queretaro-1','sa-bogota-1',
  'sa-santiago-1','sa-saopaulo-1','sa-valparaiso-1','sa-vinhedo-1','uk-cardiff-1','uk-london-1','us-ashburn-1',
  'us-chicago-1','us-phoenix-1','us-sanjose-1'
]
export const ociUsageOrigins: readonly string[] = Object.freeze(regions.map(region => 'https://usageapi.' + region + '.oci.oraclecloud.com'))
export const ociUsagePath = '/20200107/usage'
const pageSize = 50
const encoder = new TextEncoder()
const algorithm = {name:'RSASSA-PKCS1-v1_5',hash:'SHA-256'}

function pemParts(value: unknown) {
  if (typeof value !== 'string' || value.length > 16_384) throw new ProviderError('invalid_credentials')
  const match = /^-----BEGIN (RSA PRIVATE KEY|PRIVATE KEY)-----\r?\n([A-Za-z0-9+/=\r\n]+)\r?\n-----END \1-----(?:\r?\nOCI_API_KEY)?(?:\r?\n)?$/.exec(value)
  if (!match) throw new ProviderError('invalid_credentials')
  return {pkcs1:match[1] === 'RSA PRIVATE KEY',data:match[2]!.replace(/[\r\n]/g,'')}
}

export function isOciTenancyOcid(value: unknown): value is string {
  return typeof value === 'string' && /^ocid1\.tenancy\.oc1\.\.[a-zA-Z0-9_-]{1,255}$/.test(value)
}

export function validateOciCredentials(credentials: Record<string,string>) {
  if (!isOciTenancyOcid(credentials.tenancyOcid) ||
      !/^ocid1\.user\.oc1\.\.[a-zA-Z0-9_-]{1,255}$/.test(credentials.userOcid ?? '') ||
      !/^(?:[a-f\d]{2}:){15}[a-f\d]{2}$/i.test(credentials.fingerprint ?? '') ||
      !regions.includes(credentials.region ?? '')) throw new ProviderError('invalid_credentials')
  pemParts(credentials.privateKey)
}

function der(tag: number, bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const length = bytes.length
  const lengths = length < 128 ? [length] : length < 256 ? [0x81,length] : [0x82,length >> 8,length & 255]
  return new Uint8Array([tag,...lengths,...bytes])
}

async function importPrivateKey(pem: string) {
  const {pkcs1,data} = pemParts(pem)
  try {
    let bytes = Uint8Array.from(atob(data), c => c.charCodeAt(0))
    if (pkcs1) {
      // Web Crypto accepts PrivateKeyInfo (PKCS#8). Wrap the RSA key with version 0 and the rsaEncryption OID.
      const versionAndRsaAlgorithm = [0x02,0x01,0x00,0x30,0x0d,0x06,0x09,0x2a,0x86,0x48,0x86,0xf7,0x0d,0x01,0x01,0x01,0x05,0x00]
      bytes = der(0x30,new Uint8Array([...versionAndRsaAlgorithm,...der(0x04,bytes)]))
    }
    const key = await crypto.subtle.importKey('pkcs8',bytes,algorithm,false,['sign'])
    if (!('modulusLength' in key.algorithm) || typeof key.algorithm.modulusLength !== 'number' || key.algorithm.modulusLength < 2048) throw new ProviderError('invalid_credentials')
    return key
  } catch {
    throw new ProviderError('invalid_credentials')
  }
}

function base64(bytes: ArrayBuffer) {
  return btoa(String.fromCharCode(...new Uint8Array(bytes)))
}

type ReadPage = (url: URL, init: RequestInit) => Promise<{payload:unknown; headers:Headers}>

export class OciPageLimit extends ProviderError {
  constructor() { super('response_too_large') }
}

/** Signs only the reviewed daily Usage query. A pagination token can only become a query parameter. */
export function createOciUsageReader(credentials: Record<string,string>, allowedOrigins: readonly string[], asOf: string,
  maxRequests: number, readPage: ReadPage, grouping?: 'currency') {
  const origin = 'https://usageapi.' + credentials.region + '.oci.oraclecloud.com'
  if (!ociUsageOrigins.includes(origin) || !allowedOrigins.includes(origin)) throw new ProviderError('invalid_manifest')
  if (grouping !== undefined && grouping !== 'currency') throw new ProviderError('invalid_manifest')
  const groupBy = grouping === 'currency' ? ['currency'] : ['service','resourceId','currency']
  const tenancyOcid = credentials.tenancyOcid!
  const {periodStart, periodEnd} = previousUtcDay(instant(asOf,true))
  const body = JSON.stringify({tenantId:tenancyOcid,timeUsageStarted:periodStart,timeUsageEnded:periodEnd,
    granularity:'DAILY',queryType:'COST',groupBy})
  const encoded = encoder.encode(body)
  const keyId = [credentials.tenancyOcid,credentials.userOcid,credentials.fingerprint!.toLowerCase()].join('/')
  let remaining = maxRequests
  return {
    async get(page?: number) {
      if (page !== undefined) throw new ProviderError('unsupported_cursor')
      const key = await importPrivateKey(credentials.privateKey!)
      const digest = base64(await crypto.subtle.digest('SHA-256',encoded))
      const url = new URL(ociUsagePath,origin)
      url.searchParams.set('limit',String(pageSize))
      const items: unknown[] = []
      const seen = new Set<string>()
      while (remaining-- > 0) {
        const headers = new Headers({accept:'application/json',host:url.host,'x-date':new Date().toUTCString(),
          'content-type':'application/json','content-length':String(encoded.length),'x-content-sha256':digest})
        const signedHeaders = ['(request-target)','host','x-date','content-type','content-length','x-content-sha256']
        const target = 'post ' + url.pathname + url.search
        const signingString = signedHeaders.map(name => name + ': ' + (name === '(request-target)' ? target : headers.get(name))).join('\n')
        const signature = base64(await crypto.subtle.sign(algorithm.name,key,encoder.encode(signingString)))
        headers.set('authorization','Signature version="1",keyId="' + keyId + '",algorithm="rsa-sha256",headers="' +
          signedHeaders.join(' ') + '",signature="' + signature + '"')
        const result = await readPage(url,{method:'POST',headers,body})
        const payload = object(result.payload)
        const dimensions = payload.groupBy
        if (!Array.isArray(payload.items) || payload.items.length > pageSize || payload.nextPageToken != null ||
            (dimensions != null && (!Array.isArray(dimensions) || dimensions.length !== groupBy.length ||
              !groupBy.every(name => dimensions.includes(name))))) throw new ProviderError('invalid_response')
        items.push(...payload.items)
        const token = result.headers.get('opc-next-page')
        if (token === null) return {items,tenancyOcid}
        if (!/^[\x21-\x7e]{1,4096}$/.test(token) || seen.has(token)) throw new ProviderError('invalid_response')
        if (remaining === 0) throw new OciPageLimit()
        seen.add(token)
        url.searchParams.set('page',token)
      }
      throw new ProviderError('upstream_error')
    }
  }
}
