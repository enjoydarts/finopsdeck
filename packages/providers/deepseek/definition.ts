import type {ProviderMetric} from '../src/provider-registration.ts'

export const walletAmounts=['total_balance','granted_balance','topped_up_balance'] as const
export const modelLimits={context_window:'model_context_window_tokens',max_output_tokens:'model_max_output_tokens'} as const
export const deepseekMetrics:readonly ProviderMetric[]=[
  ...walletAmounts.map((key):ProviderMetric=>[key,'money','balance']),
  ['balance_available','count','gauge'],['visible_models','count','gauge'],['model_listed','count','gauge'],
  ['model_context_window_tokens','tokens','gauge'],['model_max_output_tokens','tokens','gauge'],
  ['listed_files','count','gauge'],['listed_file_bytes','bytes','gauge']
]
