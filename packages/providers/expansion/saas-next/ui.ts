import type {ConnectionGuide} from '../../src/provider-registration.ts'
import gitlab from '../../gitlab/messages/index.ts'
import fastly from '../../fastly/messages/index.ts'
import cloudconvert from '../../cloudconvert/messages/index.ts'
import pdfco from '../../pdfco/messages/index.ts'
import pdfshift from '../../pdfshift/messages/index.ts'
import convertapi from '../../convertapi/messages/index.ts'
import bannerbear from '../../bannerbear/messages/index.ts'

export const nextSaasMessages={gitlab,fastly,cloudconvert,pdfco,pdfshift,convertapi,bannerbear}
export const nextSaasGuides:readonly (readonly [string,ConnectionGuide])[]=[
  ['gitlab',{url:'https://docs.gitlab.com/user/profile/personal_access_tokens/',steps:[
    ['open','GitLab.com → Avatar → Edit profile → Access → Personal access tokens'],['choose','Add new token → Personal access token'],
    ['assign','read_api (the group Owner can read group usage quotas)'],['copy','Personal access token','apiKey'],
    ['copy','Optional top-level namespace ID, or leave empty to discover visible namespaces','organizationId']]}],
  ['fastly',{url:'https://www.fastly.com/documentation/guides/organizations-and-accounts/personal-user-profiles/managing-your-personal-api-tokens/',steps:[
    ['open','Fastly control panel → Switch to the target account → Account → API tokens'],['choose','Create token'],
    ['assign','Billing role for the user → Read-only access (global:read) for the token'],
    ['choose','Set expiration → Create user token'],['copy','Token','apiKey']]}],
  ['cloudconvert',{url:'https://cloudconvert.com/dashboard/api/v2/keys',steps:[['open','CloudConvert Dashboard → API Keys'],['choose','Create New API Key'],
    ['assign','user.read, task.read'],['copy','Generated API key','apiKey']]}],
  ['pdfco',{url:'https://app.pdf.co',steps:[['open','PDF.co Dashboard → API Key'],['copy','Your API Key','apiKey']]}],
  ['pdfshift',{url:'https://docs.pdfshift.io/docs/authentication',steps:[['open','PDFShift Dashboard → API Keys'],['choose','Create API key'],
    ['copy','API key','apiKey']]}],
  ['convertapi',{url:'https://www.convertapi.com/a/master-token',steps:[['open','ConvertAPI → Account → Master Token (Administrator or Owner)'],
    ['copy','Master Token','apiKey']]}],
  ['bannerbear',{url:'https://developers.bannerbear.com/v5/#authentication',steps:[
    ['open','Bannerbear → Workspace → API Keys'],['choose','Create API Key'],
    ['assign','image_templates:read, animation_templates:read, workflows:read, instant_urls:read, assets:read'],
    ['copy','Workspace API Key','apiKey']]}]
]
