import {awsSignature,validAwsCredentials} from './aws-freetier.ts';
import {rateLimitError} from './http.ts';
import {ProviderError} from './types.ts';

export type AwsFocusS3Object = {bucket:string;key:string;owner:string};
export type AwsFocusS3Head = {size:number;etag:string;versionId:string};
export type AwsFocusS3Options = {fetch?:typeof fetch;signal?:AbortSignal;now?:()=>Date};

const host = 's3.us-east-1.amazonaws.com';
const emptyPayloadHash = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
const maxObjectBytes = 294_912;
const timeoutMs = 8_000;

export function validAwsFocusS3Object(value:AwsFocusS3Object):boolean {
  if (!value || typeof value.owner !== 'string' || !/^\d{12}(?![\s\S])/.test(value.owner)) return false;
  const {bucket,key,owner} = value;
  if (typeof bucket !== 'string' || !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9](?![\s\S])/.test(bucket)
    || bucket.includes('..') || /^\d+\.\d+\.\d+\.\d+$/.test(bucket)
    || /^(?:xn--|sthree-|amzn-s3-demo-)/.test(bucket) || /(?:-s3alias|--ol-s3|\.mrap|--x-s3|--table-s3)$/.test(bucket)
    || (bucket.endsWith('-an') && !bucket.endsWith('-'+owner+'-us-east-1-an'))) return false;
  // ASCII unreserved characters plus the partition/timestamp punctuation used by Data Exports.
  return typeof key === 'string' && key.length <= 1024 && key.split('/').every(segment =>
    segment.length > 0 && segment !== '.' && segment !== '..' && !/[^A-Za-z0-9._~+=:-]/.test(segment));
}

function encode(value:string):string {
  return encodeURIComponent(value).replace(/[!'()*]/g, char => '%'+char.charCodeAt(0).toString(16).toUpperCase());
}

function validateHead({size,etag,versionId}:AwsFocusS3Head) {
  if (size > maxObjectBytes) throw new ProviderError('response_too_large');
  if (!Number.isSafeInteger(size) || size <= 0 || typeof etag !== 'string' || !/^"[\x21\x23-\x7e]{1,256}"(?![\s\S])/.test(etag)
    || typeof versionId !== 'string' || versionId === 'null' || versionId.includes(',') || !/^[\x21-\x7e]{1,1024}(?![\s\S])/.test(versionId)) {
    throw new ProviderError('invalid_response');
  }
}

function objectMetadata(headers:Headers):AwsFocusS3Head {
  const length = headers.get('content-length');
  const storage = headers.get('x-amz-storage-class');
  const encoding = headers.get('content-encoding');
  const region = headers.get('x-amz-bucket-region');
  if (headers.has('x-amz-delete-marker') || (region !== null && region !== 'us-east-1')
    || (storage !== null && storage !== 'STANDARD') || headers.get('x-amz-server-side-encryption') !== 'AES256'
    || (encoding !== null && encoding.toLowerCase() !== 'identity') || !length || !/^[1-9]\d*$/.test(length)) {
    throw new ProviderError('invalid_response');
  }
  const head = {size:Number(length),etag:headers.get('etag') ?? '',versionId:headers.get('x-amz-version-id') ?? ''};
  validateHead(head);
  return head;
}

function verifyStatus(response:Response,expected:number) {
  if (response.redirected) throw new ProviderError('upstream_error');
  if (response.status === expected) return;
  if (response.status === 401 || response.status === 403) throw new ProviderError('unauthorized');
  if (response.status === 408) throw new ProviderError('timeout');
  if (response.status === 429 || response.status === 503) throw rateLimitError(response);
  throw new ProviderError(response.ok ? 'invalid_response' : 'upstream_error');
}

async function request<T>(object:AwsFocusS3Object,head:AwsFocusS3Head|null,credentials:Record<string,string>,
  options:AwsFocusS3Options,consume:(response:Response,signal:AbortSignal)=>T | Promise<T>):Promise<T> {
  if (!validAwsFocusS3Object(object)) throw new ProviderError('invalid_manifest');
  if (!validAwsCredentials(credentials)) throw new ProviderError('invalid_credentials');
  if (options.signal?.aborted) throw new ProviderError('timeout');

  const method = head ? 'GET' : 'HEAD';
  const path = '/'+object.bucket+'/'+object.key.split('/').map(encode).join('/');
  const query = head ? 'versionId='+encode(head.versionId) : '';
  const url = 'https://'+host+path+(query ? '?'+query : '');
  const now = options.now?.() ?? new Date();
  if (!Number.isFinite(now.getTime())) throw new ProviderError('invalid_timestamp');
  const date = now.toISOString().replace(/[-:]/g,'').replace(/\.\d{3}/,'');
  const {accessKeyId,secretAccessKey,sessionToken} = credentials;
  const headers:Record<string,string> = {host,'x-amz-content-sha256':emptyPayloadHash,
    'x-amz-date':date,'x-amz-expected-bucket-owner':object.owner};
  if (sessionToken) headers['x-amz-security-token'] = sessionToken;
  if (head) {
    headers['if-match'] = head.etag;
    headers.range = 'bytes=0-'+(head.size-1);
  }
  const names = Object.keys(headers).sort();
  const signed = names.join(';');
  const canonical = [method,path,query,names.map(name=>name+':'+headers[name]+'\n').join(''),signed,emptyPayloadHash].join('\n');

  const controller = new AbortController();
  const abort = () => controller.abort();
  const deadline = new Promise<never>((_,reject) => {
    controller.signal.addEventListener('abort',()=>reject(new ProviderError('timeout')),{once:true});
  });
  const timer = setTimeout(abort,timeoutMs);
  options.signal?.addEventListener('abort',abort,{once:true});
  try {
    const dispatch = async () => {
      const signature = await awsSignature(secretAccessKey!,'s3',date,canonical);
      headers.authorization = 'AWS4-HMAC-SHA256 Credential='+accessKeyId+'/'+date.slice(0,8)+
        '/us-east-1/s3/aws4_request, SignedHeaders='+signed+', Signature='+signature;
      headers['accept-encoding'] = 'identity';
      if (controller.signal.aborted) throw new ProviderError('timeout');
      const response = await (options.fetch ?? fetch)(url,{method,headers,redirect:'manual',cache:'no-store',signal:controller.signal});
      try {
        if (controller.signal.aborted) throw new ProviderError('timeout');
        verifyStatus(response,head ? 206 : 200);
        return await consume(response,controller.signal);
      } finally {
        // Includes HTTP errors and rejected metadata. Never drain a rejected object or error document.
        if (response.body && !response.body.locked) void response.body.cancel().catch(()=>{});
      }
    };
    return await Promise.race([dispatch(),deadline]);
  } catch (error) {
    if (controller.signal.aborted) throw new ProviderError('timeout');
    if (error instanceof ProviderError) throw error;
    throw new ProviderError('upstream_error');
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort',abort);
  }
}

export function headAwsFocusS3Object(object:AwsFocusS3Object,credentials:Record<string,string>,options:AwsFocusS3Options = {}) {
  return request(object,null,credentials,options,response=>{
    if (response.body || response.headers.has('content-range')) throw new ProviderError('invalid_response');
    return objectMetadata(response.headers);
  });
}

export async function getAwsFocusS3Object(object:AwsFocusS3Object,head:AwsFocusS3Head,credentials:Record<string,string>,
  options:AwsFocusS3Options = {}):Promise<Uint8Array<ArrayBuffer>> {
  const expected = {...head};
  validateHead(expected);
  return request(object,expected,credentials,options,async (response,signal)=>{
    const actual = objectMetadata(response.headers);
    if (actual.size !== expected.size || actual.etag !== expected.etag || actual.versionId !== expected.versionId
      || response.headers.get('content-range') !== 'bytes 0-'+(expected.size-1)+'/'+expected.size || !response.body) {
      throw new ProviderError('invalid_response');
    }
    const bytes = new Uint8Array(expected.size);
    const reader = response.body.getReader();
    const cancel = () => {void reader.cancel().catch(()=>{});};
    signal.addEventListener('abort',cancel,{once:true});
    let offset = 0;
    try {
      while (true) {
        const {done,value} = await reader.read();
        if (signal.aborted) throw new ProviderError('timeout');
        if (done) break;
        if (!value.length) throw new ProviderError('invalid_response');
        if (value.length > expected.size-offset) throw new ProviderError('response_too_large');
        bytes.set(value,offset);
        offset += value.length;
      }
      if (offset !== bytes.length) throw new ProviderError('invalid_response');
      return bytes;
    } finally {
      signal.removeEventListener('abort',cancel);
      reader.releaseLock();
    }
  });
}
