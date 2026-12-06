import assert from 'node:assert/strict';
import test from 'node:test';
import {parseFocusCostUsageCsv} from '../src/lib/server/focus-cost-usage-format.ts';
import {
  checkFocusCostUsageHeaders, checkFocusCostUsageRow, createFocusCostUsageDatasetChecker, focusCostUsageColumns,
  focusCostUsageDecimalPattern, normalizeFocusCostUsageDecimal, summarizeFocusCostUsageApplicability
} from '../src/lib/server/focus-cost-usage-rules.ts';

const usage = {
  BilledCost:'0.3', BillingAccountId:'payer', BillingAccountName:'', BillingCurrency:'USD',
  BillingPeriodEnd:'2026-12-01T00:00:00Z', BillingPeriodStart:'2026-11-01T00:00:00Z',
  ChargeCategory:'Usage', ChargeClass:'', ChargeDescription:'Metered resource',
  ChargePeriodEnd:'2026-10-31T01:00:00Z', ChargePeriodStart:'2026-10-31T00:00:00Z',
  ContractedCost:'0.3', EffectiveCost:'0.3', HostProviderName:'Hosting', InvoiceIssuerName:'Invoicing',
  ListCost:'0.3', PricingQuantity:'3', PricingUnit:'h', ServiceCategory:'Compute',
  ServiceName:'Virtual machine', ServiceProviderName:'Metering', SkuId:'sku', SkuPriceId:'sku-price'
};

const discountedUsage = {...usage,CommitmentDiscountId:'discount',CommitmentDiscountCategory:'Usage',
  CommitmentDiscountType:'Reserved',CommitmentDiscountStatus:'Used',CommitmentDiscountQuantity:'0',CommitmentDiscountUnit:'h'};

test('requires canonical 1.3 columns and treats deprecated names as optional evidence', () => {
  assert.equal(Object.keys(focusCostUsageColumns).length,65);
  assert.equal(checkFocusCostUsageHeaders([...Object.keys(usage),'ProviderName','PublisherName','x_Note']),null);
  const withoutProvider = Object.keys(usage).filter(name => name !== 'ServiceProviderName');
  assert.equal(checkFocusCostUsageHeaders([...withoutProvider,'ProviderName'])?.column,'ServiceProviderName');
  assert.equal(checkFocusCostUsageHeaders([...Object.keys(usage),'InvoiceDetailId'])?.column,'InvoiceDetailId');
  assert.equal(checkFocusCostUsageHeaders([...Object.keys(usage),'BilledCost'])?.column,'BilledCost');
});

test('requires conditional headers when the relevant capabilities are declared together', () => {
  const headers = Object.keys(usage);
  assert.equal(checkFocusCostUsageHeaders(headers,{PUBLIC_PRICE_LIST_SUPPORTED:true})?.column,'ListUnitPrice');
  assert.equal(checkFocusCostUsageHeaders([...headers,'ListUnitPrice'],{PUBLIC_PRICE_LIST_SUPPORTED:true}),null);
  assert.equal(checkFocusCostUsageHeaders([...headers,'ListUnitPrice'],{
    PUBLIC_PRICE_LIST_SUPPORTED:true, UNIT_PRICING_SUPPORTED:true
  })?.column,'SkuMeter');
  const summary = summarizeFocusCostUsageApplicability({ACCOUNT_NAMING_SUPPORTED:false,TAGGING_SUPPORTED:true});
  assert.deepEqual(summary.applicable,['TAGGING_SUPPORTED']);
  assert.deepEqual(summary.notApplicable,['ACCOUNT_NAMING_SUPPORTED']);
  assert.ok(summary.unknown.includes('USAGE_MEASUREMENT_SUPPORTED'));
  assert.equal(checkFocusCostUsageRow({...usage,Tags:'{"x":"high"}'},{TAGGING_SUPPORTED:false})?.column,'Tags');
});

test('enforces whole UTC seconds and permits a charge period before its billing period', () => {
  assert.equal(checkFocusCostUsageRow(usage),null);
  assert.equal(checkFocusCostUsageRow({...usage,BillingPeriodStart:'2026-11-01T00:00:00.000Z'})?.column,'BillingPeriodStart');
  assert.equal(checkFocusCostUsageRow({...usage,ChargePeriodEnd:'2026-02-30T00:00:00Z'})?.column,'ChargePeriodEnd');
  assert.equal(checkFocusCostUsageRow({...usage,ChargePeriodEnd:usage.ChargePeriodStart})?.column,'ChargePeriodEnd');
});

test('checks FOCUS numeric syntax, preserves signed costs, and requires nonnegative unit prices', () => {
  for (const token of ['+1','1E+2','1e2','1\n','1,000','=3','-1+2']) assert.equal(focusCostUsageDecimalPattern.test(token),false,token);
  assert.equal(focusCostUsageDecimalPattern.test('-4.2E-7'),true);
  assert.equal(normalizeFocusCostUsageDecimal('-.5E1'),'-5');
  assert.equal(normalizeFocusCostUsageDecimal('005.E-1'),'0.5');
  assert.throws(()=>normalizeFocusCostUsageDecimal('.'),RangeError);
  const digits = '1'.repeat(127);
  assert.equal(normalizeFocusCostUsageDecimal('.' + digits),'0.' + digits);
  const decimals = new Map<string,string>();
  assert.equal(checkFocusCostUsageRow({...usage,BilledCost:'.003E2'}, {}, decimals),null);
  assert.equal(decimals.get('BilledCost'),'0.3');
  assert.equal(checkFocusCostUsageRow({...usage,BilledCost:'9'.repeat(129)})?.rule,'finopsdeck-decimal-bound');
  assert.equal(checkFocusCostUsageRow({...usage,BilledCost:'-0004.2E-7'}),null);
  assert.equal(checkFocusCostUsageRow({...usage,ListUnitPrice:'-0.1'})?.column,'ListUnitPrice');
  assert.equal(checkFocusCostUsageRow({...usage,ListUnitPrice:'0.1'}),null);
  assert.equal(checkFocusCostUsageRow({...usage,ListUnitPrice:'0.10000000000000001'})?.column,'ListCost');
});

test('checks schema nullability and paired quantities and units using row evidence', () => {
  assert.equal(checkFocusCostUsageRow({...usage,BillingAccountName:''}),null);
  assert.equal(checkFocusCostUsageRow({...usage,BillingAccountName:''},{ACCOUNT_NAMING_SUPPORTED:true})?.column,'BillingAccountName');
  assert.equal(checkFocusCostUsageRow({...usage,ServiceName:''})?.column,'ServiceName');
  assert.equal(checkFocusCostUsageRow({...usage,PricingUnit:''})?.column,'PricingUnit');
  assert.equal(checkFocusCostUsageRow({...usage,SkuPriceId:''})?.column,'SkuPriceId');
  assert.equal(checkFocusCostUsageRow({...usage,ConsumedQuantity:'0',ConsumedUnit:''})?.column,'ConsumedUnit');
  assert.equal(checkFocusCostUsageRow({...usage,ConsumedQuantity:'',ConsumedUnit:''})?.column,'ConsumedQuantity');
  assert.equal(checkFocusCostUsageRow({...usage,ChargeClass:'Correction',ConsumedQuantity:'',ConsumedUnit:''}),null);
  assert.equal(checkFocusCostUsageRow({...usage,PricingCurrency:'credits'}),null);
  assert.equal(checkFocusCostUsageRow({...usage,BillingCurrency:'credits'})?.column,'BillingCurrency');
});

test('enforces selected tax, correction, enumerated, and reference rules', () => {
  const tax = {...usage,ChargeCategory:'Tax',PricingQuantity:'',PricingUnit:'',SkuId:'',SkuPriceId:'',HostProviderName:''};
  assert.equal(checkFocusCostUsageRow(tax),null);
  assert.equal(checkFocusCostUsageRow({...tax,PricingQuantity:'0',PricingUnit:'h'})?.column,'PricingQuantity');
  assert.equal(checkFocusCostUsageRow({...usage,ChargeClass:'Adjustment'})?.column,'ChargeClass');
  assert.equal(checkFocusCostUsageRow({...usage,ServiceSubcategory:'File Storage'})?.column,'ServiceSubcategory');
  assert.equal(checkFocusCostUsageRow({...usage,ServiceSubcategory:'Virtual Machines'}),null);
  assert.equal(checkFocusCostUsageRow(discountedUsage),null);
  assert.equal(checkFocusCostUsageRow({...discountedUsage,CommitmentDiscountStatus:'Active'})?.column,'CommitmentDiscountStatus');
  assert.equal(checkFocusCostUsageRow({...usage,ResourceId:'',ResourceName:'vm'})?.column,'ResourceName');
});

test('requires structured JSON syntax, unique keys, and scalar tag values', () => {
  assert.equal(checkFocusCostUsageRow({...usage,Tags:'{"environment":"test","amount":9007199254740993,"final":true}'}),null);
  assert.equal(checkFocusCostUsageRow({...usage,Tags:'{"a":1,"\\u0061":2}'})?.column,'Tags');
  assert.equal(checkFocusCostUsageRow({...usage,Tags:'{"a":{"nested":true}}'})?.column,'Tags');
  assert.equal(checkFocusCostUsageRow({...usage,ContractApplied:'[]'})?.column,'ContractApplied');
  assert.equal(checkFocusCostUsageRow({...usage,ContractApplied:'{"Elements":[]}'})?.column,'ContractApplied');
});

test('checks defined SKU price property names and value types without interpreting custom values', () => {
  const check = (SkuPriceDetails:string) => checkFocusCostUsageRow({...usage,SkuPriceDetails});
  assert.equal(check('{"CoreCount":4,"StorageClass":"Archive","x_Optional":null}'),null);
  assert.equal(check('{"CoreCount":"4"}')?.rule,'CAU-SkuPriceDetails-C-021-M');
  assert.equal(check('{"storageClass":"Archive"}')?.rule,'CAU-SkuPriceDetails-C-017-C');
});

test('checks allocation method elements, required ratio, and quantity-unit relationship', () => {
  const check = (AllocatedMethodDetails:string) => checkFocusCostUsageRow({...usage,AllocatedMethodDetails});
  assert.equal(check('{"Elements":[{"AllocatedRatio":0.5,"UsageQuantity":4,"UsageUnit":"cores","x_Custom":true}]}'),null);
  assert.equal(check('{"Elements":[{"UsageUnit":"cores"}]}')?.rule,'CAU-AllocatedMethodDetailsObject-O-012-M');
  assert.equal(check('{"Elements":[{"AllocatedRatio":0.5,"UsageQuantity":4}]}')?.rule,'CAU-AllocatedMethodDetailsObject-O-016-C');
  assert.equal(check('{"Elements":[{"AllocatedRatio":0.5},{"AllocatedRatio":0.50}]}')?.rule,'JsonObjectFormat-A-007-M');
});

test('checks contract application property types and accepts the two published identifier spellings', () => {
  const check = (ContractApplied:string) => checkFocusCostUsageRow({...usage,ContractApplied});
  assert.equal(check('{"Elements":[{"ContractID":"c","ContractCommitmentID":"k","ContractCommitmentAppliedCost":40}]}'),null);
  assert.equal(check('{"Elements":[{"ContractId":"c","ContractCommitmentId":"k","ContractCommitmentAppliedQuantity":2,"ContractCommitmentAppliedUnit":"hours"}]}'),null);
  assert.equal(check('{"Elements":[{"ContractId":"c","ContractCommitmentId":"k"}]}')?.rule,'CAU-ContractAppliedObject-O-046-C');
  assert.equal(check('{"Elements":[{"ContractId":"c","ContractID":"c","ContractCommitmentId":"k","ContractCommitmentAppliedCost":40}]}')?.rule,'CAU-ContractAppliedObject-O-014-M');
  assert.equal(check('{"Elements":[{"ContractId":"c","ContractCommitmentId":"k","ContractCommitmentAppliedQuantity":2}]}')?.rule,'CAU-ContractAppliedObject-O-066-C');
  assert.equal(check('{"Elements":[{"ContractId":"c","ContractCommitmentId":"k","ContractCommitmentAppliedCost":"40"}]}')?.rule,'CAU-ContractAppliedObject-O-043-M');
});

test('checks the charge and commitment eligibility for a reported commitment quantity', () => {
  assert.equal(checkFocusCostUsageRow(discountedUsage),null);
  assert.equal(checkFocusCostUsageRow({...discountedUsage,CommitmentDiscountQuantity:'',CommitmentDiscountUnit:''})?.rule,'CAU-CommitmentDiscountQuantity-C-005-C');
  assert.equal(checkFocusCostUsageRow({...usage,CommitmentDiscountId:'',
    CommitmentDiscountQuantity:'0',CommitmentDiscountUnit:'h'})?.rule,'CAU-CommitmentDiscountQuantity-C-007-C');
});

test('checks SKU and contract parent identity per provider and per file', () => {
  const check = createFocusCostUsageDatasetChecker();
  assert.equal(check(usage),null);
  assert.equal(check({...usage,SkuId:'sku'}),null);
  assert.equal(check({...usage,SkuId:'different',ServiceProviderName:'Another provider'}),null);
  assert.equal(check({...usage,SkuId:'different'})?.rule,'CAU-SkuPriceId-C-008-M');
  assert.equal(createFocusCostUsageDatasetChecker()({...usage,SkuId:'different'}),null);

  const onContract = (ContractId:string) => ({...usage,ContractApplied:JSON.stringify({
    Elements:[{ContractId, ContractCommitmentId:'k', ContractCommitmentAppliedCost:40}]
  })});
  const checkContracts = createFocusCostUsageDatasetChecker();
  assert.equal(checkContracts(onContract('c1')),null);
  assert.equal(checkContracts(onContract('c1')),null);
  assert.equal(checkContracts({...onContract('c2'),ServiceProviderName:'Another provider'}),null);
  assert.equal(checkContracts(onContract('c2'))?.rule,'CAU-ContractAppliedObject-O-038-M');
});

test('requires declared related descriptions when an ID makes the paired rule applicable', () => {
  assert.equal(checkFocusCostUsageRow({...usage,RegionId:'region',RegionName:''})?.rule,'CAU-RegionName-C-005-C');
  assert.equal(checkFocusCostUsageRow({...usage,SubAccountId:'sub',SubAccountName:''})?.rule,'CAU-SubAccountName-C-005-C');
  assert.equal(checkFocusCostUsageRow({...usage,CommitmentDiscountId:'d',CommitmentDiscountCategory:''})?.rule,'CAU-CommitmentDiscountCategory-C-004-C');
  assert.equal(checkFocusCostUsageRow({...discountedUsage,CommitmentDiscountType:''})?.rule,'CAU-CommitmentDiscountType-C-005-C');
  assert.equal(checkFocusCostUsageRow({...usage,RegionId:'region',RegionName:'Example Region'}),null);
});

test('checks the pricing-model and reservation-status obligations only for applicable rows', () => {
  assert.equal(checkFocusCostUsageRow({...usage,PricingCategory:''})?.rule,'CAU-PricingCategory-C-004-C');
  assert.equal(checkFocusCostUsageRow({...usage,PricingCategory:'',ChargeClass:'Correction'}),null);
  assert.equal(checkFocusCostUsageRow({...usage,CapacityReservationId:'r',CapacityReservationStatus:''})?.rule,'CAU-CapacityReservationStatus-C-004-C');
  assert.equal(checkFocusCostUsageRow({...usage,ChargeCategory:'Purchase',CapacityReservationId:'r',CapacityReservationStatus:''}),null);
});

test('checks the service classification and commitment unit within one provider and file', () => {
  const check = createFocusCostUsageDatasetChecker();
  const priced = {...usage,CommitmentDiscountId:'d',CommitmentDiscountUnit:'h'};
  assert.equal(check(priced),null);
  assert.equal(check({...priced,CommitmentDiscountUnit:'GiB'})?.rule,'CAU-CommitmentDiscountUnit-C-008-M');
  assert.equal(check({...priced,ServiceCategory:'Storage'})?.rule,'CAU-ServiceName-C-005-C');
  assert.equal(check({...priced,ServiceProviderName:'Another',ServiceCategory:'Storage',CommitmentDiscountUnit:'GiB'}),null);
  assert.equal(check(priced),null);
});

test('rejects a reported pricing currency that contradicts an explicit same-currency declaration', () => {
  const sameCurrency = {PRICING_BILLING_CURRENCY_DIFFERENCES_SUPPORTED:false};
  const differentCurrency = {PRICING_BILLING_CURRENCY_DIFFERENCES_SUPPORTED:true};
  assert.equal(checkFocusCostUsageRow(usage,sameCurrency),null);
  assert.equal(checkFocusCostUsageRow({...usage,PricingCurrency:'USD'},sameCurrency),null);
  assert.deepEqual(checkFocusCostUsageRow({...usage,PricingCurrency:'EUR'},sameCurrency),{
    code:'value',column:'PricingCurrency',rule:'finopsdeck-conflicting-applicability'
  });
  assert.equal(checkFocusCostUsageRow({...usage,PricingCurrency:'EUR'},differentCurrency),null);
  assert.equal(checkFocusCostUsageRow({...usage,PricingCurrency:'EUR'}),null);
  assert.equal(checkFocusCostUsageRow({...usage,PricingCurrency:'credits'},{VIRTUAL_CURRENCY_SUPPORTED:true}),null);
  assert.equal(checkFocusCostUsageRow({...usage,PricingCurrency:'credits'},{VIRTUAL_CURRENCY_SUPPORTED:false})?.rule,'CurrencyFormat-A-001-C');
});

test('rejects directly observed capability contradictions on the physical CSV row', () => {
  const conflicts = [
    ['REGION_SUPPORTED', 'RegionId', {RegionId:'region',RegionName:'Example Region'}],
    ['AVAILABILITY_ZONE_SUPPORTED', 'AvailabilityZone', {AvailabilityZone:'region-a'}],
    ['RESOURCE_TYPE_ASSIGNMENT_SUPPORTED', 'ResourceType', {ResourceId:'vm',ResourceType:'Virtual Machine'}],
    ['UNIT_PRICING_SUPPORTED', 'ListUnitPrice', {ListUnitPrice:'0',ListCost:'0'}],
    ['ACCOUNT_NAMING_SUPPORTED', 'BillingAccountName', {BillingAccountName:'Example Billing'}],
    ['NEGOTIATED_PRICING_SUPPORTED', 'ContractedUnitPrice', {ListUnitPrice:'0.10',ContractedUnitPrice:'0.09',ContractedCost:'0.27'}]
  ] as const;
  for (const [capability,column,example] of conflicts) {
    const values = {...usage,...example};
    const csv = Object.keys(values).join(',') + '\r\n' + Object.values(values).join(',') + '\r\n';
    assert.deepEqual(parseFocusCostUsageCsv(csv,{[capability]:false}),{
      state:'invalid',issues:[{row:2,code:'value',column,rule:'finopsdeck-conflicting-applicability'}]
    },capability);
    assert.equal(parseFocusCostUsageCsv(csv).state,'ready',capability);
  }
});

test('leaves empty evidence and source-external implications outside the contradiction check', () => {
  assert.equal(checkFocusCostUsageRow(usage,{UNIT_PRICING_SUPPORTED:false}),null);
  assert.equal(checkFocusCostUsageRow({...usage,ChargeClass:'Correction',SkuPriceId:'',PricingQuantity:'',
    PricingUnit:'',ListUnitPrice:''},{UNIT_PRICING_SUPPORTED:false}),null);
  assert.equal(checkFocusCostUsageRow({...usage,BillingAccountName:'',Tags:'{ }',RegionId:'',RegionName:''},
    {ACCOUNT_NAMING_SUPPORTED:false,TAGGING_SUPPORTED:false,REGION_SUPPORTED:false}),null);
  assert.equal(checkFocusCostUsageRow({...usage,Tags:'{"department":null}'},{TAGGING_SUPPORTED:false})?.column,'Tags');
  assert.equal(checkFocusCostUsageRow({...usage,ListUnitPrice:'0.10',ContractedUnitPrice:'0.100'},
    {PUBLIC_PRICE_LIST_SUPPORTED:false,NEGOTIATED_PRICING_SUPPORTED:false}),null);
  assert.equal(checkFocusCostUsageRow({...usage,ResourceId:'resource',PricingCategory:'Standard',SubAccountType:'Team',
    SubAccountId:'team',SubAccountName:'Example Team',BillingAccountType:'Direct'},{BILLING_BASED_ON_PROVISIONED_RESOURCES_SUPPORTED:false,
    MULTIPLE_PRICING_CATEGORIES_SUPPORTED:false,MULTIPLE_SUB_ACCOUNT_TYPES_SUPPORTED:false,
    MULTIPLE_BILLING_ACCOUNT_TYPES_SUPPORTED:false}),null);
});

test('reports missing companion headers against the physical row that establishes the obligation', () => {
  const missingCompanions = [
    [{...usage,RegionId:'region'},'RegionName','CAU-RegionName-C-005-C'],
    [{...usage,SubAccountId:'team'},'SubAccountName','CAU-SubAccountName-C-005-C'],
    [{...usage,CapacityReservationId:'r'},'CapacityReservationStatus','CAU-CapacityReservationStatus-C-004-C'],
    ...([
      ['CommitmentDiscountCategory','CAU-CommitmentDiscountCategory-C-004-C'],
      ['CommitmentDiscountType','CAU-CommitmentDiscountType-C-005-C'],
      ['CommitmentDiscountStatus','CAU-CommitmentDiscountStatus-C-004-C'],
      ['CommitmentDiscountQuantity','CAU-CommitmentDiscountQuantity-C-005-C']
    ] as const).map(([column,rule])=>[Object.fromEntries(Object.entries(discountedUsage)
      .filter(([name])=>name !== column && (column !== 'CommitmentDiscountQuantity' || name !== 'CommitmentDiscountUnit'))),column,rule] as const)
  ] as const;
  for (const [values,column,rule] of missingCompanions) {
    const csv = Object.keys(values).join(',') + '\n' + Object.values(values).join(',') + '\n';
    const result = parseFocusCostUsageCsv(csv);
    assert.equal(result.state,'invalid',column);
    if (result.state === 'invalid') assert.deepEqual(result.issues,[{row:2,code:'value',column,rule}]);
  }
  assert.equal(checkFocusCostUsageRow({...usage,SubAccountId:'team',SubAccountName:'Example Team'}),null);
  assert.equal(checkFocusCostUsageRow({...usage,ChargeCategory:'Purchase',CapacityReservationId:'r'}),null);
});
