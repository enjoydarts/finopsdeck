import { z } from 'zod';
import { neonFreeComputeModel } from './neon-free-compute-model.ts';
import { loadNeonFreeComputeEvidence } from './neon-free-compute-store.ts';

export const neonFreeComputePageSize = 20;
const evidenceSource = {
  meter:'neon_project_compute_time_seconds',quality:'approximate',allowance:'published_standard_free_plan',
  allowanceUrl:'https://neon.com/docs/introduction/plans#what-are-the-limits-and-quotas-for-the-free-plan'
} as const;
const maxPage = 200;
export const neonFreeComputeScope = z.strictObject({connectionId:z.uuid(),page:z.number().int().min(1).max(maxPage).default(1)});

export function neonFreePageNumber(value:string|null) {
  if (value === null) return 1;
  if (!/^[1-9]\d{0,2}$/.test(value)) return null;
  const page = Number(value);
  return page <= maxPage ? page : null;
}

export async function readNeonFreeCompute(db:D1Database,id:string,now:Date,page:number) {
  const {rows,...status} = await loadNeonFreeComputeEvidence(db,id,now,page,neonFreeComputePageSize);
  return {
    ...status,limit:neonFreeComputePageSize,source:evidenceSource,
    rows:rows.map(({resourceId,name,receipt,samples})=>({
      resourceId,name,
      report:receipt ? neonFreeComputeModel(receipt,samples,now) : null,
      samples:receipt ? samples : []
    }))
  };
}
