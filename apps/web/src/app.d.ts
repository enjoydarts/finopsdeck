import type { ThemePreference } from '$lib/server/theme';
import type { WorkspaceSession } from '$lib/server/auth';
import type { Locale } from '$lib/i18n';
import type { Preferences } from '../../../packages/core/src/preferences.ts';

declare global {
  namespace App {
    interface Platform {
      env: Env;
      ctx: ExecutionContext;
    }
    interface Locals {
      env: Env;
      locale: Locale;
      theme: ThemePreference;
      settings: Preferences;
      member: WorkspaceSession | null;
      authenticated: boolean;
      setupComplete: boolean;
    }
  }
}
export {};
