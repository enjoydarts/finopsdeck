import assert from 'node:assert/strict'
import {test} from 'node:test'
import {collectTursoResourcePage,findProvider,listTursoResources} from '../src/index.ts'

const manifest = findProvider('turso')!
const values = {apiKey:'fixture',organization:'sample-org',databaseId:'previous-db'}
const first = '0eb771dd-6906-11ee-8553-eaa7715aeaf2'
const second = '0eb771dd-6906-11ee-8553-eaa7715aeaf3'
const observedAt = '2026-11-30T12:00:00.000Z'

test('Turso discovers all visible databases and opens their dated reports using stable database IDs', async () => {
  const {resources} = await listTursoResources(manifest,values,observedAt,async input => {
    assert.equal(new URL(String(input)).pathname,'/v1/organizations/sample-org/databases')
    return Response.json({databases:[{DbId:first,Name:'renamed-db'},{DbId:second,Name:'other-db'}]})
  })
  assert.deepEqual(resources,[{id:'database/'+first,name:'renamed-db'},{id:'database/'+second,name:'other-db'}])
  const page = await collectTursoResourcePage(manifest,values,resources.map(resource => resource.id),observedAt,{
    names:new Map(resources.map(resource => [resource.id,resource.name])),date:'2026-11-20',fetcher:async input => {
      const url = new URL(String(input))
      assert.equal(url.searchParams.get('from'),'2026-11-20T00:00:00.000Z')
      assert.equal(url.searchParams.get('to'),'2026-11-21T00:00:00.000Z')
      if (url.pathname.endsWith('/other-db/usage')) {
        return Response.json({database:{uuid:first,total:{rows_read:99,rows_written:0,bytes_synced:0}}})
      }
      assert.ok(url.pathname.endsWith('/renamed-db/usage'))
      return Response.json({database:{uuid:first,total:{rows_read:0,rows_written:2,bytes_synced:1}}})
    }
  })
  assert.equal(page.error,'invalid_response')
  assert.deepEqual(page.observations.map(point=>[point.resourceId,point.value]),
    ['0','2','1'].map(value=>['database/'+first,value]))
})
