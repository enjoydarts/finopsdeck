import type { ConnectionGuide } from '../../src/provider-registration.ts'
import Vultr from '../../vultr/messages/index.ts'
import Linode from '../../linode/messages/index.ts'
import UpCloud from '../../upcloud/messages/index.ts'
import Leaseweb from '../../leaseweb/messages/index.ts'
import Civo from '../../civo/messages/index.ts'
import Hostinger from '../../hostinger/messages/index.ts'

export const cloudGuides: readonly (readonly [string, ConnectionGuide])[] = [
  ['vultr',{
    url:'https://docs.vultr.com/platform/other/api/enable-user-api-access',
    steps:[
      ['assign','Dedicated Vultr user → Manage Billing'],
      ['open','Vultr Console → Account → Other → API'],
      ['choose','Personal Access Token → Enable API'],
      ['assign','Access Control → Allow the collector source IP or subnet'],
      ['copy','Vultr API key','apiKey']
    ]
  }],
  ['linode',{
    url:'https://techdocs.akamai.com/cloud-computing/docs/manage-personal-access-tokens',
    steps:[
      ['assign','Identity and Access → view_account, list_billing_invoices'],
      ['open','Cloud Manager → My Profile → API Tokens'],
      ['choose','Create a Personal Access Token'],
      ['assign','Account → Read Only'],
      ['copy','Personal access token','apiKey']
    ]
  }],
  ['upcloud',{
    url:'https://upcloud.com/docs/guides/managing-api-tokens/',
    steps:[
      ['assign','Dedicated subaccount or Limited access workspace member → Billing access'],
      ['open','UpCloud Control Panel → Account or workspace settings → API tokens'],
      ['choose','Add new API token → Set expiration and leave token creation disabled'],
      ['copy','UpCloud API token','apiKey']
    ]
  }],
  ['leaseweb',{
    url:'https://kb.leaseweb.com/kb/customer-portal-api/customer-portal-api-api-key-management/',
    steps:[
      ['open','Leaseweb Customer Portal → Select customer account → Administration → API Key'],
      ['choose','Add API Key'],
      ['assign','Request types → GET only'],
      ['copy','Leaseweb API key','apiKey'],
      ['choose','Save']
    ]
  }],
  ['civo',{
    url:'https://www.civo.com/docs/account/api-keys',
    steps:[
      ['open','Civo Dashboard → Profile → Security'],
      ['copy','Civo API key','apiKey']
    ]
  }],
  ['hostinger',{
    url:'https://www.hostinger.com/support/10840865-what-is-hostinger-api/',
    steps:[
      ['open','hPanel → Dev tools → API → API tokens'],
      ['choose','New token → expiration → Generate'],
      ['copy','Hostinger API token','apiKey']
    ]
  }]
]

export const cloudMessages = {
  vultr:Vultr,linode:Linode,upcloud:UpCloud,leaseweb:Leaseweb,civo:Civo,hostinger:Hostinger
}
