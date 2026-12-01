import {cloudConvertAdapter} from '../../cloudconvert/adapter.ts'
import {convertapiAdapter} from '../../convertapi/adapter.ts'
import {pdfcoAdapter} from '../../pdfco/adapter.ts'
import {gitlabNamespaceAdapter} from '../../gitlab/adapter.ts'
import {pdfshiftAdapter} from '../../pdfshift/adapter.ts'
import {bannerbearAdapter} from '../../bannerbear/adapter.ts'
import type {Adapter} from '../../src/collectors.ts'

export const nextSaasAdapters:readonly (readonly [string,Adapter])[]=[
  ['cloudconvert',cloudConvertAdapter],
  ['pdfco',pdfcoAdapter],
  ['pdfshift',pdfshiftAdapter],
  ['convertapi',convertapiAdapter],
  ['bannerbear',bannerbearAdapter],
  ['gitlab',gitlabNamespaceAdapter]
]
