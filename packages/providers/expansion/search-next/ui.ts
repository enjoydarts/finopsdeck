import type {ConnectionGuide} from '../../src/provider-registration.ts'
import apify from '../../apify/messages/index.ts'
import serpapi from '../../serpapi/messages/index.ts'
import searchapi from '../../searchapi/messages/index.ts'
import scrapingbee from '../../scrapingbee/messages/index.ts'
import scrapingant from '../../scrapingant/messages/index.ts'
import scraperapi from '../../scraperapi/messages/index.ts'
import dataforseo from '../../dataforseo/messages/index.ts'
import serpex from '../../serpex/messages/index.ts'
import brightdata from '../../brightdata/messages/index.ts'

export const nextSearchMessages = {apify,serpapi,searchapi,scrapingbee,scrapingant,scraperapi,dataforseo,serpex,brightdata}
export const nextSearchGuides: readonly (readonly [string,ConnectionGuide])[] = [
  ['apify',{url:'https://docs.apify.com/integrations/api',steps:[
    ['open','Apify Console → account or organization → Settings → API & Integrations → Personal API tokens'],
    ['choose','Create a token for the selected account with access to billing and usage'],['copy','Personal API token','apiKey']]}],
  ['serpapi',{url:'https://serpapi.com/manage-api-key',steps:[
    ['open','SerpApi Dashboard → Your Account → API Key'],['copy','Private API key','apiKey']]}],
  ['searchapi',{url:'https://www.searchapi.io/api_tokens',steps:[
    ['open','SearchApi → Account → API Keys'],['choose','Create API Key'],['copy','API key','apiKey'],['copy','true','zeroRetention']]}],
  ['scrapingbee',{url:'https://www.scrapingbee.com/documentation/',steps:[
    ['open','ScrapingBee Dashboard → API Key'],['copy','Private API key','apiKey']]}],
  ['scrapingant',{url:'https://docs.scrapingant.com/api-basics',steps:[
    ['open','ScrapingAnt → Dashboard'],['copy','API key','apiKey']]}],
  ['scraperapi',{url:'https://docs.scraperapi.com/account-management/api-key',steps:[
    ['open','ScraperAPI Dashboard → account email → Manage API keys'],['copy','Account API key','apiKey']]}],
  ['dataforseo',{url:'https://dataforseo.com/help-center/account-and-api-key-security',steps:[
    ['open','DataForSEO Dashboard → API Access'],['copy','API login','username'],['copy','API password','apiKey']]}],
  ['serpex',{url:'https://serpex.dev/docs/getting-started/quickstart',steps:[
    ['open','app.serpex.dev → API Keys'],['choose','Create API Key → FinOpsDeck'],['copy','Organization API key (shown once)','apiKey']]}],
  ['brightdata',{url:'https://docs.brightdata.com/api-reference/authentication',steps:[
    ['open','Bright Data Control Panel → Account settings → API keys'],['choose','Add API key'],
    ['assign','Permission level → Finance'],['copy','Generated API key','apiKey']]}]
]
