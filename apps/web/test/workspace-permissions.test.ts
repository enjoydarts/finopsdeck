import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { workspaceRouteAllowed, workspaceRoutePolicies, type WorkspaceRole } from '../src/lib/server/workspace-permissions.ts';

const origin = 'https://workspace.example';
function allowed(role: WorkspaceRole, route: string, method: string, selector='') {
  return workspaceRouteAllowed(role,route,method,new URL(origin+'/'+selector).searchParams);
}

test('workspace routes enforce read, financial administration and owner authority', () => {
  for (const role of ['viewer','admin','owner'] as const) {
    assert.equal(allowed(role,'/(admin)/costs','GET'),true);
    assert.equal(allowed(role,'/(admin)/costs','HEAD'),true);
    assert.equal(allowed(role,'/(admin)/costs/what-if','POST'),true);
    assert.equal(allowed(role,'/(admin)/costs/changes/oci-reports','POST','?/compare'),true);
    assert.equal(allowed(role,'/api/v1/[collection]','GET'),true);
    assert.equal(allowed(role,'/mcp','POST'),true);
    assert.equal(allowed(role,'/logout','POST'),true);
    assert.equal(allowed(role,'/(admin)/connections','POST','?/collect'),role!=='viewer');
    assert.equal(allowed(role,'/(admin)/connections','POST','?/connect'),role!=='viewer');
    assert.equal(allowed(role,'/(admin)/connections/new/[provider]','GET'),role!=='viewer');
    assert.equal(allowed(role,'/(admin)/connections/new/[provider]','POST','?/connect'),role!=='viewer');
    assert.equal(allowed(role,'/(admin)/costs/imports/aws/[id]/export','GET'),role!=='viewer');
    assert.equal(allowed(role,'/(admin)/costs/imports/aws/cost-usage','GET'),true);
    assert.equal(allowed(role,'/(admin)/costs/imports/aws/cost-usage/export','GET'),role!=='viewer');
    assert.equal(allowed(role,'/(admin)/costs/imports/aws','POST','?/quoteS3'),role!=='viewer');
    assert.equal(allowed(role,'/(admin)/costs/imports/aws','POST','?/readS3'),role!=='viewer');
    assert.equal(allowed(role,'/(admin)/costs/imports/vercel','GET'),true);
    assert.equal(allowed(role,'/(admin)/costs/imports/vercel','POST','?/preview'),role!=='viewer');
    assert.equal(allowed(role,'/(admin)/costs/imports/vercel/[id]/export','GET'),role!=='viewer');
    assert.equal(allowed(role,'/(admin)/costs/imports/google-cloud','POST','?/preview'),role!=='viewer');
    assert.equal(allowed(role,'/(admin)/costs/imports/google-cloud/focus','POST','?/confirm'),role!=='viewer');
    assert.equal(allowed(role,'/oauth/callback/[provider]','GET'),role==='owner');
    assert.equal(allowed(role,'/(admin)/settings','POST','?/createToken'),role==='owner');
    assert.equal(allowed(role,'/authorize','GET'),role==='owner');
    assert.equal(allowed(role,'/authorize','POST'),role==='owner');
    assert.equal(allowed(role,'/(admin)/settings/mcp','GET'),role==='owner');
    assert.equal(allowed(role,'/(admin)/settings/mcp','POST','?/register'),role==='owner');
    assert.equal(allowed(role,'/(admin)/settings/mcp','POST','?/revoke'),role==='owner');
    assert.equal(allowed(role,'/(admin)/settings/passkeys/ceremony','POST'),role==='owner');
    assert.equal(allowed(role,'/(admin)/settings/passkeys','GET'),true);
    assert.equal(allowed(role,'/(admin)/settings/passkeys/member-ceremony','POST'),true);
    assert.equal(allowed(role,'/(admin)/settings','GET'),true);
    assert.equal(allowed(role,'/(admin)/settings','POST','?/save'),true);
    assert.equal(allowed(role,'/(admin)/settings/team','GET'),role==='owner');
    assert.equal(allowed(role,'/(admin)/settings/team','POST','?/invite'),role==='owner');
    assert.equal(allowed(role,'/(admin)/settings/team','POST','?/revoke'),role==='owner');
    assert.equal(allowed(role,'/(admin)/settings/team/audit','GET'),role==='owner');
    assert.equal(allowed(role,'/(admin)/settings/team/reauth','POST'),role==='owner');
    assert.equal(allowed(role,'/(admin)/settings/team/reauth','GET'),false);
    assert.equal(allowed(role,'/(admin)/settings/team/recovery','GET'),role==='owner');
    assert.equal(allowed(role,'/(admin)/settings/team/recovery/approval','POST'),role==='owner');
    assert.equal(allowed(role,'/(admin)/settings/team/recovery/approval','GET'),false);
  }
});

test('installation recovery settings and their ceremony require an owner', () => {
  for (const role of ['viewer','admin','owner'] as const) {
    assert.equal(allowed(role,'/(admin)/settings/team/ownership','GET'),role==='owner');
    assert.equal(allowed(role,'/(admin)/settings/team/ownership/ceremony','POST'),role==='owner');
    assert.equal(allowed(role,'/(admin)/settings/team/ownership/ceremony','GET'),false);
  }
});

test('Anomaly monitoring settings require a workspace admin or owner', () => {
  for (const role of ['viewer','admin','owner'] as const) {
    assert.equal(allowed(role,'/(admin)/alerts/rules','GET'),role!=='viewer');
    assert.equal(allowed(role,'/(admin)/alerts/rules','POST','?/saveOpenAIAnomaly'),role!=='viewer');
    assert.equal(allowed(role,'/(admin)/alerts/rules','POST','?/saveVercelAnomaly'),role!=='viewer');
    assert.equal(allowed(role,'/(admin)/costs/openai-review','GET'),true);
  }
});

test('provider OAuth start and callback routes allow both owner session types', () => {
  const operations = [
    ['/(admin)/connections', 'POST', '?/oauth'],
    ['/(admin)/connections/new/[provider]', 'POST', '?/oauth'],
    ['/oauth/connect/[provider]', 'POST', ''],
    ['/oauth/connect/bird', 'POST', ''],
    ['/oauth/connect/github', 'POST', ''],
    ['/oauth/callback/[provider]', 'GET', ''],
    ['/oauth/callback/bird', 'GET', ''],
    ['/oauth/callback/digitalocean', 'GET', ''],
    ['/oauth/callback/github/install', 'GET', ''],
    ['/oauth/callback/github/register', 'GET', '']
  ] as const;
  for (const [route, method, selector] of operations) {
    assert.equal(allowed('owner', route, method, selector), true, route);
    assert.equal(allowed('admin', route, method, selector), false, `admin: ${route}`);
    assert.equal(allowed('viewer', route, method, selector), false, `viewer: ${route}`);
  }
});

test('workspace authorization follows the framework action selector and denies undefined operations', () => {
  const route='/(admin)/connections';
  assert.equal(allowed('owner',route,'POST'),false);
  assert.equal(allowed('owner',route,'POST','?/newOperation'),false);
  assert.equal(allowed('owner',route,'POST','?page=2&/collect'),true);
  assert.equal(allowed('owner',route,'POST','?/newOperation&/collect'),false);
  assert.equal(allowed('owner',route,'POST','?/default'),false);
  assert.equal(allowed('owner','/(admin)/usage','DELETE'),false);
  assert.equal(allowed('owner','/(admin)/other','GET'),false);
});

const dispatchMethods = new Set(['GET','POST','PUT','PATCH','DELETE','OPTIONS','HEAD']);
const routesRoot=fileURLToPath(new URL('../src/routes/',import.meta.url));
function declaredExports(path: string, declarationName?: string) {
  const source=ts.createSourceFile(path,readFileSync(path,'utf8'),ts.ScriptTarget.Latest,true);
  const controlled = (name: string) => declarationName ? name===declarationName : dispatchMethods.has(name);
  return source.statements.flatMap(statement=>{
    if (ts.isExportDeclaration(statement) && statement.exportClause && ts.isNamedExports(statement.exportClause)) {
      assert.ok(!statement.exportClause.elements.some(item=>controlled(item.name.text)),`Declare route operations explicitly in ${path}`);
    }
    if (ts.isFunctionDeclaration(statement) && statement.name &&
        statement.modifiers?.some(token=>token.kind===ts.SyntaxKind.ExportKeyword) && controlled(statement.name.text)) {
      return [statement.name.text];
    }
    if (!ts.isVariableStatement(statement) || !statement.modifiers?.some(token=>token.kind===ts.SyntaxKind.ExportKeyword)) return [];
    return statement.declarationList.declarations.flatMap(item=>{
      if (!ts.isIdentifier(item.name)) {
        if (ts.isObjectBindingPattern(item.name)) {
          assert.ok(!item.name.elements.some(element=> controlled(element.name.getText(source))),`Declare route operations explicitly in ${path}`);
        }
        return [];
      }
      const name=item.name.getText(source);
      if (declarationName===undefined) return dispatchMethods.has(name) ? [name] : [];
      if (name!==declarationName) return [];
      assert.ok(item.initializer && ts.isObjectLiteralExpression(item.initializer),path);
      return item.initializer.properties.map(property=>{
        assert.ok(property.name && ts.isIdentifier(property.name),path);
        return property.name.text;
      });
    });
  });
}

test('every protected installed route, endpoint method and named page action has a policy', () => {
  const discovered = new Map<string,{page:boolean;actions:string[];methods:string[]}>();
  const openRoutes = new Set(['/(public)/setup','/(public)/login','/(public)/login/passkey',
    '/(public)/join','/(public)/join/ceremony','/(public)/recover','/(public)/recover/ceremony','/language','/theme']);
  for (const entry of readdirSync(routesRoot,{recursive:true,withFileTypes:true})) {
    if (!entry.isFile() || !['+page.svelte','+page.ts','+page.server.ts','+server.ts'].includes(entry.name)) continue;
    const route='/'+relative(routesRoot,entry.parentPath).replaceAll('\\','/');
    if (openRoutes.has(route)) continue;
    const entryPath=resolve(entry.parentPath,entry.name);
    const info=discovered.get(route) ?? {page:false,actions:[],methods:[]};
    if (entry.name==='+server.ts') info.methods.push(...declaredExports(entryPath));
    else info.page=true;
    if (entry.name==='+page.server.ts') info.actions.push(...declaredExports(entryPath,'actions'));
    discovered.set(route,info);
  }
  assert.deepEqual([...workspaceRoutePolicies.keys()].sort(),[...discovered.keys()].sort());
  for (const [id,route] of discovered) {
    const policy=workspaceRoutePolicies.get(id);
    assert.ok(policy,id);
    if (route.page) {
      assert.equal(policy.kind,'page',id);
      if (policy.kind==='page') assert.deepEqual(Object.keys(policy.actions).sort(),route.actions.sort(),id);
    } else {
      assert.equal(policy.kind,'endpoint',id);
      if (policy.kind==='endpoint') assert.deepEqual(Object.keys(policy.methods).sort(),route.methods.sort(),id);
    }
  }
});
