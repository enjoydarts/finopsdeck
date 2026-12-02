import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { capabilityKeys } from '../packages/plugin-sdk/src/metric-definitions.ts';
import { findProviderContract, providerCatalog, providerHistoryCadence } from '../packages/providers/src/index.ts';

const root = new URL('../', import.meta.url);
const markerStart = '<!-- provider-coverage:start -->';
const markerEnd = '<!-- provider-coverage:end -->';
const format = new Intl.NumberFormat('en-US');
const capabilityNames = {
  billing: 'Billing', usage: 'Usage', quotas: 'Quotas', resources: 'Resources',
  balance: 'Balance', historicalUsage: 'Historical import', pricing: 'Pricing', nativeFocus: 'Native FOCUS input'
};
const verificationStages = ['planned', 'experimental', 'beta', 'verified'];

const external = providerCatalog.filter(provider => !provider.synthetic);
const contracts = external.map(({ id }) => {
  const contract = findProviderContract(id);
  if (!contract) throw new Error(`Missing provider contract for ${id}`);
  return contract;
});
const metrics = new Set(contracts.flatMap(({ metrics }) => metrics.map(metric => metric.key))).size;
const cadence = external.map(({ id }) => providerHistoryCadence(id));
const daily = cadence.filter(value => value === 'day').length;
const monthly = cadence.filter(value => value === 'month').length;
const evidence = contracts.flatMap(contract => contract.verificationEvidence);
const unknownPlans = evidence.filter(({ plan }) => !plan?.trim()).length;
const breadth = `${format.format(external.length)} external providers and ${format.format(metrics)} metric definitions`;

function capabilityRow(key) {
  const supported = contracts.filter(contract => contract.capabilities[key] === 'supported').length;
  const levels = contracts.map(contract => contract.verificationByCapability[key]);
  const counts = [...verificationStages, undefined].map(stage => levels.filter(level => level === stage).length);
  return `| ${[capabilityNames[key], supported, ...counts].join(' | ')} |`;
}

function read(path) {
  return readFileSync(new URL(path, root), 'utf8');
}

function providerNameKey(name) {
  return name.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}

function auditRows(path, pattern, catalogByName) {
  const rows = new Map();
  const files = new Set();
  for (const { groups: { name, batch, file, stage } } of read(path).matchAll(pattern)) {
    const contract = catalogByName.get(providerNameKey(name));
    if (!contract || rows.has(contract.id) || files.has(file) || !existsSync(new URL(`docs/audits/${file}`, root))) {
      throw new Error(`${path} has an invalid or duplicate audit link for ${name} (${file})`);
    }
    if (stage && stage.toLowerCase() !== contract.verification) {
      throw new Error(`${path} has an out-of-date verification level for ${name}`);
    }
    rows.set(contract.id, { batch, file });
    files.add(file);
  }
  const missing = external.filter(({ id }) => !rows.has(id));
  if (missing.length) throw new Error(`${path} is missing an audit link for ${missing.map(({ name }) => name).join(', ')}`);
  return rows;
}

function verifyAuditLinks() {
  const catalogByName = new Map(contracts.map(contract => [providerNameKey(contract.name), contract]));
  const index = auditRows('docs/audits/README.md',
    /^\| (?<batch>\d+) \| (?<name>[^|]+) \| \[Audit\]\((?<file>[a-z0-9_-]+\.md)\) \|$/gm, catalogByName);
  const queue = auditRows('docs/audits/queue.md',
    /^\| (?<name>[^|]+) \| (?<stage>[^|]+) \| \[Batch (?<batch>\d+)\]\((?<file>[a-z0-9_-]+\.md)\) \|/gm, catalogByName);
  for (const [id, { batch, file }] of index) {
    const queued = queue.get(id);
    if (batch !== queued.batch || file !== queued.file) throw new Error(`Audit link or batch differs between the audit index and queue for ${id}`);
  }
}

function replaceCoverage(path, body) {
  const current = read(path);
  const start = current.indexOf(markerStart);
  const end = current.indexOf(markerEnd);
  if (start < 0 || end < start || start !== current.lastIndexOf(markerStart) || end !== current.lastIndexOf(markerEnd)) {
    throw new Error(`${path} must contain one ordered pair of provider coverage markers`);
  }
  return { path, current, generated: current.slice(0, start + markerStart.length) + `\n${body}\n` + current.slice(end) };
}

const [mode, ...extra] = process.argv.slice(2);
if (extra.length || mode !== undefined && mode !== '--check') {
  throw new Error('Usage: node scripts/provider-coverage.mjs [--check]');
}

const providerStages = verificationStages.map(stage => {
  const total = contracts.filter(contract => contract.verification === stage).length;
  return `${total} ${stage[0].toUpperCase() + stage.slice(1)}`;
}).join(', ');

verifyAuditLinks();
const updates = [
  replaceCoverage('README.md', `The registry contains ${breadth}. [Coverage and verification](docs/audits/README.md#registry-coverage)`),
  replaceCoverage('IMPLEMENTATION_STATUS.md',
    `The registry contains ${breadth}. Dated import is available for ${daily + monthly} providers (${daily} daily, ${monthly} monthly). [Provider matrix](docs/provider-matrix.md) · [Verification evidence](docs/audits/README.md#registry-coverage)`),
  replaceCoverage('docs/provider-matrix.md', `The registry contains ${breadth}. [Capability counts and verification](audits/README.md#registry-coverage)`),
  replaceCoverage('docs/audits/README.md', [
    '## Registry coverage',
    '',
    `The registry contains ${breadth}. Provider-level verification summaries include ${providerStages}.`,
    '',
    'Each row counts providers by declared capability and evidence level. An unspecified level has no stage recorded.',
    '',
    '| Capability | Supported | Planned | Experimental | Beta | Verified | Unspecified |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: |',
    ...capabilityKeys.map(capabilityRow),
    '',
    `${unknownPlans} of ${evidence.length} live evidence entries have an unknown plan. Consult the [provider matrix](../provider-matrix.md) and individual audits for documented access and plan conditions.`,
    '',
    'Regenerate these counts with `node scripts/provider-coverage.mjs`.'
  ].join('\n'))
];

for (const { path, current, generated } of updates) {
  if (current === generated) continue;
  if (mode === '--check') {
    console.error(`${path} is out of date. Run node scripts/provider-coverage.mjs.`);
    process.exitCode = 1;
  } else {
    writeFileSync(new URL(path, root), generated);
    console.log(`Updated ${path}`);
  }
}
