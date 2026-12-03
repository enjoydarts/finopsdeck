import assert from 'node:assert/strict';
import {test} from 'node:test';
import {gzipSync} from 'node:zlib';
import {awsFocusLimits} from '../src/lib/server/aws-focus-format.ts';
import {decodeAwsFocusUpload,readAwsFocusGzip} from '../src/lib/server/aws-focus-upload.ts';

const manifest = '\uFEFF{"executionId":"example"}\r\n';
const part = (number:number, content:string|Uint8Array) => ({
  name:`billing-${String(number).padStart(5,'0')}.csv.gz`, gzip:gzipSync(content).toString('base64')
});

test('decodes bounded AWS parts byte-for-byte without changing BOM or CSV line endings', async () => {
  const first = 'a,b\r\n"quoted café",1\r\n';
  const second = '\uFEFFa,b\r\n"quote, comma",2\r\n';
  const parts = [part(1,first),part(2,second)];
  const result = await decodeAwsFocusUpload({manifest,parts});
  assert.deepEqual(result,{state:'ready',textOnly:[],source:{manifest,parts:[{name:parts[0].name,text:first},{name:parts[1].name,text:second}]}});
  const downloaded = await readAwsFocusGzip(parts[1].gzip,256 * 1024);
  assert.equal(downloaded.state,'ready');
  if (downloaded.state === 'ready') {
    assert.deepEqual(Buffer.from(downloaded.gzip),Buffer.from(parts[1].gzip,'base64'));
    assert.deepEqual(Buffer.from(downloaded.csv),Buffer.from(second));
  }
});

test('rejects non-gzip, corrupt compressed data, noncanonical base64 and invalid UTF-8', async () => {
  const source = part(1,'BilledCost\n1\n');
  const gzip = Buffer.from(source.gzip,'base64');
  const invalid = [
    Buffer.from('BilledCost\n1\n').toString('base64'),
    gzip.subarray(0,gzip.length-2).toString('base64'),
    Buffer.concat([gzip,Buffer.from('junk')]).toString('base64'),
    Buffer.concat([gzipSync(''),gzip]).toString('base64'),
    source.gzip + '\n',
    gzipSync(Uint8Array.of(0xff)).toString('base64')
  ];
  for (const value of invalid) {
    assert.deepEqual(await decodeAwsFocusUpload({manifest,parts:[{...source,gzip:value}]}),{state:'badFile'});
  }
});

test('considers a GZIP part with a different embedded filename eligible only for decoded text', async () => {
  const content = 'BilledCost\n1\n';
  const original = gzipSync(content);
  const withName = (filename:string) => {
    const flags = Buffer.from(original.subarray(0,10));
    flags[3] = 12; // FEXTRA and FNAME precede the deflate stream.
    return Buffer.concat([flags,Buffer.from([4,0,65,66,0,0]),Buffer.from(filename+'\0'),original.subarray(10)]).toString('base64');
  };
  const name = 'billing-00001.csv.gz';
  for (const [filename,textOnly] of [['billing-00001.csv',[]],['archived-notes.txt',[name]]] as const) {
    const result = await decodeAwsFocusUpload({manifest,parts:[{name,gzip:withName(filename)}]});
    assert.deepEqual(result,{state:'ready',source:{manifest,parts:[{name,text:content}]},textOnly});
  }
});

test('enforces all upload bounds before accepting decompressed CSV', async () => {
  const expanded = 256 * 1024;
  const atLimit = [part(1,'A'.repeat(expanded - 1)),part(2,'B')];
  assert.equal((await decodeAwsFocusUpload({manifest,parts:atLimit})).state,'ready');
  for (const upload of [
    {manifest,parts:[...atLimit,part(3,'C')]},
    {manifest,parts:[part(1,'A'.repeat(expanded + 1))]},
    {manifest,parts:[{name:atLimit[0].name,gzip:Buffer.alloc(awsFocusLimits.compressedBytes + 1).toString('base64')}]},
    {manifest:'界'.repeat(6 * 1024),parts:[part(1,'A')]},
    {manifest,parts:Array.from({length:13},(_,i) => part(i+1,'A'))}
  ]) {
    assert.deepEqual(await decodeAwsFocusUpload(upload),{state:'limit'});
  }
  assert.deepEqual(await decodeAwsFocusUpload({manifest,parts:[]}),{state:'badFile'});
});
