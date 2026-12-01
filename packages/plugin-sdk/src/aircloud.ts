export const aircloudPageSize = 50
const account = '{billingAccountUuid}'
export const aircloudRoutes = {
  balance:'/v1/billing/balance?account_id='+account,
  usage:'/v1/billing/accounts/'+account+'/usage',
  forecast:'/v1/billing/accounts/'+account+'/forecast',
  invoices:'/v1/billing/invoices?account_id='+account+'&limit=50',
  transactions:'/v1/billing/transactions?account_id='+account+'&limit=50',
  inference:'/v1/inference/usage/summary?account_id='+account+'&days=1&interval=hour',
  chargeback:'/v1/inference/usage/export?group_by=project,model',
  prices:'/v1/inference/prices?request_class=realtime&limit=50'
} as const
export const aircloudPageBudgets = new Map([[aircloudRoutes.invoices,4],[aircloudRoutes.transactions,3],[aircloudRoutes.prices,3]])
