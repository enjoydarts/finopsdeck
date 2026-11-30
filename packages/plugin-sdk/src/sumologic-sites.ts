const deployments = ['au','ca','ch','de','esc','eu','fed','jp','kr','us2']
export const sumoLogicOrigins = ['https://api.sumologic.com',
  ...deployments.map(deployment => 'https://api.' + deployment + '.sumologic.com')]
