// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

/**
 * HAP-3637: the GraphQL `CIType` enum is the type of `createCI` input, of the CI filters and of the stored CI's `_type`.
 * A source-owned class missing from it fails GraphQL validation before a resolver can answer `source_owned`, and a
 * stored CI of that class cannot serialize.
 */
import { SOURCE_OWNED_CI_TYPES } from '@cmdb/common';
import { GraphQLEnumType, buildSchema, parse, validate } from 'graphql';
import { itilTypeDefs } from '../schema/itil.schema';
import { typeDefs } from '../schema/typeDefs';

const upperSnake = (cls: string) => cls.toUpperCase().replace(/-/g, '_');
const schema = buildSchema(`${typeDefs}\n${itilTypeDefs}`);
/** The seven AI classes spelled out, so a class dropped from SOURCE_OWNED_CI_TYPES cannot also drop out of the cases. */
const AI_CLASSES = ['AGENT_RELEASE', 'AI_MODEL', 'CELL', 'AI_DEPLOYMENT', 'AI_AGENT', 'MCP_SERVER', 'AI_DATASET'];

describe('GraphQL CIType enum', () => {
  it('has an upper-snake value for every source-owned class', () => {
    const values = (schema.getType('CIType') as GraphQLEnumType).getValues().map(v => v.name);
    expect(SOURCE_OWNED_CI_TYPES.map(upperSnake).filter(value => !values.includes(value))).toEqual([]);
    expect(SOURCE_OWNED_CI_TYPES.map(upperSnake).sort()).toEqual([...AI_CLASSES].sort());
  });

  it.each(AI_CLASSES)('has the source-owned class %s', value => {
    const enumType = schema.getType('CIType') as GraphQLEnumType;
    expect(enumType.getValues().map(v => v.name)).toContain(value);
  });

  it.each(AI_CLASSES)('accepts %s in a createCI mutation, a CI filter and the ITIL ciType argument', value => {
    const documents = [
      `mutation { createCI(input: {_name: "x", _type: ${value}}) { _id } }`,
      `{ getCIs(filter: {_type: ${value}}) { _id _type } }`,
      `{ searchCIs(query: "x", filter: {_type: ${value}}) { _id } }`,
      `{ configurationItems(ciType: ${value}) { __typename } }`,
    ];
    for (const document of documents) expect(validate(schema, parse(document)).map(e => e.message)).toEqual([]);
  });

  it('rejects a class that is not in the enum', () => {
    expect(validate(schema, parse('{ getCIs(filter: {_type: AI_UNKNOWN}) { _id } }')).map(e => e.message))
      .toEqual([expect.stringContaining('"AI_UNKNOWN"')]);
  });
});
