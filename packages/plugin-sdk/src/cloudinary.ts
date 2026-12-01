export const cloudinaryAdminPath='/v1_1/{cloudName}/usage'
export const cloudinaryBillingPath='/v1_1/provisioning/accounts/{provisioningAccountId}/billing_usage'
export const cloudinaryPreviousYearPath=cloudinaryBillingPath+'?year={previousYear}'
export const cloudinaryOrigins={us:'https://api.cloudinary.com',eu:'https://api-eu.cloudinary.com',ap:'https://api-ap.cloudinary.com'} as const
