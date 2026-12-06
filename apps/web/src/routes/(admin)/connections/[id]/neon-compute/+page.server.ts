import { error, fail, type ActionFailure } from '@sveltejs/kit';
import { t } from '$lib/i18n';
import { findWorkspaceSession, sessionCookie } from '$lib/server/auth';
import { readForm } from '$lib/server/forms';
import { loadNeonComputeCycle } from '$lib/server/neon-compute-cycle';
import { recordNeonComputeCycleIssue, recordNeonComputeCycleOutcome } from '$lib/server/neon-compute-cycle-issues';
import { loadNeonComputeEstimate, loadNeonStorageEstimate, loadNeonTransferEstimate, runNeonComputeReview } from '$lib/server/neon-compute-estimate';
import { loadNeonTransferForecast } from '$lib/server/neon-transfer-forecast';
import { hasWorkspacePermission } from '$lib/server/workspace-permissions';
import { neonHistoryFloor } from '../../../../../../../../packages/providers/src/neon-account.ts';
import { neonComputeWindow } from '../../../../../../../../packages/providers/src/neon-compute-evidence.ts';
import type { Actions, PageServerLoad } from './$types';

const invalidRange = 'invalid_range';
const unavailableForecast = 'forecast_unavailable';
type EstimateForm = {
  from?:string;
  to?:string;
  error?:string;
  retryAt?:number | null;
  cycleRecorded?:boolean;
  cycleError?:typeof unavailableForecast;
};
const dayMilliseconds = 86_400_000;
const dateString = (instant:number) => new Date(instant).toISOString().slice(0,10);

function submittedDate(value:FormDataEntryValue|null) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : '';
}

export const load: PageServerLoad = async ({locals,params}) => {
  const [estimate,storage,transfer] = await Promise.all([
    loadNeonComputeEstimate(locals.env.DB,params.id),loadNeonStorageEstimate(locals.env.DB,params.id),
    loadNeonTransferEstimate(locals.env.DB,params.id)
  ]);
  if (!estimate) error(404,t(locals.locale,'error.connectionNotFound'));
  const {connection,active,quote} = estimate;
  const now = Date.now();
  const [cycle,transferPrediction] = await Promise.all([
    loadNeonComputeCycle(locals.env.DB,params.id,new Date(now),estimate),
    loadNeonTransferForecast(locals.env.DB,params.id,new Date(now),transfer)
  ]);
  const canCheck = active && hasWorkspacePermission(locals.member?.role,'admin');
  const latest = dateString(now - dayMilliseconds);
  const earliest = neonHistoryFloor(now);
  const storageQuote = storage?.quote ?? null;
  const transferQuote = transfer?.quote ?? null;
  const newest = [quote,storageQuote,transferQuote].filter(q=>q !== null).sort((a,b)=>b.observedAt.localeCompare(a.observedAt))[0];
  const window = newest && neonComputeWindow(newest.start,newest.end,new Date(now));
  return {
    connection,quote,storageQuote,transferQuote,transferPrediction,earliest,latest,
    from:window?.start ?? latest.slice(0,8) + '01',
    to:window ? dateString(Date.parse(window.end) - dayMilliseconds) : latest,
    canCheck,
    cycleForecast:cycle.forecast,cycleBacktest:cycle.backtest,canRecordCycleForecast:canCheck && cycle.recordable
  };
};

export const actions: Actions = {
  default: async ({locals,params,request,cookies}):Promise<EstimateForm | ActionFailure<EstimateForm>> => {
    const member = locals.member;
    if (!member || !hasWorkspacePermission(member.role,'admin')) error(403,t(locals.locale,'error.forbidden'));
    const body = await readForm(request,locals.locale,1024);
    const now = new Date();
    const sessionToken = cookies.get(sessionCookie);
    if (body.has('operation')) {
      if ([...body].length !== 1 || body.get('operation') !== 'record_cycle_forecast') {
        return fail(400,{cycleError:unavailableForecast});
      }
      const {DB} = locals.env;
      const estimate = await loadNeonComputeEstimate(DB,params.id);
      const cycle = await loadNeonComputeCycle(DB,params.id,now,estimate);
      if (!estimate?.quote || !cycle.recordable || cycle.forecast?.state !== 'ready') {
        return fail(409,{cycleError:unavailableForecast});
      }
      if (request.signal.aborted) return fail(409,{cycleError:unavailableForecast});
      const session = await findWorkspaceSession(DB,sessionToken);
      if (!session || session.id !== member.id || !hasWorkspacePermission(session.role,'admin')) {
        error(403,t(locals.locale,'error.forbidden'));
      }
      const recorded = await recordNeonComputeCycleIssue(DB,params.id,estimate.quote,cycle.forecast);
      return recorded ? {cycleRecorded:true} : fail(409,{cycleError:unavailableForecast});
    }
    const from = submittedDate(body.get('from'));
    const to = submittedDate(body.get('to'));
    const toTimestamp = Date.parse(to);
    const end = Number.isFinite(toTimestamp) && dateString(toTimestamp) === to ? dateString(toTimestamp + dayMilliseconds) : '';
    const window = neonComputeWindow(from,end,now);
    if (!window || [...body].length !== 2 || body.getAll('from').length !== 1 || body.getAll('to').length !== 1) {
      return fail(400,{error:invalidRange,from,to,retryAt:null});
    }
    const result = await runNeonComputeReview(locals.env,params.id,window,{
      sessionToken,memberId:member.id,now,signal:request.signal
    });
    if ('error' in result) return fail(result.status,{error:result.error,from,to,retryAt:result.retryAt});
    if (result.quote && result.quote.periodEnd !== null) {
      await recordNeonComputeCycleOutcome(locals.env.DB,params.id,result.quote)
        .catch(()=>console.warn('neon_compute_cycle_outcome_unavailable'));
    }
    return {from,to};
  }
};
