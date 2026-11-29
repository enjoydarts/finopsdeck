import assert from 'node:assert/strict';
import { test } from 'node:test';
import { themePreference, appearanceReturnTo } from '../src/lib/server/theme.ts';

test('supports system, light and dark with a system default', () => {
  assert.equal(themePreference('system'), 'system');
  assert.equal(themePreference('light'), 'light');
  assert.equal(themePreference('dark'), 'dark');
  assert.equal(themePreference(undefined), 'system');
  assert.equal(themePreference('dark" data-other="1'), 'system');
});

test('theme updates preserve safe in-app paths and discard external or action targets', () => {
  assert.equal(appearanceReturnTo('/costs?from=2026-11-01'), '/costs?from=2026-11-01');
  assert.equal(appearanceReturnTo('/connections/abc'), '/connections/abc');
  assert.equal(appearanceReturnTo('/login'), '/login');
  assert.equal(appearanceReturnTo('//example.test/'), '/');
  assert.equal(appearanceReturnTo('/\\example.test/'), '/');
  assert.equal(appearanceReturnTo('/theme'), '/');
  assert.equal(appearanceReturnTo('/settings/../logout'), '/');
});
