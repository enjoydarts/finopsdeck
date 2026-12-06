import { fail } from '@sveltejs/kit';
import { z } from 'zod';
import { balanceRuleSettings, parseBalanceTarget, removeBalanceRule, saveBalanceRule } from '$lib/server/balance-rules';
import { budgetRuleSettings, parseBudgetTarget, quotaAlertSettings, removeBudgetRule, saveBudgetRule, saveQuotaAlertSettings } from '$lib/server/alert-thresholds';
import { readForm } from '$lib/server/forms';
import { getAimlapiCostAnomalySettings, getCloudflareDailyBillingSettings, getCostAnomalyNotificationSettings, getGitHubCostAnomalySettings,
  getMoonshotCostAnomalySettings, getOpenAICostAnomalySettings, getOpenRouterCostAnomalySettings, getVercelCostAnomalySettings,
  setAimlapiCostAnomalyConnection, setCloudflareCostAnomalyConnection,
  setCostAnomalyNotifications, setGitHubCostAnomalyConnection, setMoonshotCostAnomalyConnection,
  setOpenAICostAnomalyConnection, setOpenRouterCostAnomalyConnection, setVercelCostAnomalyConnection } from '$lib/server/cost-anomaly-notification-settings';
import { anomalyThresholdCurrencies, defaultCostAnomalyThresholds, loadCostAnomalyThresholds, removeCostAnomalyThreshold, saveCostAnomalyThreshold } from '$lib/server/cost-anomaly-thresholds';
import { providerConnections } from '$lib/server/data';
import type { Actions, PageServerLoad } from './$types';

function decimalMark(locale: string) {
  return new Intl.NumberFormat(locale).formatToParts(1.1).find((part) => part.type === 'decimal')?.value ?? '.';
}

export const load: PageServerLoad = async ({ locals }) => {
  const { DB } = locals.env;
  const [groups, quotas, budgets, anomalies, ociConnections, anomalyThresholds, cloudflareDailyBilling, cloudflareConnections,
    openrouter, openrouterConnections, moonshot, moonshotConnections,
    github, openai, vercel, vercelConnections, aimlapi, aimlapiConnections] = await Promise.all([
    balanceRuleSettings(DB), quotaAlertSettings(DB), budgetRuleSettings(DB),
    getCostAnomalyNotificationSettings(DB), providerConnections(DB, 'oci'), loadCostAnomalyThresholds(DB),
    getCloudflareDailyBillingSettings(DB), providerConnections(DB, 'cloudflare'),
    getOpenRouterCostAnomalySettings(DB), providerConnections(DB, 'openrouter'),
    getMoonshotCostAnomalySettings(DB), providerConnections(DB, 'moonshot'),
    getGitHubCostAnomalySettings(DB), getOpenAICostAnomalySettings(DB),
    getVercelCostAnomalySettings(DB), providerConnections(DB, 'vercel'),
    getAimlapiCostAnomalySettings(DB), providerConnections(DB, 'aimlapi')
  ]);
  return {
    groups, quotas, budgets, anomalies, anomalyThresholds, anomalyThresholdCurrencies,
    anomalyThresholdDefaults: defaultCostAnomalyThresholds,
    ociChoices: ociConnections.map(({ id, label }) => ({ id, label })),
    cloudflareDailyBilling,
    cloudflareChoices: cloudflareConnections.map(({ id, label }) => ({ id, label })),
    openrouterConnectionId: openrouter.connectionId,
    openrouterGroupEnabled: openrouter.groupEnabled,
    openrouterChoices: openrouterConnections.map(({ id, label }) => ({ id, label })),
    moonshotConnectionId: moonshot.connectionId,
    moonshotProductEligible: moonshot.productEligible,
    moonshotProductEnabled: moonshot.productEnabled,
    moonshotChoices: moonshotConnections.map(({ id, label }) => ({ id, label })),
    githubConnectionId: github.connectionId,
    githubProductEnabled: github.productEnabled,
    githubChoices: github.choices,
    openaiConnectionId: openai.connectionId,
    openaiChoices: openai.choices,
    vercelConnectionId: vercel.connectionId,
    vercelProductEnabled: vercel.productEnabled,
    vercelProductEligible: vercel.productEligible,
    vercelChoices: vercelConnections.map(({ id, label, status }) => ({ id, label, status })),
    aimlapiConnectionId: aimlapi.connectionId,
    aimlapiModelEnabled: aimlapi.modelEnabled,
    aimlapiChoices: aimlapiConnections.map(({ id, label, status }) => ({ id, label, status })),
    decimalMark: decimalMark(locals.locale)
  };
};

export const actions: Actions = {
  saveAimlapiAnomaly: async ({ locals, request }) => {
    const form = await readForm(request, locals.locale);
    if ([...form.keys()].some(key => key !== 'aimlapiConnection' && key !== 'aimlapiModelField' && key !== 'aimlapiModelEnabled')) {
      return fail(400, { error: 'error.invalidForm' as const });
    }
    const [submitted, ...duplicates] = form.getAll('aimlapiConnection');
    const [modelField, ...duplicateModelFields] = form.getAll('aimlapiModelField');
    const [model, ...duplicateModels] = form.getAll('aimlapiModelEnabled');
    if (duplicateModelFields.length || duplicateModels.length || (modelField !== undefined && modelField !== '1') ||
      (model !== undefined && (modelField !== '1' || model !== '1'))) {
      return fail(400, { error: 'error.invalidForm' as const });
    }
    const modelEnabled = modelField === '1' ? model === '1' : undefined;
    const selection = z.union([z.literal(''), z.uuid()]).safeParse(submitted);
    if (duplicates.length || !selection.success ||
      !await setAimlapiCostAnomalyConnection(locals.env.DB, selection.data.toLowerCase() || null, modelEnabled)) {
      return fail(400, { error: 'alertRules.aimlapiAnomalyInvalid' as const });
    }
    return { success: 'settings.saved' as const };
  },
  saveVercelAnomaly: async ({ locals, request }) => {
    const form = await readForm(request, locals.locale);
    if ([...form.keys()].some(key => key !== 'vercelConnection' && key !== 'vercelProductField' &&
      key !== 'vercelProductConnection' && key !== 'vercelProductEnabled')) {
      return fail(400, { error: 'error.invalidForm' as const });
    }
    const [submitted, ...duplicates] = form.getAll('vercelConnection');
    const [productField, ...duplicateProductFields] = form.getAll('vercelProductField');
    const [productConnection, ...duplicateProductConnections] = form.getAll('vercelProductConnection');
    const [product, ...duplicateProducts] = form.getAll('vercelProductEnabled');
    const connection = z.union([z.literal(''), z.uuid()]);
    const scope = connection.optional().safeParse(productConnection);
    if (duplicateProductFields.length || duplicateProductConnections.length || duplicateProducts.length || !scope.success ||
      (productField !== undefined && productField !== '1') || ((productField === '1') !== (scope.data !== undefined)) ||
      (product !== undefined && (product !== '1' || !scope.data))) {
      return fail(400, { error: 'error.invalidForm' as const });
    }
    const selection = connection.safeParse(submitted);
    // The checkbox only applies to the connection shown when the form loaded.
    const productEnabled = productField === '1' && scope.data?.toLowerCase() === selection.data?.toLowerCase()
      ? product === '1' : undefined;
    if (duplicates.length || !selection.success ||
      !await setVercelCostAnomalyConnection(locals.env.DB, selection.data.toLowerCase() || null, productEnabled)) {
      return fail(400, { error: 'alertRules.vercelAnomalyInvalid' as const });
    }
    return { success: 'settings.saved' as const };
  },
  saveOpenAIAnomaly: async ({ locals, request }) => {
    const form = await readForm(request, locals.locale);
    const [submitted, ...duplicates] = form.getAll('openAIConnectionId');
    const selection = z.union([z.literal(''), z.uuid()]).safeParse(submitted);
    if (duplicates.length || !selection.success ||
      !await setOpenAICostAnomalyConnection(locals.env.DB, selection.data.toLowerCase() || null)) {
      return fail(400, { error: 'alertRules.openAIAnomalyInvalid' as const });
    }
    return { success: 'settings.saved' as const };
  },
  saveGitHubAnomaly: async ({ locals, request }) => {
    const form = await readForm(request, locals.locale);
    const [submitted, ...duplicates] = form.getAll('githubConnection');
    const [productField, ...duplicateProductFields] = form.getAll('githubProductField');
    const [product, ...duplicateProducts] = form.getAll('githubProductEnabled');
    const [productConnection, ...duplicateProductConnections] = form.getAll('githubProductConnection');
    const connection = z.union([z.literal(''), z.uuid()]);
    const productScope = connection.optional().safeParse(productConnection);
    if (duplicateProductFields.length || duplicateProducts.length || duplicateProductConnections.length || !productScope.success ||
      (productField !== undefined && productField !== '1') ||
      (product !== undefined && (productField !== '1' || product !== '1')) ||
      (productConnection !== undefined && productField !== '1')) {
      return fail(400, { error: 'error.invalidForm' as const });
    }
    const selection = connection.safeParse(submitted);
    // Before hydration, the checked value still belongs to the connection shown when the form loaded.
    const productEnabled = productField === '1' ? product === '1' &&
      (productScope.data === undefined || productScope.data.toLowerCase() === selection.data?.toLowerCase()) : undefined;
    if (duplicates.length || !selection.success ||
      !await setGitHubCostAnomalyConnection(locals.env.DB, selection.data.toLowerCase() || null, undefined, productEnabled)) {
      return fail(400, { error: 'alertRules.githubAnomalyInvalid' as const });
    }
    return { success: 'settings.saved' as const };
  },
  saveMoonshotAnomaly: async ({ locals, request }) => {
    const form = await readForm(request, locals.locale);
    if ([...form.keys()].some(key => key !== 'moonshotConnection' && key !== 'moonshotProductField' && key !== 'moonshotProductEnabled' && key !== 'moonshotProductConnection')) {
      return fail(400, { error: 'error.invalidForm' as const });
    }
    const [submitted, ...duplicates] = form.getAll('moonshotConnection');
    const [productField, ...duplicateProductFields] = form.getAll('moonshotProductField');
    const [product, ...duplicateProducts] = form.getAll('moonshotProductEnabled');
    const [productConnection, ...duplicateScopes] = form.getAll('moonshotProductConnection');
    const connection = z.union([z.literal(''), z.uuid()]);
    const scope = connection.optional().safeParse(productConnection);
    if (!scope.success || duplicateScopes.length || (productConnection !== undefined && productField !== '1') ||
      duplicateProductFields.length || duplicateProducts.length || (productField !== undefined && productField !== '1') ||
      (product !== undefined && (productField !== '1' || product !== '1'))) {
      return fail(400, { error: 'error.invalidForm' as const });
    }
    const selection = connection.safeParse(submitted);
    // Before hydration the checked box still belongs to the connection shown when the page loaded.
    const productEnabled = productField === '1' ? product === '1' &&
      (scope.data === undefined || scope.data.toLowerCase() === selection.data?.toLowerCase()) : undefined;
    if (duplicates.length || !selection.success ||
      !await setMoonshotCostAnomalyConnection(locals.env.DB, selection.data.toLowerCase() || null, productEnabled)) {
      return fail(400, { error: 'alertRules.moonshotAnomalyInvalid' as const });
    }
    return { success: 'settings.saved' as const };
  },
  saveOpenRouterAnomaly: async ({ locals, request }) => {
    const form = await readForm(request, locals.locale);
    const [submitted, ...duplicates] = form.getAll('openrouterConnection');
    const [groupField, ...duplicateGroupFields] = form.getAll('openrouterGroupField');
    const [group, ...duplicateGroups] = form.getAll('openrouterGroupEnabled');
    if (duplicateGroupFields.length || duplicateGroups.length || (groupField !== undefined && groupField !== '1') ||
      (group !== undefined && (groupField !== '1' || group !== '1'))) {
      return fail(400, { error: 'error.invalidForm' as const });
    }
    const groupEnabled = groupField === '1' ? group === '1' : undefined;
    const selection = z.union([z.literal(''), z.uuid()]).safeParse(submitted);
    if (duplicates.length || !selection.success ||
      !await setOpenRouterCostAnomalyConnection(locals.env.DB, selection.data.toLowerCase() || null, groupEnabled)) {
      return fail(400, { error: 'alertRules.openRouterAnomalyInvalid' as const });
    }
    return { success: 'settings.saved' as const };
  },
  saveCloudflareAnomaly: async ({ locals, request }) => {
    const form = await readForm(request, locals.locale);
    const [submitted, ...duplicate] = form.getAll('cloudflareConnection');
    const [presence, ...duplicatePresence] = form.getAll('cloudflareDailyBillingField');
    const [automatic, ...duplicateAutomatic] = form.getAll('cloudflareDailyBilling');
    if (duplicatePresence.length || duplicateAutomatic.length || (presence !== undefined && presence !== '1') ||
      (automatic !== undefined && (presence !== '1' || automatic !== 'on'))) {
      return fail(400, { error: 'error.invalidForm' as const });
    }
    const dailyBilling = presence === '1' ? automatic === 'on' : undefined;
    const selection = z.union([z.literal(''), z.uuid()]).safeParse(submitted);
    if (duplicate.length || !selection.success ||
      !await setCloudflareCostAnomalyConnection(locals.env.DB, selection.data.toLowerCase() || null, dailyBilling)) {
      return fail(400, { error: 'alertRules.cloudflareAnomalyInvalid' as const });
    }
    return { success: 'settings.saved' as const };
  },
  saveAnomaly: async ({ locals, request }) => {
    const form = await readForm(request, locals.locale);
    const notify = form.get('notify');
    const [ociConnection, ...otherSelections] = form.getAll('ociConnection');
    const [digestField, ...otherDigestFields] = form.getAll('ociDimensionDigestField');
    const [digest, ...otherDigests] = form.getAll('ociDimensionDigest');
    if ((notify !== null && notify !== 'on') || otherSelections.length || otherDigestFields.length || otherDigests.length
      || (digestField !== undefined && digestField !== '1') || (digest !== undefined && (digestField !== '1' || digest !== 'on'))) {
      return fail(400, { error: 'error.invalidForm' as const });
    }
    let ociConnectionId: string | null | undefined;
    if (ociConnection === '') ociConnectionId = null;
    else if (ociConnection !== undefined) {
      const parsed = z.uuid().safeParse(ociConnection);
      if (!parsed.success) return fail(400, { error: 'alertRules.ociAnomalyInvalid' as const });
      ociConnectionId = parsed.data.toLowerCase();
    }
    const ociDimensionDigestEnabled = digestField === '1' ? digest === 'on' : undefined;
    if (!await setCostAnomalyNotifications(locals.env.DB, notify === 'on', ociConnectionId, ociDimensionDigestEnabled)) {
      return fail(400, { error: 'alertRules.ociAnomalyInvalid' as const });
    }
    return { success: 'settings.saved' as const };
  },
  saveAnomalyThreshold: async ({ locals, request }) => {
    const form = await readForm(request, locals.locale);
    const [currency,revision,absolute,relative] = ['currency','revision','absoluteIncrease','relativeIncrease']
      .map(name => {
        const values = form.getAll(name);
        return values.length === 1 ? values[0] : null;
      });
    if (typeof currency !== 'string' || typeof revision !== 'string' || (revision && !z.uuid().safeParse(revision).success)
      || typeof absolute !== 'string' || typeof relative !== 'string') {
      return fail(400, { error: 'alertRules.anomalyThresholdInvalid' as const });
    }
    const mark = decimalMark(locals.locale);
    const result = await saveCostAnomalyThreshold(locals.env.DB,currency,revision,absolute.replace(mark,'.'),relative.replace(mark,'.'));
    if (result === 'invalid') return fail(400, { error: 'alertRules.anomalyThresholdInvalid' as const });
    if (result === 'changed') return fail(409, { error: 'alertRules.changed' as const });
    return { success: 'settings.saved' as const };
  },
  removeAnomalyThreshold: async ({ locals, request }) => {
    const form = await readForm(request, locals.locale);
    const [currency,...extraCurrencies] = form.getAll('currency');
    const [revision,...extraRevisions] = form.getAll('revision');
    if (extraCurrencies.length || extraRevisions.length || typeof currency !== 'string'
      || !/^[A-Z]{3}$/.test(currency) || typeof revision !== 'string' || !z.uuid().safeParse(revision).success) {
      return fail(400, { error: 'alertRules.anomalyThresholdInvalid' as const });
    }
    if (!await removeCostAnomalyThreshold(locals.env.DB,currency,revision)) {
      return fail(409, { error: 'alertRules.changed' as const });
    }
    return { success: 'settings.saved' as const };
  },
  save: async ({ locals, request }) => {
    const form = await readForm(request, locals.locale);
    const target = parseBalanceTarget(form.get('target'));
    const id = form.get('connectionId');
    const revision = form.get('revision');
    const threshold = form.get('threshold');
    const notify = form.get('notify');
    if (!target || typeof id !== 'string' || typeof revision !== 'string' || typeof threshold !== 'string' ||
      (notify !== null && notify !== 'on')) return fail(400, { error: 'error.invalidForm' as const });
    const result = await saveBalanceRule(locals.env.DB, id, revision, target, threshold.replace(decimalMark(locals.locale), '.'), notify === 'on');
    if (result === 'invalid') return fail(400, { error: 'balanceRules.invalid' as const });
    if (result === 'changed') return fail(409, { error: 'balanceRules.changed' as const });
    return { success: 'settings.saved' as const };
  },
  remove: async ({ locals, request }) => {
    const form = await readForm(request, locals.locale);
    const id = form.get('connectionId');
    const revision = form.get('revision');
    if (typeof id !== 'string' || typeof revision !== 'string') return fail(400, { error: 'error.invalidForm' as const });
    if (!await removeBalanceRule(locals.env.DB, id, revision)) return fail(409, { error: 'balanceRules.changed' as const });
    return { success: 'settings.saved' as const };
  },
  saveQuota: async ({ locals, request }) => {
    const form = await readForm(request, locals.locale);
    const revision = form.get('revision');
    const thresholds = form.get('thresholds');
    const notify = form.get('notify');
    if (typeof revision !== 'string' || typeof thresholds !== 'string' || (notify !== null && notify !== 'on')) {
      return fail(400, { error: 'error.invalidForm' as const });
    }
    const result = await saveQuotaAlertSettings(locals.env.DB, revision, thresholds, notify === 'on');
    if (result === 'invalid') return fail(400, { error: 'alertRules.quotaInvalid' as const });
    if (result === 'changed') return fail(409, { error: 'alertRules.changed' as const });
    return { success: 'settings.saved' as const };
  },
  saveBudget: async ({ locals, request }) => {
    const form = await readForm(request, locals.locale);
    const target = parseBudgetTarget(form.get('target'));
    const revision = form.get('revision');
    const threshold = form.get('threshold');
    const notify = form.get('notify');
    if (!target || typeof revision !== 'string' || typeof threshold !== 'string' || (notify !== null && notify !== 'on')) {
      return fail(400, { error: 'error.invalidForm' as const });
    }
    const result = await saveBudgetRule(locals.env.DB, target, revision, threshold.replace(decimalMark(locals.locale), '.'), notify === 'on');
    if (result === 'invalid') return fail(400, { error: 'alertRules.budgetInvalid' as const });
    if (result === 'changed') return fail(409, { error: 'alertRules.changed' as const });
    return { success: 'settings.saved' as const };
  },
  removeBudget: async ({ locals, request }) => {
    const form = await readForm(request, locals.locale);
    const target = parseBudgetTarget(form.get('target'));
    const revision = form.get('revision');
    if (!target || typeof revision !== 'string') return fail(400, { error: 'error.invalidForm' as const });
    if (!await removeBudgetRule(locals.env.DB, target, revision)) return fail(409, { error: 'alertRules.changed' as const });
    return { success: 'settings.saved' as const };
  }
};
