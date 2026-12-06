// This fragment only reads already validated Standard archives. Keep original numeric
// tokens as text and compare against stored normalized amounts in the Worker.
const whitespace='char(9,10,11,12,13,32,160,5760,8192,8193,8194,8195,8196,8197,8198,8199,8200,8201,8202,8232,8233,8239,8287,12288,65279)';
const retainedLabel=(field:string)=>`CASE WHEN trim(${field},${whitespace})<>'' THEN ${field} END`;
const originalAmount=(record:string,path:string)=>`CASE json_type(${record},'${path}')
  WHEN 'text' THEN ${record} ->> '${path}'
  WHEN 'real' THEN (${record} -> '${path}')||''
  WHEN 'integer' THEN (${record} -> '${path}')||'' END`;
const textField=(path:string)=>`CASE WHEN json_type(record,'${path}')='text' THEN record ->> '${path}' END`;
const boundedId=(field:string)=>`CASE WHEN typeof(${field})='text' AND length(${field})<=128 THEN ${field} END`;

// Replace physical NDJSON boundaries in SQLite so the result contains identity
// and monetary evidence only. The regular comparison never evaluates this fragment.
export const gcpDriverEvidenceSql=`(
  WITH parts AS MATERIALIZED (
    SELECT key AS part_index,
      CASE WHEN type='object' THEN value ->> '$.name' END AS file,
      CASE WHEN type='object' AND json_type(value,'$.text')='text'
        THEN replace(value ->> '$.text',char(13)||char(10),char(10)) END AS text
    FROM json_each(CASE WHEN json_type(b.source_parts)='array' THEN b.source_parts END)
  ), stripped AS (
    SELECT part_index,file,CASE WHEN substr(text,1,1)=char(65279) THEN substr(text,2) ELSE text END AS text
    FROM parts
  ), arrays AS MATERIALIZED (
    SELECT part_index,file,text,
      '['||replace(CASE WHEN substr(text,-1)=char(10) THEN substr(text,1,length(text)-1) ELSE text END,char(10),',')||']' AS records,
      length(text)-length(replace(text,char(10),'')) +
        CASE WHEN text='' OR substr(text,-1)=char(10) THEN 0 ELSE 1 END AS lines
    FROM stripped
  ), documents AS MATERIALIZED (
    SELECT part_index,file,CASE WHEN json_valid(records) THEN
      CASE WHEN json_array_length(records)=lines THEN records END END AS records
    FROM arrays
  ), original AS (
    SELECT part_index,o.key AS line,CASE WHEN o.type='object' THEN o.value END AS record
    FROM documents CROSS JOIN json_each(documents.records) o
  ), dimensions AS (
    SELECT part_index,line,record,
      ${textField('$.service.id')} AS serviceId,${textField('$.service.description')} AS serviceLabel,
      ${textField('$.sku.id')} AS skuId,${textField('$.sku.description')} AS skuLabel,
      ${textField('$.project.id')} AS projectId,${textField('$.project.name')} AS projectLabel
    FROM original
  )
  SELECT CASE WHEN EXISTS(SELECT 1 FROM documents WHERE records IS NULL) THEN NULL ELSE json_array(
    (SELECT json_group_array(file ORDER BY part_index) FROM parts),
    (SELECT json_group_array(
      CASE WHEN record IS NOT NULL
        AND upper(record ->> '$.billing_account_id')=b.account_id
        AND record ->> '$.invoice.month'=b.invoice_month
        THEN json_array(part_index,line+1, record ->> '$.currency',record ->> '$.cost_type',
          ${originalAmount('record','$.cost')},
          CASE WHEN json_type(record,'$.credits')='array' THEN
            (SELECT json_group_array(CASE WHEN c.type='object' THEN ${originalAmount('c.value','$.amount')} END)
             FROM json_each(record,'$.credits') c) END,
          ${boundedId('serviceId')},substr(${retainedLabel('serviceLabel')},1,160),
          substr(coalesce(${retainedLabel('serviceLabel')},${retainedLabel('serviceId')}),1,160),length(coalesce(${retainedLabel('serviceLabel')},${retainedLabel('serviceId')})),
          ${boundedId('skuId')},substr(${retainedLabel('skuLabel')},1,160),
          substr(coalesce(${retainedLabel('skuLabel')},${retainedLabel('skuId')}),1,160),length(coalesce(${retainedLabel('skuLabel')},${retainedLabel('skuId')})),
          ${boundedId('projectId')},substr(projectLabel,1,160),substr(${retainedLabel('projectId')},1,160),length(${retainedLabel('projectId')})
        ) END ORDER BY part_index,line)
      FROM dimensions)
  ) END
)`;
