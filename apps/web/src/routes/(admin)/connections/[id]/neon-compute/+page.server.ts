import { error, fail } from '@sveltejs/kit';
import { t } from '$lib/i18n';
import { sessionCookie } from '$lib/server/auth';
import { readForm } from '$lib/server/forms';
import { loadNeonComputeEstimate, runNeonComputeReview } from '$lib/server/neon-compute-estimate';
import { hasWorkspacePermission } from '$lib/server/workspace-permissions';
import { neonHistoryFloor } from '../../../../../../../../packages/providers/src/neon-account.ts';
import { neonComputeWindow } from '../../../../../../../../packages/providers/src/neon-compute-evidence.ts';
import type { Actions, PageServerLoad } from './$types';

const invalidRange = 'invalid_range';
const dayMilliseconds = 86_400_000;
const dateString = (instant:number) => new Date(instant).toISOString().slice(0,10);

function submittedDate(value:FormDataEntryValue|null) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : '';
}

export const load: PageServerLoad = async ({locals,params}) => {
  const estimate = await loadNeonComputeEstimate(locals.env.DB,params.id);
  if (!estimate) error(404,t(locals.locale,'error.connectionNotFound'));
  const {connection,active,quote} = estimate;
  const now = Date.now();
  const latest = dateString(now - dayMilliseconds);
  const earliest = neonHistoryFloor(now);
  const window = quote && neonComputeWindow(quote.start,quote.end,new Date(now));
  return {
    connection,quote,earliest,latest,
    from:window?.start ?? latest.slice(0,8) + '01',
    to:window ? dateString(Date.parse(window.end) - dayMilliseconds) : latest,
    canCheck:active && hasWorkspacePermission(locals.member?.role,'admin')
  };
};

export const actions: Actions = {
  default: async ({locals,params,request,cookies}) => {
    const member = locals.member;
    if (!member || !hasWorkspacePermission(member.role,'admin')) error(403,t(locals.locale,'error.forbidden'));
    const body = await readForm(request,locals.locale,1024);
    const from = submittedDate(body.get('from'));
    const to = submittedDate(body.get('to'));
    const now = new Date();
    const toTimestamp = Date.parse(to);
    const end = Number.isFinite(toTimestamp) && dateString(toTimestamp) === to ? dateString(toTimestamp + dayMilliseconds) : '';
    const window = neonComputeWindow(from,end,now);
    if (!window || [...body].length !== 2 || body.getAll('from').length !== 1 || body.getAll('to').length !== 1) {
      return fail(400,{error:invalidRange,from,to,retryAt:null});
    }
    const result = await runNeonComputeReview(locals.env,params.id,window,{
      sessionToken:cookies.get(sessionCookie),memberId:member.id,now,signal:request.signal
    });
    if ('error' in result) return fail(result.status,{error:result.error,from,to,retryAt:result.retryAt});
    return {from:result.quote.start,to:dateString(Date.parse(result.quote.end) - dayMilliseconds)};
  }
};
