import { z } from 'zod';

export function readForecastScope(params: URLSearchParams, key: string) {
  const values = params.getAll(key);
  const scope = z.uuid().safeParse(values[0]);
  const selected = values.length === 1 && scope.success ? scope.data.toLowerCase() : undefined;
  return { selected, invalid: values.length > 0 && !selected };
}
