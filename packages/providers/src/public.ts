import supabase from '../supabase/messages/index.ts'
import aws from '../aws/messages/index.ts'
import oci from '../oci/messages/index.ts'
import aiven from '../aiven/messages/index.ts'
import clickhouse_cloud from '../clickhouse_cloud/messages/index.ts'
import datadog from '../datadog/messages/index.ts'
import elastic_cloud from '../elastic_cloud/messages/index.ts'
import {expansionMessages} from '../expansion/ui.ts'
import mongodb_atlas from '../mongodb_atlas/messages/index.ts'
import posthog from '../posthog/messages/index.ts'
import { providerCatalog } from './catalog.ts'
import cloudflare from '../cloudflare/messages/index.ts'
import openai from '../openai/messages/index.ts'
import anthropic from '../anthropic/messages/index.ts'
import twilio from '../twilio/messages/index.ts'
import sendgrid from '../sendgrid/messages/index.ts'
import sentry from '../sentry/messages/index.ts'
import vercel from '../vercel/messages/index.ts'
import neon from '../neon/messages/index.ts'
import github from '../github/messages/index.ts'
import mailgun from '../mailgun/messages/index.ts'
import brevo from '../brevo/messages/index.ts'
import fixture from '../fixture/messages/index.ts'
import deepseek from '../deepseek/messages/index.ts'
import openrouter from '../openrouter/messages/index.ts'
import resend from '../resend/messages/index.ts'
import upstash from '../upstash/messages/index.ts'
import digitalocean from '../digitalocean/messages/index.ts'
import elevenlabs from '../elevenlabs/messages/index.ts'
import mailersend from '../mailersend/messages/index.ts'
import moonshot from '../moonshot/messages/index.ts'
import turso from '../turso/messages/index.ts'
import cloudinary from '../cloudinary/messages/index.ts'
import postmark from '../postmark/messages/index.ts'
import fal from '../fal/messages/index.ts'
import hetzner from '../hetzner/messages/index.ts'
import bunny from '../bunny/messages/index.ts'
import scaleway from '../scaleway/messages/index.ts'
import railway from '../railway/messages/index.ts'
import algolia from '../algolia/messages/index.ts'
import mailjet from '../mailjet/messages/index.ts'
import grafana from '../grafana/messages/index.ts'
import betterstack from '../betterstack/messages/index.ts'
import mistral from '../mistral/messages/index.ts'
import qdrant from '../qdrant/messages/index.ts'
export { providerCatalog, findProvider } from './catalog.ts'
export { connectionGuides } from './connection-guides.ts'
export type { Manifest, ProviderSummary, CredentialField, ProviderObservation } from '../../plugin-sdk/src/types.ts'

export const providerLocales = ['en','ja','zh-CN','zh-TW','es','it','fr','de','ko','pt'] as const
type Dictionary = Record<string,string>
const messages = new Map<string, Record<string, Dictionary>>(Object.entries({
  ...expansionMessages,
  supabase,
  aws, oci, aiven, clickhouse_cloud, datadog, elastic_cloud, mongodb_atlas, posthog, fixture, deepseek, openrouter, resend, upstash, digitalocean, elevenlabs,
  cloudflare, openai, anthropic, twilio, sendgrid, neon, github, brevo, mailgun, vercel, sentry,
  mailersend, moonshot, turso, cloudinary, postmark, fal, hetzner, bunny, scaleway,
  railway, algolia, mailjet, grafana, betterstack, mistral, qdrant
}))

function localKey(id: string, key: string) {
  return key.startsWith(id + '.') ? key.slice(id.length + 1) : key
}

export function providerText(locale: string, id: string, key: string): string {
  const group = messages.get(id)
  if (!group) return key
  const dictionary = Object.hasOwn(group,locale) ? group[locale]! : group.en!
  const name = localKey(id,key)
  if (Object.hasOwn(dictionary,name)) return dictionary[name]!
  return Object.hasOwn(group.en!,name) ? group.en![name]! : key
}

export function validateProviderTranslations(): void {
  for (const m of providerCatalog) {
    const group = messages.get(m.id)
    if (!group || Object.keys(group).length !== providerLocales.length) throw Error('Missing provider language: ' + m.id)
    const required = ['name','description','permissions', ...m.fields.map(f => f.labelKey), ...m.metrics.map(s => localKey(m.id,s.id))].sort()
    for (const locale of providerLocales) {
      const dictionary = group[locale]
      if (!dictionary || JSON.stringify(Object.keys(dictionary).sort()) !== JSON.stringify(required)) throw Error('Invalid provider message keys: ' + m.id + '/' + locale)
      if (Object.values(dictionary).some(value => typeof value !== 'string' || !value.trim())) throw Error('Empty provider message: ' + m.id + '/' + locale)
    }
  }
}
export {findProviderContract,discoverConnectionCapabilities} from './provider-contract.ts'
export type {CapabilityKey,CapabilityReport,CapabilityState,MetricDefinition,ProviderContract,VerificationLevel} from '../../plugin-sdk/src/metric-definitions.ts'
export {findProviderDashboard} from './dashboard.ts'
export type {
  DashboardChart, DashboardMetricDefinition, DashboardSectionDefinition, DashboardSectionLabel, ProviderDashboardDefinition
} from '../../plugin-sdk/src/dashboard.ts'
