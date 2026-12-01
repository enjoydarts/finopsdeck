const base='/v1/organizations/{organization}'
export const tursoDatabasePath=base+'/databases/{databaseId}/usage'
export const tursoInventoryPath=base+'/databases'
export const tursoAccountPaths=[base+'/usage',base+'/plans',base+'/subscription',base+'/invoices?type=issued',base+'/invoices?type=upcoming'] as const
