import de from '../messages/de.json' with { type: 'json' };
import en from '../messages/en.json' with { type: 'json' };
import es from '../messages/es.json' with { type: 'json' };
import fr from '../messages/fr.json' with { type: 'json' };
import it from '../messages/it.json' with { type: 'json' };
import ja from '../messages/ja.json' with { type: 'json' };
import ko from '../messages/ko.json' with { type: 'json' };
import pt from '../messages/pt.json' with { type: 'json' };
import zhCN from '../messages/zh-CN.json' with { type: 'json' };
import zhTW from '../messages/zh-TW.json' with { type: 'json' };
import type { Locale } from './locale.ts';
import { messageParamNames, type MessageParams } from './message-params.ts';

const catalogs: Record<Locale, Partial<typeof en>> = {
  en, ja, 'zh-CN': zhCN, 'zh-TW': zhTW, es, it, fr, de, ko, pt,
};

export type MessageKey = keyof typeof en;
export type PlainMessageKey = Exclude<MessageKey, keyof MessageParams>;

export function isMessageKey(value: unknown): value is MessageKey {
  return typeof value === 'string' && Object.hasOwn(en, value);
}

export function isPlainMessageKey(value: unknown): value is PlainMessageKey {
  return isMessageKey(value) && !Object.hasOwn(messageParamNames, value);
}
type InterpolationValue = string | number | bigint;
type ParameterName<Key extends MessageKey> = Key extends keyof MessageParams ? MessageParams[Key] : never;
type ParametersFor<Key extends MessageKey> = [ParameterName<Key>] extends [never]
  ? []
  : [params: Record<ParameterName<Key>, InterpolationValue>];

export function t<Key extends MessageKey>(locale: Locale, key: Key, ...args: ParametersFor<Key>): string {
  const template = catalogs[locale]?.[key] ?? en[key];
  const params: Partial<Record<string, InterpolationValue>> | undefined = args[0];
  return template.replace(/\{([a-zA-Z][a-zA-Z0-9_]*)\}/g, (token, name: string) =>
    params && Object.hasOwn(params, name) ? String(params[name]) : token,
  );
}
