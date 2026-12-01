import type {ConnectionGuide} from '../../src/provider-registration.ts'
import browserstack from '../../browserstack/messages/index.ts'
import saucelabs from '../../saucelabs/messages/index.ts'
import circleci from '../../circleci/messages/index.ts'
import sumologic from '../../sumologic/messages/index.ts'
import pagerduty from '../../pagerduty/messages/index.ts'
import segment from '../../segment/messages/index.ts'
import bitly from '../../bitly/messages/index.ts'

export const saasMessages={browserstack,saucelabs,circleci,sumologic,pagerduty,segment,bitly}
export const saasGuides:readonly (readonly [string,ConnectionGuide])[]=[
  ['browserstack',{url:'https://www.browserstack.com/docs/automate/api-reference/selenium/plan',steps:[
    ['open','BrowserStack → Account → Settings → Automate'],
    ['assign','Automate / App Automate'],
    ['copy','Username','keyId'],['copy','Access Key','apiKey']]}],
  ['saucelabs',{url:'https://docs.saucelabs.com/dev/api/',steps:[
    ['open','Sauce Labs → User Settings'],['copy','Username','keyId'],['copy','Access Key','apiKey'],
    ['assign','Organization Owner'],
    ['copy','API hostname for your data center, e.g. api.us-west-1.saucelabs.com','site']]}],
  ['circleci',{url:'https://circleci.com/docs/guides/toolkit/managing-api-tokens/',steps:[
    ['open','CircleCI → User settings → Personal API Tokens'],['choose','Create New Token → Token name → Expiry date → Add API Token'],
    ['copy','Personal API token','apiKey'],['copy','Organization slug prefix, e.g. gh, bb, or circleci','vcs'],
    ['copy','Organization slug after the slash (organization ID for GitHub App or GitLab)','organization']]}],
  ['sumologic',{url:'https://www.sumologic.com/help/docs/manage/security/access-keys/',steps:[
    ['assign','Data Management → View Account Overview'],['open','Username → Personal Access Keys → Add Access Key'],
    ['choose','Custom → View Account Overview → Save'],['copy','Access ID','keyId'],['copy','Access Key','apiKey'],
    ['copy','Deployment API hostname, e.g. api.sumologic.com for US1 or api.jp.sumologic.com for JP','site']]}],
  ['pagerduty',{url:'https://docs.pagerduty.com/account-admin/api-access-keys',steps:[
    ['open','Integrations → Developer Tools → API Access Keys'],['choose','Create New API Key → Read-only API Key → Create Key'],
    ['copy','General Access REST API Key','apiKey'],['copy','REST hostname for the account region (api.pagerduty.com or api.eu.pagerduty.com)','site']]}],
  ['segment',{url:'https://docs.segmentapis.com/tag/Getting-Started/',steps:[
    ['open','Segment workspace → Settings → Access Management → Tokens'],['choose','Create Token → Public API'],
    ['assign','Workspace usage access'],['copy','Public API token','apiKey'],['copy','US api.segmentapis.com or EU eu1.api.segmentapis.com','site']]}],
  ['bitly',{url:'https://support.bitly.com/hc/en-us/articles/230647907-How-do-I-generate-an-OAuth-access-token-for-the-Bitly-API',steps:[
    ['open','Bitly → Settings → API → Access token'],['choose','Enter account password → Generate token'],
    ['copy','Access token','apiKey'],['run','GET https://api-ssl.bitly.com/v4/organizations with the bearer token'],
    ['copy','organizations[].guid for your billing organization','organizationId']]}]
]
