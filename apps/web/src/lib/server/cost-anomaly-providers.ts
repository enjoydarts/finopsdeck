import { aimlapiCostAnomalyDate, loadAimlapiCostAnomalies } from './aimlapi-cost-anomalies.ts';
import { cloudflareCostAnomalyDate, loadCloudflareCostAnomalies } from './cloudflare-cost-anomalies.ts';
import { loadCurrentCostAnomalies } from './cost-anomalies.ts';
import { githubPersonalCostAnomalyDate, loadGitHubCostAnomalies } from './github-personal-cost-anomalies.ts';
import { loadMoonshotCostAnomalies, moonshotCostAnomalyDate } from './moonshot-cost-anomalies.ts';
import { loadOciCostAnomalies } from './oci-cost-anomalies.ts';
import { loadOpenAICostAnomalies, openAICostAnomalyDate } from './openai-cost-anomalies.ts';
import { loadOpenRouterCostAnomalies, openRouterCostAnomalyDate } from './openrouter-cost-anomalies.ts';
import { loadVercelCostAnomalies, vercelCostAnomalyDate } from './vercel-cost-anomalies.ts';

export const costAnomalyProviders = ['oci', 'anthropic', 'cloudflare', 'openrouter', 'moonshot', 'github', 'openai', 'vercel', 'aimlapi'] as const;

const datedReaders = [
  { provider: 'aimlapi', parseDate: aimlapiCostAnomalyDate, load: loadAimlapiCostAnomalies },
  { provider: 'cloudflare', parseDate: cloudflareCostAnomalyDate, load: loadCloudflareCostAnomalies },
  { provider: 'openrouter', parseDate: openRouterCostAnomalyDate, load: loadOpenRouterCostAnomalies },
  { provider: 'moonshot', parseDate: moonshotCostAnomalyDate, load: loadMoonshotCostAnomalies },
  { provider: 'github', parseDate: githubPersonalCostAnomalyDate, load: loadGitHubCostAnomalies },
  { provider: 'openai', parseDate: openAICostAnomalyDate, load: loadOpenAICostAnomalies },
  { provider: 'vercel', parseDate: vercelCostAnomalyDate, load: loadVercelCostAnomalies }
] as const;

export async function loadSelectedCostAnomalies(db: D1Database, now: Date, selection: {
  provider: string; connectionId?: string; date?: string
}) {
  const { provider } = selection;
  const connectionId = selection.connectionId?.toLowerCase();
  const reader = datedReaders.find(reader => reader.provider === provider);
  if (reader) {
    const date = reader.parseDate(selection.date, now);
    return date ? reader.load(db, now, { connectionId, date }) : null;
  }
  if (selection.date !== undefined) return null;
  if (provider === 'oci') return loadOciCostAnomalies(db, now, connectionId);
  if (provider === 'anthropic' && connectionId === undefined) {
    return { provider, ...await loadCurrentCostAnomalies(db, now) };
  }
  return null;
}
