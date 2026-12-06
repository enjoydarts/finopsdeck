# FOCUS 1.3 Cost and Usage file validation

FinOpsDeck checks supported FOCUS 1.3 rules on a bounded CSV snapshot for one invoice issuer, billing account and billing period. A successful check means the file passed the rules documented here. Native provider mappings, delivery completeness, and certification depend on separate evidence. The rule revision recorded with this profile is `focus-1.3-file-rules/4`. [Cost and Usage specification](https://focus.finops.org/docs/specification/v1-3/datasets/cost-and-usage/)

## Checks performed

| Area | Evidence and behavior |
| --- | --- |
| Column presence and names | The catalog contains 65 named 1.3 columns, including the deprecated `ProviderName` and `PublisherName`, which are accepted when supplied. All 21 active mandatory headers are required, including `HostProviderName` and `ServiceProviderName`. Required headers and cell nullability are checked separately. Conditional header checks use the 20 applicability criteria defined by Requirements Model 1.3.0.1. A conditional header becomes required when all of its listed criteria are explicitly applicable. The checker accepts `x_` extensions and rejects duplicate headers and unrecognized standard names. [Column handling](https://focus.finops.org/docs/specification/v1-3/attributes/column-handling/) |
| Applicability | Each criterion is recorded as applicable, inapplicable, or unknown. For example, a declaration that usage is measured requires both `ConsumedQuantity` and `ConsumedUnit`. A nonempty consumption quantity contradicts an explicit declaration of no usage measurement. See the applicability checks below for the standard cells that can contradict an explicit declaration. An omitted declaration leaves applicability unknown. [Validator applicability criteria](https://focus.finops.org/docs/tools-assets/tools/focus-validator/) |
| Dates and currency | Billing and charge timestamps require real calendar dates in the UTC whole-second format. Each time interval must have a positive duration. A charge can precede the billing period that contains it. A billing currency is checked against the runtime currency list, with XDR and XSU excluded. Pricing currency can be a virtual denomination, so a national-currency check applies only when the supplied capability declaration rules out virtual currencies. A reported pricing currency that differs from the billing currency conflicts with an explicit same-currency declaration. [Date/time format](https://focus.finops.org/docs/specification/v1-3/attributes/datetime-format/) · [Currency format](https://focus.finops.org/docs/specification/v1-3/attributes/currency-format/) |
| Numbers | The four cost fields are mandatory and non-null. Decimal validation accepts signed and zero amounts, decimal points with digits on one or both sides, and scientific notation using uppercase `E` without a positive sign. The local bounds are 128 characters per source token and an absolute exponent of at most 100. Adjustments and credits can be negative. The four unit-price fields cannot be negative. When both components are present, ListCost and ContractedCost must equal their respective unit price times PricingQuantity. Values are compared with exact decimal arithmetic. [Numeric format](https://focus.finops.org/docs/specification/v1-3/attributes/numeric-format/) · [ListCost](https://focus.finops.org/docs/specification/v1-3/columns/cost-and-usage/list-cost/) · [ContractedCost](https://focus.finops.org/docs/specification/v1-3/columns/cost-and-usage/contracted-cost/) |
| Categories and related fields | Checks include charge and service enumerations, the allowed ServiceCategory and ServiceSubcategory pairs, pricing fields that must be null for tax rows, and priced fields that must carry values in ordinary Usage or Purchase rows when the relevant column is present. A present but blank `SkuPriceId` is evidence of null and triggers its row-local dependent rules. An absent conditional header carries no such evidence. Quantity and unit pairs, consumption and commitment eligibility, and related identifiers are checked. A reported region or subaccount ID requires its name. A reported discount ID requires its category and type. Usage with a reservation or discount ID requires the corresponding status. Ordinary Usage or Purchase with a commitment discount ID requires the discount quantity. These checks apply also when a companion column is missing. A supplied PricingCategory column requires a value for ordinary Usage or Purchase. [PricingQuantity](https://focus.finops.org/docs/specification/v1-3/columns/cost-and-usage/pricing-quantity/) · [ConsumedQuantity](https://focus.finops.org/docs/specification/v1-3/columns/cost-and-usage/consumed-quantity/) · [SkuPriceId](https://focus.finops.org/docs/specification/v1-3/columns/cost-and-usage/sku-price-id/) |
| Structured fields | Standard structured cells must parse as JSON objects with unique property names. Tags, AllocatedTags, and SkuPriceDetails permit scalar or null values. Standard SKU price properties additionally require their published keys and types. AllocatedMethodDetails checks flattened Elements objects for the ratio, numeric quantity, unit when a quantity is supplied, property names, and repeated entries. ContractApplied checks flattened Elements objects for the contract and commitment identifiers, numeric cost or quantity, a unit exactly when quantity is present, property names, and repeated entries. Custom element keys must use the `x_` prefix. [Key-value format](https://focus.finops.org/docs/specification/v1-3/attributes/key-value-format/) · [JSON object format](https://focus.finops.org/docs/specification/v1-3/attributes/json-object-format/) · [SkuPriceDetails](https://focus.finops.org/docs/specification/v1-3/columns/cost-and-usage/sku-price-details/) · [AllocatedMethodDetails](https://focus.finops.org/docs/specification/v1-3/columns/cost-and-usage/allocated-method-details/) · [ContractApplied](https://focus.finops.org/docs/specification/v1-3/columns/cost-and-usage/contract-applied/) |
| Identity within one file | For the same ServiceProviderName, a known SKU price ID maps to one known SKU ID and a known contract commitment ID maps to one contract ID. The same service name keeps its service category, and the same commitment discount ID keeps its known unit. The check reports the conflicting row and preserves repeated charge rows. Missing parent data and changes across other files, billing accounts or providers require separate evidence. Rules `CAU-SkuPriceId-C-008-M`, `CAU-ContractAppliedObject-O-038-M`, `CAU-ServiceName-C-005-C`, and `CAU-CommitmentDiscountUnit-C-008-M`. [SkuPriceId](https://focus.finops.org/docs/specification/v1-3/columns/cost-and-usage/sku-price-id/) · [ContractApplied](https://focus.finops.org/docs/specification/v1-3/columns/cost-and-usage/contract-applied/) |

## Applicability contradictions visible in a file

An explicit **No** conflicts with directly observed standard values. The row identifies the conflicting column and `finopsdeck-conflicting-applicability` rule. An **Unknown** declaration leaves these contradiction checks inactive. A blank cell or empty tag map supplies no evidence. An explicit zero unit price supplies evidence of unit pricing. PricingQuantity on its own does not establish the provider's unit-pricing capability. [Validator applicability criteria](https://focus.finops.org/docs/tools-assets/tools/focus-validator/) · [ListUnitPrice](https://focus.finops.org/docs/specification/v1-3/columns/cost-and-usage/list-unit-price/)

| Declared unsupported capability | Direct evidence checked |
| --- | --- |
| Account names, regions, availability zones, resource type assignment and subaccounts | A billing account name, region ID or name, zone, explicit resource type, or subaccount value |
| Capacity reservations, commitment discounts, contract commitments and split allocation | The corresponding identifiers, status, measured discount quantity and unit, structured contract or allocation details, or allocated resource and tag values |
| Measured usage, unit pricing and tagging | A supplied consumption quantity or unit, any of the four unit-price values, or an actual tag key |
| Negotiated pricing and different billing/pricing currencies | Different list and contracted unit prices in the same billing currency, or an explicitly reported pricing currency that differs from billing currency |
| Virtual pricing currencies | An explicitly reported pricing currency outside the supported national-currency codes |

A single type or pricing category is compatible with a provider offering only one. The file checker does not infer public publication of price lists from an amount, or infer the provider's billing basis from a resource ID. Cross-file consistency and provider-wide capability declarations still need external evidence. The separate presence checks still apply when the operator declares these capabilities. [Cost and Usage column requirements](https://focus.finops.org/docs/specification/v1-3/datasets/cost-and-usage/) · [ContractedUnitPrice](https://focus.finops.org/docs/specification/v1-3/columns/cost-and-usage/contracted-unit-price/)

## Rules that require more evidence

- A snapshot can establish which records and values it contains. Its origin, completeness, actual provider capabilities, and publisher price-list, hosting and invoice facts depend on evidence from the data generator. FinOpsDeck preserves an unknown capability as unknown.
- The current checks cover selected file-local rules. Provider-specific JSON properties, SKU price property applicability and units, broader cross-row account and service relationships, allocation totals for an identified origin charge, commitment and discount reconciliation, historical identity, invoice amounts and currency, and file-external price or related-charge comparisons need additional validation. A successful preview therefore supports an archive of the checked snapshot. It carries no claim of full FOCUS conformance.
- The snapshot replacement policy is an application input contract for this version. Native delivery metadata, additive or ledger corrections, and version conversion require their own contracts and tests.

## Source and reproducibility

The column catalog and applicability criteria were cross-checked against the published FOCUS 1.3 Requirements Model 1.3.0.1. The official model download has SHA-256 `2c0e38136d12fc5f965c09ef7e005f8ec00dbe2fe6907e8b98d79d8257a0d272`. The Foundation's Validator release notes document 1.3 support starting at v2.1.0. The local model comparison and the independent Validator runs below used the same release asset. [FOCUS 1.3 release assets](https://github.com/FinOps-Open-Cost-and-Usage-Spec/FOCUS_Spec/releases/expanded_assets/v1.3) · [Requirements Model JSON](https://github.com/FinOps-Open-Cost-and-Usage-Spec/FOCUS_Spec/releases/download/v1.3/model-1.3.0.1.json) · [Validator 2.1.0](https://github.com/finopsfoundation/focus_validator/releases/tag/v2.1.0)

Where they differ, the published column requirements govern the file checker.

- The 1.3 dataset summary still lists the two older identity columns as mandatory. The model marks their rule families deprecated, and its active presence rules require HostProviderName and ServiceProviderName. HostProviderName must be a column and may be null in cases described by its column rules. Determining whether the service uses infrastructure or exposes its host requires evidence beyond the file. [HostProviderName](https://focus.finops.org/docs/specification/v1-3/columns/cost-and-usage/host-provider-name/) · [ServiceProviderName](https://focus.finops.org/docs/specification/v1-3/columns/cost-and-usage/service-provider-name/)
- The model's `CAU-CommitmentDiscountStatus-C-005-M` uses Active, Expired and Pending. The published column permits Used and Unused. Its `-004-C` model condition also conflicts with the prose. The checker uses the published condition for an applicable Usage row with a commitment discount ID. [CommitmentDiscountStatus](https://focus.finops.org/docs/specification/v1-3/columns/cost-and-usage/commitment-discount-status/)
- The model's `CAU-ConsumedQuantity-C-006-C` condition tests Correction. The published rule requires a quantity for a non-correction Usage row within the eligible consumption branch. The checker uses that published branch. [ConsumedQuantity](https://focus.finops.org/docs/specification/v1-3/columns/cost-and-usage/consumed-quantity/)
- The PricingCurrency summary table permits null, while the individual mandatory value rule and `CAU-PricingCurrency-C-004-M` require a value if the column is supplied. The checker follows the value rule. [PricingCurrency](https://focus.finops.org/docs/specification/v1-3/columns/cost-and-usage/pricing-currency/)
- ContractApplied uses inconsistent identifier casing between its content rules, examples and machine model. The checker accepts the documented `Id` and `ID` spellings and rejects alias collisions within an element. The examples contain cost-only and quantity-only elements, so the checker applies the cost-or-quantity and unit conditions without requiring all numeric keys. The stated Purchase equality rule conflicts with the initial purchase example that includes multiple commitment IDs for one ResourceID. That equality remains outside this profile. [ContractApplied sections 3.1.31.1.3 and 3.1.31.3.1](https://focus.finops.org/docs/specification/v1-3/columns/cost-and-usage/contract-applied/)

With the model downloaded locally, compare the exact active presence rule IDs and capabilities against the runtime catalog without installing the Foundation Validator.

```sh
node --input-type=module - /path/to/model-1.3.0.1.json <<'JS'
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {
  focusCostUsageCapabilities, focusCostUsageColumns
} from './apps/web/src/lib/server/focus-cost-usage-rules.ts';
const model = JSON.parse(readFileSync(process.argv[2], 'utf8'));
assert.equal(model.Details.ModelVersion, '1.3.0.1');
assert.deepEqual(focusCostUsageCapabilities, Object.keys(model.ApplicabilityCriteria));
const modelPresence = Object.fromEntries(Object.entries(model.ModelRules).flatMap(([id, rule]) => {
  const criteria = rule.ValidationCriteria;
  const requirement = criteria.Requirement;
  if (rule.DatasetId !== 'CostAndUsage' || rule.Status !== 'Active' ||
      criteria.Keyword !== 'MUST' || requirement.CheckFunction !== 'ColumnPresent') return [];
  return [[requirement.ColumnName, {rule: id, capabilities: rule.ApplicabilityCriteria}]];
}));
const localPresence = Object.fromEntries(Object.entries(focusCostUsageColumns)
  .filter(([, column]) => column.presence)
  .map(([name, column]) => [name, column.presence]));
assert.deepEqual(localPresence, modelPresence);
assert.equal(Object.values(localPresence).filter(rule => rule.capabilities.length === 0).length, 21);
console.log('FOCUS 1.3.0.1 mandatory and conditional presence rules match');
JS
node --test apps/web/test/focus-cost-usage-rules.test.ts
```

## Independent Validator on synthetic data

The Foundation CLI ran against three synthetic CSVs using `focus-validator==2.2.1`, Python 3.12.16, PyArrow 20.0.0 and the locally downloaded model. PyArrow 26.0.1 failed to import with the Validator's NumPy 1.26.4 dependency. The 20.0.0 pin was local to this run. The CLI reads a relative currency table, so the temporary working directory used the unmodified `focus_validator/rules/currency_codes.csv` from the installed distribution. Validation ran with `uvx --offline` and `--block-download`. No provider data was used. [Validator release](https://github.com/finopsfoundation/focus_validator/releases/tag/v2.2.1) · [Distribution](https://pypi.org/project/focus-validator/2.2.1/)

The fixtures were one synthetic Usage charge in USD and two single-change variants.

```csv
BilledCost,BillingAccountId,BillingAccountName,BillingCurrency,BillingPeriodEnd,BillingPeriodStart,ChargeCategory,ChargeClass,ChargeDescription,ChargePeriodEnd,ChargePeriodStart,ContractedCost,EffectiveCost,HostProviderName,InvoiceIssuerName,ListCost,PricingQuantity,PricingUnit,ServiceCategory,ServiceName,ServiceProviderName,SkuId,SkuPriceId,ContractedUnitPrice,ListUnitPrice
0.30,payer,,USD,2026-12-01T00:00:00Z,2026-11-01T00:00:00Z,Usage,,Metered resource,2026-11-02T01:00:00Z,2026-11-02T00:00:00Z,0.30,0.30,Example,Example,0.30,3,h,Compute,Virtual machine,Example,sku,sku-price,0.10,0.10
```

| Variant | Targeted Validator rule | CLI result for that rule | FinOpsDeck result | Full CLI report failures / errors / skipped |
| --- | --- | --- | --- | ---: |
| Base fixture | `CAU-ChargeCategory-C-003-M`, `CAU-CostAndUsage-D-076-M` | Both passed | Ready | 52 / 148 / 420 |
| Change ChargeCategory to `Surprise` | `CAU-ChargeCategory-C-003-M` | Failed | Invalid on row 2 | 54 / 148 / 420 |
| Remove ServiceProviderName and its value | `CAU-CostAndUsage-D-076-M` | Failed | Invalid on row 1 | 54 / 151 / 420 |

Each XML report contains 764 rules. The base fixture also incurred failures for deprecated ProviderName and PublisherName presence and for the CLI's PricingQuantity CSV type check with the integral spelling `3`. Dependency errors include rules for optional columns absent from these fixtures. The independent result corroborates the targeted checks and exposes differences between the validator and this snapshot profile. The broader reports leave conformance unverified.

To reproduce, put the SHA-verified model in `model/model-1.3.0.1.json`, place the package's currency table at `focus_validator/rules/currency_codes.csv` in the temporary working directory, then run the pinned CLI for each fixture.

```sh
uvx --offline --python 3.12 --from focus-validator==2.2.1 --with pyarrow==20.0.0 \
  focus-validator --block-download --rule-set-path model --validate-version 1.3 \
  --focus-dataset CostAndUsage --data-file clean.csv --output-type unittest \
  --output-destination clean.xml
```

## Expanded positive fixture and CLI triage

The positive fixture below adds measured usage, an unrelated negative credit, price-list evidence, known region and resource identities, and a tag. FinOpsDeck returns USD 0.28 on each of the four cost axes. The underlying account, invoice, region, and price list are synthetic. The claim is limited to the snapshot checks exercised by the fixture. The CRLF CSV has SHA-256 `4f12148d6362779fbe6bca112417bf600efcecf55e85ceebe47e2936991c2162`.

```csv
BilledCost,BillingAccountId,BillingAccountName,BillingCurrency,BillingPeriodEnd,BillingPeriodStart,ChargeCategory,ChargeClass,ChargeDescription,ChargePeriodEnd,ChargePeriodStart,ContractedCost,EffectiveCost,HostProviderName,InvoiceIssuerName,ListCost,PricingQuantity,PricingUnit,ServiceCategory,ServiceName,ServiceProviderName,SkuId,SkuPriceId,ContractedUnitPrice,ListUnitPrice,ChargeFrequency,InvoiceId,ServiceSubcategory,SkuMeter,SkuPriceDetails,ConsumedQuantity,ConsumedUnit,RegionId,RegionName,ResourceId,ResourceName,Tags,ResourceType,PricingCategory
0.30,payer,Example account,USD,2026-12-01T00:00:00Z,2026-11-01T00:00:00Z,Usage,,Metered resource,2026-11-02T01:00:00Z,2026-11-02T00:00:00Z,0.30,0.30,Example,Example,0.30,3.0,h,Compute,Virtual machine,Example,sku,sku-price,0.10,0.10,Usage-Based,invoice-1,Virtual Machines,Compute hours,"{""CoreCount"":4}",3.0,h,example-1,Example Region,instance-1,Example VM,"{""environment"":""test""}",Virtual Machine,Standard
-0.02,payer,Example account,USD,2026-12-01T00:00:00Z,2026-11-01T00:00:00Z,Credit,,Promotional credit,2026-11-02T01:00:00Z,2026-11-02T00:00:00Z,-0.02,-0.02,Example,Example,-0.02,,,Compute,Virtual machine,Example,,,,,One-Time,invoice-1,Virtual Machines,,,,,,,,,,,
```

For the CLI, pass `ACCOUNT_NAMING_SUPPORTED,PUBLIC_PRICE_LIST_SUPPORTED,UNIT_PRICING_SUPPORTED,USAGE_MEASUREMENT_SUPPORTED,NEGOTIATED_PRICING_SUPPORTED,REGION_SUPPORTED,BILLING_BASED_ON_PROVISIONED_RESOURCES_SUPPORTED,RESOURCE_TYPE_ASSIGNMENT_SUPPORTED,TAGGING_SUPPORTED,MULTIPLE_PRICING_CATEGORIES_SUPPORTED` to `--applicability-criteria`. For the FinOpsDeck fixture use these ten affirmative criteria and explicitly declare virtual currency and different pricing/billing currencies inapplicable.

| Probe | CLI failures / errors / skipped | Interpretation supported by the changed input |
| --- | ---: | --- |
| Initial one-row fixture | 52 / 148 / 420 | The report mixes direct, composite, missing-input and dependency diagnostics. The raw counts alone cannot establish the fixture's conformance. |
| Change only PricingQuantity from `3` to `3.0` | 50 / 148 / 420 | `CAU-PricingQuantity-C-001-M` and its composite change from fail to pass. FinOpsDeck preserves either decimal spelling. FOCUS Numeric Format permits a numeric value written as an integer, decimal or scientific notation. [Numeric Format](https://focus.finops.org/docs/specification/v1-3/attributes/numeric-format/) |
| Add explicit capability evidence, recommended columns and the credit row, before adding ResourceType and PricingCategory | 44 / 121 / 370 | The ChargeFrequency, InvoiceId and ServiceSubcategory presence checks pass once those recommended columns are present. Their absence in the original file was a recommendation gap. This probe declared provisioned-resource billing only. The CLI nevertheless failed `CAU-CostAndUsage-D-039-C` although the normative rule also requires support for assigning resource types. [Cost and Usage](https://focus.finops.org/docs/specification/v1-3/datasets/cost-and-usage/) · [ResourceType](https://focus.finops.org/docs/specification/v1-3/columns/cost-and-usage/resource-type/) |
| Add deprecated ProviderName and PublisherName to that intermediate fixture | 40 / 115 / 370 | Presence and composite checks for both deprecated columns change from fail to pass. The machine model marks `CAU-CostAndUsage-D-021-M` and `CAU-CostAndUsage-D-038-M` deprecated, yet this CLI run counted them. FinOpsDeck continues to require the current provider-role columns. [FOCUS 1.3 release model](https://github.com/FinOps-Open-Cost-and-Usage-Spec/FOCUS_Spec/releases/download/v1.3/model-1.3.0.1.json) |
| Positive fixture above, including ResourceType, PricingCategory and both associated capability declarations | 43 / 113 / 368 | The focused category, quantity type, service mapping, SKU parent and ResourceType assertions pass. The CLI still fails `CAU-CostAndUsage-D-047-C` because it activates the virtual-pricing presence rule with only PUBLIC_PRICE_LIST_SUPPORTED selected. It reports a dependency error under `CAU-ConsumedQuantity-C-006-C` and runs a ContractApplied property rule despite the fixture's omitted ContractApplied column. [PricingCurrencyContractedUnitPrice](https://focus.finops.org/docs/specification/v1-3/columns/cost-and-usage/pricing-currency-contracted-unit-price/) · [ConsumedQuantity](https://focus.finops.org/docs/specification/v1-3/columns/cost-and-usage/consumed-quantity/) |

In the published CLI distribution, `focus_validator/config_objects/focus_to_duckdb_converter.py` method `_check_rule_applicability()` uses an `any()` match for the selected criteria. The ResourceType and virtual pricing rules above explicitly require both criteria. FinOpsDeck checks those conjunctive requirements against the caller's declarations. The independent reports still do not establish complete conformance. [Validator 2.2.1 distribution](https://pypi.org/project/focus-validator/2.2.1/)

The follow-up also identified file-local gaps independent of the CLI's output. Profile revision 3 adds positive nullability checks for provided columns associated with known region, subaccount, commitment discount and reservation identifiers, and for an applicable PricingCategory. It also checks service category and commitment unit stability within one provider in one upload. These regressions failed before implementation. Provider-specific eligibility, service identity across historical exports, the validity of external price-list references and invoice balances still require additional data. [CapacityReservationStatus](https://focus.finops.org/docs/specification/v1-3/columns/cost-and-usage/capacity-reservation-status/) · [PricingCategory](https://focus.finops.org/docs/specification/v1-3/columns/cost-and-usage/pricing-category/) · [ServiceName](https://focus.finops.org/docs/specification/v1-3/columns/cost-and-usage/service-name/) · [CommitmentDiscountUnit](https://focus.finops.org/docs/specification/v1-3/columns/cost-and-usage/commitment-discount-unit/)

## Parser CPU measurements

Before the structured content and row identity checks in rule revision 2, a local Node 26.12.1 benchmark on macOS arm64 used the synthetic format-test fixture, expanded to 80 headers with `x_FillerNN` extensions. The generator set BilledCost to the one-based row number followed by `E-6`, set `x_Source` to a distinct row label, and padded extension cells evenly with ASCII `a` to the target size. The invalid case set the last row's ChargePeriodStart to `2024-02-30T00:00:00Z`. Each case ran in seven fresh processes. The first parse was measured cold. Each process then ran four warm-up parses and 17 measured parses, for 119 warm samples per case.

| Input | Cold CPU median / p95 | Warm CPU median / p95 |
| --- | ---: | ---: |
| 32 KiB, 75 valid rows | 8.04 / 9.87 ms | 1.62 / 3.47 ms |
| 32 KiB, invalid last row | 7.58 / 9.20 ms | 1.67 / 3.44 ms |
| 64 KiB, 125 valid rows | 11.49 / 12.81 ms | 2.77 / 4.62 ms |
| 64 KiB, invalid last row | 10.88 / 13.43 ms | 2.80 / 4.46 ms |
| 128 KiB, 250 valid rows | 18.52 / 21.16 ms | 6.62 / 13.80 ms |
| 128 KiB, invalid last row | 19.33 / 19.87 ms | 6.19 / 12.22 ms |

Process CPU includes V8 worker threads and excludes module loading, HTTP handling, authentication, encryption, D1, and rendering. Before eliminating duplicate decimal work and extension field mappings, the maximum-size valid case had cold median / p95 of 21.37 / 25.18 ms and warm median / p95 of 6.65 / 16.55 ms. The parser bounds are provisional until complete Worker endpoints are measured. These Node results do not establish performance against the Workers Free 10 ms CPU limit. [Workers CPU limits](https://developers.cloudflare.com/workers/platform/limits/#cpu-time)
