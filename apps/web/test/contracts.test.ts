import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';

function fixture(candidatePlans?: string[]) {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec('PRAGMA foreign_keys = ON');
  const directory = new URL('../../../packages/db/migrations/', import.meta.url);
  for (const filename of readdirSync(directory).filter(name => /^\d{4}.*\.sql$/.test(name)).sort()) {
    sqlite.exec(readFileSync(new URL(filename, directory), 'utf8'));
  }
  function prepare(query: string, args: SQLInputValue[] = []) {
    const stmt = sqlite.prepare(query);
    return {
      bind: (...values: SQLInputValue[]) => prepare(query, values),
      run: () => ({ meta: stmt.run(...args) }),
      first: () => stmt.get(...args) ?? null,
      all: () => {
        if (candidatePlans && query.includes(' AS sourceRecordKey') && query.includes('LIMIT 100')) {
          for (const row of sqlite.prepare('EXPLAIN QUERY PLAN '+query).all(...args)) candidatePlans.push(String(row.detail));
        }
        return { results: stmt.all(...args) };
      }
    };
  }
  const db = { prepare } as unknown as D1Database;
  sqlite.exec(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at) VALUES
    ('c','digitalocean','Original','connected','2026-01-01',0),('c2','digitalocean','Second','connected','2026-01-01',0);
    INSERT INTO projects(id,name) VALUES ('p','Project');`);
  return {sqlite,db};
}

const input = {
  name:'Subscription', projectId:'p', connectionId:'c', billingMode:'connection', url:null,
  startsOn:'2026-01-01', firstRenewalOn:'2026-01-15', endsOn:null, cadence:'monthly',
  amount:'9007199254740993.123456789012345678', currency:'USD', taxTreatment:'included', taxAmount:null
} as const;

test('migration installs an independent, initially empty contract ledger', () => {
  const {sqlite} = fixture();
  try {
    assert.ok(sqlite.prepare("SELECT 1 FROM sqlite_schema WHERE name='fixed_contracts'").get());
    assert.equal(sqlite.prepare('SELECT count(*) AS n FROM contract_charge_links').get()!.n, 0);
  } finally { sqlite.close(); }
});

test('create and edit validate the scope and terms, reject stale writers and preserve orphaned billing mode', async () => {
  const {sqlite,db} = fixture();
  try {
    const {saveContract,getContract,listActiveContracts,archiveContract,listContracts} = await import('../src/lib/server/contracts.ts');
    for (const bad of [
      {currency:'ZZZ'}, {amount:'1e3'}, {firstRenewalOn:'2026-02-30'}, {projectId:'absent'},
      {url:'https://user:password@example.invalid/settings'}, {url:'http://example.invalid'},
      {connectionId:'absent'}, {connectionId:null}, {billingMode:'manual' as const}
    ]) assert.equal((await saveContract(db,{...input,...bad})).status,'invalid');
    const created = await saveContract(db,{...input,name:'  Subscription  ',url:'https://example.invalid/billing'});
    assert.equal(created.status,'saved');
    const id = created.id;
    assert.equal((await getContract(db,id))?.name,'Subscription');
    const edits = await Promise.all([saveContract(db,{...input,name:'Updated'},id,1),saveContract(db,input,id,1)]);
    assert.deepEqual(edits.map(e=>e.status).sort(),['changed','saved']);
    sqlite.exec("DELETE FROM connections WHERE id='c'");
    const orphan = await getContract(db,id);
    assert.ok(orphan);
    assert.equal(orphan.connectionId,null);
    assert.equal(orphan.billingMode,'connection');
    assert.equal((await saveContract(db,{...orphan,name:'Orphaned'},id,orphan.revision)).status,'saved');
    assert.equal(await archiveContract(db,id,1),false);
    assert.equal(await archiveContract(db,id,orphan.revision+1),true);
    assert.deepEqual(await listActiveContracts(db),[]);
    assert.ok((await listContracts(db))[0].archivedAt);
    assert.equal((await saveContract(db,input,id,orphan.revision+2)).status,'changed');
  } finally {sqlite.close();}
});

function charges(sqlite: DatabaseSync) {
  const insert = sqlite.prepare(`INSERT INTO cost_records
    (connection_id,source_record_key,mapping_version,source_type,focus_input_version,source_ref,billing_currency,billed_cost,
    metric_id,grain,scope,completeness,observed_at,charge_period_start,charge_period_end,billing_period_start,billing_period_end,reported_date)
    VALUES (?,?,?,?,?,'https://example.invalid/invoice',?,?, 'service.fee','billing_cycle','account',?,
    '2026-02-16T00:00:00.000Z',?,?,?,?,?)`);
  const start = '2026-02-15T00:00:00.000Z';
  const end = '2026-02-16T00:00:00.000Z';
  const billStart = '2026-02-01T00:00:00.000Z';
  const billEnd = '2026-03-01T00:00:00.000Z';
  const add = (key:string,changes:Record<string,string|null> = {}) => {
    const item = {conn:'c',version:'service/1',source:'provider_api',focus:null,gross:input.amount,ccy:'USD',
      complete:'complete',start,end,billStart:null,billEnd:null,date:null,...changes};
    insert.run(item.conn,key,item.version,item.source,item.focus,item.ccy,item.gross,item.complete,item.start,item.end,item.billStart,item.billEnd,item.date);
  };
  add('actual',{gross:'00'+input.amount+'00'});
  add('billed-period',{start:null,end:null,billStart,billEnd});
  add('reported-day',{source:'native_focus',focus:'1.3',start:null,end:null,date:'2026-02-15'});
  add('wrong-amount',{gross:'9007199254740993.123456789012345679'});
  add('wrong-ccy',{ccy:'EUR'});
  add('other-connection',{conn:'c2'});
  add('estimated',{source:'estimate',gross:null});
  add('partial',{complete:'partial'});
  add('incomplete',{complete:'unknown'});
  add('collected-only',{start:null,end:null});
  add('wrong-period',{start:billStart,end:start,billStart,billEnd});
  sqlite.exec("UPDATE cost_records SET billing_account_key='known payer ' || connection_id");
}

test('metered Cloudflare charges cannot satisfy a fixed-fee renewal', async () => {
  const {sqlite,db} = fixture();
  try {
    const {saveContract,listEligibleCharges,linkContractCharge,loadContractLinkForRenewal,unlinkContractCharge} =
      await import('../src/lib/server/contracts.ts');
    const date = '2026-02-15';
    sqlite.exec("UPDATE connections SET provider_id = 'cloudflare' WHERE id = 'c'");
    charges(sqlite);
    const contract = await saveContract(db,input);
    assert.equal(contract.status,'saved');
    const candidate = (await listEligibleCharges(db,contract.id,date)).find(row=>row.sourceRecordKey === 'actual')!;
    assert.ok(await linkContractCharge(db,contract.id,1,date,candidate.sourceRecordKey,candidate.evidence));
    sqlite.exec(`UPDATE cost_records SET metric_id='cloudflare.daily_workers_billed_usage_cost',mapping_version='cloudflare/1'
      WHERE source_record_key IN ('actual','billed-period');
      UPDATE contract_charge_links SET snapshot=replace(replace(snapshot,'service.fee',
        'cloudflare.daily_workers_billed_usage_cost'),'service/1','cloudflare/1') WHERE source_record_key='actual'`);
    const link = await loadContractLinkForRenewal(db,contract.id,date);
    assert.equal(link?.status,'changed');
    assert.ok(await unlinkContractCharge(db,contract.id,2,link!.id));
    assert.ok(!(await listEligibleCharges(db,contract.id,date)).some(row=>['actual','billed-period'].includes(row.sourceRecordKey)));
  } finally {sqlite.close();}
});

test('AI/ML API model debits cannot pay a fixed-fee renewal even if stored on the billed axis', async () => {
  const {sqlite,db} = fixture();
  try {
    const {saveContract,listEligibleCharges,linkContractCharge,loadContractLinkForRenewal,paidContractLinkExists} =
      await import('../src/lib/server/contracts.ts');
    const date = '2026-02-15';
    sqlite.exec("UPDATE connections SET provider_id='aimlapi' WHERE id='c'");
    charges(sqlite);
    const contract = await saveContract(db,input);
    assert.equal(contract.status,'saved');
    const candidate = (await listEligibleCharges(db,contract.id,date)).find(row=>row.sourceRecordKey==='actual')!;
    assert.equal(await linkContractCharge(db,contract.id,1,date,candidate.sourceRecordKey,candidate.evidence),true);
    sqlite.exec(`UPDATE cost_records SET metric_id='aimlapi.daily_reported_model_cost',mapping_version='aimlapi/2'
      WHERE source_record_key IN ('actual','reported-day') AND connection_id='c';
      UPDATE contract_charge_links SET snapshot=replace(replace(snapshot,'service.fee',
        'aimlapi.daily_reported_model_cost'),'service/1','aimlapi/2') WHERE source_record_key='actual'`);
    assert.equal((await loadContractLinkForRenewal(db,contract.id,date))?.status,'changed');
    assert.equal(sqlite.prepare(`SELECT ${paidContractLinkExists('?1','?2')} AS paid`).get(contract.id,date)?.paid,0);

    const another = await saveContract(db,{...input,name:'Independent saved fee'});
    assert.equal(another.status,'saved');
    assert.deepEqual((await listEligibleCharges(db,another.id,date)).map(row=>row.sourceRecordKey),['billed-period']);
  } finally {sqlite.close();}
});

test('only exact, complete billed charges with applicable date evidence can pay one renewal of one contract', async () => {
  const {sqlite,db} = fixture();
  try {
    const {saveContract,getContract,listEligibleCharges,linkContractCharge,listContractLinks,unlinkContractCharge,
      loadPeriodContractLinks,archiveContract,paidContractLinkExists} = await import('../src/lib/server/contracts.ts');
    charges(sqlite);
    const originalLedger = sqlite.prepare('SELECT * FROM cost_records ORDER BY connection_id,source_record_key').all();
    const a = await saveContract(db,input);
    const b = await saveContract(db,input);
    const manual = await saveContract(db,{...input,billingMode:'manual',connectionId:null});
    assert.equal(a.status,'saved');
    assert.equal(b.status,'saved');
    assert.equal(manual.status,'saved');
    const date='2026-02-15';
    assert.deepEqual(await listEligibleCharges(db,manual.id,date),[]);
    assert.deepEqual(await listEligibleCharges(db,a.id,'2026-02-14'),[]);
    const candidates = await listEligibleCharges(db,a.id,date);
    const actual = candidates.find(c=>c.sourceRecordKey==='actual')!;
    assert.deepEqual(candidates.map(c=>c.sourceRecordKey).sort(),
      ['actual','billed-period','reported-day']);
    for (const key of ['wrong-ccy','wrong-amount','partial','wrong-period','other-connection','estimated']) {
      assert.equal(await linkContractCharge(db,a.id,1,date,key,actual.evidence),false);
    }
    assert.equal(await linkContractCharge(db,a.id,1,'2026-02-14','actual',actual.evidence),false);
    const competed = await Promise.all([linkContractCharge(db,a.id,1,date,'actual',actual.evidence),linkContractCharge(db,b.id,1,date,'actual',actual.evidence)]);
    assert.deepEqual(competed.sort(),[false,true]);
    const owner = (await getContract(db,a.id))!.revision===2 ? a.id : b.id;
    assert.equal(await linkContractCharge(db,owner,2,date,'reported-day',candidates.find(c=>c.sourceRecordKey==='reported-day')!.evidence),false);
    assert.deepEqual(await listEligibleCharges(db,owner,date),[]);
    assert.equal((await saveContract(db,{...input,amount:'12'},owner,2)).status,'locked');
    assert.equal((await saveContract(db,{...input,endsOn:date},owner,2)).status,'locked');
    assert.equal((await saveContract(db,{...input,endsOn:'2026-03-15'},owner,2)).status,'saved');
    const [paid] = await loadPeriodContractLinks(db,'2026-02-15','2026-02-16');
    assert.equal(paid.amount,input.amount);
    assert.equal(paid.status,'paid');
    assert.equal(paid.contractName,'Subscription');
    assert.equal(paid.projectId,'p');
    const valid = () => sqlite.prepare(`SELECT ${paidContractLinkExists('?1','?2')} AS paid`).get(owner,date)?.paid;
    assert.equal(valid(),1);
    assert.deepEqual(await loadPeriodContractLinks(db,'2026-02-01',date),[]);
    assert.deepEqual(sqlite.prepare('SELECT * FROM cost_records ORDER BY connection_id,source_record_key').all(),originalLedger);
    sqlite.exec("UPDATE cost_records SET source_revision='new',observed_at='2026-04-01' WHERE source_record_key='actual'");
    assert.equal((await listContractLinks(db,owner))[0].status,'paid');
    sqlite.exec("UPDATE cost_records SET billed_cost='9007199254740993.123456789012345679' WHERE source_record_key='actual'");
    assert.equal((await listContractLinks(db,owner))[0].status,'changed');
    assert.equal(valid(),0);
    sqlite.exec("DELETE FROM connections WHERE id='c'");
    assert.equal((await listContractLinks(db,owner))[0].status,'missing');
    assert.equal(await unlinkContractCharge(db,owner,1,paid.id),false);
    const orphan = (await getContract(db,owner))!;
    assert.equal(await unlinkContractCharge(db,owner,orphan.revision,paid.id),true);
    assert.equal((await listContractLinks(db,owner))[0].status,'unlinked');
    assert.deepEqual(await loadPeriodContractLinks(db,date,'2026-02-16'),[]);
    assert.equal((await saveContract(db,{...orphan,amount:'10'},owner,orphan.revision+1)).status,'locked');
    assert.equal(await archiveContract(db,owner,orphan.revision+1),true);
  } finally {sqlite.close();}
});

test('list exposes a sentinel when archived history extends beyond the page; active cap never hides an active contract', async () => {
  const {sqlite,db} = fixture();
  try {
    const {saveContract,listContracts,listActiveContracts} = await import('../src/lib/server/contracts.ts');
    const insert = sqlite.prepare(`INSERT INTO fixed_contracts(id,name,billing_mode,cadence,starts_on,
      first_renewal_on,amount,currency,tax_treatment) VALUES (?,?,'manual','monthly','2026-01-01','2026-02-01','0','EUR','exempt')`);
    for (let i=0; i<250; i++) insert.run('row'+i,'Fee '+String(i).padStart(3,'0'));
    assert.equal((await saveContract(db,input)).status,'limit');
    sqlite.exec("UPDATE fixed_contracts SET archived_at='2026-02-15' WHERE id='row0'");
    assert.equal((await saveContract(db,input)).status,'saved');
    assert.equal((await listContracts(db)).length,251);
    assert.deepEqual((await listContracts(db,250)).map(c=>c.id),['row0']);
    assert.equal((await listActiveContracts(db)).length,250);
  } finally {sqlite.close();}
});

test('a corrected candidate is rejected at write time; historical links survive archival and released source records can be relinked', async () => {
  const {sqlite,db} = fixture();
  try {
    const {saveContract,listEligibleCharges,linkContractCharge,listContractLinks,unlinkContractCharge,loadPeriodContractLinks,
      archiveContract} = await import('../src/lib/server/contracts.ts');
    const gross = '0.100000000000000001';
    const date = '2026-02-15';
    const cutoff = '2026-02-16';
    sqlite.prepare(`INSERT INTO cost_records(connection_id,source_record_key,mapping_version,source_type,source_ref,billing_currency,
      billed_cost,metric_id,grain,scope,completeness,observed_at,reported_date)
      VALUES ('c','fee','service/1','provider_api','billing','USD',?,'service.fee','billing_cycle','account','complete',?,?)`)
      .run(gross,cutoff,date);
    const terms = {...input,amount:'0.100000000000000000',taxAmount:'0.000000000000000001',taxTreatment:'excluded'} as const;
    const charge = await saveContract(db,terms);
    const other = await saveContract(db,terms);
    const unknownTax = await saveContract(db,{...terms,taxAmount:null});
    assert.equal(charge.status,'saved');
    assert.equal(other.status,'saved');
    assert.equal(unknownTax.status,'saved');
    assert.deepEqual(await listEligibleCharges(db,unknownTax.id,date),[]);
    const [candidate] = await listEligibleCharges(db,charge.id,date);
    assert.equal(candidate.amount,gross);
    const attempt = linkContractCharge(db,charge.id,1,date,'fee',candidate.evidence);
    sqlite.prepare("UPDATE cost_records SET completeness='partial' WHERE source_record_key='fee'").run();
    assert.equal(await attempt,false);
    sqlite.prepare("UPDATE cost_records SET completeness='complete' WHERE source_record_key='fee'").run();
    assert.equal(await linkContractCharge(db,charge.id,1,date,'fee',candidate.evidence),true);
    assert.equal(await archiveContract(db,charge.id,2),true);
    const [linked] = await loadPeriodContractLinks(db,date,cutoff);
    assert.equal(linked.status,'paid');
    sqlite.exec("UPDATE cost_records SET billing_account_key='different account' WHERE source_record_key='fee'");
    assert.equal((await loadPeriodContractLinks(db,date,cutoff))[0].status,'changed');
    assert.deepEqual(await listEligibleCharges(db,other.id,date),[]);
    assert.equal(await unlinkContractCharge(db,charge.id,3,linked.id),true);
    const [replacement] = await listEligibleCharges(db,other.id,date);
    assert.equal(await linkContractCharge(db,other.id,1,date,'fee',replacement.evidence),true);
    assert.equal((await listContractLinks(db,charge.id))[0].status,'unlinked');
    assert.deepEqual((await loadPeriodContractLinks(db,date,cutoff)).map(l=>[l.contractId,l.status]),[[other.id,'paid']]);
  } finally {sqlite.close();}
});

test('listing candidate charges seeks the connection, currency and exact amount before reading history', async () => {
  const plan: string[] = [];
  const {sqlite,db} = fixture(plan);
  try {
    const {saveContract,listEligibleCharges} = await import('../src/lib/server/contracts.ts');
    const contract = await saveContract(db,input);
    assert.equal(contract.status,'saved');
    charges(sqlite);
    assert.equal((await listEligibleCharges(db,contract.id,'2026-02-15')).length,3);
    assert.ok(plan.some(step => step.includes('contract_billed_candidates') && step.includes('<expr>=?')),plan.join('\n'));
  } finally {sqlite.close();}
});

test('pooled invoice credentials share an authoritative charge identity across source-key mappings; unknown payer collisions need review', async () => {
  const {sqlite,db} = fixture();
  try {
    const {saveContract,listEligibleCharges,linkContractCharge,listContractLinks,unlinkContractCharge} = await import('../src/lib/server/contracts.ts');
    sqlite.exec("UPDATE connections SET provider_id='fal'");
    const insert = sqlite.prepare(`INSERT INTO cost_records(connection_id,source_record_key,source_type,source_ref,mapping_version,
      billing_account_key,billing_currency,billed_cost,metric_id,grain,scope,resource_id,completeness,observed_at,charge_period_start,charge_period_end)
      VALUES (?,?,'provider_api','invoice','fal/1',?,'USD','10','fal.focus_invoice_billed_cost','billing_cycle','resource',
      'billing-account/shared/invoice/one/charge/15/16','complete','2026-02-16','2026-02-15','2026-02-16')`);
    insert.run('c','export-1','pooled');
    insert.run('c2','export-2','pooled');
    const date='2026-02-15';
    const a = await saveContract(db,{...input,amount:'10'});
    const b = await saveContract(db,{...input,amount:'10',connectionId:'c2'});
    assert.equal(a.status,'saved');
    assert.equal(b.status,'saved');
    const [first] = await listEligibleCharges(db,a.id,date);
    const [second] = await listEligibleCharges(db,b.id,date);
    assert.ok(first && second);
    assert.equal(await linkContractCharge(db,a.id,1,date,first.sourceRecordKey,first.evidence),true);
    assert.deepEqual(await listEligibleCharges(db,b.id,date),[]);
    assert.equal(await linkContractCharge(db,b.id,1,date,second.sourceRecordKey,second.evidence),false);
    sqlite.exec("UPDATE cost_records SET billing_account_key='independent' WHERE connection_id='c2'");
    const [independent] = await listEligibleCharges(db,b.id,date);
    assert.ok(independent);
    assert.equal(await linkContractCharge(db,b.id,1,date,independent.sourceRecordKey,independent.evidence),true);
    const [active] = await listContractLinks(db,a.id);
    assert.equal(await unlinkContractCharge(db,a.id,2,active.id),true);
    sqlite.exec("UPDATE cost_records SET billing_account_key=NULL WHERE connection_id='c'");
    assert.deepEqual(await listEligibleCharges(db,a.id,date),[]);
    assert.equal((await listContractLinks(db,b.id))[0].status,'changed');
  } finally {sqlite.close();}
});

test('the selected charge material and authoritative reported date must still agree at link time', async () => {
  const {sqlite,db} = fixture();
  try {
    const {saveContract,listEligibleCharges,linkContractCharge,loadContractLinkForRenewal} = await import('../src/lib/server/contracts.ts');
    charges(sqlite);
    const a = await saveContract(db,input);
    assert.equal(a.status,'saved');
    const date='2026-02-15';
    const candidate = (await listEligibleCharges(db,a.id,date)).find(c=>c.sourceRecordKey==='actual')!;
    assert.match(candidate.evidence,/^[A-Za-z0-9_-]{43}$/);
    sqlite.exec("UPDATE cost_records SET billing_account_key='other owner' WHERE source_record_key='actual'");
    assert.equal(await linkContractCharge(db,a.id,1,date,'actual',candidate.evidence),false);
    sqlite.exec("UPDATE cost_records SET reported_date='2026-02-14' WHERE source_record_key='actual'");
    assert.equal((await listEligibleCharges(db,a.id,date)).some(c=>c.sourceRecordKey==='actual'),false);
    sqlite.exec("UPDATE cost_records SET reported_date='2026-02-15' WHERE source_record_key='actual'");
    const refreshed = (await listEligibleCharges(db,a.id,date)).find(c=>c.sourceRecordKey==='actual')!;
    sqlite.exec("UPDATE cost_records SET observed_at='2026-02-18' WHERE source_record_key='actual'");
    assert.equal(await linkContractCharge(db,a.id,1,date,'actual',refreshed.evidence),true);
    assert.equal((await loadContractLinkForRenewal(db,a.id,date))?.status,'paid');
    assert.equal(await loadContractLinkForRenewal(db,a.id,'2026-03-15'),null);
  } finally {sqlite.close();}
});

test('a newer Fastly invoice revision that moves the billed period invalidates the linked renewal even at the same price', async () => {
  const {sqlite,db} = fixture();
  try {
    const {saveContract,listEligibleCharges,linkContractCharge,loadContractLinkForRenewal,paidContractLinkExists} =
      await import('../src/lib/server/contracts.ts');
    sqlite.exec("UPDATE connections SET provider_id='fastly'");
    const insert = sqlite.prepare(`INSERT INTO cost_records(connection_id,source_record_key,source_type,source_ref,mapping_version,
      billing_account_key,billing_currency,billed_cost,metric_id,grain,scope,resource_id,completeness,source_revision,observed_at,
      billing_period_start,billing_period_end) VALUES (?,?,'provider_api','invoice','fastly/2','payer','USD','50',
      'fastly.invoiced_amount','billing_cycle','resource','invoice/123','complete',?,?,?,?)`);
    insert.run('c','original','2026-03-03','2026-03-07','2026-01-01','2026-02-01');
    const contract = await saveContract(db,{...input,amount:'50'});
    assert.equal(contract.status,'saved');
    const date = '2026-01-15';
    const [candidate] = await listEligibleCharges(db,contract.id,date);
    assert.ok(await linkContractCharge(db,contract.id,1,date,candidate.sourceRecordKey,candidate.evidence));
    const status = async () => (await loadContractLinkForRenewal(db,contract.id,date))?.status;
    const paid = () => sqlite.prepare(`SELECT ${paidContractLinkExists('?1','?2')} AS paid`).get(contract.id,date)!.paid;

    // A newer source revision can arrive first at the other credential.
    insert.run('c2','other-export','2026-03-04','2026-03-05','2026-02-01','2026-03-01');
    assert.equal(await status(),'changed');
    assert.equal(paid(),0);
    sqlite.exec("UPDATE cost_records SET source_revision='2026-03-02', observed_at='2026-03-08' WHERE connection_id='c2'");
    assert.equal(await status(),'paid');
    sqlite.exec("UPDATE cost_records SET source_revision='2026-03-03' WHERE connection_id='c2'");
    assert.equal(await status(),'changed');
    sqlite.exec("UPDATE cost_records SET billing_period_start='2026-01-01',billing_period_end='2026-02-01' WHERE connection_id='c2'");
    assert.equal(await status(),'paid');
    for (const [field,value] of [
      ['reported_date','2026-01-16'],['charge_period_start','2026-01-16'],['charge_period_end','2026-01-17']
    ]) {
      sqlite.prepare('UPDATE cost_records SET '+field+"=? WHERE connection_id='c2'").run(value);
      assert.equal(await status(),'changed');
      sqlite.exec('UPDATE cost_records SET '+field+"=NULL WHERE connection_id='c2'");
      assert.equal(await status(),'paid');
    }
  } finally {sqlite.close();}
});

test('Cloudflare fixed lines reconcile one renewal across connections and are never inserted in the cost ledger',async()=>{
  const {db,sqlite}=fixture();
  try {
    const {createToken,encryptCredentials}=await import('../../../packages/core/src/security.ts');
    const {loadContractLinkForRenewal,loadPeriodContractLinks,recordCloudflareFixedInvoice,paidContractLinkExists,
      saveContract,unlinkContractCharge}=await import('../src/lib/server/contracts.ts');
    const {addFixedCosts,summarizeFixedCosts}=await import('../src/lib/server/fixed-cost-forecast.ts');
    const key=createToken();
    const accountId='0123456789abcdef0123456789abcdef';
    sqlite.exec("UPDATE connections SET provider_id='cloudflare' WHERE id IN ('c','c2')");
    for (const id of ['c','c2']) sqlite.prepare('INSERT INTO credentials(connection_id,encrypted) VALUES(?,?)')
      .run(id,await encryptCredentials(key,id,{accountId:id==='c2' ? accountId.toUpperCase() : accountId,apiKey:'synthetic-key'}));

    const a=await saveContract(db,input);
    const alias=await saveContract(db,{...input,connectionId:'c2'});
    assert.equal(a.status,'saved');
    assert.equal(alias.status,'saved');
    const now=new Date('2026-02-20T00:00:00Z');
    const date='2026-02-15';
    const evidence={invoiceNumber:'IN-242421',lineNumber:'5',issuedOn:date,serviceStart:date,serviceEnd:'2026-03-14',
      amount:input.amount,currency:'USD',attested:true};
    function record(id:string,revision:number,fields:typeof evidence=evidence) {
      return recordCloudflareFixedInvoice(db,key,id,revision,date,0,fields,now);
    }

    assert.equal(await record(a.id,1),true);
    assert.equal(await record(a.id,1),false);
    assert.equal(await record(alias.id,1,{...evidence,invoiceNumber:'in-242421'}),false);
    assert.equal(sqlite.prepare('SELECT count(*) AS n FROM cost_records').get()?.n,0);
    const linked=await loadContractLinkForRenewal(db,a.id,date);
    assert.equal(linked?.status,'recorded');
    assert.equal(linked.sourceType,'manual_invoice');
    assert.equal(linked.invoiceNumber,evidence.invoiceNumber);
    assert.equal(linked.invoiceLine,5);
    assert.equal(linked.invoiceServiceEnd,'2026-03-14');
    const reminderCheck=()=>sqlite.prepare(`SELECT ${paidContractLinkExists('?', '?')} AS paid`).get(a.id,date)?.paid;
    assert.equal(reminderCheck(),0);

    const report=await loadPeriodContractLinks(db,'2026-02-01','2026-03-01');
    const fixed=summarizeFixedCosts([{...input,id:a.id,revision:2,archivedAt:null}],report,'2026-02-01','2026-03-01');
    assert.deepEqual(fixed.totals[0]?.recordedInvoiceBilled,{currency:'USD',amount:input.amount});
    assert.equal(fixed.rows[0]?.recordedInvoice,true);
    assert.deepEqual(addFixedCosts({
      connectionId:'c',currency:'USD',forecast:{currency:'USD',amount:'0.000000000000000002'},scenarioRange:null
    },fixed),{
      billed:{currency:'USD',amount:input.amount},recordedInvoiceBilled:{currency:'USD',amount:input.amount},
      scheduled:{currency:'USD',amount:'0'},unresolved:0,
      monthEndTotal:{currency:'USD',amount:'9007199254740993.12345678901234568'},scenarioRange:null
    });

    // Rotation or pause changes the saved scope. The snapshot remains in history for explicit review.
    sqlite.exec("UPDATE connections SET generation=generation+1 WHERE id='c'");
    assert.equal((await loadContractLinkForRenewal(db,a.id,date))?.status,'changed');
    assert.equal(reminderCheck(),0);
    assert.equal(await record(alias.id,1),false);
    assert.equal(await unlinkContractCharge(db,a.id,2,linked.id),true);
    assert.equal(await record(alias.id,1),true);
  } finally {sqlite.close();}
});

test('Cloudflare fixed line checks the exact quote, original currency, invoice dates and active account evidence',async()=>{
  const {db,sqlite}=fixture();
  try {
    const {createToken,encryptCredentials}=await import('../../../packages/core/src/security.ts');
    const {loadContractLinkForRenewal,recordCloudflareFixedInvoice,saveContract}=await import('../src/lib/server/contracts.ts');
    const key=createToken();
    const now=new Date('2026-02-20T00:00:00Z');
    const date='2026-02-15';
    const evidence={invoiceNumber:'IN-242421',lineNumber:'1',issuedOn:date,serviceStart:date,serviceEnd:'2026-03-14',
      amount:'0.00',currency:'USD',attested:true};
    const saved=await saveContract(db,{...input,amount:'0'});
    assert.equal(saved.status,'saved');
    const record=(fields:typeof evidence=evidence)=>recordCloudflareFixedInvoice(db,key,saved.id,1,date,0,fields,now);
    assert.equal(await record(),false);
    sqlite.exec("UPDATE connections SET provider_id='cloudflare' WHERE id='c'");
    assert.equal(await record(),false);
    sqlite.prepare('INSERT INTO credentials(connection_id,encrypted) VALUES(?,?)')
      .run('c',await encryptCredentials(key,'c',{accountId:'0123456789abcdef0123456789abcdef'}));
    for (const invalid of [
      {invoiceNumber:'https://accounts.example/IN-242421'}, {lineNumber:'01'}, {issuedOn:'2026-02-21'},
      {issuedOn:'2026-02-31'}, {serviceStart:'2026-02-16'}, {serviceEnd:'2026-02-14'}, {amount:'0.01'},
      {amount:'0e1'}, {currency:'EUR'}, {attested:false}
    ]) assert.equal(await record({...evidence,...invalid}),false,JSON.stringify(invalid));
    sqlite.exec("UPDATE connections SET generation=1 WHERE id='c'");
    assert.equal(await record(),false);
    const newForm=()=>recordCloudflareFixedInvoice(db,key,saved.id,1,date,1,evidence,now);
    const concurrent=await Promise.all([newForm(),newForm()]);
    assert.deepEqual(concurrent.sort(),[false,true]);
    assert.equal((await loadContractLinkForRenewal(db,saved.id,date))?.amount,'0');

    const taxes=await saveContract(db,{...input,amount:'9'.repeat(128),taxTreatment:'excluded',taxAmount:'1'});
    assert.equal(taxes.status,'saved');
    const gross='1'+'0'.repeat(128);
    assert.equal(await recordCloudflareFixedInvoice(db,key,taxes.id,1,date,1,{
      ...evidence,lineNumber:'2',amount:gross
    },now),true);
    assert.equal((await loadContractLinkForRenewal(db,taxes.id,date))?.amount,gross);
  } finally {sqlite.close();}
});

test('a confirmed PostHog invoice void rejects pending links and changes linked renewal evidence', async () => {
  const {sqlite,db} = fixture();
  try {
    const {saveContract,listEligibleCharges,linkContractCharge,loadContractLinkForRenewal,paidContractLinkExists} =
      await import('../src/lib/server/contracts.ts');
    sqlite.exec("UPDATE connections SET provider_id='posthog'");
    const payer = 'a'.repeat(64);
    const invoice = 'invoice/one';
    const pendingInvoice = 'invoice/two';
    const date = '2026-01-15';
    const insert = sqlite.prepare(`INSERT INTO cost_records(connection_id,source_record_key,source_type,source_ref,mapping_version,
      billing_account_key,billing_currency,billed_cost,metric_id,grain,scope,resource_id,completeness,observed_at,
      billing_period_start,billing_period_end) VALUES (?,?,'provider_api','invoice','posthog/1',?,
      'USD','50','posthog.invoice_total','billing_cycle','resource',?,'complete','2026-02-02','2026-01-01','2026-02-01')`);
    insert.run('c','original',payer,invoice);
    insert.run('c2','different',payer,pendingInvoice);
    const linked = await saveContract(db,{...input,amount:'50'});
    const pending = await saveContract(db,{...input,amount:'50',connectionId:'c2'});
    assert.equal(linked.status,'saved');
    assert.equal(pending.status,'saved');
    const [candidate] = await listEligibleCharges(db,linked.id,date);
    assert.ok(await linkContractCharge(db,linked.id,1,date,candidate.sourceRecordKey,candidate.evidence));
    const readLink = () => loadContractLinkForRenewal(db,linked.id,date);
    assert.equal((await readLink())?.status,'paid');
    const [staleCandidate] = await listEligibleCharges(db,pending.id,date);
    assert.ok(staleCandidate);

    const voidInvoice = sqlite.prepare('INSERT INTO posthog_void_invoices VALUES (?,?,?)');
    voidInvoice.run(payer,invoice,'2026-02-03T00:00:00.000Z');
    voidInvoice.run(payer,pendingInvoice,'2026-02-03T00:00:00.000Z');

    const review = await readLink();
    assert.equal(review?.status,'changed');
    assert.equal(review?.amount,'50');
    assert.equal(sqlite.prepare(`SELECT ${paidContractLinkExists('?1','?2')} AS paid`).get(linked.id,date)!.paid,0);
    assert.deepEqual(await listEligibleCharges(db,pending.id,date),[]);
    assert.equal(await linkContractCharge(db,pending.id,1,date,staleCandidate.sourceRecordKey,staleCandidate.evidence),false);
  } finally {sqlite.close();}
});
