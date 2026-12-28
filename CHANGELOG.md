# Changelog

All notable changes to the GoHighLevel MCP Server are documented here.

Format follows [Keep a Changelog](https://keepachangelog.com/en/1.0.0/) and [Semantic Versioning](https://semver.org/).

---

## [2.4.0] — 2026-12-28 (hosted bridge)

### Added
- Public Workflows API tools (`src/tools/workflow-api-tools.ts`). GoHighLevel moved its Workflows API into Labs on 2026-12-18, so a Private Integration key can now do more than list workflows. New tools: `ghl_get_workflow_step_types`, `ghl_list_workflows_search`, `check_workflow_definition` (validates, saves nothing), `ghl_create_workflow_from_definition` (always creates a draft), `ghl_update_workflow_definition` (refuses a definition without the `version` that was read), `ghl_get_workflow_log_stats`.

### Changed
- `ghl_get_workflow`, `ghl_update_workflow_status` and `ghl_get_workflow_executions` used to answer "not available" without sending a request. They now call the public Workflows API (definition, publish / draft, execution logs).
- `ghl_delete_workflow` and `ghl_publish_workflow` call the public Workflows API when the server holds only a Private Integration key. The other builder tools (`ghl_create_workflow`, `ghl_get_workflow_full`, `ghl_update_workflow_actions`, `ghl_clone_workflow`) still need the internal API and now name the public tool to use instead.
- A sub-account without the Labs switch gets a message that says where to turn it on (Settings → Labs → "Workflows API & MCP"), and a 401 names the workflow permission the key lacks.

### Notes
- Each sub-account needs the Labs switch on and the workflow scopes on its Private Integration. Neither can be done through the API.
- GoHighLevel's API reference asks for `Version: v4` and its support guide for `v3`. The tools send `v4` and retry once with `v3` if the answer is a version error. `GHL_WORKFLOWS_API_VERSION` pins one.
- `/mcp-gpt` keeps its 128 tools. `ghl_get_workflow` and `ghl_update_workflow_status` are already in that list; the other workflow tools here are on `/mcp` only.

### Validation
- `tests/tools/workflow-api-tools.test.ts` covers the request each tool sends, the version fallback, the Labs and permission messages, and the guards that send nothing. Tests do not establish production behaviour: no call against a live sub-account had been made when this was written.

---

## [2.3.7] — 2026-12-10 (hosted bridge)

### Fixed
- `GET /mcp` and `GET /mcp-gpt` with `Accept: text/event-stream` now answer `405` with `Allow: POST`. That request is how a Streamable HTTP client asks for the optional server-to-client stream, which this server does not offer. It used to get `200` with the discovery JSON, which SDK clients read as a stream that opened and closed, so one connected client reconnected about once a second (roughly 83,000 function invocations a day in the request logs of 2026-12-10). A `GET` without that `Accept` header still returns the discovery JSON.

### Added
- One log line per stream request (`method: "GET-stream"`, endpoint and user agent, never the token), so the calling client can be identified.

### Validation
- `tests/mcp-stream-get.test.ts` covers the 405, the `Allow` header, the log line and that the token check still runs first. Tests do not establish production behaviour; the request rate on the deployment is the check that matters.

---

## [2.3.6] — 2026-11-11 (hosted bridge; consolidates PR #8 and PR #9)

### Fixed
- `EnhancedGHLClient.makeRequest` forwards per-request options to the base client, through retries, and keys its GET cache on the API version. It used to drop them, so a request that asked for `Version: v3` went out with the client's default version on the `src/main.ts` and `/execute` paths. The hosted `api/` entry point uses `GHLApiClient` directly and was not affected.
- Phone inventory (`get_phone_numbers`, `list_active_numbers_by_location`, `ghl_list_phone_numbers`) goes through one client method, `getActivePhoneNumbers`, which calls the documented location endpoint with a request-scoped `v3` header. `limit`/`skip` are applied here from a single request, because GoHighLevel's `page` parameter returned the same numbers on every page when checked live. `ghl_list_phone_numbers` now returns the v3 payload (`data.numbers`) instead of the legacy `phoneNumbers` list. A sub-account with no phone system (GoHighLevel answers 404 `RESOURCE_NOT_FOUND`, "No Twilio account found") returns an empty list with `phoneSystemConfigured: false` instead of an error.
- Funnel and website inventory uses `/funnels/funnel/list` and translates `skip` to `offset`. `get_funnel_pages` uses `/funnels/page` with the required `funnelId`, `offset` and `limit`. `get_funnel` searches the location inventory, since the public API has no single-funnel route.
- `get_users` sends only `locationId` (extra query parameters return 422) and applies role, type, ID, sort and pagination locally.
- `get_snippets` reads saved responses from the location templates API.
- Workflow tools that have no public API route (`ghl_get_workflow`, `ghl_update_workflow_status`, `ghl_delete_workflow`, `ghl_get_workflow_executions`) say so without sending a request. `ghl_trigger_workflow` enrolls through the supported contact workflow endpoint.

### Added
- `docs/CONNECTION-TROUBLESHOOTING.md`: bridge token versus GoHighLevel key, and how to tell a client authorization failure from a GoHighLevel API failure.

### Validation
- TypeScript compilation and 216 tests, including `tests/enhanced-ghl-client.test.ts` for the version-forwarding regression. Tests do not establish production behaviour; see the deployment validation steps in the PR description.

---

## [2.3.5] — 2026-09-28 (hosted bridge)

### Fixed
- `update_voice_ai_agent` no longer sends `locationId` in the `PATCH /voice-ai/agents/{agentId}` body — GoHighLevel
  takes it as a query param only and answered every update with `422 property locationId should not exist`.

### Added
- `update_voice_ai_agent` schema now exposes `sendUserIdleReminders`, `reminderAfterIdleTimeSeconds`,
  `callEndWorkflowIds` (post-call workflows) and `patienceLevel`; the handler already forwarded them, but clients
  could not send what the schema did not declare.

---

## [2.3.4] — 2026-09-21 (hosted bridge)

### Changed
- With Private Integration keys only (every hosted deployment), `ghl_get_workflow_full`, `ghl_create_workflow`,
  `ghl_update_workflow_actions`, `ghl_publish_workflow`, `ghl_clone_workflow` and `ghl_delete_workflow` now answer
  with a clear "not available on this server" message and send nothing. GoHighLevel's public API has exactly one
  workflow endpoint (`GET /workflows/`); the rest exist only on the internal API (logged-in user token) and the
  public API answered them with a bare `404 Cannot GET /workflows/<id>`, which read like a routing problem.
  `ghl_list_workflows_full` keeps working through the public list. With a user token configured (stdio use) the
  tools behave as before, bound to their sub-account (v2.3.3).

---

## [2.3.3] — 2026-09-21 (hosted bridge) — SECURITY: cross-sub-account routing

### Fixed
- **Workflow-builder tools ignored `locationId`.** `ghl_create_workflow`, `ghl_list_workflows_full`,
  `ghl_get_workflow_full`, `ghl_update_workflow_actions`, `ghl_publish_workflow`, `ghl_clone_workflow` and
  `ghl_delete_workflow` built their client from `process.env` (`GHL_API_KEY` + `GHL_LOCATION_ID`) instead of the
  registry's per-sub-account client, so in a multi-location deployment every call — writes included — went to the
  **default** sub-account. They are now bound to the sub-account of the registry that owns them, follow a rotated
  key without a restart, and **refuse** (nothing sent) if asked to act in a sub-account they are not bound to.
- Removed the hard-coded fallback location/user ids in `WorkflowBuilderClient.fromEnv()` (a third party's
  sub-account): with no location configured the tools now fail instead of guessing.
- `ghl_delete_workflow` was defined by two modules and listed twice; the executing definition is the only one listed.
- `ghl_list_workflows`: GHL's `GET /workflows/` accepts `locationId` only (422 "property limit should not exist");
  `status` / `limit` / `skip` are now applied to the result locally.

### Tests
- `tests/workflow-builder-routing.test.ts`: every builder tool × (explicit id, no id, mismatched id), rotated key,
  no-fallback, and the `ghl_list_workflows` query.

---

## [2.3.2] — 2026-09-21 (hosted bridge)

### Added
- MCP **tool annotations** on every tool (`readOnlyHint`, `destructiveHint`, `openWorldHint`). Clients stop treating
  lookups as destructive writes: ChatGPT no longer asks for confirmation on reads, claude.ai can allow read-only
  tools separately. Conservative: `crm_prepare_*` counts as a write; only create/add/send-style tools are non-destructive.
- Protocol revision `2025-11-25` (what ChatGPT requests) is answered as such.

---

## [2.3.1] — 2026-09-21 (hosted bridge)

### Fixed
- JSON-RPC **notifications** (`notifications/initialized`, …) are acknowledged with `202` and an empty body.
  They used to be answered with a `Method not found` error carrying `id: null`, which strict Streamable-HTTP
  clients (ChatGPT) treat as a failed handshake — the connector saved but listed no tools.
- `initialize` answers with the protocol revision the client requested (`2025-06-18`, `2025-03-26`,
  `2024-11-05`) instead of always `2024-11-05`.
- `/mcp-gpt`: validation-only schema keywords (`minimum`, `maximum`, `maxLength`, `format`,
  `additionalProperties`, …) are dropped, objects always carry `properties`, untyped leaves become strings.

### Added
- One log line per call (endpoint, JSON-RPC method, tool name, client name — never arguments or tokens).

---

## [2.3.0] — 2026-09-21 (hosted bridge)

### Added
- **Per-sub-account keys:** `GHL_KEY_<locationId>=<pit>` — one env var per sub-account. Works together with
  `GHL_LOCATION_KEYS`; the legacy `GHL_API_KEY` + `GHL_LOCATION_ID` pair now counts as one key, so a
  single-location deployment becomes multi-location by adding one variable.
- **`MCP_TOKEN`:** the single bearer for every client. `MCP_ACCESS_TOKEN`, `MCP_READ_TOKEN` and
  `MCP_READ_TOKEN_SCOPE` remain accepted for one release.

### Fixed
- Calls that omitted `locationId` broke every tool whose schema requires it (`get_location`,
  `get_location_custom_values`, `get_location_custom_fields`, `get_location_tags`, …): the bridge stripped
  the argument and the request reached GHL as `/locations/undefined` → 401. Reads now fall back to the
  default sub-account; writes that require `locationId` ask for it explicitly.

### Docs
- Agency mode marked dormant: GoHighLevel does not offer `oauth.write` on Private Integrations.

---

## [1.0.0] — 2026-01-15

### Added — 520+ Tools across 40 categories

#### Contact Management (31 tools)
- `create_contact`, `get_contact`, `update_contact`, `delete_contact`, `search_contacts`
- `list_contacts`, `add_contact_tag`, `remove_contact_tag`, `bulk_update_contacts`
- Full contact lifecycle: notes, tasks, appointments, activities
- Contact merge, DND (do-not-disturb) management, custom field updates

#### Messaging & Conversations (20 tools)
- `send_sms`, `send_email`, `send_whatsapp`, `list_conversations`, `get_conversation`
- `create_conversation`, `update_conversation`, `delete_conversation`
- Message history, read receipts, conversation assignment

#### Opportunity Management (10 tools)
- `create_opportunity`, `get_opportunity`, `update_opportunity`, `delete_opportunity`
- `list_opportunities`, `move_opportunity_stage`, `get_pipelines`
- Pipeline management, stage transitions, deal value tracking

#### Calendar & Appointments (14 tools)
- `create_appointment`, `get_appointment`, `update_appointment`, `delete_appointment`
- `list_appointments`, `get_calendar_slots`, `list_calendars`
- Availability checking, recurring appointments, staff assignment

#### Blog Management (7 tools)
- `list_blog_posts`, `get_blog_post`, `create_blog_post`, `update_blog_post`, `delete_blog_post`
- `list_blog_categories`, `get_blog_authors`
- Full CMS: SEO fields, scheduling, category management

#### Email Marketing (5 tools)
- `list_email_campaigns`, `get_email_campaign`, `create_email_campaign`
- `update_email_campaign`, `delete_email_campaign`

#### Location Management (24 tools)
- Full sub-account configuration, business info, timezone, logo
- Social media links, payment gateway settings, custom values
- Snapshot management, location onboarding

#### Social Media Management (17 tools)
- `list_social_posts`, `create_social_post`, `schedule_social_post`
- `delete_social_post`, `get_social_accounts`, `list_social_categories`
- Multi-platform posting: Facebook, Instagram, LinkedIn, Twitter/X, GMB

#### Store Management (18 tools)
- `list_products`, `create_product`, `update_product`, `delete_product`
- `list_orders`, `get_order`, `update_order`, `list_coupons`, `create_coupon`
- E-commerce: inventory, fulfillment, discount codes

#### Payments Management (20 tools)
- `list_transactions`, `get_transaction`, `list_subscriptions`
- `create_payment_link`, `list_payment_integrations`
- Stripe integration, text2pay links, subscription management

#### Invoices & Billing (39 tools)
- Full invoice lifecycle: create, send, update, delete, mark paid
- Estimates, recurring billing, payment schedules
- Templates, line items, tax management

#### Voice AI (11 tools)
- `list_voice_agents`, `create_voice_agent`, `update_voice_agent`
- `list_voice_calls`, `get_voice_call`
- AI phone agents, call routing, voicemail

#### Custom Objects (9 tools)
- `list_objects`, `get_object`, `create_object_record`, `update_object_record`
- `delete_object_record`, `list_object_records`

#### Association Management (10 tools)
- Object-to-object associations, relationship mapping
- `create_association`, `delete_association`, `list_associations`

#### Custom Fields V2 (8 tools)
- `list_custom_fields`, `create_custom_field`, `update_custom_field`, `delete_custom_field`
- Field options, conditional logic, field grouping

#### Workflow Management (1 tool)
- `list_workflows` — enumerate all automations

#### Workflow Builder (7 tools)
- Create and manage workflow nodes, triggers, actions

#### Survey Management (2 tools)
- `list_surveys`, `get_survey_submissions`

#### Media Library (3 tools)
- `list_media_files`, `upload_media_file`, `delete_media_file`

#### Custom Menus (5 tools)
- White-label menu customization for sub-accounts

#### Marketplace & Billing (7 tools)
- `list_marketplace_installations`, `delete_marketplace_installation`
- App billing, subscription management, usage tracking

#### Phone System (2 tools)
- `list_phone_numbers`, `get_phone_number`

#### Proposals & Documents (4 tools)
- `list_documents`, `get_document`, `send_document`

---

### Infrastructure

- **MCP SDK**: `@modelcontextprotocol/sdk` v1.27.1 — 2025-11-25 spec compliance
- **Transports**: Stdio (Claude Desktop) + Streamable HTTP (Vercel/Railway)
- **Auth**: GoHighLevel Private Integrations API v2 (Bearer token)
- **Error handling**: Retry with exponential backoff, circuit breaker pattern
- **Rate limiting**: Automatic detection and wait on 429 responses
- **TypeScript**: Strict mode, full type definitions for all GHL API shapes
- **Testing**: Jest test suite with integration tests
- **Deployment**: Vercel, Railway, Render, Docker — all supported

### Documentation

- Full README with 500+ lines of examples and setup guides
- Claude Desktop and Cursor configuration snippets
- Deployment guides for all platforms
- Tool catalog with 520+ tools indexed by category
- Signet integration guide (SIGNET.md)

---

## [0.9.0] — 2025-12-01 (Original release by @mastanley13)

### Added
- Foundation MCP server for GoHighLevel
- Contact, conversation, and opportunity tools
- Basic Claude Desktop integration
- Initial deployment support

---

*Extended to 520+ tools by [@BusyBee3333](https://github.com/BusyBee3333)*
