import { neonFreeComputePageSize } from './neon-free-compute.ts';
import { neonFreeStorageForecast, neonFreeStorageUtilization } from './neon-free-storage-model.ts';
import { loadNeonFreeStorageEvidence } from './neon-free-storage-store.ts';

const source = {
  meter:'neon_branch_logical_size',allowance:'published_standard_free_plan',resets:false,
  allowanceUrl:'https://neon.com/docs/introduction/plans#storage'
} as const;

export async function readNeonFreeStorage(db:D1Database,id:string,now:Date,page:number) {
  const {rows,organization,...status} = await loadNeonFreeStorageEvidence(db,id,now,page,neonFreeComputePageSize);
  return {
    ...status,limit:neonFreeComputePageSize,source,
    organization:organization ? {...organization,...neonFreeStorageUtilization(organization.usedBytes,'organization')} : null,
    rows:rows.map(({resourceId,name,receipt,samples})=>({
      resourceId,name,samples,
      report:receipt ? {
        ...neonFreeStorageUtilization(receipt.usedBytes,'project'),
        observedAt:receipt.observedAt,branches:receipt.branches,
        forecast:neonFreeStorageForecast(receipt,samples,now)
      } : null
    }))
  };
}
