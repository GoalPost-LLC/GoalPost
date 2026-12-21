# Architecture Decision Records — GoalPost

## ADR-001: Graph-First Data Model with Neo4j

**Decision:** GoalPost uses Neo4j as its primary and only database. All entities are nodes, all relationships are edges. No relational database.

**Implication:** Every feature must be modeled as nodes and relationships. Queries are Cypher, not SQL. The GraphQL layer uses `@neo4j/graphql` for automatic Cypher generation with `@authorization` directives.

**Why:** GoalPost's core value proposition is relational depth — connections between people, pulses, and resonances. A graph database makes these traversals natural and performant. The ontology (LifeSensors, FieldContexts, Pulses, Resonances) maps directly to graph structures.

---

## ADR-002: Pulse-First Architecture

**Decision:** All user contributions are modeled as Pulses (subtypes of FieldPulse). Goals, resources, stories, care points, and core values are all pulse types, not separate entity hierarchies.

**Rules:**

- Every pulse has: id, title, content, intensity, createdAt, createdBy
- Pulse types add specialized fields (e.g., GoalPulse adds status and horizon)
- Pulses live within FieldContexts, which live within Spaces
- Access to a pulse is determined by its FieldContext's parent Space

**Why:** Unifying everything as pulses enables the resonance system to find connections across all contribution types. A goal can resonate with a care point, a resource can connect to a story.

---

## ADR-003: Space-Based Privacy Model

**Decision:** Privacy is enforced through Spaces (MeSpace for personal, WeSpace for collaborative). There are no global roles or permissions — access flows from Space ownership/membership through FieldContexts to Pulses.

**Rules:**

- MeSpace: only owner can access (enforced by GraphQL `@authorization`)
- WeSpace: owner + members can access (role determines write vs. read)
- FieldContext: inherits from parent Space
- Pulses: inherit from parent FieldContext
- Person profiles: readable by any authenticated user

**Why:** GoalPost prioritizes user data sovereignty. The Space model gives users explicit control over who sees their content, without requiring a complex permission matrix.

---

## ADR-004: AI-Powered Resonance Discovery with Human-in-the-Loop

**Decision:** Semantic connections between pulses are discovered by AI (vector similarity + LLM analysis) but require human review before becoming established.

**Rules:**

- All pulses and conversation chunks get vector embeddings (OpenAI text-embedding-3-small, 1536 dims)
- Daily background job finds similar pulse clusters via cosine similarity
- LLM analyzes clusters and proposes ResonanceLinks with confidence scores and evidence
- Links are created with status `pending`
- Users must confirm, edit, or reject each link

**Why:** Pure AI-generated connections lack the nuance of human understanding. The human-in-the-loop model ensures connections are meaningful and respects user agency. The AI handles scale (finding candidates across thousands of pulses), humans handle quality.

---

## ADR-005: Next.js Full-Stack with API Routes

**Decision:** GoalPost is a single Next.js application handling both frontend rendering and backend API. No separate backend service.

**Stack:**

- Next.js App Router for pages and API routes
- GraphQL (GraphQL Yoga) served from `/api/graphql`
- REST endpoints for specialized operations (`/api/chat`, `/api/pulse`, `/api/resonance`, etc.)
- Background jobs run as Vercel Cron Jobs hitting API route handlers

**Why:** Simplicity for a small team. One deployment, one codebase, shared types. No separate worker process — Vercel Cron Jobs invoke API routes on a schedule.

---

## ADR-006: Multi-Label Node Strategy

**Decision:** Neo4j nodes use multiple labels for type hierarchy. E.g., a GoalPulse has labels `["FieldPulse", "GoalPulse"]`, a MeSpace has `["Space", "MeSpace"]`.

**Rules:**

- Base label always present (FieldPulse, Space, Person)
- Subtype label added for specialization
- GraphQL interface types map to base labels
- Concrete types map to subtype labels
- Constraints applied to base labels (e.g., `FieldPulse.id IS UNIQUE`)

**Why:** Enables querying all pulses generically (`MATCH (p:FieldPulse)`) or by type (`MATCH (p:GoalPulse)`). The `@neo4j/graphql` library supports this via interface/implementation mapping.

---

## ADR-007: Three AI Assistant Modes

**Decision:** The AI assistant supports three interaction modes: Standard (direct answers), Aiden (assumption-questioning), and Braider (presence-holding). Mode is a runtime toggle, not a permanent setting.

**Rules:**

- System prompts are the single source of truth (`src/lib/simulation/system-prompts.ts`)
- All tools are available in all modes — the system prompt directs how they're used
- Mode can be switched at any time via API parameter
- Current mode managed by singleton (dev) — future: session/DB storage for multi-user

**Why:** Different interaction needs require different AI behaviors. Looking up a person needs efficiency (Standard). Exploring a complex question needs depth (Aiden). Processing grief needs companionship (Braider).

---

## ADR-008: Background Jobs via Vercel Cron Jobs

**Decision:** Embedding generation, person enrichment, and resonance discovery run as scheduled background jobs via Vercel Cron Jobs, which invoke Next.js API route handlers on a configured schedule.

**Jobs:**

- Pulse Processing: triggered on pulse creation (or batched), generates embeddings
- Person Enrichment: triggered after pulse processing, updates profile with extracted themes
- Resonance Discovery: daily cron schedule, finds semantic connections

**Why:** Vercel Cron Jobs eliminate the need for a separate worker process, Redis instance, or BullMQ queue. Jobs are defined in `vercel.json` and hit API routes directly — simpler infrastructure, no additional services to manage, and scales with the Vercel deployment.

**Amendment (GOAL-347) — scheduling on non-production environments:** Vercel Cron fires **only against a project's production deployment**. `goal-post` is a single Vercel project whose production target is `main` → goalpost.earth, so the `crons` block in `vercel.json` never reaches `dev.goalpost.earth` or `demo.goalpost.earth`. Every job declared there is therefore a no-op on those environments — the nightly resonance sweep had never executed on demo at all, leaving six Spaces with zero embedded pulses and, because an un-embedded pulse is invisible to vector search, no resonance at all.

The three options were: promote demo to a production target, invoke the routes manually, or drive them from an external scheduler. Promotion is not available — one project has one production target, and it belongs to `main`. Manual invocation is not a schedule. So:

- **Production** stays on `vercel.json`.
- **dev and demo** are driven by GitHub Actions `schedule:` workflows that call the same routes with the same `Authorization: Bearer <CRON_SECRET>` header:
  - `.github/workflows/drain-queues.yml` — the every-5-minutes queue workers (GOAL-292, GOAL-326).
  - `.github/workflows/nightly-resonance.yml` — the midnight resonance sweep (GOAL-347).
- An environment must appear in exactly one of the two mechanisms. Adding production to a workflow would run every job twice.

Consequences to design around:

- GitHub `schedule:` ticks are **best-effort** (measured 19–94 minutes late on this repo). Fine for a nightly sweep; not a latency guarantee, which is why the queues also kick their worker at enqueue time (`src/lib/jobs/kick-queue-worker.ts`).
- A `schedule:` trigger only fires from the **default branch**, so a workflow edited on `dev`/`demo` does nothing until merged to `main`.
- GitHub disables scheduled workflows after 60 days of repo inactivity.
- Every scheduled route must be **fail-closed** on `CRON_SECRET` — these routes drive model spend and write across Spaces, so an unset secret must not leave them anonymously triggerable.
- A scheduled route must **budget itself under `maxDuration`** and report progress rather than run until the platform kills it. See ADR-008a.

---

## ADR-008a: Scheduled Sweeps Are Budgeted and Resumable

**Decision:** A scheduled job that fans out over the whole graph runs against an explicit wall-clock deadline, stops cleanly when the budget is spent, and orders its work so the next run continues where the last one stopped. Stopping early is a **success**, not a failure.

**Rules:**

- The route sets a budget below `maxDuration` (currently 270s of 300s) so it always has room to serialize a report.
- Work units check the deadline at the finest granularity that is expensive — for resonance discovery, per pulse, since one pulse is a vector search plus an LLM analysis.
- Fan-out is ordered **least-recently-processed first**, persisted in the graph (`:ResonanceSweepState {spaceId, lastSweptAt}`). A unit that throws is still stamped, or a permanently-failing one starves everything behind it.
- The response reports what remains (`complete`, `spacesSwept/spacesTotal`, per-phase `remaining`) so an operator can watch a backlog converge instead of guessing.
- **Fan-out runs concurrently at the unit the guards can tolerate, and no finer** (GOAL-376). The resonance sweep overlaps **Spaces** (`RESONANCE_SWEEP_CONCURRENCY`, default 4) but never pulses within a field: the suggestion write is read-then-create, so a field must stay single-writer. A budget alone cannot fix a fan-out whose per-unit cost is remote latency — it only rations a fixed capacity. Measured on demo, a serial pass landed 11–14 LLM analyses a night and covered 1 Space of 19, leaving 10 Spaces never swept.
- **Background analysis does not run on the assistant's model.** `getAnalysisProvider()` resolves `OPENAI_ANALYSIS_MODEL` (default `gpt-4o-mini`), not `getAssistantModelId()`. A reasoning model spends ~2,100 completion tokens and ~20s on a judgement the prompt has already narrowed to a handful of candidates, and in a budgeted sweep per-call latency *is* the coverage ceiling.

**Why:** The prior sweep had no budget and no cursor: it fanned out over every Space with an LLM call per pulse and simply ran until the platform killed it at 300s. Because it re-enumerated Spaces in the same order every time, it would die at the same point every time — the Spaces behind that point never swept even once — and the caller got a bare 504 that discarded the counts for the phases that HAD succeeded. (On demo the question never even arose: the route was never invoked at all, which is the bug GOAL-347 opened on. The cost profile is what made the fix more than a scheduling change: the very first successful run is the most expensive one the sweep will ever do.) A deadline turns the kill into a clean stop; the ordering turns the clean stop into forward progress.

---

## ADR-009: Sentence-Based Conversation Chunking

**Decision:** Conversations with the AI assistant are split into sentence-level chunks, each stored as a `ConversationChunk` node with its own vector embedding.

**Rules:**

- Each sentence is a separate chunk (~3 sentences per chunk for batching)
- Chunks are linked to the pulse they were captured from (`HAS_CHUNK`)
- Chunk embeddings enable fine-grained semantic search
- Pulse embedding is a composite of pulse content + all linked chunk embeddings

**Why:** Sentence-level granularity enables finding specific moments in conversations, not just whole pulses. A pulse about grief might have individual chunks about different aspects of loss, each searchable independently.

---

## ADR-010: GraphQL Authorization via JWT Directives

**Decision:** Access control is enforced at the GraphQL schema level using `@authorization` directives that reference `$jwt.user.id`. No separate middleware layer.

**Rules:**

- Every type with privacy requirements has `@authorization(filter: [...])` directives
- Filters check ownership (`OWNS` relationship) and/or membership (`HAS_MEMBER` chain)
- `@private` fields (password, tokens) are excluded from all queries
- Computed fields use `@cypher` directives for complex access patterns
- **Prefer a TYPE-level filter over a field-level one.** `@neo4j/graphql` v6
  expands a field-level `@authorization` filter once per gated field **in the
  selection set**, with no deduplication, and Neo4j's planning cost is
  super-linear in the resulting predicate count. The GOAL-275 Person PII rule,
  copied onto 14 fields, compiled to 348 `EXISTS` and took ~31 s to *plan* —
  past the 60 s `maxDuration` on `/api/graphql`. A type-level filter is emitted
  exactly once no matter how many fields are selected. When a subset of a
  node's fields needs gating, put that subset on its own type over the same
  `@node(labels:)` (locked down with `@query(read: false, aggregate: false)` and
  `@mutation(operations: [])`) and reach it from the open type via a `@cypher`
  field — see `Person.privateProfile` → `PersonPrivateProfile`.
- **Do not put a `@cypher` field inside an `@authorization` filter** — with one
  measured exception, below. The library emits it as
  `MATCH (n) CALL { … } WITH * WHERE <your where>`, and Neo4j will not push a
  predicate below a `CALL` subquery, so the gate runs for every node of that
  label instead of the one the caller asked for (measured: 168 → 146,453 dbHits
  on a single-row lookup). Declarative filters inline into the `WHERE` and keep
  the index seek. Re-confirmed on the space-visibility rule (GOAL-373), where
  the same technique was prototyped on `FieldContext` and `GoalPulse` and
  rejected on measurement:

  | single-row lookup      | declarative | `@cypher` gate | rows into `CALL` |
  | ---------------------- | ----------- | -------------- | ---------------- |
  | `fieldContexts(id_EQ)` | 19 dbHits   | 2,146          | 1 → 238          |
  | `goalPulses(id_EQ)`    | 22 dbHits   | 14,761         | 1 → 1,169        |

  238 and 1,169 are exactly the label counts on that fixture: the gate ran once
  per node in the database. `PersonPrivateProfile` escapes this only because it
  has **no root query** — there is no caller `where` to be stranded below the
  `CALL`. "Does this type have a root query?" is the test for whether the
  technique is available at all.

  **The exception (GOAL-372), and its exact condition.** The rule above is
  really about *which rows reach the CALL*, not about `@cypher` as such. It is
  safe to filter on a `@cypher` Boolean when — and only when — the type carries
  `@query(read: false, aggregate: false)` **and** is reachable solely through a
  `@cypher` field on an already-resolved parent. Then the caller's own `where`
  has been applied on the initial MATCH before any CALL opens, and the gate runs
  once per selected parent rather than once per node of the label.

  `PersonPrivateProfile.callerCanRead` is the one place that holds today. It
  compacts the 5-branch GOAL-275 PII rule from ~29 nested `EXISTS` to 4:
  GET_PERSON_PROFILE 65 → 40 `EXISTS`, GET_LOGGED_IN_USER 45 → 20,
  GET_ALL_ME_SPACES 77 → 27, with the emitted Cypher 13–36% shorter. On dev
  data, an unbounded `people { privateProfile { email } }` over 639 Person nodes
  goes 14,439 → 10,744 dbHits (−26%). Same policy — checked over 7,668
  (caller, person) pairs on dev, 399 grants either way, zero disagreements.

  **Measure predicate count and dbHits, not milliseconds.** Cold planning
  (`replan=force`) improves ~18–35% on dev, but dev is a shared Aura instance
  and that figure did not reproduce for a second reviewer measuring the same
  statements. With a warm plan cache — production's normal state — both versions
  are 24–25 ms and indistinguishable. The justification for this exception is
  HEADROOM against predicate-count growth, which is the thing that actually went
  super-linear and blew the 60 s `maxDuration` at 302 `EXISTS` under GOAL-275.
  Do not quote a millisecond delta from this instance as if it were stable.

  **Prove the condition with PROFILE; never assume it.** The evidence that makes
  this an exception rather than a violation is: exactly 1 row enters the gate
  CALL, no `NodeByLabelScan` anywhere in the plan, and total dbHits within ~2× of
  the declarative form (measured 2 → 4 on a single-row lookup). Adding a root
  query to such a type, or reaching it any other way, silently turns the gate
  back into a label scan. Do not extend the trick to `FieldContext`, the pulse
  types, `SpaceMembership` or `WeSpace` on the strength of this note — those are
  top-level queryable, so the condition does not hold and each needs its own
  measurement first.

  Two costs to accept going in:
  - `@filterable(byValue: false)` cannot be used on the gate field.
    `@authorization` is validated against the same generated `…Where` input the
    client sees, so hiding the predicate from the client also hides it from the
    directive and the schema fails to build (`Field "callerCanRead_EQ" is not
    defined by type`). The gate's `_EQ` therefore stays on the public
    where-input, and **must be closed with a validation rule instead** —
    `createGateFieldGuardPlugin()` in `src/lib/graphql/gate-field-guard.ts`,
    wired in `apollo-server.ts`. Do not rely on the predicate simply not
    working: v6.6.4 emits a cypher-field filter without binding the variable it
    compares, so today it dies at Neo4j with `Variable 'var2' not defined`, and
    an upgrade that fixes that emission would silently make it live. Even live
    it is information-free — a Boolean about the CALLER'S OWN access, whose
    answer the caller can already read off the null/non-null projection — but
    the surface should be closed by design, not by library bug.
  - Label expressions (`(s:Space&(MeSpace|WeSpace))`) are risky inside these
    statements, because the library emits colon form (`this2:Space:MeSpace`) for
    sibling rules in the same query and Neo4j refuses to mix the two notations
    within one expression scope (two `EXISTS` blocks in one expression, one of
    each form → hard `SyntaxError`; two separate top-level `MATCH` clauses →
    accepted). The library's current emission falls on the safe side and the
    label-expression variant does run, so this is a preference, not a
    prohibition — but `WHERE (s:MeSpace OR s:WeSpace)` has no such dependency on
    where the library happens to put things.
- **To compact a multi-branch rule, collapse the TRAVERSAL, not the predicate —
  and an interface will not do it.** `@neo4j/graphql` expands an interface-typed
  relationship filter once per implementing type, so `space_SOME` over the
  `Space` interface emits `(:Space:MeSpace)` OR `(:Space:WeSpace)` —
  byte-identical to naming the two relationships by hand (measured GOAL-373: the
  emitted Cypher matched to the byte). A **concrete** type over the shared label
  (`SpaceAuthAnchor @node(labels: ["Space"])`) matches it once, which is what
  actually collapses the disjunction. Measured on a 210-context / 1,890-pulse /
  3-Space dev fixture, `CYPHER replan=force`:

  | shape                        | `FieldContext` single-row | `GET_ALL_PULSES` sub-query (post-trim docs) |
  | ---------------------------- | ------------------------- | ------------------------------------------- |
  | 4 branches (meSpace/weSpace) | 10 `EXISTS`, 19 dbHits    | 21 `EXISTS`, ~350 ms to plan                |
  | `Space` interface            | 10 `EXISTS` (identical)   | 21 `EXISTS` (identical)                     |
  | `SpaceAuthAnchor`            | 4 `EXISTS`, 12 dbHits     | 9 `EXISTS`, ~175 ms to plan                 |

  Such a type must be locked down as hard as `PersonPrivateProfile`:
  `@query(read: false, aggregate: false)`, `@mutation(operations: [])`,
  `nestedOperations: []`, and on every field pointing at it BOTH
  `@selectable(onRead: false, onAggregate: false)` **and** `aggregate: false` —
  `@selectable` alone leaves `<field>Aggregate` and `<field>Connection` on the
  parent object type, and the connection projects the anchored node. Give it the
  same `@authorization` filter anyway, and check the result against
  `printSchema`, not against the directive list.

**Why:** Declarative authorization at the schema level is harder to bypass than middleware. The `@neo4j/graphql` library automatically applies filters to every query, making it impossible to accidentally return unauthorized data.

---

## ADR-011: Canvas Views Share One Apollo Cache — Toggling Never Refetches

**Decision:** The canonical canvas surfaces (Dashboard View, Bloom Exploration) are pure visual transforms of the **same Apollo-cached data**. Flipping between them MUST be a zero-network frontend change. (The former Graph View was deprecated and removed; the same rule applied to it.)

**Rules:**

- All views consume the same Apollo queries (currently `GET_ALL_ME_SPACES` + `GET_ALL_WE_SPACES`) with `fetchPolicy: 'cache-first'`.
- Bloom Exploration is NOT allowed to fetch its own data. It is "native NVL rendering," not "native NVL fetching."
- New view modes must reuse the queries the first-mounted view already warmed.
- Loading skeletons may render only on a genuinely cold cache (first ever mount of any view).

**Why:** Toggling a view is a presentational concern. A second network round-trip on toggle produced confusing loading flashes and made the surfaces feel unrelated. Sharing the cache also keeps the views structurally honest — they show the same things, just differently.

**Where this bites if violated:**

- A view that issues its own REST call (e.g. an earlier draft of `BloomView` POSTing to `/api/graph/neighborhood`) will flash a loading state every time the user flips to it, even when the data is already in the cache.
- Different queries with overlapping fields create silent cache misses (Apollo keys by selection set). Reuse the canonical query names.

---

## ADR-012: NVL `layout: 'free'` Is Mandatory When Positions Are Pre-Computed

**Decision:** When the application computes `(x, y)` positions for NVL nodes (e.g. via `createClusteredFieldNodePositions`), the `InteractiveNvlWrapper` MUST be passed `nvlOptions: { layout: 'free' }`.

**Rules:**

- `GraphVisualizer` and `NvlCanvas` consumers that set per-node `x`/`y` always include `layout: 'free'` in `nvlOptions`.
- Forget this and NVL silently runs its default force-directed simulation, which **ignores your positions** and arranges nodes by physics — usually scattering unconnected nodes across an empty canvas.
- The post-mount auto-fit pattern (`nvlRef.fit(ids, { maxZoom })` deferred ~120ms) requires the layout to honor positions; otherwise `fit()` lands on whitespace and the canvas reads as blank.
- An `nvlRef.fit(...)` call belongs in a `useEffect` gated by a `hasInitialFitRef` so it runs exactly once per data load.

**Why:** NVL's default is force-directed because most callers ship relationships and want emergent layout. GoalPost's cluster layouts are deliberate (e.g. grouping spaces by visual proximity), so we override.

**Where this bites if violated:**

- "I see a blank canvas, did this break?" — the bubbles exist but are physics-scattered hundreds of pixels off-screen.
- The auto-fit zooms out trying to encompass scattered nodes, then snaps to `maxZoom` cap and lands on emptiness.

---

## ADR-013: Authenticated Client Fetches Use the Bearer-Token Dance, Not Just the Cookie

**Decision:** Any client-side `fetch` to a user-scoped REST route MUST attach `Authorization: Bearer <jwt>` resolved via `/api/auth/access-token` (with a `/api/auth/refresh-token` fallback). Cookie-only `credentials: 'include'` is not sufficient.

**Rules:**

- The canonical helper is `chatApiAuthHeaders` in `src/lib/simulation/conversation-thread-client.ts`. Reuse it (or inline the same dance) for any new REST fetch from the browser.
- The pattern: try `/api/auth/access-token` first; if not OK, try `/api/auth/refresh-token`; attach the resulting `accessToken` as `Authorization: Bearer <jwt>`. Cookie still goes along via `credentials: 'include'`.
- Server routes resolve identity through `resolveAuthenticatedUserId(req)` (`src/app/api/auth/utils.ts`), which accepts either transport — the cookie is the legacy path, the bearer is what Apollo refreshes against.
- Apollo Client traffic does NOT need this dance — Apollo manages its own refresh cycle. The rule applies only to hand-written `fetch` calls.
- Even better: avoid the REST fetch entirely and go through Apollo (see ADR-011).

**Why:** The `accessToken` cookie has a 30-minute lifetime. When it expires, the cookie is gone but the user's refresh token is still valid — Apollo silently refreshes and continues, but a raw `fetch` 401s. The bearer dance gives raw fetches the same refresh capability Apollo already has.

**Where this bites if violated:**

- Routes silently 401 after 30 minutes of activity. UI shows empty data, not an error chip, because the catch path swallows the 401.
- Symptom: "It worked yesterday but now shows nothing" — the cookie went stale, refresh wasn't attempted, the API returned 401.
- This bug has shown up at least twice (chat thread routes, Bloom neighborhood). Treat it as a recurring class.

---

## ADR-014: Doc Ingestion Uses a Dedicated Extraction Endpoint, Not the Chat Route

> **Superseded in part by ADR-018 (GOAL-292):** the endpoint no longer runs the
> pipeline inline — it enqueues, and a cron worker extracts. The "dedicated
> endpoint, not the chat route" decision below still holds.

**Decision:** Document ingestion runs through `POST /api/ingest/document/{presign,process}` — not through the existing `/api/chat/simulation` route. The process endpoint loads the blob + the FieldContext roster, invokes its own extraction model, and auto-executes the proposed write tool calls in a fresh ingest `ConversationThread`.

**Why:**

- **Model independence.** Extraction may use a reasoning model (Gemini multimodal for PDFs, OpenAI for text). The chat assistant is constrained to non-reasoning by Rule 6 (`kb/07-ai-assistant-ux.md`) and bounded by `stopWhen: stepCountIs(N)` (Rule 7). A separate route lets the extraction model evolve independently.
- **Failure containment.** A malformed extraction surfaces as a plain-text assistant turn in the ingest thread; it cannot leave the chat stream half-written.
- **Re-extraction.** "Re-extract on this Document" is a clean re-invocation of the same endpoint, not a re-injection of a synthesized user message into chat.

**Consequences:**

- The extraction model lives in its own factory entry, separate from `DEFAULT_ASSISTANT_MODEL` in `src/lib/llm/factory.ts`.
- The ingestion endpoint pre-loads the FieldContext roster server-side; the extraction model receives it inlined in its prompt and does not need read tools to discover what's in the context.
- The fresh ingest thread is forced to **default (Standard) mode** regardless of the user's prior assistant mode — Aiden and Braider are designed not to take action.

---

## ADR-015: Document Provenance via Document Node + Blob Storage + EXTRACTED_FROM Edges

**Decision:** Document ingestion creates a first-class `Document` node attached to the FieldContext via `HAS_DOCUMENT`, with the original file persisted in blob storage (AWS S3 in prod, in-memory store for dev/tests). Each entity extracted from the document carries an `EXTRACTED_FROM` edge back to the Document.

**Why:**

- **Re-extractability.** "Re-extract on this Document" requires the original file to still exist. Throwing it away after the chat turn forecloses on retry, prompt tuning, and model upgrades.
- **Audit answerable from the graph.** "Where did this Person come from?" is answered by following `EXTRACTED_FROM`, not by grepping chat threads or activity logs.
- **Avoids overloading Log.** `Log` records mutations, not file storage. Stuffing `documentId` / `blobUrl` into `Log.metadata` would couple two unrelated concepts and make "list all entities from this doc" awkward.

**Consequences:**

- Blob storage is now a first-class dependency in an otherwise Neo4j-only stack: new env vars (`AWS_*`, `INGEST_BLOB_BACKEND`), new failure modes, user-driven cleanup.
- `Document` has an `@authorization` directive that inherits from the parent Space — same pattern as `FieldContext`.
- `EXTRACTED_FROM` is load-bearing: removing or renaming it is a graph migration.
- Documents are **never auto-deleted**, even on full-rejection of extracted entities. Cleanup is user-driven via `deleteDocument`; the Document node and its blob drop together, but previously approved Persons and FieldPulses survive (their `EXTRACTED_FROM` edges drop with the Document). Because surviving pulses carry the document's durable download locator in `location` (GOAL-283/316), the delete transaction also nulls exactly those `location` values that parse to the deleted document's id and logs the clearing (GOAL-321); the download route sends browser navigations for an unresolvable document to `/document-unavailable` instead of a raw JSON 404.

## ADR-016: Extracted Organizations Are First-Class; Related People/Orgs Link via MENTIONED_IN (GOAL-298)

**Decision:** Document ingestion now captures **organizations** (groups, companies, cooperatives, institutions named in the document) as a first-class `Organization` node — labels `["Organization", "LifeSensor", "RelationalEntity"]`, attached to the FieldContext via `HAS_ORGANIZATION`. Separately, people and organizations the extractor identifies as *related to* a pulse (but not its author) are linked to that pulse via a new `MENTIONED_IN` edge. Authorship stays on `INITIATED_BY`.

**Why:**

- **Attribution + discovery.** Members need to find and connect with the people and organizations behind an article's resources and stories. Previously only the single pulse *author* (`INITIATED_BY`) was linked to a pulse; everyone else named was created as a context contact but left unconnected to the pulse they belonged to (the reported gap). Organizations weren't modelled at all — the extraction schema only knew persons and pulses, so orgs were silently dropped.
- **`MENTIONED_IN` ≠ authorship.** `INITIATED_BY` is single-valued (one credited author, read as `initiatedBy[0]`). "Related to / named in" is many-valued — one resource can name three people and a cooperative. Overloading `INITIATED_BY` couldn't express that; a distinct edge can.
- **First-class org, not Person-adjacent.** An organization is not a person. Modelling it as its own type (mirroring the migration's `Community:LifeSensor:RelationalEntity` shape) keeps queries and UI honest and leaves room for the Living-System / LifeSensor sub-class work.

**Consequences:**

- New GraphQL `Organization` type with a type-level context-reach READ gate (`contexts_SOME`, mirroring the PersonPulse branch) and `@mutation(operations: [])` — orgs are created server-side only, via the audited `create_organization` ingest tool. Not public (unlike Person/Community): an org in a private MeSpace stays space-scoped.
- New write tools `create_organization` + `link_entity_to_pulse` in `lib/chat/hitl.ts`; the ingest orchestrator resolves each link's endpoints by name/title from entities created earlier in the same run.
- The assistant's cypher-generator vocab (`schema-context.ts`) and the Bloom anchor/style map (`execute.ts`) learned `Organization` / `HAS_ORGANIZATION` / `MENTIONED_IN` — a new label/edge is invisible to the assistant until whitelisted (kb/07 Rule 9).
- **Deferred:** organizations carry no embedding / vector index yet (resonance is pulse↔pulse today), so semantic org discovery is a follow-up. Person embeddings for extracted non-author people are covered by the existing `discover-resonances` backfill.

## ADR-017: Nested FieldContexts Are a Pure Overlay; the Root Field Is the Resonance Scope (GOAL-295)

> **Amended by ADR-020:** the *manual* discovery sweep adds a cross-field pass
> within the Space. The nightly and on-upload within-field passes still treat
> the root field as the boundary.

**Decision:** FieldContexts can nest via a `HAS_SUBCONTEXT` self-relationship
(`(parent)-[:HAS_SUBCONTEXT]->(child)`), capped at 5 levels. The hierarchy is
a **pure overlay**: every context — nested or not — keeps its own direct
`(Space)-[:HAS_CONTEXT]->` edge. And resonance discovery treats the **root
field's whole subtree as one scope**: sub-contexts organize a growing field,
they never partition its resonance.

**Why:**

- **`HAS_CONTEXT` is the universal visibility anchor.** 40+ call sites —
  every `@authorization` filter, `viewablePulsePredicate`,
  `accessible-contexts`, resonance sweeps, the bloom generator's fail-closed
  Space anchoring, and the GOAL-319 soft-delete edge re-point — assume
  `(Space)-[:HAS_CONTEXT]->(FieldContext)` is one hop. Keeping the edge on
  children means none of them change: a sub-context is readable/writable
  exactly like its parent by construction, and soft delete keeps hiding a
  context by re-pointing that one edge.
- **The field stays the resonance boundary.** The motivating case (several
  hundred documents in one "AI adoption" field) needs *navigation* to split,
  not *meaning*: a pulse filed under a sub-context must still resonate with
  the rest of the field. So `findSimilarPulsesInContext` searches the scoped
  context's subtree, per-pulse discovery climbs to the root context first,
  and the space sweep enumerates only root contexts (children would be
  double-processed otherwise). `resonancesInContext` likewise rolls up the
  subtree.
- **Invariants need a custom write path.** Single parent, same Space, no
  cycles, depth cap — none are expressible through generated nested-connect
  mutations, so the SDL declares `parentContext`/`subContexts` with
  `nestedOperations: []` and all writes flow through `createSubFieldContext`
  / `moveFieldContext` (`src/lib/field-context/sub-context.ts`), which gate
  on `canEditContent` and write the activity Log atomically.

**Consequences:**

- Space-level listings now contain the whole hierarchy; surfaces that want
  top-level fields must filter on "no incoming `HAS_SUBCONTEXT`" (the Space
  dashboard does this client-side via `parentContext`).
- Subtree traversals (`HAS_SUBCONTEXT*0..N`) must filter
  `deletedAt IS NULL`: soft delete cascades downward (GOAL-319 parity), but
  a child soft-deleted on its own remains reachable through the surviving
  overlay edge.
- `HAS_SUBCONTEXT` is whitelisted in the cypher-generator vocabulary
  (kb/07 Rule 9); no new auth anchor is needed in `execute.ts` because every
  context still anchors through `HAS_CONTEXT`.
- Depth cap 5 keeps every variable-length traversal bounded (`*0..10` in
  queries for headroom).

---

## ADR-018: Document Ingestion Is Asynchronous, With `Document.status` As the Queue (GOAL-292)

**Context:** ADR-014 gave ingestion its own endpoint, and that endpoint ran the
whole pipeline inline: fetch the blob back, LLM entity extraction, LLM
summarization, Neo4j entity writes. Every 504 observed in the prototype traced
to it. Raising `maxDuration` 60 → 300 bought headroom but a slow enough
extraction still blows the ceiling, and a 300-second synchronous request is a
poor experience regardless.

**Decision:** the request enqueues; a Vercel Cron worker extracts.
`POST /api/ingest/document/process` gates on `canEditContent`, anchors the
`Document` as `PENDING`, and returns **202** (measured warm median ~1.4 s).
`/api/cron/process-document-ingestion` runs every minute, claims PENDING
documents, and runs the pipeline. The UI polls `Document.status`.

**The queue is `Document.status` — there is no job node.** The document already
carries everything a worker needs (`blobKey`, `mimeType`, `userHint`, parent
FieldContext, uploader), so a separate node would duplicate that state and
invite the two to drift. Considered and rejected: the provisioned Upstash Redis
(job state would live apart from the graph data it mutates, complicating
resumability and the `:Log` audit trail) and the dormant BullMQ setup in
`src/lib/jobs/` (needs a long-lived worker process, which serverless has no
place to host).

**Authorization crosses the queue boundary via the `UPLOADED_BY` edge.** The
worker holds no JWT, so the enqueue-time decision is persisted as that edge and
the worker acts as the uploader. It is **re-validated live at claim time** — the
gap can be minutes, and the uploader may have been removed from the Space or
demoted to GUEST — and every individual entity write re-gates itself inside
`executeAuthorizedWriteTool` regardless.

**Consequences:**

- Claiming needs a lock-forcing write before its status guard. Neo4j is
  read-committed, and an index seek only becomes `Locking` when a write follows,
  so the obvious `MATCH (d {status:'PENDING'}) SET d.status='PROCESSING'` loses
  updates and *every* overlapping run wins (measured 11/12 trials). See
  `kb/04-state-machines.md`.
- A worker killed at the function ceiling leaves a claim behind, so stalled
  claims are reclaimed after 15 minutes and abandoned to `FAILED` after 3
  attempts. Nothing may spin forever.
- Enqueue got cheap, which removed the synchronous design's accidental
  self-throttle: one account may now hold at most 20 documents in flight (429
  `queue_full` beyond that), and the worker drains 4 per tick.
- Failures are surfaced through `Document.status = FAILED` + a member-safe
  `statusMessage`, not an HTTP error, because the member is no longer waiting on
  a response. Re-extract (GOAL-241) remains the recovery path.
- `Document` lost its generated GraphQL CRUD (`@mutation(operations: [])`):
  with `status` writable, any Space member could re-queue ingestion at will.
- Documents predating this story have no `status`; every read coalesces the
  absence to `COMPLETE` so the backlog is never re-ingested.

---

## ADR-019: Bulk Article Import Is Asynchronous, With a Job Node As the Queue (GOAL-326)

**Context:** `POST /api/import/articles` (GOAL-317) walked all 300 rows inside
the request under `maxDuration = 300`, and scheduled the embedding/resonance
sweep in a fire-and-forget `after()` callback. A large sheet, a slow batch, or
several concurrent field imports pushed the request toward the serverless
ceiling; the sweep — real OpenAI spend — was neither durable, retried, nor
observable. Identical failure mode to the one ADR-018 fixed for document
ingestion, so this is the same fix: the request enqueues, a Vercel Cron worker
processes.

**Decision:** `POST /api/import/articles` authenticates, rate-limits, validates,
gates on `canEditContent`, anchors an `:ArticleImportJob` as `PENDING`, and
returns **202** with a job id. `/api/cron/process-article-imports` runs every
minute, claims jobs, mints one pulse per row through
`executeAuthorizedWriteTool`, and lands them in `COMPLETE`/`FAILED`. The modal
polls `GET /api/import/articles/<jobId>`.

**The queue is a job node, unlike ADR-018.** Document ingestion had no job node
because the `Document` already carried everything a worker needed. A bulk import
has no such entity — the rows exist only in the request — so something has to
hold them. Considered and rejected: the provisioned Upstash Redis (a 300-row
payload can exceed its per-record ceiling at the field caps we accept, and job
state living apart from the graph it mutates would split the resume cursor from
the `:Log` audit trail it has to stay consistent with) and reusing `FieldPulse`
rows as their own queue (a half-imported sheet would be indistinguishable from
real content, and a failed row has no node to record itself on).

**The job node is deliberately absent from the GraphQL schema**, like
`:LlmUsage`. Generated CRUD roots over a status machine are exactly the hole
ADR-018 had to close on `Document` with `@mutation(operations: [])`; not opening
it is cheaper than closing it. Status is read through a requester-scoped REST
GET beside the POST that creates the job.

**Authorization crosses the queue boundary via the `REQUESTED_BY` edge**, and is
re-validated live at claim time — the requester may have been removed from the
Space or demoted to GUEST in the minutes since. Every row write re-gates itself
inside `executeAuthorizedWriteTool` regardless, and writes its `:Log` attributed
to the requester, so moving work off the request path does not weaken the audit
trail.

**Consequences:**

- Claiming reuses the document queue's lock-forcing write before its status
  guard, for the same read-committed reason. See `kb/04-state-machines.md`.
- Resume is a first-class path, not an error path: per-row outcomes are appended
  before the next row starts, `size(rowOutcomes)` is the cursor, and a run that
  is out of time requeues itself rather than being killed at the ceiling. The
  summary is recomputed from those outcomes on every read, so an interrupted job
  reports the same ROW counts as a straight-through run. People counts are
  per-run by design — the author cache starts cold on a resume, and making them
  exact would mean persisting an author identity on every row.
- Every outcome append is fenced on the claim, and a rejected append stops the
  run — otherwise a zombie worker would double-write alongside the new claimant.
- **The resonance sweep is subordinate to the kick (GOAL-358).** "Awaited in the
  worker, not fired at a dying request" survives, but *when* it is awaited had
  to change: it is registered only for a context whose import completed on this
  tick, skipped entirely on a tick that requeued a job, and never started past
  `SWEEP_DEADLINE_MS`. The sweep re-embeds and re-scans a whole context, so its
  cost grows with the field while a row's does not — running it before
  `kickQueueWorker` meant every tick that landed rows was killed at the 300s
  ceiling, and because that kick is scheduled in `after()` (which only runs once
  the handler returns), no successor was ever dispatched. Measured on demo: zero
  `[kick-queue-worker]` log lines across six hours of 504s, and a 24-row import
  advancing ~4 rows per externally-scheduled tick. The trade is that a deferred
  context's only backstop is the nightly `/api/cron/discover-resonances`.
- Enqueue got cheap, which removed the synchronous design's accidental
  self-throttle: one account may hold 5 jobs in flight (429 `queue_full`) on top
  of the 10/hour `bulk-import` rate limit. The in-flight cap lives in the graph
  precisely because that limiter fails OPEN when Redis is unreachable.
- Failures surface as `status = FAILED` plus member-safe `statusMessage`, not an
  HTTP error, because the member is no longer waiting on a response. Retry is
  re-uploading the sheet, which is safe: the write tools enrich rather than
  duplicate.
- The stored payload is dropped at every terminal status — the outcomes are what
  the member reads from then on, and a second copy of their spreadsheet in the
  graph buys nothing. The outcomes still hold the member's article titles, so a
  finished job is itself dropped 30 days after it lands; jobs are also
  hard-deleted with their FieldContext at the 90-day purge.
- The in-flight cap is enforced *inside* the enqueue write, not by a read before
  it. A count-then-create is a check-then-act, and it is precisely the bound
  that has to survive a Redis outage (`bulk-import` fails open), so it must not
  evaporate under concurrency.

---

## ADR-020: A Manual Sweep Pairs Pulses Across Fields Within One Space (GOAL-368)

**Decision:** The manual, field-initiated discovery sweep
(`POST /api/resonance/discover`, `src/lib/resonance/discovery/manual-sweep.ts`)
widens the resonance boundary from the root field (ADR-017) to the **Space**:
besides each root field's within-field pass, it runs a cross-field pass that
pairs a field's recent pulses with pulses in the *same Space's* other fields.
The nightly cron is unchanged — it still sweeps each root field on its own.

**Why this is safe for every Space type, including a WeSpace:**

- The on-upload cross-context pass (GOAL-293) is restricted to the uploader's
  own MeSpace because its targets come from the *uploader's* reach, and a
  suggestion anchored on Space S is shown to every viewer of S — a co-member
  could be shown content from a Space they have no role on.
- The cross-field pass instead derives its candidate set from the **Space's own
  live contexts** (`discoverCrossFieldResonancesForRoot`), never from the
  member who pressed the button. Source and target share one audience, so the
  audience-superset rule that on-upload-discovery.ts defers holds by
  construction. An ADMIN's wider reach cannot pull a GUEST-visible suggestion
  out of another Space. Cross-**Space** resonance stays out of scope.

**Rules:**

- Anchoring: a cross-field suggestion hangs `HAS_SUGGESTION` off its Space and
  off the context that directly holds its **source** pulse (the same anchor the
  within-field pass uses), carrying `crossContext: true`. The GOAL-319 soft
  delete already drops suggestions anchored on a deleted subtree *and* any that
  touch a stamped pulse, so deleting either field removes it — nothing is
  stranded.
- Cost is bounded per sweep: ≤30 source pulses per root field within-field and
  ≤10 cross-field (each = one vector search + at most one LLM call), a 100-pulse
  embedding backfill, and a 240s start budget inside the route's 300s
  `maxDuration`. The triggering field is swept first so a truncated run still
  covers it.
- One manual sweep per Space per 10 minutes, and one in-flight sweep per member,
  claimed together with lock-forcing writes on the Space and Person nodes (same
  write-then-guard shape as `claimArticleImportJob`). The cooldown is longer than
  `maxDuration`, so two manual sweeps never overlap in a Space. A sweep that
  *throws* shrinks the Space's remaining cooldown to 60s. The nightly cron reads
  neither claim.
- Candidates are scored **exactly** (`vector.similarity.cosine`) over the Space's
  other-field pulses while that pool is ≤1,000, falling back to the vector index
  with a 10× over-fetch above it. The global index's 3× over-fetch used by
  on-upload discovery found only ~75% of the true matches for a WeSpace on dev
  (34% in one field). Most of its slots went to soft-deleted pulses (they keep
  their embeddings) and to other Spaces.
- The evidence string's "shared field" titles are limited to the anchoring
  Space, and the run's activity `Log` is attached only to pulses held in that
  Space alone. Otherwise a pulse also held elsewhere (e.g. linked into a
  member's private MeSpace field) would leak that field's title, or the Log,
  to the other audience.
- Suggestions stay `pending` (ADR-004).

**Consequences:**

- A WeSpace now gets cross-field suggestions, but only after someone presses
  Discover. Adding the cross-field pass to the nightly sweep (GOAL-349) is a
  one-call change in `discoverResonancesForSpace`. It is left for later because
  the nightly sweep already covers every Space inside one 300s run.
- LLM calls are still metered as `principal: 'system'`, so a manual sweep's cost
  is not attributed to the member who started it. Only the claims above bound
  it.

---

## ADR-021: Discovery Volume Is Bounded at Write Time, and a Theme Is a Node

**Decision:** Resonance discovery bounds how much it proposes, and the pattern
an LLM finds across a cluster is written once as a `FieldResonance` node rather
than copied onto every pair.

**Why bounding was needed:** ADR-004 puts a human in the loop on every link.
That only works if the queue is reviewable. On a 24-article import it was not:
292 pending suggestions over 60 pulses, one pulse carrying 21. The fixed 0.7
similarity threshold was the cause — a homogeneous corpus is uniformly similar
to itself, so that field's *mean* pairwise similarity was 0.726 and discovery
proposed 170 of the 276 possible pairs. A field wired 62% to itself carries no
information. (Note that Neo4j rescales raw cosine to `(1+cos)/2`, so `0.7` was
really raw cosine 0.4 — weaker than it looks.)

**Rules:**

- The similarity cut is derived per field from that field's own pairwise
  distribution (mean + 1.5 sd), floored at the historic 0.7. No single constant
  serves both a tight themed field and a broad one.
- A pulse carries at most 3 `pending` suggestions in a given Space's queue,
  counted live so the bound holds across on-upload, cron and manual sweeps, and
  scoped to the writing Space so one Space's backlog never suppresses discovery
  in another.
- Connections scored below 0.75 confidence are not written.
- The within-field path writes only pairs incident to the anchor pulse, matching
  the cross-field path.
- An anchor already at the cap short-circuits before the vector search and the
  LLM call.

**The cap paces, it does not ceiling.** Only `pending` suggestions count, so
reviewing frees budget and the next sweep proposes what was suppressed. A pulse
whose queue is never reviewed is skipped by design.

**Why the theme is a node:** WF-06 step 6 always specified `FieldResonance` and
nothing ever wrote one, so the label and description were flattened onto each
pair — 31 pairs meant 31 identical paragraphs and nothing in the graph naming
the theme. Reviewers read that as duplication even though pair-level dedup was
working correctly. A theme node gives the review queue something to group by,
which is what makes bulk accept/reject possible, and gives the graph a
traversable "what runs through this space" anchor.

**The node is written in addition to the per-pair copy, not instead of it.**
Suggestions and links still carry their own `label` and `description`, so every
existing read surface keeps working without a join. Retiring the duplication is
Phase 3 work, once the grouped review surface reads the theme from the node.

**A theme's description is frozen at creation** (`ON CREATE` only). That keeps
the grouping key stable — a sweep cannot rewrite a theme's wording underneath a
reviewer mid-review — at the cost that a small early cluster permanently owns
the phrasing for a theme a later, richer cluster expresses better. Letting a
reviewer edit it is the intended mitigation and is deferred to Phase 3.

Discovery feeds the Space's existing labels back to the model as a vocabulary
to reuse verbatim. Without it each run named its theme afresh and one pulse
accumulated eight near-synonyms, fragmenting the very grouping the node exists
to provide.

**Trade-offs:**

- Recall drops deliberately. Coverage falls (a 24-pulse field went from every
  pulse touched to 17 of 24) on the view that a pair which is unremarkable *for
  its field* is not worth a human decision.
- The cut is a heuristic, not a calibrated percentile: pairwise similarities are
  not independent observations, so "mean + 1.5 sd" should not be read as a
  statistical guarantee.
- Small fields are cut hardest, since a thin sample gives a noisy sd.
  `MIN_PULSES_FOR_ADAPTIVE_THRESHOLD` gates this and is the knob to raise if
  new fields feel empty.
- The degree cap is read-then-create with no uniqueness constraint, so
  concurrent sweeps can overshoot it by one — the same accepted residual as the
  symmetric pair dedup.
- The symmetric pair dedup matches **globally on the pair, not per Space**. That
  is load-bearing once Spaces are swept concurrently (GOAL-376), because a
  FieldPulse may be held by contexts in two different Spaces — so two workers
  can anchor one pair at the same moment and both read "no existing".
  `pairWritesInFlight` in `pattern-detector.ts` holds a lock for the duration of
  each write, which closes that window **within one process**; the cross-process
  race (two lambda instances, or on-upload racing the cron) remains the accepted
  residual above. Closing that one needs a uniqueness constraint on the pair.
- The theme find-or-create has the same shape: `MERGE` over an unbound pattern
  with no uniqueness constraint covering `(space, labelKey)`, so two concurrent
  sweeps can mint two nodes for one Space and label. The vocabulary read
  de-duplicates by `labelKey` before showing the model, so the visible effect is
  a split group rather than a repeated name.
- `scripts/simulate-resonance-policy.mjs` reproduces the measured before/after
  against any environment and is the evidence behind the constants.

---

## ADR-022: Pulses Can Be Parts of an Ordered Pulse Series, Separate From Resonance

**Context:** Blog import (WordPress WXR first, ActivityPub later) splits a long
post into several pulses, one per section. Those pulses are parts of one piece
of writing, in a fixed order, and a reader needs to move from one to the next.
GoalPost had no structural pulse-to-pulse edge. The only link between two
pulses was a `ResonanceLink`, which means "the AI found a meaning link, and a
person confirmed it" (ADR-004): it is proposed, reviewed, unordered and about
meaning, not about structure. Nested FieldContexts (ADR-017) and PromiseWeaves
were the other candidates; neither has an order, and a weave is about care
relationships. See "Splitting a long post into connected Pulses" in
`docs/samples/wxr-sample.md` (on branch `docs/wxr-sample`, not yet merged to
`dev` when this was written).

**Decision:** A new reified node, `:PulseSeries`, holds an ordered list of
pulses.

```
(FieldContext)-[:HAS_SERIES]->(PulseSeries)-[:HAS_PART {position}]->(FieldPulse)
(PulseSeries)-[:CREATED_BY]->(Person)
```

The pulse view shows "Part N of M" with links to the previous and next part.
All writes go through the custom GraphQL mutations `createPulseSeries`,
`appendPulseSeriesParts`, `reorderPulseSeries` and `removePulseFromSeries`
(`src/lib/pulse-series/pulse-series.ts`); the read is `pulseSeries(pulseId)`.
The node is deliberately not a generated `@neo4j/graphql` type, so there is no
generated nested-connect door around the rules below.

**Why not resonances:** reusing `ResonanceLink` with a `NEXT_PART` label would
make every importer write auto-confirmed links that skip the human review
ADR-004 is built on, put structural edges into the resonance review queue, the
degree cap (ADR-021) and the theme grouping, and still carry no order. The two
meanings stay apart: a series says "these are parts of one thing, in this
order"; a resonance says "these mean something to each other". Two parts of a
series can still resonate, and discovery treats them like any other pulses.

**Why a series node, not `NEXT` edges between pulses:** a chain of `NEXT`
edges can fork or loop, needs a walk of the whole chain to say "Part 3 of 7",
and needs several edges rewired to move one part. With one node and a
`position` on each `HAS_PART` edge, a cycle cannot be expressed at all, M is a
count, N is a rank, and a reorder rewrites one property per part. The node also
gives the series somewhere to keep its own title and source.

**ActivityPub fit:** a `PulseSeries` is the GoalPost side of an ActivityStreams
`OrderedCollection` (or of the `context` an object points at): `HAS_PART`
ordered by `position` is `orderedItems`, and `sourceUrl` on the series keeps the
remote collection or post id so a re-import can find it. A self-thread (an
author replying to their own post to continue it, "1/n") is a series too.
Replies from other people (`inReplyTo` from someone else, and WordPress comment
threads) are **not** a series: they form a tree, not a list, and will need their
own reply edge when comments are imported. This ADR does not add that edge.

**Rules:**

- **One series per pulse, per Space.** Within a Space a pulse is a part of at
  most one series, so "the next part" always has one answer. Creating or
  appending fails with `already_in_series` if any requested pulse already
  belongs to one there. A pulse shared into a field of another Space may also
  be a part of a series in that Space: neither Space's series blocks or
  reveals the other's, and each reader sees the series of a Space they can
  view (the newest, if somehow both).
- **A series has at least two parts.** `createPulseSeries` needs two or more
  distinct pulses. Removing a part that would leave fewer than two dissolves
  the series (the node and its edges go, a Log records it). A series that
  drops below two live parts some other way (a pulse deleted elsewhere) is
  hidden at once and dissolved, with a Log, the next time one of its pulses is
  put in a series. At most 200 parts.
- **Parts live in the series' FieldContext.** Every part must be a live pulse
  (`deletedAt IS NULL`) with `HAS_PULSE` from the series' context. A pulse id
  from another field or another Space matches nothing and the write fails with
  `invalid_target`, so a series cannot cross a privacy boundary.
  A part later moved out of the field stops counting at once (reads skip it)
  and its edge is dropped by the series' next write, which frees the pulse.
- **Who may write:** anyone who may edit content in the context's Space: the
  owner, ADMIN or MEMBER (`canEditContent`, the FieldPulse CREATE/UPDATE row in
  `kb/02-user-roles.md`). GUESTs cannot. Grouping and ordering pulses changes no
  pulse's content and is fully reversible, so it follows the pulse *edit* rule,
  not the narrower *delete* rule. A missing context or series and a forbidden
  caller get the same `forbidden` answer, so existence does not leak.
- **Who may read:** anyone who can view the series' context, guests included
  (`canViewContent`). The read is anchored on `(Space)-[:HAS_CONTEXT]->`, so a
  series in a soft-deleted field is invisible even when one of its pulses is
  shared into a live field.
- **Ordering and integrity:** positions are written as 1..M with no gaps or
  duplicates by every write. `reorderPulseSeries` takes the complete new order
  and fails with `invalid_input` unless it is exactly a permutation of the
  current parts. Every write locks *before* checking the rules: create locks
  the pulses it adds, append locks the series and the pulses it adds, reorder
  and remove lock the series. So two concurrent writes cannot both pass the
  "not already in a series" check or both claim position M+1. All checks run
  before anything is written, so a rejected write changes nothing.
- **Deleting a part:** pulses are deleted on several paths (generated
  `delete*Pulses`, the assistant, context purge), and a `DETACH DELETE` just
  drops the `HAS_PART` edge, leaving a gap in `position`. Reads therefore never
  trust stored positions: N and M are the pulse's rank among the series' live
  parts, ordered by position. A gap is invisible, and the next successful write
  closes it (this compaction is not logged on its own: it removes nothing a
  reader could see, and the write that runs it is logged). A series with fewer
  than two live parts is not shown.
- **Deleting the field:** soft delete hides the series with its context;
  `purge-deleted-field-contexts` deletes it with the context after 90 days.
- **Every write logs.** Each mutation writes an activity `Log` in the same
  transaction, `LOGGED_FOR` the parts it touched, so the entry is as visible as
  those pulses. Parts that are also held by a field in another Space are left
  off `LOGGED_FOR`, and the metadata carries no pulse ids, so a Log never
  reaches readers outside the series' Space.
- **`sourceUrl` is an http(s) URL** (a blog post link or an ActivityPub id);
  any other scheme is refused.

**Consequences:**

- New constraint `pulse_series_id` (PulseSeries.id UNIQUE) in
  `scripts/init-db.js`, and `scripts/migrations/2026-12-pulse-series.cypher`
  to issue it on an existing database (init-db wipes; see kb/05).
- The assistant can see series, read-only (kb/07 Rule 9, GOAL-388).
  `PulseSeries`, `HAS_SERIES` and `HAS_PART` are whitelisted and documented in
  `schema-context.ts`, with an intent line in `generate.ts`. `node-style.ts`
  paints series indigo and the Bloom legend has a "Series" row. `execute.ts`
  anchors a series to its Space through `HAS_SERIES` only, never through a
  part, so a series in another Space or in a soft-deleted field is dropped.
  The assistant has no write tool for series, and the validator refuses any
  write Cypher, so it may show and mention a series but never creates,
  reorders or removes one. (Deleting a pulse through the assistant still drops
  that pulse's `HAS_PART`; the series is then shown with one part fewer, or
  hidden and later dissolved, as kb/05 describes.)
- No authoring UI. The importer is the first writer; the pulse view only reads.
- The native Bloom views do not draw series yet; only the assistant overlay does.

---

## ADR-023: WordPress Import Is Parsed in the Browser and Written in Small Idempotent Batches

**Context:** Robert asked for a WordPress blog to come into GoalPost, and
Jennifer will test with her family blog's full export (WordPress can only
export the whole blog). A WordPress export (WXR) is one XML file: the site,
its authors, categories and tags, then one `<item>` per post, page, image,
draft and menu link, with each post's HTML body and comments inside it.
Long posts should arrive as several connected pulses, using the ordered
`PulseSeries` from ADR-022. Field notes on the format are in
`docs/samples/wxr-sample.md` (branch `docs/wxr-sample`). JD has not yet decided
the product defaults below; this ADR states the ones v1 ships with, and each
lives in one constant (`src/lib/imports/wxr/wxr-import.ts`) so it is a one-line
change.

**Decision:** the browser reads the export, previews it and sends the chosen
posts to `POST /api/import/wordpress` in batches of at most 10 posts and about
2.5 MB. The route authenticates, rate-limits (`wordpress-import`, 300
batches/hour, fail-open like `contact-import`), re-validates every post, gates on
`canEditContent` for the field, and re-plans every post from its HTML. Nothing
the browser computed is trusted. Each post is one write transaction. A post that
splits is then linked through `createPulseSeries`, the only series write path.
This is the contact import's shape (WF-14), not the article import's job queue
(ADR-019).

**Why not the job queue:** ADR-019 keeps the uploaded rows on the job node.
A whole blog can be tens of MB of HTML, far past what belongs on one Neo4j
property, and the request that would carry it to the server is capped at
4.5 MB by Vercel anyway. Chunking in the browser keeps every request small and
well inside `maxDuration` (graph writes only, no fetching, no model calls).
Batches are idempotent, so a closed tab, a failed batch or a 429 is recovered by
importing the same file again: what landed is skipped by key and the rest
continues. The cost is that the member keeps the dialog open while it runs; the
dialog shows progress and a Stop button.

**Defaults (v1):**

- **Who and where.** A Space owner, ADMIN or MEMBER (never GUEST) imports one
  file into a field they choose from the fields of the Space the dialog was
  opened in. The entry is **Import from WordPress** in the field's **Upload**
  menu.
- **What is imported.** Published posts only. Pages are opt-in ("Also import
  pages", off by default). Drafts, pending, private, scheduled and trashed
  items, password-protected posts, attachments, menu items and every other
  post type are skipped and counted by kind in the preview.
- **Pulse type.** `ResourcePulse` with `resourceType: 'blog post'` (kb/05 already
  names "blog post" as an expected resource type). A family blog post is often
  a story, so `StoryPulse` was the alternative; it was not chosen because
  StoryPulse has no `sourceUrl`/`location`-as-source pair, and the original
  post link is the one thing every imported pulse must keep. Change
  `WXR_PULSE_TYPE` to switch.
- **Authorship and source.** Pulses are `INITIATED_BY` the importing member.
  The WordPress author's display name, the publication date (GMT), the post
  URL, categories and tags are kept on each pulse as source properties:
  `sourceUrl` and `location` (the post URL, shown and clickable), `time`
  (YYYY-MM-DD), and graph-only `sourceAuthorName`, `sourcePublishedAt`,
  `sourceCategories`, `sourceTags`, `importSource = 'wordpress'`. No Person is
  created for a WordPress author, and categories and tags become no new
  node: there is no existing GoalPost concept they map onto cleanly.
- **Splitting.** A post with less than 3,000 characters of text stays one
  pulse. A longer post with at least two headings at its shallowest heading
  level is split at those headings; the text before the first heading opens
  part 1, which keeps the post title; later parts are titled
  "Post title — Heading". A section under 600 characters joins the part before
  it. No part is longer than 15,000 characters: a longer section, or a long
  post with no headings, continues in a "(continued)" part at a paragraph
  break. Two or more parts become one `PulseSeries` titled after the post,
  with the post URL as its `sourceUrl` (`WXR_SPLIT`).
- **Body format.** Pulse bodies are plain text (rendered by `LinkifiedText`),
  so the HTML is converted, not stored: Gutenberg comments, scripts, styles,
  forms and every tag are removed; links become "text (url)"; images become
  "[Image: alt] url" and are never downloaded or re-hosted; only http(s) and
  mailto URLs survive. Shortcodes are flattened: `[caption]` and `[embed]` keep
  their content, `[gallery]` becomes a note, media shortcodes become their
  link, and other plugin shortcodes are dropped. Inline `data:` images are
  dropped before sending.
- **Comments are left out of v1.** ADR-022 says replies form a tree, not a list,
  and need their own reply edge, which does not exist yet. The preview counts
  them as not imported. Commenters' names, emails and IPs are never read into a
  record, sent or stored.
- **Idempotency.** Each post's key is `wxr:<guid>|<post id>` (GUID and post id
  are both permanent in WordPress; the post id is included because copied
  posts can share a GUID, as two pairs do in the Theme Unit Test data). It is
  stored as `wxrImportKey` on every part (with `wxrPart` = 1..N), and a post
  whose key is already on a live pulse in the target field is skipped. The
  check runs after a lock on the field, so two imports into one field cannot
  both pass it. Keys are per field: the same post may be imported into two
  fields on purpose. A post whose parts exist but whose series is missing (a
  series write that failed) is linked on re-import.
- **Safety.** The file is read by a small purpose-built scanner
  (`wxr-xml.ts`) that refuses any `<!DOCTYPE>` or `<!ENTITY>`, so there is no
  XXE and no entity expansion; only the five predefined entities and numeric
  references are decoded. Every pass is linear. Limits: 100 MB per file in the
  browser (WordPress splits bigger sites), 2 MB of HTML per post, 10 posts and
  4.4 MB per request, nesting depth 64.
- **Logging.** Every post write creates one activity `Log`
  (`metadata.source = 'wordpress-import'`) `LOGGED_FOR` its pulses and
  `CREATED_BY` the member, in the same transaction. The series write logs
  itself (ADR-022).
- **Embeddings and resonance.** Nothing extra: imported pulses have no
  embedding and are picked up by the nightly sweep like any other new pulse
  (ADR-008, WF-05). The import makes no model calls, so a large blog costs no
  spend at import time.

**Consequences:**

- No constraint: the import key is unique per field, not globally, so it is
  enforced by the locked check. One new sparse index, `pulse_wxr_import_key`
  on `FieldPulse.wxrImportKey`, keeps that check from scanning the whole field
  (`scripts/init-db.js`, and `scripts/migrations/2026-12-wxr-import-key-index.cypher`
  for existing databases). The new properties are graph-only; none is in the
  GraphQL SDL.
- A newer export of the same blog imports only the posts that are new. An
  edited post is not updated (its key already exists); updating on re-import is
  a possible follow-up. A post the member deleted in GoalPost comes back if the
  same file is imported again, because only live pulses count as "already
  here". That is deliberate for v1 (re-importing is how a member restores a
  post) and is a product call to revisit if it surprises people.
- A post too long for one series (more than 200 parts, about 3 million
  characters) is cut off: its last part says the rest is in the original post.
  Categories and tags are capped at 50 each and every field is clipped to the
  route's limits in the browser, so one unusual post cannot get a batch
  refused.
- Jennifer's whole-blog export is read in one go by the browser. A very large
  file (tens of MB) takes a few seconds to preview and minutes to import.
