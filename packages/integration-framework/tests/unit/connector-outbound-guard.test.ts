// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

/**
 * HAP-4189: connector code reaches the network only through the checked transports in
 * `src/core/guarded-http.ts`. A connector that loads a network module itself, or calls `fetch`,
 * would connect without the address check, so this reads every connector source file and refuses it.
 */

import * as fs from 'fs';
import * as path from 'path';
import ts from 'typescript';

const connectorsDir = path.join(__dirname, '../../../connectors');

const NETWORK_MODULES = [
  'axios', 'http', 'http2', 'https', 'net', 'tls', 'dns', 'dgram', 'undici', 'got', 'node-fetch', '@azure/identity',
];
/** `mssql` is loaded only where its sockets are routed through the checked connector. */
const ALLOWED: Record<string, string[]> = { mssql: ['sccm/src/index.ts'] };

function sources(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    if (['node_modules', 'dist', '__tests__', 'tests'].includes(entry.name)) return [];
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sources(full);
    return /(?<!\.(test|spec|d))\.[cm]?[tj]sx?$/.test(entry.name) && entry.name !== 'jest.config.js' ? [full] : [];
  });
}

/** Module names a file loads at run time (type-only imports are erased), and uses of the global `fetch`. */
function networkUses(file: string): string[] {
  const source = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  const load = (specifier: ts.Node | undefined) => {
    if (!specifier || !ts.isStringLiteralLike(specifier)) return found.push('a computed module name');
    const name = specifier.text.replace(/^node:/, '');
    const parts = name.split('/');
    found.push(name.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]!);
  };
  const visit = (node: ts.Node): void => {
    if (ts.isTypeNode(node)) return;
    if (ts.isImportDeclaration(node)) {
      const clause = node.importClause;
      const named = clause?.namedBindings;
      const typeOnly = clause !== undefined && (clause.isTypeOnly || (!clause.name && named !== undefined
        && ts.isNamedImports(named) && named.elements.every(element => element.isTypeOnly)));
      if (!typeOnly) load(node.moduleSpecifier);
    } else if (ts.isExportDeclaration(node)) {
      if (node.moduleSpecifier && !node.isTypeOnly) load(node.moduleSpecifier);
    } else if (ts.isImportEqualsDeclaration(node)) {
      if (ts.isExternalModuleReference(node.moduleReference)) load(node.moduleReference.expression);
    } else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword
      || (ts.isIdentifier(node.expression) && node.expression.text === 'require'))) {
      load(node.arguments[0]);
    } else if (ts.isIdentifier(node) && node.text === 'fetch') {
      const parent = node.parent;
      // `x.fetch` and `{ fetch: ... }` name a member, unless the object is the global one.
      const member = (ts.isPropertyAccessExpression(parent) && parent.name === node
        && !['globalThis', 'global', 'window'].includes(parent.expression.getText()))
        || ((ts.isPropertyAssignment(parent) || ts.isMethodDeclaration(parent)
          || ts.isPropertyDeclaration(parent)) && parent.name === node);
      if (!member) found.push('fetch');
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

function violations(file: string, relative: string): string[] {
  return networkUses(file)
    .filter(use => use === 'fetch' || use === 'a computed module name' || NETWORK_MODULES.includes(use)
      || (use in ALLOWED && !ALLOWED[use]!.includes(relative)))
    .map(use => `${relative}: ${use}`);
}

it('no connector opens its own network connections', () => {
  const files = sources(connectorsDir);
  expect(files.map(file => path.relative(connectorsDir, file))).toContain('sccm/src/index.ts');
  expect(files.flatMap(file => violations(file, path.relative(connectorsDir, file)))).toEqual([]);
});
