# AI Asset Classes: Backstage AiResource Comparison

**Status: Proposed.** **Scope: comparison note only, no data-model change.**

| | |
|---|---|
| Linear | HAP-3320 |
| Date | 2026-12-05 |
| HappyCMDB base | origin/main `0582b61b7626c24bc9a032a3dae006a14a9fb085` |
| Backstage source | backstage/backstage `master` at `235b9cd3cc64f73c077eb58aedc2fb17afe50180` (committed 2026-12-05T00:41:35Z) |
| Founder ruling | Operator decision 2026-12-04: step 5 only, a comparison note. Steps 1-4 change the data model and stay reserved. |

Labels: **Observed** means the file was read at the sha above on both sides of the row. **Inferred** means one side was not read, or the conclusion is a judgement. Nothing on this page is decided.

This note does not reopen the rejected Backstage adoption (HAP-123, 2026-11-28) and creates no second catalog authority. HappyCMDB stays the only catalog authority. The note reads a published schema and records which of its patterns could be reused as ideas. HAP-123, Vision Root D4 and D17 were not readable from the authoring lane, so their content is **Inferred** from the HAP-3320 text.

## Backstage files read

All paths are in `backstage/backstage` at `235b9cd3cc64f73c077eb58aedc2fb17afe50180`:

- `packages/catalog-model/src/schema/kinds/AiResource.v1alpha1.schema.json` (default shape, 67 lines)
- `packages/catalog-model/src/schema/kinds/AiResource.v1alpha1.skill.schema.json` (123 lines)
- `packages/catalog-model/src/schema/kinds/AiResource.v1alpha1.rule.schema.json` (87 lines)
- `packages/catalog-model/src/schema/kinds/AiResource.v1alpha1.plugin.schema.json` (82 lines)
- `packages/catalog-model/src/schema/kinds/AiResource.v1alpha1.marketplace.schema.json` (82 lines)
- `packages/catalog-model/src/kinds/AiResourceEntityV1alpha1.ts` (385 lines; the TypeScript interfaces and the `@remarks` on content storage at lines 30-36)

The schemas `$ref` a base `Entity` schema that was not read. Envelope fields (`apiVersion`, `kind`, `metadata.*`) are taken only from the schemas' `allOf` blocks and `examples`.

What the Backstage kind is: the schema description reads "contextual information consumed by AI coding tools, such as skills and rules". It catalogs skills, rules, plugins and marketplaces. It has no model, weights, dataset, MCP server or deployment field. The entity does not hold content: per the `@remarks` in `AiResourceEntityV1alpha1.ts`, the source file is referenced through the standard `backstage.io/source-location` annotation.

## What exists

HAP-1442 ("AAI S1") already defines four AI CI classes. They are source-owned: only `AISyncWriter` writes them, and the Neo4jClient write paths refuse them with `SourceOwnedError` (`packages/common/src/types/ci.types.ts:70-102`). `SOURCE_OWNED_CI_TYPES` at `packages/common/src/types/ci.types.ts:81` lists exactly these four. All rows **Observed**.

| Class | Natural key | Stored attributes written today | Relationships | Stream and authoritative source |
|---|---|---|---|---|
| `agent-release` | `release_digest` (`ai-sync-writer.ts:47-52`) | `release_digest`, `version`, `release_status`, `signed_by`, `signed_at`, `config_digest`, `instructions_digest`, `skill_digests`, `c4_as_of` (`c4-release-sync.ts:104-108`) | `USES` to `ai-model` (`ci.types.ts:157`; `c4-release-sync.ts:120`) | `c4_releases`, `happylab-c4` (`ai-sync-writer.ts:40-41`) |
| `ai-model` | `model_id` + `profile` (`ai-sync-writer.ts:47-52`) | `model_id`, `profile`, `c4_as_of`, create-only `first_seen_release` (`c4-release-sync.ts:115-117`) | target of `USES` from `agent-release` | `c4_releases`, `happylab-c4` (`ai-sync-writer.ts:40-41`) |
| `cell` | `cell_id` (`ai-sync-writer.ts:47-52`) | Natural key only. No producer in `packages/` writes this class (see below). | none declared (`ai-sync-writer.ts:42`) | `c8_cells`, `hivecell-c8` (`ai-sync-writer.ts:42`) |
| `ai-deployment` | `cell_id` + `release_digest` (`ai-sync-writer.ts:47-52`) | Natural key only. No producer in `packages/` writes this class (see below). | `INSTANCE_OF` to `agent-release` (`ci.types.ts:176`); the stream declares no links (`ai-sync-writer.ts:43`) | `c8_admissions`, `hivecell-c8` (`ai-sync-writer.ts:43`) |

Common to all four: the writer adds `authoritative_source` and optionally `lifecycle` (`live` or `retired`, `ci.types.ts:92`) to the properties (`ai-sync-writer.ts:92-93`); `name` and the CI base fields come from the generic CI shape (`ci.types.ts:15-38`).

Only the `c4_releases` stream has a producer in this tree: `packages/discovery-engine/src/ai-sync/` holds `c4-client.ts` and `c4-release-sync.ts` only. A repo search for `c8_cells` and `c8_admissions` in `packages/*.ts` finds the writer, the cursor type (`ai-sync-cursors.ts:11`) and one test. **Observed.** The `cell` and `ai-deployment` classes therefore have a write route and a natural key, but no code in this tree that fills their attributes. Whether another repository does so is not known to this note.

Not present, **Observed** by repo search at the base sha: a CI class for an MCP server or a dataset; CycloneDX or ML-BOM support (no hits outside lockfiles); an MCP discovery reader; an A2A Agent Card reader. `packages/ai-discovery` is LLM-based infrastructure discovery, "built, not wired" (`README.md:24`), not AI-asset inventory.

## Field comparison

One row per Backstage `AiResource` field. The Backstage column names the schema where the field occurs. "HappyCMDB today" names the attribute that carries it, or says "none". Backstage side is **Observed** for every row (read at the sha above). The row label reflects the HappyCMDB side and the strength of the match.

| Backstage field (schema) | HappyCMDB today | Label |
|---|---|---|
| `metadata.name`, `metadata.description` (envelope, from schema `examples`; base `Entity` schema not read) | CI `name` (`ci.types.ts:21`). No description attribute on the four classes. | Inferred (envelope not read) |
| `spec.type` (all schemas; examples `skill`, `rule`; enums `skill`, `rule`, `plugin`, `marketplace`) | The CI class: `ci_type` is one of the four source-owned values. No class corresponds to skill, rule, plugin or marketplace. | Observed |
| `spec.lifecycle` (all; examples `experimental`, `production`, `deprecated`) | `lifecycle`, but only `live` or `retired` (`ci.types.ts:92`). Different vocabulary and no pre-production or deprecated state. | Observed |
| `spec.owner` (all; required) | none. The CI base shape has no owner (`ci.types.ts:15-38`). `OWNED_BY` exists as a relationship type (`ci.types.ts:158`) but no AI stream declares it (`ai-sync-writer.ts:40-43`). | Observed |
| `spec.system` (all; optional) | none. `PART_OF` exists (`ci.types.ts:159`), not declared by any AI stream. | Observed |
| `spec.disciplines` (rule, skill) | none | Observed |
| `spec.category` (rule) | none | Observed |
| `spec.rationale` (rule) | none | Observed |
| `spec.categories` (skill) | none | Observed |
| `spec.agents` (skill; tools the skill is designed for) | none | Observed |
| `spec.dependsOn` (skill; references to other AiResources) | none between skills. `DEPENDS_ON` exists generically (`ci.types.ts:154`); the AI streams declare only `USES` release to model (`ai-sync-writer.ts:41`). | Observed |
| `spec.allowedTools` (skill; agentskills.io string) | none | Observed |
| `spec.license` (skill) | none | Observed |
| `spec.compatibility` (skill; max length 500) | none | Observed |
| `spec.skills` (plugin; references to skills) | Partial: `agent-release.skill_digests` holds digests, not references to catalog entities (`c4-release-sync.ts:108`). There is no skill CI to point at. | Observed |
| `spec.plugins` (marketplace; references to plugins) | none | Observed |
| `spec.version` (plugin, marketplace) | Partial: `agent-release.version` (`c4-release-sync.ts:106`) versions a release, not a plugin or marketplace. | Observed |
| `backstage.io/source-location` annotation (not a spec field; named in `AiResourceEntityV1alpha1.ts:35`) | none. `agent-release` stores `config_digest`, `instructions_digest` and `skill_digests` (`c4-release-sync.ts:107-108`): content digests, no location. | Observed |

Reading the table: Backstage models the context an agent consumes (skills, rules, plugins). HappyCMDB's four classes model what a release pins and where it runs. The overlap is thin: `lifecycle`, `version`, and a digest-versus-reference mismatch on skills. Backstage has no counterpart for `ai-model`, `cell` or `ai-deployment`.

### CycloneDX recommended minimum (not a Backstage field)

HAP-3320 cites a CycloneDX 1.7 recommended minimum for a model of five items. The CycloneDX source was not read for this note, so the list and every row below are **Inferred** from the issue text.

| CycloneDX item | HappyCMDB today | Label |
|---|---|---|
| model id | `ai-model.model_id` (`c4-release-sync.ts:116`) | Inferred (CycloneDX side not read) |
| version | none on `ai-model`; `profile` is the other key part (`ai-sync-writer.ts:49`). `agent-release.version` is a release version. Would be a new attribute. | Inferred |
| weights hash | none. Would be a new attribute. | Inferred |
| framework | none. Would be a new attribute. | Inferred |
| inference runtime | none. Would be a new attribute. | Inferred |

## Pattern harvest

None of this is adopted or decided. It lists what could inform the reserved MCP-server and dataset class questions.

Could inform a future class design (**Inferred**, judgement):

- **One kind, a `type` discriminator, one schema per type.** Backstage keeps a shared base (`type`, `lifecycle`, `owner`, `system`) and a per-type schema with its own required fields. HappyCMDB already discriminates by class; the pattern suggests a small shared attribute base for any new AI class instead of per-class ad hoc fields.
- **Required-field discipline per type.** The rule schema requires `category` and `rationale`; the plugin schema requires `skills`. A future MCP-server or dataset class could name its required attributes in the same way as `NATURAL_KEYS` does for the existing four (`ai-sync-writer.ts:46-52`).
- **Owner and parent system as first-class fields.** Backstage requires `owner` and offers `system`. The four existing classes carry neither. A reserved question below asks whether new classes should.
- **Metadata by reference, content outside the record.** Backstage keeps skill and rule content out of the entity and points at it. HappyCMDB's digest fields already follow the same idea for release content.
- **Reference lists as relationships.** `skills`, `plugins` and `dependsOn` are entity reference lists. In HappyCMDB these would be relationships with evidence (`USES`, `DEPENDS_ON`) and so reuse the receipt and currentness design of HAP-171 (`doc-site/docs/architecture/system-overview.md:161-201`), not stored arrays.

Must not be adopted:

- **A second catalog.** No Backstage catalog, `AiResource` entity store, or entity kind owned outside HappyCMDB. HappyCMDB is the only catalog authority.
- **Backstage entity references as identity.** The `airesource:default/name` reference form (plugin and marketplace schema examples) would become a second identity space. HappyCMDB identity stays organization, class and natural key, with incarnation ids.
- **Hand-authored catalog files as the write path.** Source-owned classes are written only by `AISyncWriter`; a YAML-registered path would bypass `SourceOwnedError`.
- **Backstage lifecycle values as the status model.** `experimental`, `production` and `deprecated` do not map onto `live` and `retired` without a decision; do not alias them.

This note does not reopen the rejected Backstage adoption and creates no second catalog authority.

## Premise corrections

1. **HAP-2024 and HAP-171 are not CI-class designs.** HAP-3320 step 5 says to compare against "the HAP-2024 and HAP-171 CI classes". In `doc-site/docs/architecture/system-overview.md`, HAP-171 is "Evidence-qualified relationships and impact" (Proposed, lines 161-201) and HAP-2024 is the idea-intake table (lines 279-289). **Observed.** The AI-asset CI classes are the HAP-1442 ones in the "What exists" table. This note compares against them, and against the HAP-171 evidence fields (receipt, currentness, coverage) where a relationship question arises.
2. **AI assets as CIs is partly built.** Four classes are already source-owned (`ci.types.ts:81`), with a journaled single writer and a refusal on every other write path. Only the release and model half has a producer in this tree; the cell and deployment half has a write route and no producer. **Observed.**
3. **Backstage `AiResource` does not cover models.** It catalogs skills, rules, plugins and marketplaces. It is not an ML-BOM-like record. **Observed.**
4. **`cap-cost-value` is not in this tree.** The issue mentions it; a repo-wide text search finds no occurrence at the base sha. **Observed** absence; what the issue means by it is **Inferred**.

## Reserved questions

All reserved, none decided. These are the data-model questions behind HAP-3320 steps 1-4, each with a recommended default for the decision-maker to accept or overrule.

1. **Which new classes, if any?** MCP server, dataset, and skill or rule. Reserved. Recommended default: add none until a producer for the existing `cell` and `ai-deployment` classes exists; if one is added, make it source-owned like the four, with a stated natural key and stream.
2. **Do the AI classes get `owner` and a parent system?** Reserved. Recommended default: express ownership as an `OWNED_BY` relationship with a receipt, not a free-text attribute, so it reuses HAP-171 evidence.
3. **ML-BOM (CycloneDX) import and export?** Reserved. Recommended default: export first, read-only, from existing attributes; do not import into source-owned classes. Add `ai-model` attributes (version, weights hash, framework, inference runtime) only after reading the CycloneDX specification and confirming the field names.
4. **MCP server and A2A Agent Card discovery?** Reserved. Recommended default: treat as a new stream with its own authoritative source and `static_observed` receipts; never as a Backstage-style registered entity.
5. **Links to HIVE receipts?** Reserved. Recommended default: reference HIVE receipt identifiers from relationship evidence receipts (HAP-2029) rather than copying receipt content into CIs.
