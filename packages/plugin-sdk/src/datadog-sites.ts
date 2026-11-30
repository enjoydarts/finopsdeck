export const datadogSites = [
  'datadoghq.com','us3.datadoghq.com','us5.datadoghq.com','datadoghq.eu',
  'ap1.datadoghq.com','ap2.datadoghq.com','uk1.datadoghq.com','ddog-gov.com','us2.ddog-gov.com'
] as const
export const datadogOrigins: readonly string[] = datadogSites.map(site => 'https://api.' + site)
