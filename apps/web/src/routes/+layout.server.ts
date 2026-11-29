import type { LayoutServerLoad } from './$types';

export const load: LayoutServerLoad = ({ locals }) => ({
  locale: locals.locale,
  settings: locals.settings,
  authenticated: locals.authenticated,
  setupComplete: locals.setupComplete
});
