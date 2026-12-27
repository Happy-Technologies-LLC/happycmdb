// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

/**
 * HAP-3637: the published CycloneDX 1.7 JSON schema (vendored in `schemas/cyclonedx-1.7/`, copied into `dist` by
 * scripts/copy-assets.cjs), compiled once when the server loads, so a build without the files or without `ajv` does
 * not start.
 */
import { readFileSync } from 'fs';
import { join } from 'path';

import { Ajv } from 'ajv';
import addFormats from 'ajv-formats';

import type { MlBomDocument } from './ml-bom-import';

const load = (name: string): object =>
  JSON.parse(readFileSync(join(__dirname, '../schemas/cyclonedx-1.7', `${name}.schema.json`), 'utf8')) as object;

// strict: false, because the published schema carries annotation keywords (meta:enum, deprecated) Ajv does not know.
const ajv = new Ajv({ strict: false, allErrors: false });
addFormats(ajv);
// Not in ajv-formats; the import reads no field that carries them.
ajv.addFormat('idn-email', true);
ajv.addFormat('iri-reference', true);
for (const name of ['spdx', 'jsf-0.82', 'cryptography-defs']) {
  ajv.addSchema(load(name));
}

/** The schema leaves `specVersion` a free string: the caller checks it is exactly "1.7". */
export const isCycloneDx17 = ajv.compile<MlBomDocument>(load('bom-1.7'));
