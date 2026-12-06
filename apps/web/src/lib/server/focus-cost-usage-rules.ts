import {decimal,JsonNumber,parseLosslessJson} from '../../../../../packages/plugin-sdk/src/validation.ts';
import {multiplyDecimal} from '../../../../../packages/pricing/src/decimal.ts';

export const focusCostUsageRuleRevision = 'focus-1.3-file-rules/4';
export const focusCostUsageCapabilities = [
  'ACCOUNT_NAMING_SUPPORTED',
  'AVAILABILITY_ZONE_SUPPORTED',
  'CAPACITY_RESERVATION_SUPPORTED',
  'COMMITMENT_DISCOUNT_SUPPORTED',
  'CONTRACT_COMMITMENTS_SUPPORTED',
  'DATA_GENERATOR_SPLIT_COST_ALLOCATION_SUPPORTED',
  'MULTIPLE_PRICING_CATEGORIES_SUPPORTED',
  'MULTIPLE_SUB_ACCOUNT_TYPES_SUPPORTED',
  'MULTIPLE_BILLING_ACCOUNT_TYPES_SUPPORTED',
  'NEGOTIATED_PRICING_SUPPORTED',
  'PUBLIC_PRICE_LIST_SUPPORTED',
  'USAGE_MEASUREMENT_SUPPORTED',
  'UNIT_PRICING_SUPPORTED',
  'SUB_ACCOUNT_SUPPORTED',
  'BILLING_BASED_ON_PROVISIONED_RESOURCES_SUPPORTED',
  'RESOURCE_TYPE_ASSIGNMENT_SUPPORTED',
  'PRICING_BILLING_CURRENCY_DIFFERENCES_SUPPORTED',
  'VIRTUAL_CURRENCY_SUPPORTED',
  'REGION_SUPPORTED',
  'TAGGING_SUPPORTED',
] as const;

export type FocusCostUsageCapability = typeof focusCostUsageCapabilities[number];
export type FocusCostUsageApplicability = Partial<Record<FocusCostUsageCapability, boolean>>;

interface Column {
  type: 'string' | 'decimal' | 'datetime' | 'json';
  level: 'mandatory' | 'conditional' | 'recommended' | 'optional' | 'deprecated';
  nullable: boolean;
  presence?: {rule:string; capabilities:readonly FocusCostUsageCapability[]};
}

// FOCUS 1.3 §3.1 column definitions and model-1.3.0.1 CostAndUsage presence rules.
// Column-specific prose governs when the summary table or executable model disagrees.
export const focusCostUsageColumns: Readonly<Record<string,Column>> = {
  AllocatedMethodDetails:{type:'json', level:'recommended', nullable:true},
  AllocatedMethodId:{type:'string', level:'conditional', nullable:true,
    presence:{rule:'CAU-CostAndUsage-D-070-C',capabilities:['DATA_GENERATOR_SPLIT_COST_ALLOCATION_SUPPORTED']}},
  AllocatedResourceId:{type:'string', level:'conditional', nullable:true,
    presence:{rule:'CAU-CostAndUsage-D-071-C',capabilities:['DATA_GENERATOR_SPLIT_COST_ALLOCATION_SUPPORTED']}},
  AllocatedResourceName:{type:'string', level:'conditional', nullable:true,
    presence:{rule:'CAU-CostAndUsage-D-072-C',capabilities:['DATA_GENERATOR_SPLIT_COST_ALLOCATION_SUPPORTED']}},
  AllocatedTags:{type:'json', level:'conditional', nullable:true,
    presence:{rule:'CAU-CostAndUsage-D-073-C',capabilities:['DATA_GENERATOR_SPLIT_COST_ALLOCATION_SUPPORTED']}},
  AvailabilityZone:{type:'string', level:'recommended', nullable:true},
  BilledCost:{type:'decimal', level:'mandatory', nullable:false, presence:{rule:'CAU-CostAndUsage-D-006-M',capabilities:[]}},
  BillingAccountId:{type:'string', level:'mandatory', nullable:false, presence:{rule:'CAU-CostAndUsage-D-024-M',capabilities:[]}},
  BillingAccountName:{type:'string', level:'mandatory', nullable:true, presence:{rule:'CAU-CostAndUsage-D-005-M',capabilities:[]}},
  BillingAccountType:{type:'string', level:'conditional', nullable:false,
    presence:{rule:'CAU-CostAndUsage-D-007-C',capabilities:['MULTIPLE_BILLING_ACCOUNT_TYPES_SUPPORTED']}},
  BillingCurrency:{type:'string', level:'mandatory', nullable:false, presence:{rule:'CAU-CostAndUsage-D-035-M',capabilities:[]}},
  BillingPeriodEnd:{type:'datetime', level:'mandatory', nullable:false, presence:{rule:'CAU-CostAndUsage-D-010-M',capabilities:[]}},
  BillingPeriodStart:{type:'datetime', level:'mandatory', nullable:false, presence:{rule:'CAU-CostAndUsage-D-009-M',capabilities:[]}},
  CapacityReservationId:{type:'string', level:'conditional', nullable:true,
    presence:{rule:'CAU-CostAndUsage-D-065-C',capabilities:['CAPACITY_RESERVATION_SUPPORTED']}},
  CapacityReservationStatus:{type:'string', level:'conditional', nullable:true,
    presence:{rule:'CAU-CostAndUsage-D-020-C',capabilities:['CAPACITY_RESERVATION_SUPPORTED']}},
  ChargeCategory:{type:'string', level:'mandatory', nullable:false, presence:{rule:'CAU-CostAndUsage-D-008-M',capabilities:[]}},
  ChargeClass:{type:'string', level:'mandatory', nullable:true, presence:{rule:'CAU-CostAndUsage-D-026-M',capabilities:[]}},
  ChargeDescription:{type:'string', level:'mandatory', nullable:true, presence:{rule:'CAU-CostAndUsage-D-025-M',capabilities:[]}},
  ChargeFrequency:{type:'string', level:'recommended', nullable:false},
  ChargePeriodEnd:{type:'datetime', level:'mandatory', nullable:false, presence:{rule:'CAU-CostAndUsage-D-028-M',capabilities:[]}},
  ChargePeriodStart:{type:'datetime', level:'mandatory', nullable:false, presence:{rule:'CAU-CostAndUsage-D-037-M',capabilities:[]}},
  CommitmentDiscountCategory:{type:'string', level:'conditional', nullable:true,
    presence:{rule:'CAU-CostAndUsage-D-016-C',capabilities:['COMMITMENT_DISCOUNT_SUPPORTED']}},
  CommitmentDiscountId:{type:'string', level:'conditional', nullable:true,
    presence:{rule:'CAU-CostAndUsage-D-013-C',capabilities:['COMMITMENT_DISCOUNT_SUPPORTED']}},
  CommitmentDiscountName:{type:'string', level:'conditional', nullable:true,
    presence:{rule:'CAU-CostAndUsage-D-012-C',capabilities:['COMMITMENT_DISCOUNT_SUPPORTED']}},
  CommitmentDiscountQuantity:{type:'decimal', level:'conditional', nullable:true,
    presence:{rule:'CAU-CostAndUsage-D-018-C',capabilities:['COMMITMENT_DISCOUNT_SUPPORTED']}},
  CommitmentDiscountStatus:{type:'string', level:'conditional', nullable:true,
    presence:{rule:'CAU-CostAndUsage-D-017-C',capabilities:['COMMITMENT_DISCOUNT_SUPPORTED']}},
  CommitmentDiscountType:{type:'string', level:'conditional', nullable:true,
    presence:{rule:'CAU-CostAndUsage-D-014-C',capabilities:['COMMITMENT_DISCOUNT_SUPPORTED']}},
  CommitmentDiscountUnit:{type:'string', level:'conditional', nullable:true,
    presence:{rule:'CAU-CostAndUsage-D-015-C',capabilities:['COMMITMENT_DISCOUNT_SUPPORTED']}},
  ConsumedQuantity:{type:'decimal', level:'conditional', nullable:true,
    presence:{rule:'CAU-CostAndUsage-D-011-C',capabilities:['USAGE_MEASUREMENT_SUPPORTED']}},
  ConsumedUnit:{type:'string', level:'conditional', nullable:true,
    presence:{rule:'CAU-CostAndUsage-D-066-C',capabilities:['USAGE_MEASUREMENT_SUPPORTED']}},
  ContractApplied:{type:'json', level:'conditional', nullable:true,
    presence:{rule:'CAU-CostAndUsage-D-074-C',capabilities:['CONTRACT_COMMITMENTS_SUPPORTED']}},
  ContractedCost:{type:'decimal', level:'mandatory', nullable:false, presence:{rule:'CAU-CostAndUsage-D-030-M',capabilities:[]}},
  ContractedUnitPrice:{type:'decimal', level:'conditional', nullable:true,
    presence:{rule:'CAU-CostAndUsage-D-034-C',capabilities:['NEGOTIATED_PRICING_SUPPORTED']}},
  EffectiveCost:{type:'decimal', level:'mandatory', nullable:false, presence:{rule:'CAU-CostAndUsage-D-031-M',capabilities:[]}},
  HostProviderName:{type:'string', level:'mandatory', nullable:true, presence:{rule:'CAU-CostAndUsage-D-075-M',capabilities:[]}},
  InvoiceId:{type:'string', level:'recommended', nullable:true},
  InvoiceIssuerName:{type:'string', level:'mandatory', nullable:false, presence:{rule:'CAU-CostAndUsage-D-023-M',capabilities:[]}},
  ListCost:{type:'decimal', level:'mandatory', nullable:false, presence:{rule:'CAU-CostAndUsage-D-032-M',capabilities:[]}},
  ListUnitPrice:{type:'decimal', level:'conditional', nullable:true,
    presence:{rule:'CAU-CostAndUsage-D-004-C',capabilities:['PUBLIC_PRICE_LIST_SUPPORTED']}},
  PricingCategory:{type:'string', level:'conditional', nullable:true,
    presence:{rule:'CAU-CostAndUsage-D-022-C',capabilities:['MULTIPLE_PRICING_CATEGORIES_SUPPORTED']}},
  PricingCurrency:{type:'string', level:'conditional', nullable:false,
    presence:{rule:'CAU-CostAndUsage-D-045-C',capabilities:['PRICING_BILLING_CURRENCY_DIFFERENCES_SUPPORTED']}},
  PricingCurrencyContractedUnitPrice:{type:'decimal', level:'conditional', nullable:true,
    presence:{rule:'CAU-CostAndUsage-D-047-C',capabilities:['PUBLIC_PRICE_LIST_SUPPORTED', 'VIRTUAL_CURRENCY_SUPPORTED']}},
  PricingCurrencyEffectiveCost:{type:'decimal', level:'conditional', nullable:true,
    presence:{rule:'CAU-CostAndUsage-D-051-C',capabilities:['PUBLIC_PRICE_LIST_SUPPORTED', 'VIRTUAL_CURRENCY_SUPPORTED']}},
  PricingCurrencyListUnitPrice:{type:'decimal', level:'conditional', nullable:true,
    presence:{rule:'CAU-CostAndUsage-D-055-C',capabilities:['PUBLIC_PRICE_LIST_SUPPORTED', 'VIRTUAL_CURRENCY_SUPPORTED']}},
  PricingQuantity:{type:'decimal', level:'mandatory', nullable:true, presence:{rule:'CAU-CostAndUsage-D-036-M',capabilities:[]}},
  PricingUnit:{type:'string', level:'mandatory', nullable:true, presence:{rule:'CAU-CostAndUsage-D-068-M',capabilities:[]}},
  ProviderName:{type:'string', level:'deprecated', nullable:false},
  PublisherName:{type:'string', level:'deprecated', nullable:false},
  RegionId:{type:'string', level:'conditional', nullable:true,
    presence:{rule:'CAU-CostAndUsage-D-063-C',capabilities:['REGION_SUPPORTED']}},
  RegionName:{type:'string', level:'conditional', nullable:true,
    presence:{rule:'CAU-CostAndUsage-D-062-C',capabilities:['REGION_SUPPORTED']}},
  ResourceId:{type:'string', level:'conditional', nullable:true,
    presence:{rule:'CAU-CostAndUsage-D-043-C',capabilities:['BILLING_BASED_ON_PROVISIONED_RESOURCES_SUPPORTED']}},
  ResourceName:{type:'string', level:'conditional', nullable:true,
    presence:{rule:'CAU-CostAndUsage-D-044-C',capabilities:['BILLING_BASED_ON_PROVISIONED_RESOURCES_SUPPORTED']}},
  ResourceType:{type:'string', level:'conditional', nullable:true,
    presence:{rule:'CAU-CostAndUsage-D-039-C',capabilities:['BILLING_BASED_ON_PROVISIONED_RESOURCES_SUPPORTED', 'RESOURCE_TYPE_ASSIGNMENT_SUPPORTED']}},
  ServiceCategory:{type:'string', level:'mandatory', nullable:false, presence:{rule:'CAU-CostAndUsage-D-040-M',capabilities:[]}},
  ServiceName:{type:'string', level:'mandatory', nullable:false, presence:{rule:'CAU-CostAndUsage-D-041-M',capabilities:[]}},
  ServiceProviderName:{type:'string', level:'mandatory', nullable:false, presence:{rule:'CAU-CostAndUsage-D-076-M',capabilities:[]}},
  ServiceSubcategory:{type:'string', level:'recommended', nullable:false},
  SkuId:{type:'string', level:'conditional', nullable:true,
    presence:{rule:'CAU-CostAndUsage-D-060-C',capabilities:['PUBLIC_PRICE_LIST_SUPPORTED', 'UNIT_PRICING_SUPPORTED']}},
  SkuMeter:{type:'string', level:'conditional', nullable:true,
    presence:{rule:'CAU-CostAndUsage-D-059-C',capabilities:['PUBLIC_PRICE_LIST_SUPPORTED', 'UNIT_PRICING_SUPPORTED']}},
  SkuPriceDetails:{type:'json', level:'conditional', nullable:true,
    presence:{rule:'CAU-CostAndUsage-D-061-C',capabilities:['PUBLIC_PRICE_LIST_SUPPORTED', 'UNIT_PRICING_SUPPORTED']}},
  SkuPriceId:{type:'string', level:'conditional', nullable:true,
    presence:{rule:'CAU-CostAndUsage-D-058-C',capabilities:['PUBLIC_PRICE_LIST_SUPPORTED', 'UNIT_PRICING_SUPPORTED']}},
  SubAccountId:{type:'string', level:'conditional', nullable:true,
    presence:{rule:'CAU-CostAndUsage-D-019-C',capabilities:['SUB_ACCOUNT_SUPPORTED']}},
  SubAccountName:{type:'string', level:'conditional', nullable:true,
    presence:{rule:'CAU-CostAndUsage-D-029-C',capabilities:['SUB_ACCOUNT_SUPPORTED']}},
  SubAccountType:{type:'string', level:'conditional', nullable:true,
    presence:{rule:'CAU-CostAndUsage-D-067-C',capabilities:['MULTIPLE_SUB_ACCOUNT_TYPES_SUPPORTED']}},
  Tags:{type:'json', level:'conditional', nullable:true,
    presence:{rule:'CAU-CostAndUsage-D-064-C',capabilities:['TAGGING_SUPPORTED']}},
};

const subcategories:Readonly<Record<string,readonly string[]>> = {
  'AI and Machine Learning':['AI Platforms', 'Bots', 'Generative AI', 'Machine Learning', 'Natural Language Processing', 'Other (AI and Machine Learning)'],
  'Analytics':['Analytics Platforms', 'Business Intelligence', 'Data Processing', 'Search', 'Streaming Analytics', 'Other (Analytics)'],
  'Business Applications':['Productivity and Collaboration', 'Other (Business Applications)'],
  'Compute':['Containers', 'End User Computing', 'Quantum Compute', 'Serverless Compute', 'Virtual Machines', 'Other (Compute)'],
  'Databases':['Caching', 'Data Warehouses', 'Ledger Databases', 'NoSQL Databases', 'Relational Databases', 'Time Series Databases', 'Other (Databases)'],
  'Developer Tools':['Developer Platforms', 'Continuous Integration and Deployment', 'Development Environments', 'Source Code Management', 'Quality Assurance', 'Other (Developer Tools)'],
  'Identity':['Identity and Access Management', 'Other (Identity)'],
  'Integration':['API Management', 'Messaging', 'Workflow Orchestration', 'Other (Integration)'],
  'Internet of Things':['IoT Analytics', 'IoT Platforms', 'Other (Internet of Things)'],
  'Management and Governance':['Architecture', 'Compliance', 'Cost Management', 'Data Governance', 'Disaster Recovery', 'Endpoint Management', 'Observability', 'Support', 'Other (Management and Governance)'],
  'Media':['Content Creation', 'Gaming', 'Media Streaming', 'Mixed Reality', 'Other (Media)'],
  'Migration':['Data Migration', 'Resource Migration', 'Other (Migration)'],
  'Mobile':['Other (Mobile)'],
  'Multicloud':['Multicloud Integration', 'Other (Multicloud)'],
  'Networking':['Application Networking', 'Content Delivery', 'Network Connectivity', 'Network Infrastructure', 'Network Routing', 'Network Security', 'Other (Networking)'],
  'Security':['Secret Management', 'Security Posture Management', 'Threat Detection and Response', 'Other (Security)'],
  'Storage':['Backup Storage', 'Block Storage', 'File Storage', 'Object Storage', 'Storage Platforms', 'Other (Storage)'],
  'Web':['Application Platforms', 'Other (Web)'],
  'Other':['Other (Other)'],
};

const columnEntries = Object.entries(focusCostUsageColumns);
export const focusCostUsageNumericColumns: ReadonlySet<string> =
  new Set(columnEntries.filter(([,column])=>column.type === 'decimal').map(([name])=>name));

// End assertion rejects a trailing line terminator even in a quoted numeric field.
export const focusCostUsageDecimalPattern = /^-?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:E-?[0-9]+)?(?![\s\S])/;

function normalizeDecimalSyntax(value:string):string {
  // Adapt valid CSV decimal forms to the existing exact arithmetic parser.
  const canonical = value.replace(/^(-?)\./,(_match,sign:string)=>sign + '0.')
    .replace(/\.(?=E|$)/,'').replace(/^(-?)0+(?=[0-9])/,'$1');
  if (canonical.length <= 128) return decimal(canonical);

  // Inserting the leading zero can make a maximum-length CSV token one character longer.
  const [mantissa,rawExponent] = canonical.split('E');
  const exponent = Number(rawExponent ?? '0');
  if (Math.abs(exponent) > 100) throw new RangeError('invalid FOCUS exponent');
  const scale = exponent < 0 ? '0.' + '0'.repeat(-exponent - 1) + '1' : '1' + '0'.repeat(exponent);
  return multiplyDecimal(mantissa!,scale);
}

export function normalizeFocusCostUsageDecimal(value:string):string {
  if (value.length > 128 || !focusCostUsageDecimalPattern.test(value)) throw new RangeError('invalid FOCUS decimal');
  return normalizeDecimalSyntax(value);
}

export interface FocusCostUsageRuleIssue {
  code: 'header' | 'value';
  column: string;
  rule: string;
}

export function summarizeFocusCostUsageApplicability(applicability:FocusCostUsageApplicability = {}) {
  return {
    applicable:focusCostUsageCapabilities.filter(key=>applicability[key] === true),
    notApplicable:focusCostUsageCapabilities.filter(key=>applicability[key] === false),
    unknown:focusCostUsageCapabilities.filter(key=>applicability[key] === undefined)
  };
}

export function checkFocusCostUsageHeaders(headers:readonly string[],
  applicability:FocusCostUsageApplicability = {}):FocusCostUsageRuleIssue | null {
  const seen = new Set<string>();
  for (const column of headers) {
    if (seen.has(column)) return {code:'header',column,rule:'csv-duplicate-header'};
    if (!Object.hasOwn(focusCostUsageColumns,column) && !/^x_[^\p{Cc}\p{Cf}]+(?![\s\S])/u.test(column)) {
      return {code:'header',column,rule:'ColumnHandling-A-010-M'};
    }
    seen.add(column);
  }
  for (const [column,definition] of columnEntries) {
    const {presence} = definition;
    if (presence && !seen.has(column) && presence.capabilities.every(key=>applicability[key] === true)) {
      return {code:'header',column,rule:presence.rule};
    }
  }
  return null;
}

const billingCurrencies = new Set(Intl.supportedValuesOf('currency').filter(code=>code !== 'XDR' && code !== 'XSU'));
const enums:Readonly<Record<string,{rule:string;values:readonly string[]}>> = {
  CapacityReservationStatus:{rule:'CAU-CapacityReservationStatus-C-006-M',values:['Used','Unused']},
  ChargeCategory:{rule:'CAU-ChargeCategory-C-003-M',values:['Usage','Purchase','Tax','Credit','Adjustment']},
  ChargeClass:{rule:'CAU-ChargeClass-C-005-C',values:['Correction']},
  ChargeFrequency:{rule:'CAU-ChargeFrequency-C-003-M',values:['One-Time','Recurring','Usage-Based']},
  CommitmentDiscountCategory:{rule:'CAU-CommitmentDiscountCategory-C-005-M',values:['Spend','Usage']},
  CommitmentDiscountStatus:{rule:'CAU-CommitmentDiscountStatus-C-005-M',values:['Used','Unused']},
  PricingCategory:{rule:'CAU-PricingCategory-C-007-M',values:['Standard','Committed','Dynamic','Other']},
  ServiceCategory:{rule:'CAU-ServiceCategory-C-003-M',values:Object.keys(subcategories)}
};
const unitPrices = ['ContractedUnitPrice','ListUnitPrice','PricingCurrencyContractedUnitPrice','PricingCurrencyListUnitPrice'];
const pricedFields = ['PricingQuantity','SkuId','SkuPriceId',...unitPrices] as const;
const taxNullFields = [...pricedFields,'PricingCategory'];
const unpricedNullFields = [
  'PricingQuantity','PricingCategory','ConsumedQuantity','CommitmentDiscountQuantity','SkuPriceDetails',...unitPrices
];

const nullDependencies = [
  ['AllocatedResourceName','AllocatedResourceId','CAU-AllocatedResourceName-C-004-C'],
  ['CapacityReservationStatus','CapacityReservationId','CAU-CapacityReservationStatus-C-003-C'],
  ['CommitmentDiscountCategory','CommitmentDiscountId','CAU-CommitmentDiscountCategory-C-003-C'],
  ['CommitmentDiscountName','CommitmentDiscountId','CAU-CommitmentDiscountName-C-004-C'],
  ['CommitmentDiscountStatus','CommitmentDiscountId','CAU-CommitmentDiscountStatus-C-003-C'],
  ['CommitmentDiscountType','CommitmentDiscountId','CAU-CommitmentDiscountType-C-004-C'],
  ['RegionName','RegionId','CAU-RegionName-C-004-C'],
  ['ResourceName','ResourceId','CAU-ResourceName-C-004-C'],
  ['ResourceType','ResourceId','CAU-ResourceType-C-004-C'],
  ['SkuMeter','SkuId','CAU-SkuMeter-C-004-C'],
  ['SubAccountName','SubAccountId','CAU-SubAccountName-C-004-C'],
  ['SubAccountType','SubAccountId','CAU-SubAccountType-C-004-C']
] as const;

const valueDependencies = [
  ['CommitmentDiscountCategory','CommitmentDiscountId','CAU-CommitmentDiscountCategory-C-004-C'],
  ['CommitmentDiscountType','CommitmentDiscountId','CAU-CommitmentDiscountType-C-005-C'],
  ['RegionName','RegionId','CAU-RegionName-C-005-C'],
  ['SubAccountName','SubAccountId','CAU-SubAccountName-C-005-C']
] as const;

const measuredUnits = [
  ['PricingUnit','PricingQuantity','CAU-PricingUnit-C-005-C','CAU-PricingUnit-C-006-C'],
  ['ConsumedUnit','ConsumedQuantity','CAU-ConsumedUnit-C-005-C','CAU-ConsumedUnit-C-006-C'],
  ['CommitmentDiscountUnit','CommitmentDiscountQuantity','CAU-CommitmentDiscountUnit-C-005-C','CAU-CommitmentDiscountUnit-C-006-C']
] as const;

const visibleCapabilities = [
  ['ACCOUNT_NAMING_SUPPORTED',['BillingAccountName']],
  ['AVAILABILITY_ZONE_SUPPORTED',['AvailabilityZone']],
  ['CAPACITY_RESERVATION_SUPPORTED',['CapacityReservationId','CapacityReservationStatus']],
  ['COMMITMENT_DISCOUNT_SUPPORTED',['CommitmentDiscountId','CommitmentDiscountCategory','CommitmentDiscountName',
    'CommitmentDiscountQuantity','CommitmentDiscountStatus','CommitmentDiscountType','CommitmentDiscountUnit']],
  ['CONTRACT_COMMITMENTS_SUPPORTED',['ContractApplied']],
  ['DATA_GENERATOR_SPLIT_COST_ALLOCATION_SUPPORTED',['AllocatedMethodId','AllocatedMethodDetails','AllocatedResourceId',
    'AllocatedResourceName','AllocatedTags']],
  ['REGION_SUPPORTED',['RegionId','RegionName']],
  ['RESOURCE_TYPE_ASSIGNMENT_SUPPORTED',['ResourceType']],
  ['SUB_ACCOUNT_SUPPORTED',['SubAccountId','SubAccountName','SubAccountType']],
  ['TAGGING_SUPPORTED',['Tags','AllocatedTags']],
  ['UNIT_PRICING_SUPPORTED',['ListUnitPrice','ContractedUnitPrice','PricingCurrencyListUnitPrice',
    'PricingCurrencyContractedUnitPrice']],
  ['USAGE_MEASUREMENT_SUPPORTED',['ConsumedQuantity','ConsumedUnit']]
] as const satisfies readonly (readonly [FocusCostUsageCapability,readonly string[]])[];

function hasCapabilityEvidence(column:string,value:string|undefined) {
  const content = value?.trim();
  // Structured cells have already passed the row's JSON checks.
  return content && ((column !== 'Tags' && column !== 'AllocatedTags') || !/^\{\s*\}$/.test(content));
}

function dateTime(value:string) {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z(?![\s\S])/.test(value)) return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString().replace('.000Z','Z') === value;
}

function isJsonObject(value:unknown):value is Record<string,unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value) && !(value instanceof JsonNumber);
}

function flatObject(value:unknown):boolean {
  return isJsonObject(value) && Object.values(value).every(item=>item === null || item instanceof JsonNumber || typeof item !== 'object');
}

const skuPriceNumericProperties = new Set([
  'CoreCount','DiskMaxIops','DiskSpace','GpuCount','MemorySize','NetworkMaxIops','NetworkMaxThroughput'
]);
const skuPriceStringProperties = new Set([
  'DiskType','InstanceType','InstanceSeries','OperatingSystem','Redundancy','StorageClass'
]);
const allocatedProperties = new Set(['AllocatedRatio','UsageQuantity','UsageUnit']);
const contractProperties = new Set([
  'ContractId','ContractID','ContractCommitmentId','ContractCommitmentID','ContractCommitmentAppliedCost',
  'ContractCommitmentAppliedQuantity','ContractCommitmentAppliedUnit'
]);

function structuredDecimal(value:unknown):boolean {
  return value instanceof JsonNumber && value.source.length <= 128 && focusCostUsageDecimalPattern.test(value.source) &&
    Math.abs(Number(value.source.split('E')[1] ?? '0')) <= 100;
}

function allocationElementRule(element:Readonly<Record<string,unknown>>):string|null {
  if (Object.keys(element).some(key=>!allocatedProperties.has(key) && !key.startsWith('x_'))) {
    return 'CAU-AllocatedMethodDetailsObject-O-009-C';
  }
  if (!Object.hasOwn(element,'AllocatedRatio')) return 'CAU-AllocatedMethodDetailsObject-O-012-M';
  if (!structuredDecimal(element.AllocatedRatio)) return 'CAU-AllocatedMethodDetailsObject-O-013-M';
  if ('UsageQuantity' in element && !structuredDecimal(element.UsageQuantity)) return 'CAU-AllocatedMethodDetailsObject-O-021-M';
  if ('UsageQuantity' in element && !('UsageUnit' in element)) return 'CAU-AllocatedMethodDetailsObject-O-016-C';
  if ('UsageUnit' in element && typeof element.UsageUnit !== 'string') return 'CAU-AllocatedMethodDetailsObject-O-006-M';
  return null;
}

function contractElementRule(element:Readonly<Record<string,unknown>>):string|null {
  if (Object.keys(element).some(key=>!contractProperties.has(key) && !key.startsWith('x_'))) {
    return 'CAU-ContractAppliedObject-O-017-C';
  }
  if ((Object.hasOwn(element,'ContractId') && Object.hasOwn(element,'ContractID')) ||
      (Object.hasOwn(element,'ContractCommitmentId') && Object.hasOwn(element,'ContractCommitmentID'))) {
    return 'CAU-ContractAppliedObject-O-014-M';
  }
  const contract = element.ContractId ?? element.ContractID;
  const commitment = element.ContractCommitmentId ?? element.ContractCommitmentID;
  if (typeof contract !== 'string' || !contract.trim()) return 'CAU-ContractAppliedObject-O-024-C';
  if (typeof commitment !== 'string' || !commitment.trim()) return 'CAU-ContractAppliedObject-O-034-C';
  const cost = element.ContractCommitmentAppliedCost;
  const quantity = element.ContractCommitmentAppliedQuantity;
  const unit = element.ContractCommitmentAppliedUnit;
  if (cost != null && !structuredDecimal(cost)) return 'CAU-ContractAppliedObject-O-043-M';
  if (quantity != null && !structuredDecimal(quantity)) return 'CAU-ContractAppliedObject-O-052-M';
  if (cost == null && quantity == null) return 'CAU-ContractAppliedObject-O-046-C';
  if (quantity == null && unit != null) return 'CAU-ContractAppliedObject-O-065-C';
  if (quantity != null && (typeof unit !== 'string' || !unit.trim())) return 'CAU-ContractAppliedObject-O-066-C';
  return null;
}

function elementIdentity(element:Readonly<Record<string,unknown>>):string {
  return JSON.stringify(Object.keys(element).sort().map(key=>{
    const value = element[key];
    if (!(value instanceof JsonNumber)) return [key,value];
    return [key,'number',structuredDecimal(value) ? normalizeDecimalSyntax(value.source) : value.source];
  }));
}

function structuredRule(column:string,value:string):string|null {
  try {
    const parsed = parseLosslessJson(value,{rejectDuplicateKeys:true});
    if (!isJsonObject(parsed)) return 'structured-column-value';
    if (column === 'Tags' || column === 'AllocatedTags' || column === 'SkuPriceDetails') {
      if (!flatObject(parsed)) return 'KeyValueFormat-A-004-M';
      if (column !== 'SkuPriceDetails') return null;
      for (const [key,item] of Object.entries(parsed)) {
        if (skuPriceNumericProperties.has(key)) {
          if (!(item instanceof JsonNumber)) return 'CAU-SkuPriceDetails-C-021-M';
        } else if (skuPriceStringProperties.has(key)) {
          if (typeof item !== 'string') return 'CAU-SkuPriceDetails-C-021-M';
        } else if (!key.startsWith('x_')) return 'CAU-SkuPriceDetails-C-017-C';
      }
      return null;
    }
    const elements = parsed.Elements;
    const prefix = column === 'ContractApplied' ? 'CAU-ContractAppliedObject' : 'CAU-AllocatedMethodDetailsObject';
    if (!Array.isArray(elements) || !elements.length) return prefix + '-O-001-M';
    const seen = new Set<string>();
    for (const element of elements) {
      if (!isJsonObject(element) || !flatObject(element)) return prefix + (column === 'ContractApplied' ? '-O-004-M' : '-O-003-M');
      const rule = column === 'ContractApplied' ? contractElementRule(element) : allocationElementRule(element);
      if (rule) return rule;
      const identity = elementIdentity(element);
      if (seen.has(identity)) return 'JsonObjectFormat-A-007-M';
      seen.add(identity);
    }
    return null;
  } catch {
    return 'structured-column-value';
  }
}

// Each parser creates this checker for a single bounded file. A repeated valid charge is
// preserved. The checker compares known identities and classifications within each service provider.
export function createFocusCostUsageDatasetChecker() {
  const relationships = [
    ['SkuPriceId','SkuId','CAU-SkuPriceId-C-008-M',new Map<string,string>()],
    ['ServiceName','ServiceCategory','CAU-ServiceName-C-005-C',new Map<string,string>()],
    ['CommitmentDiscountId','CommitmentDiscountUnit','CAU-CommitmentDiscountUnit-C-008-M',new Map<string,string>()]
  ] as const;
  const commitmentParents = new Map<string,string>();
  return (fields:Readonly<Record<string,string>>):FocusCostUsageRuleIssue|null => {
    const provider = fields.ServiceProviderName;
    if (!provider) return null;
    const pending = new Map<string,string>();
    if (fields.ContractApplied) {
      // The per-row check has already verified the shape and lossless JSON syntax.
      const contract = parseLosslessJson(fields.ContractApplied) as {Elements:Record<string,string>[]};
      for (const element of contract.Elements) {
        const parent = element.ContractId ?? element.ContractID!;
        const key = JSON.stringify([provider,element.ContractCommitmentId ?? element.ContractCommitmentID!]);
        const existing = pending.get(key) ?? commitmentParents.get(key);
        if (existing !== undefined && existing !== parent) {
          return {code:'value',column:'ContractApplied',rule:'CAU-ContractAppliedObject-O-038-M'};
        }
        pending.set(key,parent);
      }
    }
    for (const [idColumn,valueColumn,rule,known] of relationships) {
      const id = fields[idColumn];
      const value = fields[valueColumn];
      if (!id || !value) continue;
      const existing = known.get(JSON.stringify([provider,id]));
      if (existing !== undefined && existing !== value) {
        const column = idColumn === 'SkuPriceId' ? idColumn : valueColumn;
        return {code:'value',column,rule};
      }
    }
    for (const [idColumn,valueColumn,,known] of relationships) {
      const id = fields[idColumn];
      const value = fields[valueColumn];
      if (id && value) known.set(JSON.stringify([provider,id]),value);
    }
    for (const [key,parent] of pending) commitmentParents.set(key,parent);
    return null;
  };
}

export function checkFocusCostUsageRow(fields:Readonly<Record<string,string>>,
  applicability:FocusCostUsageApplicability = {}, decimals = new Map<string,string>()):FocusCostUsageRuleIssue | null {
  const invalid = (column:string,rule:string):FocusCostUsageRuleIssue => ({code:'value',column,rule});
  for (const [column,value] of Object.entries(fields)) {
    if (!Object.hasOwn(focusCostUsageColumns,column)) continue;
    const definition = focusCostUsageColumns[column]!;
    if (value === '') {
      if (!definition.nullable) return invalid(column,'column-nullability');
      continue;
    }
    if (definition.type === 'decimal') {
      if (value.length > 128) return invalid(column,'finopsdeck-decimal-bound');
      if (!focusCostUsageDecimalPattern.test(value)) return invalid(column,'NumericFormat-A-000-M');
      try { decimals.set(column,normalizeDecimalSyntax(value)); }
      catch { return invalid(column,'finopsdeck-decimal-bound'); }
    }
    if (definition.type === 'datetime' && !dateTime(value)) return invalid(column,'DateTimeFormat-A-003-M');
    if (definition.type === 'json') {
      const rule = structuredRule(column,value);
      if (rule) return invalid(column,rule);
    }
    if (definition.type === 'string' && !definition.nullable && !value.trim()) return invalid(column,'finopsdeck-blank-string');
    const enumeration = Object.hasOwn(enums,column) ? enums[column] : undefined;
    if (enumeration && !enumeration.values.includes(value)) return invalid(column,enumeration.rule);
  }

  if (!fields.BillingCurrency || !billingCurrencies.has(fields.BillingCurrency)) {
    return invalid('BillingCurrency','CAU-BillingCurrency-C-006-M');
  }
  if (fields.PricingCurrency && applicability.VIRTUAL_CURRENCY_SUPPORTED === false && !billingCurrencies.has(fields.PricingCurrency)) {
    return invalid('PricingCurrency','CurrencyFormat-A-001-C');
  }
  if (fields.PricingCurrency && applicability.PRICING_BILLING_CURRENCY_DIFFERENCES_SUPPORTED === false &&
      fields.PricingCurrency !== fields.BillingCurrency) {
    return invalid('PricingCurrency','finopsdeck-conflicting-applicability');
  }
  if (fields.ServiceSubcategory && !subcategories[fields.ServiceCategory ?? '']?.includes(fields.ServiceSubcategory)) {
    return invalid('ServiceSubcategory','CAU-ServiceSubcategory-C-004-M');
  }
  for (const [start,end] of [['BillingPeriodStart','BillingPeriodEnd'],['ChargePeriodStart','ChargePeriodEnd']] as const) {
    if (fields[end]! <= fields[start]!) return invalid(end,'finopsdeck-positive-period');
  }
  if (applicability.ACCOUNT_NAMING_SUPPORTED === true && !fields.BillingAccountName?.trim()) {
    return invalid('BillingAccountName','CAU-BillingAccountName-C-003-C');
  }
  for (const [capability,columns] of visibleCapabilities) {
    if (applicability[capability] !== false) continue;
    const column = columns.find(name=>hasCapabilityEvidence(name,fields[name]));
    if (column) return invalid(column,'finopsdeck-conflicting-applicability');
  }
  if (applicability.NEGOTIATED_PRICING_SUPPORTED === false) {
    const list = decimals.get('ListUnitPrice');
    const contracted = decimals.get('ContractedUnitPrice');
    if (list !== undefined && contracted !== undefined && list !== contracted) {
      return invalid('ContractedUnitPrice','finopsdeck-conflicting-applicability');
    }
  }

  for (const [column,reference,rule] of nullDependencies) {
    if (fields[reference] === '' && fields[column]) return invalid(column,rule);
  }
  for (const [unit,quantity,whenNull,whenPresent] of measuredUnits) {
    if (fields[quantity] === '' && fields[unit]) return invalid(unit,whenNull);
    if (fields[quantity] && !fields[unit]?.trim()) return invalid(unit,whenPresent);
  }
  for (const [column,reference,rule] of valueDependencies) {
    if (fields[reference] && !fields[column]?.trim()) return invalid(column,rule);
  }
  if (fields.SubAccountId && fields.SubAccountType === '') return invalid('SubAccountType','CAU-SubAccountType-C-005-C');
  const usage = fields.ChargeCategory === 'Usage';
  const correction = fields.ChargeClass === 'Correction';
  if (usage && fields.CapacityReservationId && !fields.CapacityReservationStatus) {
    return invalid('CapacityReservationStatus','CAU-CapacityReservationStatus-C-004-C');
  }
  if (usage && fields.CommitmentDiscountId && !fields.CommitmentDiscountStatus) {
    return invalid('CommitmentDiscountStatus','CAU-CommitmentDiscountStatus-C-004-C');
  }
  if (fields.ChargeCategory === 'Tax') {
    const populated = taxNullFields.find(column=>fields[column]);
    if (populated) return invalid(populated,'tax-pricing-nullability');
  }
  if (!correction && (usage || fields.ChargeCategory === 'Purchase')) {
    if (fields.PricingCategory === '') return invalid('PricingCategory','CAU-PricingCategory-C-004-C');
    const missing = pricedFields.find(column=>fields[column] === '');
    if (missing) return invalid(missing,'priced-charge-required-value');
  }
  if (fields.SkuPriceId === '') {
    const populated = unpricedNullFields.find(column=>fields[column]);
    if (populated) return invalid(populated,'sku-price-dependent-nullability');
  }
  if (fields.ConsumedQuantity !== undefined) {
    const measurable = usage && fields.CommitmentDiscountStatus !== 'Unused';
    if (!measurable && fields.ConsumedQuantity !== '') return invalid('ConsumedQuantity','CAU-ConsumedQuantity-C-004-C');
    if (measurable && !correction && fields.ConsumedQuantity === '') return invalid('ConsumedQuantity','CAU-ConsumedQuantity-C-006-C');
  }

  const commitmentCharge = usage || fields.ChargeCategory === 'Purchase';
  if (fields.CommitmentDiscountQuantity && (!commitmentCharge || fields.CommitmentDiscountId === '')) {
    return invalid('CommitmentDiscountQuantity','CAU-CommitmentDiscountQuantity-C-007-C');
  }
  if (commitmentCharge && fields.CommitmentDiscountId && !correction && !fields.CommitmentDiscountQuantity) {
    return invalid('CommitmentDiscountQuantity','CAU-CommitmentDiscountQuantity-C-005-C');
  }

  for (const column of unitPrices) {
    if (decimals.get(column)?.startsWith('-')) return invalid(column,'nonnegative-unit-price');
    if (fields.SkuPriceId && fields[column] === '') return invalid(column,'sku-price-requires-unit-price');
  }
  for (const [unitPrice,cost,rule] of [
    ['ListUnitPrice','ListCost','CAU-ListCost-C-011-C'],
    ['ContractedUnitPrice','ContractedCost','CAU-ContractedCost-C-011-C']
  ] as const) {
    const unit = decimals.get(unitPrice);
    const quantity = decimals.get('PricingQuantity');
    if (unit !== undefined && quantity !== undefined && multiplyDecimal(unit,quantity) !== decimals.get(cost)) {
      return invalid(cost,rule);
    }
  }
  return null;
}
