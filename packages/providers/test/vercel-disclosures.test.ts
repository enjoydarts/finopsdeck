import assert from 'node:assert/strict'
import { test } from 'node:test'
import { providerLocales, providerText } from '../src/public.ts'

test('Vercel connection copy identifies the reporting timezone and organization access in every locale', () => {
  for (const locale of providerLocales) {
    const description = providerText(locale, 'vercel', 'description')
    assert.match(description, /America\/Los_Angeles/, locale)
    assert.doesNotMatch(description, /UTC/, locale)
    const permissions = providerText(locale, 'vercel', 'permissions')
    for (const requirement of ['Enterprise', 'OrgViewer', 'OrgAdmin']) {
      assert.ok(permissions.includes(requirement), locale + ' missing ' + requirement)
    }
  }
})
