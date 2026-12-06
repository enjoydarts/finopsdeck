import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  formatCalendarDate,
  formatDateTime,
  exactNumberFormatter,
  formatQuantity,
  formatMoney,
  formatNumber,
  isLocale,
  isMessageKey,
  isPlainMessageKey,
  localeNames,
  locales,
  resolveLocale,
  t,
} from '../src/index.ts';
import japanese from '../messages/ja.json' with { type: 'json' };

test('offers the ten supported locales under their native names', () => {
  assert.deepEqual(locales, ['en', 'ja', 'zh-CN', 'zh-TW', 'es', 'it', 'fr', 'de', 'ko', 'pt']);
  assert.deepEqual(Object.values(localeNames), [
    'English', '日本語', '简体中文', '繁體中文', 'Español', 'Italiano', 'Français', 'Deutsch', '한국어', 'Português',
  ]);
  assert.ok(isLocale('zh-TW'));
  assert.ok(!isLocale('zh-Hant'));
  assert.ok(!isLocale('toString'));
});

test('uses the saved locale before the cookie and the browser header', () => {
  assert.equal(resolveLocale('ja', 'de', 'ko'), 'ja');
  assert.equal(resolveLocale('fr-CA', 'de', 'ko'), 'de');
  assert.equal(resolveLocale(null, 'invalid', 'ko'), 'ko');
});

test('evaluates valid positive browser weights and breaks ties in header order', () => {
  assert.equal(resolveLocale(null, null, 'xx-YY, pt-PT;q=0.9, en;q=0.1'), 'pt');
  assert.equal(resolveLocale(null, null, 'fr;q=0, xx-YY'), 'en');
  assert.equal(resolveLocale(null, null, 'de;q=0.7, fr;q=0.7, it;q=0.4'), 'de');
  assert.equal(resolveLocale(null, null, 'ja;q=2, ko;q=one, en;q=0, zh-_/CN, es-MX; Q=0.8'), 'es');
  assert.equal(resolveLocale(null, null, 'fr;q=1;q=0, it'), 'it');
  assert.equal(resolveLocale(null, null, '*;q=1, ja;q=0.2'), 'ja');
  assert.equal(resolveLocale(null, null), 'en');
});

test('maps regional browser tags and gives Chinese scripts precedence over regions', () => {
  const cases = {
    'en-GB': 'en', 'ja-JP': 'ja', 'zh-Hant-CN': 'zh-TW', 'zh-Hans-TW': 'zh-CN',
    'zh-HK': 'zh-TW', 'zh-MO': 'zh-TW', 'zh-SG': 'zh-CN', zh: 'zh-CN',
    'es-MX': 'es', 'it-IT': 'it', 'fr-CA': 'fr', 'de-AT': 'de', 'ko-KR': 'ko', 'pt-BR': 'pt',
  };
  for (const [header, locale] of Object.entries(cases)) {
    assert.equal(resolveLocale(null, null, header), locale, header);
  }
});

test('uses separate Simplified and Traditional Chinese messages', () => {
  assert.match(t('zh-CN', 'error.invalidSetupToken'), /设置/);
  assert.match(t('zh-TW', 'error.invalidSetupToken'), /設定/);
});

test('renders localized guidance when a Neon compute check cannot confirm organization access', () => {
  const key = 'neonCompute.scopeRequired';
  assert.ok(isPlainMessageKey(key));
  const english = t('en', key);
  for (const locale of locales) {
    const message = t(locale, key);
    assert.ok(message.trim().length, locale);
    if (locale !== 'en') assert.notEqual(message, english, locale);
  }
});

test('shows paid Neon storage coverage in all locales and preserves an explicit zero count', () => {
  const key = 'neonStorageEstimate.coverageCount';
  assert.ok(isMessageKey(key));
  for (const locale of locales) {
    const message = t(locale, key, { reported: '0', expected: '12' });
    assert.match(message, /\b0\b/, locale);
    assert.match(message, /\b12\b/, locale);
    assert.doesNotMatch(message, /[{}]/, locale);
  }
});

test('localizes the paid Neon transfer allowance and opening requirement in every locale', () => {
  const method = 'neonTransferEstimate.publicMethod';
  const opening = 'neonTransferEstimate.openingRequired';
  const description = 'neonTransferEstimate.savedDescription';
  assert.ok(isMessageKey(method));
  assert.ok(isPlainMessageKey(opening));
  assert.ok(isPlainMessageKey(description));
  for (const locale of locales) {
    const message = t(locale, method, { allowance: '500' });
    assert.match(message, /\b500\b/, locale);
    assert.doesNotMatch(message, /[{}]/, locale);
    if (locale !== 'en') assert.notEqual(t(locale, opening), t('en', opening), locale);
  }
});

test('localizes the Neon transfer forecast method, replay and MCP description in every locale', () => {
  const method = 'neonTransferForecast.method';
  const replay = 'neonTransferForecast.replayMethod';
  const description = 'neonTransferForecast.savedDescription';
  assert.ok(isMessageKey(method));
  assert.ok(isMessageKey(replay));
  assert.ok(isPlainMessageKey(description));

  for (const locale of locales) {
    const messages = [
      [t(locale, method, { days: '7' }), t('en', method, { days: '7' })],
      [t(locale, replay, { days: '7' }), t('en', replay, { days: '7' })],
      [t(locale, description), t('en', description)],
    ] as const;
    for (const [message, english] of messages) {
      assert.ok(message.trim().length, locale);
      assert.doesNotMatch(message, /[{}]/, locale);
      if (locale !== 'en') assert.notEqual(message, english, locale);
    }
    assert.match(messages[0][0], /7/, locale);
    assert.match(messages[1][0], /7/, locale);
  }
});

test('falls back to English when a selected catalog is missing a key', () => {
  const catalog = japanese as Partial<typeof japanese>;
  const key = 'error.invalidSetupToken';
  const saved = catalog[key];
  try {
    delete catalog[key];
    assert.equal(t('ja', key), t('en', key));
  } finally {
    if (saved !== undefined) catalog[key] = saved;
  }
});

test('checks whether a message can be rendered without arguments', () => {
  assert.ok(isMessageKey('dashboard.chartShowing'));
  assert.ok(!isPlainMessageKey('dashboard.chartShowing'));
  assert.ok(isPlainMessageKey('error.invalidForm'));
  assert.ok(!isMessageKey('toString'));
});

test('interpolates a value verbatim within the selected translation', () => {
  assert.equal(t('zh-TW', 'dashboard.chartShowing', { count: '$&7' }), '近期觀測數：$&7');
});

test('formats across a daylight-saving boundary in the selected time zone', () => {
  const before = Date.parse('2024-03-10T06:59:00Z');
  const after = new Date('2024-03-10T07:01:00Z');
  assert.match(formatDateTime('ja', 'America/New_York', before), /1:59/);
  assert.match(formatDateTime('ja', 'America/New_York', after), /3:01/);
  assert.match(formatDateTime('ja', 'UTC', '2024-03-10T07:01:00Z'), /7:01/);
});

test('preserves large decimal numbers through localized formatting', () => {
  assert.equal(formatNumber('en', '9007199254740993.15'), '9,007,199,254,740,993.15');
  assert.equal(formatNumber('de', 9007199254740993n), '9.007.199.254.740.993');
  assert.match(formatNumber('en', '0.125', { style: 'percent', maximumFractionDigits: 1 }), /^12.5\s?%$/);
});

test('preserves metered decimals beyond the Intl fraction digit limit', () => {
  const fraction = '0'.repeat(101) + '15';
  assert.equal(exactNumberFormatter('en')('9007199254740993.' + fraction), '9,007,199,254,740,993.' + fraction);
  assert.equal(exactNumberFormatter('de', 'USD')('0.' + fraction), '0,' + fraction + '\u00a0USD');
  assert.equal(exactNumberFormatter('en', 'USD')('0'), 'USD\u00a00.00');
});

test('formats signed currency changes without rounding or adding a sign to zero', () => {
  const delta = exactNumberFormatter('de', 'USD', 'exceptZero');
  const fraction = '0'.repeat(101) + '15';
  assert.equal(delta('0.' + fraction), '+0,' + fraction + '\u00a0USD');
  assert.equal(delta('-0.' + fraction), '-0,' + fraction + '\u00a0USD');
  assert.equal(delta('0'), '0,00\u00a0USD');
});

test('rounds large decimals with the independent currency precision', () => {
  assert.equal(formatMoney('en', 'USD', '9007199254740993.155'), '$9,007,199,254,740,993.16');
  assert.match(formatMoney('ja', 'JPY', '153.5'), /[¥￥]154$/);
  assert.match(formatMoney('ja', 'EUR', '153.555'), /€153\.56$/);
});

test('preserves nonzero prices below the currency minor unit', () => {
  assert.equal(formatMoney('en', 'USD', '0.000000000000000009'), '$0.000000000000000009');
  assert.equal(formatMoney('de', 'USD', '-0.0003'), '-0,0003 $');
  assert.equal(formatMoney('en', 'USD', '0'), '$0.00');
});

test('shows localized unknown dates for missing or invalid observations', () => {
  for (const value of [null, undefined, NaN, '', 'invalid', '2026-02-30', new Date(NaN)]) {
    assert.equal(formatDateTime('ja', 'Asia/Tokyo', value), t('ja', 'common.unknown'));
    assert.equal(formatCalendarDate('de', value), t('de', 'common.unknown'));
  }
  assert.equal(formatCalendarDate('en', '2026-11-30'), 'Nov 30, 2026');
});

test('formats IEC byte thresholds and large millisecond durations', () => {
  assert.equal(formatQuantity('en', 0, 'bytes'), '0 B');
  assert.equal(formatQuantity('en', '1023', 'bytes'), '1,023 B');
  assert.equal(formatQuantity('en', '1024', 'bytes'), '1 KiB');
  assert.equal(formatQuantity('de', '-1572864', 'bytes'), '-1,5 MiB');
  assert.equal(formatQuantity('ja', 3221225472, 'bytes'), '3 GiB');
  assert.equal(formatQuantity('en', '999.5', 'ms'), '999.5 ms');
  assert.equal(formatQuantity('en', '1000', 'ms'), '1 sec');
  assert.equal(formatQuantity('en', '134334.369', 'ms'), '134.334 sec');
});
