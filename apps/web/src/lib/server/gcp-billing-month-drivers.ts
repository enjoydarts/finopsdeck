import { decimal } from '../../../../../packages/plugin-sdk/src/validation.ts';
import { addDecimal, subtractDecimal } from '../../../../../packages/pricing/src/decimal.ts';
import { gcpBillingLimits, isGcpBillingPartName, type GcpBillingRow, type GcpBillingTotal } from './gcp-billing-format.ts';

const dimensions=['services','skus','projects'] as const;
type Dimension=typeof dimensions[number];
type Amounts=Omit<GcpBillingTotal,'currency'>;
export type Charge=[currency:string,type:GcpBillingRow['costType'],gross:string,credits:string];
type Identity={id:string;label:string|null};
type DriverRow={currency:string;gross:string;credits:string;dimensions:Record<Dimension,Identity|null>};
type ProjectedRow=[
  part:number,line:number,currency:string,costType:GcpBillingRow['costType'],cost:string|null,credits:(string|null)[]|null,
  serviceId:string|null,serviceLabel:string|null,service:string|null,serviceLength:number|null,
  skuId:string|null,skuLabel:string|null,sku:string|null,skuLength:number|null,
  projectId:string|null,projectLabel:string|null,project:string|null,projectLength:number|null
];
export type DriverCharge=[...Charge,file:string,line:number,service:string|null,serviceLength:number|null,sku:string|null,skuLength:number|null,project:string|null,projectLength:number|null];
type Evidence=[parts:(string|null)[],rows:(ProjectedRow|null)[]];
type Group={id:string;label:string|null;serviceId?:string;gross:string;credits:string};
type Grouping={groups:Map<string,Group>;unattributedRows:number};
type Partitions=Map<string,Record<Dimension,Grouping>>;

const zero:Amounts={gross:'0',credits:'0',net:'0'};
const limit=12;

export function gcpAmountDifference(current:Amounts,previous:Amounts) {
  function axis(name:keyof Amounts) {
    return {current:current[name],previous:previous[name],delta:subtractDecimal(current[name],previous[name])};
  }
  return {gross:axis('gross'),credits:axis('credits'),net:axis('net')};
}

function groupRows(rows:DriverRow[]):Partitions {
  const partitions:Partitions=new Map();
  for (const row of rows) {
    let partition=partitions.get(row.currency);
    if (!partition) {
      const grouping=():Grouping=>({groups:new Map(),unattributedRows:0});
      partition={services:grouping(),skus:grouping(),projects:grouping()};
      partitions.set(row.currency,partition);
    }
    for (const dimension of dimensions) {
      const {groups}=partition[dimension];
      const identity=row.dimensions[dimension];
      const serviceId=dimension==='skus' ? row.dimensions.services?.id : undefined;
      if (!identity || (dimension==='skus' && !serviceId)) {
        partition[dimension].unattributedRows++;
        continue;
      }
      const key=serviceId===undefined ? identity.id : JSON.stringify([serviceId,identity.id]);
      const group=groups.get(key);
      if (group) {
        group.label ??= identity.label;
        group.gross=addDecimal(group.gross,row.gross);
        group.credits=addDecimal(group.credits,row.credits);
      } else {
        groups.set(key,{...identity,serviceId,gross:row.gross,credits:row.credits});
      }
    }
  }
  return partitions;
}

function identity(id:string|null,label:string|null):Identity|null {
  return id && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}(?![\s\S])/.test(id) ? {id,label:label?.trim() ? label : null} : null;
}

function matchesAmounts(cost:string|null,creditTokens:(string|null)[]|null,gross:string,credits:string) {
  if (cost===null || creditTokens===null || /\s/.test(cost)) return false;
  try {
    if ((cost===gross ? cost : decimal(cost))!==gross) return false;
    if (!creditTokens.length) return credits==='0';
    if (creditTokens.length===1 && creditTokens[0]===credits) return true;
    let sum='0';
    for (const token of creditTokens) {
      if (token===null || /\s/.test(token)) return false;
      const amount=decimal(token);
      sum=sum==='0' ? amount : addDecimal(sum,amount);
    }
    return sum===credits;
  } catch {
    return false;
  }
}

export function readGcpMonthDrivers(evidence:string|null|undefined,rowCount:number|undefined,manifest:string|null|undefined,charges:(Charge|DriverCharge)[]):Partitions|null {
  if (!evidence || !rowCount || !manifest) return null;
  const [parts,projected]=JSON.parse(evidence) as Evidence;
  if (parts.length>gcpBillingLimits.parts || !parts.length || !parts.every(isGcpBillingPartName) ||
      new Set(parts).size!==parts.length || JSON.stringify(parts.map(name=>({name})))!==manifest ||
      projected.length!==rowCount || charges.length!==rowCount) return null;
  const rows:DriverRow[]=[];
  for (const [index,charge] of charges.entries()) {
    const item=projected[index];
    if (!item || charge.length!==12) return null;
    const [currency,costType,gross,credits,file,line,s,sl,k,kl,p,pl]=charge;
    const [part,sourceLine,sourceCurrency,sourceType,cost,creditTokens,
      serviceId,serviceLabel,service,serviceLength,skuId,skuLabel,sku,skuLength,
      projectId,projectLabel,project,projectLength]=item;
    if (parts[part]!==file || sourceLine!==line || sourceCurrency!==currency || sourceType!==costType ||
        service!==s || serviceLength!==sl || sku!==k || skuLength!==kl || project!==p || projectLength!==pl ||
        !matchesAmounts(cost,creditTokens,gross,credits)) return null;
    rows.push({currency,gross,credits,dimensions:{
      services:identity(serviceId,serviceLabel),skus:identity(skuId,skuLabel),projects:identity(projectId,projectLabel)
    }});
  }
  return groupRows(rows);
}

function amounts(group:Group|undefined):Amounts {
  return group ? {gross:group.gross,credits:group.credits,net:addDecimal(group.gross,group.credits)} : zero;
}

// Exact deltas are canonical decimals. Whole-part length, then lexical order,
// compares their nonnegative magnitudes without reparsing them during sort.
function rankKey(delta:string) {
  const value=delta.startsWith('-') ? delta.slice(1) : delta;
  const separator=value.indexOf('.');
  return {value,digits:separator===-1 ? value.length : separator};
}

function compareMagnitude(left:ReturnType<typeof rankKey>,right:ReturnType<typeof rankKey>) {
  return right.digits-left.digits || (right.value<left.value ? -1 : right.value>left.value ? 1 : 0);
}

function breakdown(current:Grouping,previous:Grouping,currentTotal:Amounts,previousTotal:Amounts) {
  const keys=new Set([...current.groups.keys(),...previous.groups.keys()]);
  const changes=[...keys].flatMap(key=>{
    const a=current.groups.get(key),b=previous.groups.get(key);
    const currentGross=a?.gross ?? '0',previousGross=b?.gross ?? '0';
    const currentCredits=a?.credits ?? '0',previousCredits=b?.credits ?? '0';
    if (currentGross===previousGross && currentCredits===previousCredits) return [];
    const grossDelta=currentGross===previousGross ? '0' : subtractDecimal(currentGross,previousGross);
    const creditsDelta=currentCredits===previousCredits ? '0' : subtractDecimal(currentCredits,previousCredits);
    const netDelta=grossDelta==='0' ? creditsDelta : creditsDelta==='0' ? grossDelta : addDecimal(grossDelta,creditsDelta);
    return [{key,a,b,netRank:rankKey(netDelta),grossRank:rankKey(grossDelta),creditsRank:rankKey(creditsDelta)}];
  });
  changes.sort((a,b)=>compareMagnitude(a.netRank,b.netRank) || compareMagnitude(a.grossRank,b.grossRank) ||
    compareMagnitude(a.creditsRank,b.creditsRank) || (a.key < b.key ? -1 : 1));

  const items=changes.slice(0,limit).map(({a,b})=>{
    const group=(a ?? b)!;
    return {id:group.id,label:a?.label ?? b?.label ?? group.id,
      ...(group.serviceId===undefined ? {} : {serviceId:group.serviceId}),
      currentAttributed:Boolean(a),previousAttributed:Boolean(b),...gcpAmountDifference(amounts(a),amounts(b))};
  });
  const residualCurrent={...currentTotal},residualPrevious={...previousTotal};
  for (const item of items) {
    for (const axis of ['gross','credits','net'] as const) {
      residualCurrent[axis]=subtractDecimal(residualCurrent[axis],item[axis].current);
      residualPrevious[axis]=subtractDecimal(residualPrevious[axis],item[axis].previous);
    }
  }
  return {items,residual:gcpAmountDifference(residualCurrent,residualPrevious),otherCount:keys.size-items.length,
    unattributedRows:{current:current.unattributedRows,previous:previous.unattributedRows}};
}

export function gcpMonthDriverDifferences(current:Partitions|null,previous:Partitions|null,currentTotal:GcpBillingTotal,previousTotal:GcpBillingTotal) {
  const a=current?.get(currentTotal.currency),b=previous?.get(previousTotal.currency);
  if (!a || !b) return null;
  const compare=(dimension:Dimension)=>breakdown(a[dimension],b[dimension],currentTotal,previousTotal);
  return {services:compare('services'),skus:compare('skus'),projects:compare('projects')};
}
