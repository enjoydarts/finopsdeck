import assert from 'node:assert/strict'
import test from 'node:test'
import * as report from '../oci/cost-report.ts'

const columns = ['lineItem/referenceNo','lineItem/backReferenceNo','lineItem/TenantId','lineItem/intervalUsageStart',
  'lineItem/intervalUsageEnd','product/service','product/region','product/resourceId','cost/subscriptionId','cost/productSku',
  'cost/billingUnitReadable','cost/overageFlag','cost/currencyCode','cost/myCost','usage/billedQuantity','cost/unitPrice',
  'lineItem/isCorrection','tags/test','product/compartmentId']
const cells = ['B2','B1','ocid1.tenancy.oc1..AbC','2024-02-29T01:00:00Z','2024-02-29T02:00:00.015Z',
  '"Compute, ""VM"""','','','Sub','SKU-1','Unit Hours','N','usd','-9007199254740993.0010','-1e-3','','true','"private\r\nnote"','ocid1.compartment.oc1..TeamA']
const record = (changes: Record<number,string> = {}) => cells.map((cell,i) => changes[i] ?? cell).join(',')
const csv = (changes: Record<number,string> = {}) => columns.join(',') + '\r\n' + record(changes)
function rejected(input: string, code: string, row?: number, maxRows = 3) {
  assert.throws(() => report.parseOciCostReport(input,maxRows), e =>
    e instanceof report.OciCostReportError && e.code === code && (row === undefined || e.row === row) &&
    !e.message.includes('private'))
}

test('reads numbered proprietary corrections exactly and discards tag data', () => {
  assert.deepEqual(report.parseOciCostReport('\ufeff' + csv() + '\r\n',1), [{
    reference:'B2', backReference:'B1', tenancy:'ocid1.tenancy.oc1..AbC', subscription:'Sub',
    start:'2024-02-29T01:00:00.000Z', end:'2024-02-29T02:00:00.015Z', service:'Compute, "VM"', region:null,
    resource:null, compartment:'ocid1.compartment.oc1..TeamA', sku:'SKU-1', unit:'Unit Hours', overage:'N', currency:'USD', amount:'-9007199254740993.001',
    quantity:'-0.001', unitPrice:null, correction:true
  }])
})

test('keeps zero, optional missing decimals, and distinct SKU and resource identity', () => {
  const [row] = report.parseOciCostReport(csv({1:'',6:'Region',7:'Resource',13:'-0.000',14:'',15:'1.25e1',16:'false'}),1)
  assert.deepEqual([row!.amount,row!.region,row!.resource,row!.quantity,row!.unitPrice,row!.correction,row!.backReference],
    ['0','Region','Resource',null,'12.5',false,null])
})

test('validates native schema, record width, quoting and logical row counts', () => {
  rejected('BilledCost,BillingCurrency\n0,USD','schema',1)
  rejected(columns.join(','),'schema')
  rejected(columns.join(',') + ',cost/myCost\n' + record() + ',0','schema',1)
  rejected(csv() + '\n' + record() + ',','row',3)
  for (const invalid of ['"private','"private"x','a"private','private\rX']) rejected(csv({17:invalid}),'row',2)
  rejected(csv() + '\n' + record(),'limit',3,1)
})

test('rejects invalid native values without returning source text', () => {
  for (const changes of [
    {0:''}, {0:'a\tprivate'}, {1:''}, {1:'B2'}, {2:'ocid1.user.oc1..abc'}, {3:'2024-02-30T01:00:00Z'},
    {3:'2023-02-29T01:00:00Z'}, {3:'2024-02-29T02:00:00.015Z'}, {3:'2024-02-29T04:00:00Z'},
    {3:'2024-02-29T01:00:00.0001Z'}, {3:'2024-02-29T01:00:00+09:00'}, {12:'ZZZ'},
    {13:''}, {13:'1e100'}, {13:'NaN'}, {13:'1'.repeat(81)}, {14:'0x5'}, {15:' 1'}, {16:'false'}, {16:'yes'},
    {5:'"private\nservice"'}
  ] as Record<number,string>[]) rejected(csv(changes),'row',2)
  assert.equal(report.parseOciCostReport(csv({13:'9'.repeat(80)}),1)[0]!.amount.length,80)
})

test('reads minute UTC boundaries and the tenancy spelling used by Oracle’s loader', () => {
  const input = csv({3:'2024-02-29T01:00Z',4:'2024-02-29T02:00Z'}).replace('lineItem/TenantId','lineItem/tenantId')
  const [line] = report.parseOciCostReport(input,1)
  assert.equal(line!.start,'2024-02-29T01:00:00.000Z')
  assert.equal(line!.end,'2024-02-29T02:00:00.000Z')
  rejected(input.replace('lineItem/tenantId','lineItem/TenantId,lineItem/tenantId'),'schema',1)
  rejected(csv({3:'2024-02-29T24:00Z'}),'row',2)
  rejected(csv({12:'uſd'}),'row',2)
})

test('accepts projected native headers in different order and requires correction evidence', () => {
  const ids = [13,16,12,3,4,2,1,0,8]
  const projected = ids.map(i => columns[i]).join(',') + '\n' + ids.map(i => i === 8 ? '' : cells[i]).join(',')
  const [line] = report.parseOciCostReport(projected,1)
  assert.equal(line!.subscription,null)
  assert.equal(line!.compartment,null)
  rejected(projected.replace('cost/subscriptionId','custom/subscription'),'schema',1)
  assert.equal(line!.quantity,null)
  assert.equal(line!.unitPrice,null)
  rejected(projected.replace('lineItem/isCorrection','custom/flag'),'schema',1)
  rejected(projected.replace('lineItem/backReferenceNo','custom/back'),'schema',1)
})

test('matches ASCII case variants of native headers and rejects ambiguous columns', () => {
  const native = csv().replace('lineItem/backReferenceNo','lineItem/backreferenceNo')
    .replace('lineItem/isCorrection','lineItem/iscorrection').replace('cost/productSku','COST/PRODUCTSKU')
  assert.equal(report.parseOciCostReport(native,1)[0]!.backReference,'B1')
  rejected(native.replace('tags/test','lineItem/backReferenceNO'),'schema',1)
  rejected(native.replace('cost/subscriptionId','cost/ſubscriptionId'),'schema',1)
  assert.equal(report.parseOciCostReport(native.replace('COST/PRODUCTSKU','COST/PRODUCTSKU'),1)[0]!.sku,null)
})
