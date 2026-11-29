# Translation maintenance

FinOpsDeck supports English (`en`), Japanese (`ja`), Simplified Chinese (`zh-CN`), Traditional Chinese (`zh-TW`), Spanish (`es`), Italian (`it`), French (`fr`), German (`de`), Korean (`ko`), and Portuguese (`pt`). English is the source and fallback catalog.

The app resolves the administrator’s saved language, then the language cookie, then the browser’s `Accept-Language` header. Regional variants map to their supported language, and an explicit Chinese script takes precedence over its region. Language, time zone, and display currency are independent preferences.

## Update a message

1. Add or update the feature’s namespaced key in the English catalog under `packages/i18n/messages/`. Use the same key in the other nine locales. Provider-specific names, permissions, credential labels, and metrics live in `packages/providers/<id>/messages/`.
2. Render core text with `t(locale, key, params)` and provider text with `providerText(locale, providerId, key)`. Give icon-only controls an accessible name, and localize empty states, validation feedback, chart labels, and tooltips.
3. Preserve placeholders such as `{count}` and review how the whole message reads in each locale. Preserve identifiers such as product names, API fields, scopes, and status codes when users need their exact values. Map stable error codes to translated messages and keep raw exceptions out of the interface.
4. Format quantities with `formatNumber` and monetary amounts with `formatMoney`. Pass stored decimal amounts as strings to preserve precision, and pass the original currency when a verified conversion is unavailable. Pass the chosen time zone to `formatDateTime`.

If a message adds or changes named placeholders, regenerate the typed parameter map.

~~~sh
node scripts/check-i18n.mjs --write-params
~~~

Use a label with a separately formatted count when the grammar is the same for every count, as in the following example.

~~~ts
t(locale, 'dashboard.chartShowing', { count: formatNumber(locale, rows.length) })
~~~

## Record the source revision

After changing English, review each locale against the updated meaning and record the review even when its existing wording is still accurate. The checker calculates each scope’s revision from its English message keys and values.

~~~sh
node scripts/check-i18n.mjs --revisions
~~~

Update the corresponding revision and list of reviewed locale codes. The key for the core catalog is `core`, and provider catalog keys use `provider/<id>`. [Translation review records](../packages/i18n/translation-reviews.json)

## Check your change

~~~sh
pnpm i18n:check
pnpm typecheck
pnpm test
~~~

The catalog check verifies that every scope includes all ten locale files, with matching message keys and placeholders, current review records, and valid provider manifest references. It also checks for hard-coded text in Svelte markup and selected TypeScript error, chart, and notification fields.

For a change to language selection or preferences, verify setup and language switching with the synthetic provider. Try a regional browser tag and a Chinese script override, then confirm that the saved language persists after a reload. For date and amount changes, try a non-UTC time zone and a currency with different minor units.
