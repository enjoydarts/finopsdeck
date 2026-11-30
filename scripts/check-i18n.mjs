import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseSvelte } from 'svelte/compiler';
import ts from 'typescript';
import { locales } from '../packages/i18n/src/locale.ts';
import { validateProviderTranslations } from '../packages/providers/src/public.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
const corePath = join(root, 'packages/i18n');
const providerPath = join(root, 'packages/providers');
const diagnostics = [];
const supported = [...locales].sort();
const read = (path) => readFileSync(path, 'utf8');
const report = (path, message) => diagnostics.push(relative(root, path) + ': ' + message);

const placeholderPattern = /\{([a-zA-Z][a-zA-Z0-9_]*)\}/g;
const keyPattern = /^[a-z][a-zA-Z0-9]*(?:\.[a-z][a-zA-Z0-9]*)+$/;
const providerKeyPattern = /^[a-z][a-zA-Z0-9_.-]*$/;
const messageAttributes = new Set([
  'alt', 'aria-description', 'aria-label', 'aria-placeholder', 'aria-roledescription',
  'aria-valuetext', 'description', 'emptyText', 'label', 'message', 'placeholder', 'title', 'tooltip',
]);
const messageFields = new Set([
  'alt', 'axisLabel', 'description', 'emptyText', 'error', 'errorMessage', 'label', 'legend',
  'message', 'noDataText', 'placeholder', 'subject', 'subtitle', 'success', 'text', 'title', 'tooltip',
]);
const technicalText = /^(?:UTC|USD|EUR|JPY)$/;
const renderedOperators = new Set([
  ts.SyntaxKind.PlusToken,
  ts.SyntaxKind.BarBarToken,
  ts.SyntaxKind.QuestionQuestionToken,
  ts.SyntaxKind.AmpersandAmpersandToken,
]);

function placeholders(path, key, value) {
  if (/[{}]/.test(value.replace(placeholderPattern, ''))) {
    report(path, key + ' has an invalid placeholder. Use {name}.');
  }
  return [...new Set([...value.matchAll(placeholderPattern)].map((match) => match[1]))].sort();
}

function parseCatalog(path, pattern) {
  try {
    const source = read(path);
    const data = JSON.parse(source);
    const document = ts.parseJsonText(path, source);
    const object = document.statements[0]?.expression;
    if (!object || !ts.isObjectLiteralExpression(object)) {
      report(path, 'expected a flat JSON object.');
      return new Map();
    }

    const messages = new Map();
    const seen = new Set();
    for (const property of object.properties) {
      const key = property.name.text;
      if (seen.has(key)) report(path, 'duplicate key ' + key + '.');
      seen.add(key);
      if (!pattern.test(key)) report(path, 'invalid message key ' + key + '.');

      const value = data[key];
      if (typeof value !== 'string' || !value.trim()) {
        report(path, key + ' must be a non-empty string.');
        continue;
      }
      messages.set(key, { value, params: placeholders(path, key, value) });
    }
    return messages;
  } catch (error) {
    report(path, error.message);
    return new Map();
  }
}

function checkCatalogs(directory, pattern) {
  const expected = supported.map((locale) => locale + '.json');
  const actual = readdirSync(directory).filter((name) => name.endsWith('.json')).sort();
  if (JSON.stringify(expected) !== JSON.stringify(actual)) {
    report(directory, 'expected exactly these locale catalogs: ' + expected.join(', ') + '.');
  }

  const englishPath = join(directory, 'en.json');
  const english = parseCatalog(englishPath, pattern);
  if (english.size === 0) report(englishPath, 'expected at least one valid English message.');
  for (const locale of locales.filter((locale) => locale !== 'en')) {
    const path = join(directory, locale + '.json');
    if (!actual.includes(locale + '.json')) continue;
    const messages = parseCatalog(path, pattern);
    for (const [key, source] of english) {
      const translated = messages.get(key);
      if (!translated) report(path, 'missing message ' + key + '.');
      else if (translated.params.join() !== source.params.join()) {
        report(path, key + ' must use the English placeholder names: ' + source.params.join(', ') + '.');
      }
    }
    for (const key of messages.keys()) {
      if (!english.has(key)) report(path, 'unexpected message ' + key + '.');
    }
  }

  return english;
}

function revision(catalog) {
  const normalized = [...catalog.keys()].sort().map((key) => [key, catalog.get(key).value]);
  return createHash('sha256').update(JSON.stringify(normalized)).digest('hex');
}

function checkReviews(revisions) {
  const reviewPath = join(corePath, 'translation-reviews.json');
  try {
    const reviews = JSON.parse(read(reviewPath));
    for (const [scope, digest] of Object.entries(revisions)) {
      const review = reviews[scope];
      if (review?.revision !== digest) report(reviewPath, scope + ' does not record reviews for the current English revision ' + digest + '.');
      const reviewed = Array.isArray(review?.locales) ? [...review.locales].sort() : [];
      if (reviewed.join() !== supported.filter((locale) => locale !== 'en').join()) {
        report(reviewPath, scope + ' must record a review for each non-English locale.');
      }
    }
    for (const scope of Object.keys(reviews)) {
      if (!(scope in revisions)) report(reviewPath, 'unknown catalog scope ' + scope + '.');
    }
  } catch (error) {
    report(reviewPath, error.message);
  }
}

function typeSource(catalog) {
  const entries = [...catalog.keys()].sort().filter((key) => catalog.get(key).params.length > 0);
  return [
    '// Generated by node scripts/check-i18n.mjs --write-params.',
    'export const messageParamNames = {',
    ...entries.map((key) => '  ' + JSON.stringify(key) + ': ' + JSON.stringify(catalog.get(key).params) + ','),
    '} as const;',
    '',
    'export type MessageParams = { [Key in keyof typeof messageParamNames]: (typeof messageParamNames)[Key][number] };',
    '',
  ].join('\n');
}

function* sourceFiles(directory) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) yield* sourceFiles(path);
    else if (/\.(?:svelte|[cm]?[jt]s)$/.test(path) && !/\.(?:test|spec|d)\.[jt]s$/.test(path)) yield path;
  }
}

function checkSource(path, catalog) {
  const source = read(path);
  const notificationSource = /(?:^|[/\\])notifications?(?:[./\\-]|$)/i.test(path);
  function issue(position, message) {
    const line = source.slice(0, position).split('\n').length;
    diagnostics.push(relative(root, path) + ':' + line + ': ' + message);
  }

  function literal(position, value, label, allowKey = false) {
    const text = value.trim();
    if (/\p{L}/u.test(text) && !technicalText.test(text) && !(allowKey && catalog.has(text))) {
      issue(position, 'translate ' + label + ' ' + JSON.stringify(text) + '.');
    }
  }

  function translationCall(position, key, hasParams, params, extraCount) {
    const entry = catalog.get(key);
    if (!entry) {
      issue(position, 'unknown message key ' + JSON.stringify(key) + '.');
      return;
    }
    const expected = entry.params;
    const invalid = extraCount > 1 || hasParams !== (expected.length > 0)
      || (params !== undefined && JSON.stringify([...params].sort()) !== JSON.stringify(expected));
    if (invalid) {
      const requirement = expected.length ? ' requires parameters ' + expected.join(', ') : ' accepts no parameters';
      issue(position, key + requirement + '.');
    }
  }

  function checkScript(script, offset = 0) {
    const ast = ts.createSourceFile(path, script, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    function rendered(node, label) {
      if (ts.isStringLiteralLike(node)) {
        literal(offset + node.getStart(ast), node.text, label, true);
      } else if (ts.isTemplateExpression(node)) {
        for (const part of [node.head, ...node.templateSpans.map((span) => span.literal)]) {
          literal(offset + part.getStart(ast), part.text, label);
        }
      } else if (ts.isConditionalExpression(node)) {
        rendered(node.whenTrue, label);
        rendered(node.whenFalse, label);
      } else if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node)) {
        rendered(node.expression, label);
      } else if (ts.isBinaryExpression(node) && renderedOperators.has(node.operatorToken.kind)) {
        if (node.operatorToken.kind !== ts.SyntaxKind.AmpersandAmpersandToken) rendered(node.left, label);
        rendered(node.right, label);
      }
    }

    function visit(node) {
      if (ts.isPropertyAssignment(node)
        && (messageFields.has(node.name.text) || (notificationSource && node.name.text === 'body'))) {
        rendered(node.initializer, node.name.text);
      }
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
        const name = node.expression.text;
        const [, key, params] = node.arguments;
        if (name === 't' && key && ts.isStringLiteralLike(key)) {
          let names;
          if (params && ts.isObjectLiteralExpression(params) && params.properties.every((property) => property.name?.text)) {
            names = params.properties.map((property) => property.name.text);
          }
          translationCall(offset + key.getStart(ast), key.text, Boolean(params), names, node.arguments.length - 2);
        }
        if (name === 'error' && node.arguments[1]) rendered(node.arguments[1], 'error');
      }
      ts.forEachChild(node, visit);
    }
    visit(ast);
  }

  function renderedExpression(node, label) {
    if (node.type === 'Literal' && typeof node.value === 'string') {
      literal(node.start, node.value, label);
    } else if (node.type === 'TemplateLiteral') {
      for (const part of node.quasis) literal(part.start, part.value.cooked ?? part.value.raw, label);
    } else if (node.type === 'ConditionalExpression') {
      renderedExpression(node.consequent, label);
      renderedExpression(node.alternate, label);
    } else if (node.type === 'LogicalExpression' || (node.type === 'BinaryExpression' && node.operator === '+')) {
      if (node.operator !== '&&') renderedExpression(node.left, label);
      renderedExpression(node.right, label);
    } else if (['TSAsExpression', 'TSNonNullExpression', 'TSSatisfiesExpression'].includes(node.type)) {
      renderedExpression(node.expression, label);
    }
  }

  function template(node) {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'Text') literal(node.start, node.data, 'text');
    if (node.type === 'ExpressionTag') renderedExpression(node.expression, 'rendered expression');
    if (node.type === 'CallExpression' && node.callee.name === 't' && typeof node.arguments[1]?.value === 'string') {
      const [, key, params] = node.arguments;
      let names;
      if (params?.type === 'ObjectExpression'
        && params.properties.every((property) => property.type === 'Property' && !property.computed)) {
        names = params.properties.map((property) => property.key.name ?? property.key.value);
      }
      translationCall(key.start, key.value, Boolean(params), names, node.arguments.length - 2);
    }
    if (node.type === 'Attribute' && !messageAttributes.has(node.name)) {
      for (const part of Array.isArray(node.value) ? node.value : [node.value]) {
        if (part?.type === 'ExpressionTag') template(part.expression);
      }
      return;
    }
    for (const [field, child] of Object.entries(node)) {
      if (field === 'loc') continue;
      if (Array.isArray(child)) child.forEach(template);
      else template(child);
    }
  }

  if (path.endsWith('.svelte')) {
    try {
      const ast = parseSvelte(source, { modern: true });
      template(ast.fragment);
      for (const script of [ast.instance, ast.module]) {
        if (script) checkScript(source.slice(script.content.start, script.content.end), script.content.start);
      }
    } catch (error) {
      issue(error.position?.[0] ?? 0, error.message);
    }
  } else {
    checkScript(source);
  }
}

const catalogs = { core: checkCatalogs(join(corePath, 'messages'), keyPattern) };
for (const entry of readdirSync(providerPath, { withFileTypes: true })) {
  if (!entry.isDirectory() || ['expansion', 'src', 'test'].includes(entry.name)) continue;
  try {
    catalogs['provider/' + entry.name] = checkCatalogs(join(providerPath, entry.name, 'messages'), providerKeyPattern);
  } catch (error) {
    report(join(providerPath, entry.name), error.message);
  }
}

const revisions = Object.fromEntries(Object.entries(catalogs).map(([scope, catalog]) => [scope, revision(catalog)]));
const paramsPath = join(corePath, 'src/message-params.ts');
const params = typeSource(catalogs.core);
const mode = process.argv[2];
if (mode === '--revisions') {
  console.log(JSON.stringify(revisions, null, 2));
} else if (mode === '--write-params') {
  if (diagnostics.length === 0) writeFileSync(paramsPath, params);
} else {
  if (read(paramsPath) !== params) report(paramsPath, 'regenerate with node scripts/check-i18n.mjs --write-params.');
  checkReviews(revisions);
  try {
    validateProviderTranslations();
  } catch (error) {
    report(providerPath, error.message);
  }
  const sourceRoots = ['apps/web/src', 'apps/collector/src', 'packages/ui/src'];
  for (const directory of sourceRoots.map((directory) => join(root, directory)).filter(existsSync)) {
    for (const path of sourceFiles(directory)) checkSource(path, catalogs.core);
  }
}

if (diagnostics.length) {
  console.error(diagnostics.join('\n'));
  process.exitCode = 1;
} else if (!mode) {
  console.log('Checked ' + Object.keys(catalogs).length + ' catalogs in ' + locales.length + ' locales and application text.');
}
