import {awsFocusLimits,isAwsFocusPartName,type AwsFocusSource} from './aws-focus-format.ts';
import {readBoundedBody} from './request-body.ts';

const encoding = new TextEncoder();
const decoding = new TextDecoder('utf-8',{fatal:true,ignoreBOM:true});

export interface AwsFocusUpload {
  manifest:string;
  parts:{name:string;gzip:string}[];
}

type UploadFailure = {state:'badFile'|'limit'};

export function decodeAwsFocusGzipBytes(value:string,compressedLimit:number = awsFocusLimits.compressedBytes):
  {state:'ready';gzip:Uint8Array<ArrayBuffer>}|UploadFailure {
  if (value.length > 4 * Math.ceil(compressedLimit / 3)) return {state:'limit'};
  try {
    const gzip = Uint8Array.fromBase64(value,{lastChunkHandling:'strict'});
    if (gzip.length > compressedLimit) return {state:'limit'};
    if (gzip.length < 18 || gzip[0] !== 0x1f || gzip[1] !== 0x8b || gzip[2] !== 8 || gzip.toBase64() !== value) {
      return {state:'badFile'};
    }
    return {state:'ready',gzip};
  } catch {
    return {state:'badFile'};
  }
}

export function isAwsFocusGzipFilenameSafe(gzip:Uint8Array,name:string):boolean {
  const flags = gzip[3]!;
  if (!(flags & 8)) return true;
  // A decompressor may restore the RFC 1952 FNAME instead of using the downloaded basename.
  const start = flags & 4 ? 12 + gzip[10]! + 256 * gzip[11]! : 10;
  const filename = name.slice(0,-3);
  for (let index = 0; index < filename.length; index++) {
    if (gzip[start + index] !== filename.charCodeAt(index)) return false;
  }
  return gzip[start + filename.length] === 0;
}

export async function readAwsFocusGzip(value:string,limit:number = awsFocusLimits.bytes,
  compressedLimit:number = awsFocusLimits.compressedBytes):Promise<{state:'ready';gzip:Uint8Array<ArrayBuffer>;csv:Uint8Array<ArrayBuffer>}|UploadFailure> {
  const result = decodeAwsFocusGzipBytes(value,compressedLimit);
  if (result.state !== 'ready') return result;
  const {gzip} = result;
  try {
    // Feed a bounded chunk at a time so a high-ratio input can be canceled before its remaining data is inflated.
    let offset = 0;
    const input = new ReadableStream<Uint8Array<ArrayBuffer>>({pull(controller) {
      const end = Math.min(offset + 1024,gzip.length);
      controller.enqueue(gzip.subarray(offset,end));
      offset = end;
      if (offset === gzip.length) controller.close();
    }});
    const body = input.pipeThrough(new DecompressionStream('gzip'));
    const csv = await readBoundedBody({body,headers:new Headers()},limit);
    return csv ? {state:'ready',gzip,csv} : {state:'limit'};
  } catch {
    return {state:'badFile'};
  }
}

export async function awsFocusArchiveUpload(manifest:File,files:File[]):Promise<AwsFocusUpload> {
  return {manifest:decoding.decode(await manifest.arrayBuffer()),parts:await Promise.all(files.map(async file => ({
    name:file.name,gzip:new Uint8Array(await file.arrayBuffer()).toBase64()
  })))};
}

export async function decodeAwsFocusUpload(upload:AwsFocusUpload):Promise<{state:'ready';source:AwsFocusSource;textOnly:string[]}|UploadFailure> {
  const {manifest,parts} = upload;
  if (parts.length > awsFocusLimits.parts || manifest.length > awsFocusLimits.manifestBytes ||
    encoding.encode(manifest).length > awsFocusLimits.manifestBytes) return {state:'limit'};
  if (!manifest || !parts.length || parts.some(part => !isAwsFocusPartName(part.name))) return {state:'badFile'};
  let remaining:number = awsFocusLimits.bytes;
  let compressed:number = awsFocusLimits.compressedBytes;
  const source:AwsFocusSource = {manifest,parts:[]};
  const textOnly:string[] = [];
  for (const part of parts) {
    const result = await readAwsFocusGzip(part.gzip,remaining,compressed);
    if (result.state !== 'ready') return result;
    remaining -= result.csv.length;
    compressed -= result.gzip.length;
    if (!isAwsFocusGzipFilenameSafe(result.gzip,part.name)) textOnly.push(part.name);
    try {
      source.parts.push({name:part.name,text:decoding.decode(result.csv)});
    } catch {
      return {state:'badFile'};
    }
  }
  return {state:'ready',source,textOnly};
}
