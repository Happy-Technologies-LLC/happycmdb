// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

/**
 * HAP-3637: the published CycloneDX 1.7 JSON schema (vendored in `schemas/cyclonedx-1.7/`, copied into `dist` by
 * scripts/copy-assets.cjs), compiled once when the server loads, so a build without the files or without `ajv` does
 * not start.
 *
 * `uniqueItems` is replaced: Ajv's compares every pair of an array's members deeply, on the request thread, so one
 * valid upload could stall the process. This one gives each JSON value an integer id, equal exactly when JSON Schema
 * calls two values equal, and computes it once per validation, however deeply the value is nested.
 */
import { readFileSync } from 'fs';
import { join } from 'path';

import { Ajv } from 'ajv';
import addFormats from 'ajv-formats';

import type { MlBomDocument } from './ml-bom-import';

const load = (name: string): object =>
  JSON.parse(readFileSync(join(__dirname, '../schemas/cyclonedx-1.7', `${name}.schema.json`), 'utf8')) as object;

/** An array's id, and whether its members all differ. */
interface ArrayIds { id: number; distinct: boolean }

/** The ids of one validation. `onVisit` is called once for each value an id is computed for. */
function valueIds(onVisit: () => void): (array: unknown[]) => ArrayIds {
  // Keyed by kind and content: `s`tring, `n`umber, `l`iteral (true, false, null), `[` array and `{` object, the last
  // two spelled with their members' ids, so no two unequal values share a key. The kind also keeps every key from
  // being a number or an integer-like string, which V8 hashes without a secret seed.
  const ids = new Map<string, number>();
  // Arrays only: a validation reaches values only by walking down from an array, so whatever an object holds is walked
  // again only through an array above it, and the walk stops at the first one remembered here.
  const arrays = new WeakMap<unknown[], ArrayIds>();

  const intern = (key: string): number => {
    let id = ids.get(key);
    if (id === undefined) {
      id = ids.size;
      ids.set(key, id);
    }
    return id;
  };
  const idOf = (value: unknown): number => {
    if (Array.isArray(value)) {
      return arrayIds(value).id;
    }
    onVisit();
    if (value !== null && typeof value === 'object') {
      const record = value as Record<string, unknown>;
      return intern(`{${Object.keys(record).sort().map(key => `${intern(`s${key}`)}:${idOf(record[key])}`).join()}`);
    }
    // `String` spells 1.0 as 1 and -0 as 0, and no two other numbers alike.
    return intern(`${typeof value === 'string' ? 's' : typeof value === 'number' ? 'n' : 'l'}${String(value)}`);
  };
  const arrayIds = (array: unknown[]): ArrayIds => {
    let known = arrays.get(array);
    if (known === undefined) {
      onVisit();
      const members = array.map(idOf);
      const id = intern(`[${members.join()}`);
      members.sort((a, b) => a - b);
      known = { id, distinct: members.every((member, i) => member !== members[i - 1]) };
      arrays.set(array, known);
    }
    return known;
  };
  return arrayIds;
}

/**
 * `schema`, which may reference the vendored CycloneDX files, as a validator whose `uniqueItems` is linear in the size
 * of the document. `onVisit` observes that work.
 */
export function compileBomSchema<T>(schema: object, onVisit: () => void = () => undefined): (data: unknown) => data is T {
  // Ids per document being validated (Ajv's `rootData`), dropped with the validation.
  const validations = new WeakMap<object, (array: unknown[]) => ArrayIds>();
  // strict: false, because the published schema carries annotation keywords (meta:enum, deprecated) Ajv does not know.
  const ajv = new Ajv({ strict: false, allErrors: false });
  ajv.removeKeyword('uniqueItems');
  ajv.addKeyword({
    keyword: 'uniqueItems',
    type: 'array',
    schemaType: 'boolean',
    errors: false,
    validate: (unique: boolean, data: unknown[], _parentSchema, context) => {
      if (!unique) {
        return true;
      }
      const document = context.rootData as object;
      let arrayIds = validations.get(document);
      if (arrayIds === undefined) {
        arrayIds = valueIds(onVisit);
        validations.set(document, arrayIds);
      }
      return arrayIds(data).distinct;
    },
  });
  addFormats(ajv);
  // Not in ajv-formats; the import reads no field that carries them.
  ajv.addFormat('idn-email', true);
  ajv.addFormat('iri-reference', true);
  for (const name of ['spdx', 'jsf-0.82', 'cryptography-defs']) {
    ajv.addSchema(load(name));
  }
  const validate = ajv.compile<T>(schema);
  return (data: unknown): data is T => {
    try {
      return validate(data);
    } finally {
      validations.delete(data as object);
    }
  };
}

/** The schema leaves `specVersion` a free string: the caller checks it is exactly "1.7". */
export const isCycloneDx17 = compileBomSchema<MlBomDocument>(load('bom-1.7'));
