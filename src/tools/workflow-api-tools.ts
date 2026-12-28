/**
 * GoHighLevel Workflows API tools (public API, Private Integration keys).
 *
 * GoHighLevel opened a public Workflows API on 2026-12-18 (Labs). Before that a key could only
 * list workflows; reading, building, publishing, deleting and execution logs needed the internal
 * API and a logged-in user. These tools use the public endpoints:
 *
 *   GET    /workflows/step-types
 *   POST   /workflows/definition/validate
 *   POST   /workflows/search
 *   POST   /workflows/
 *   GET    /workflows/{id}/definition
 *   PUT    /workflows/{id}/definition
 *   PUT    /workflows/{id}/status
 *   DELETE /workflows/{id}
 *   GET    /workflows/{id}/logs
 *   GET    /workflows/{id}/logs/aggregate
 *
 * Two things must be true per sub-account, and neither can be done by this server:
 *   1. Settings → Labs → "Workflows API & MCP" is on (else 403 WORKFLOW_API_NOT_ENABLED_FOR_LOCATION).
 *   2. The Private Integration carries the workflow scopes (workflows.readonly / .write /
 *      .publish / .delete / .logs).
 *
 * This module is registered after `workflows`, so its ghl_get_workflow, ghl_update_workflow_status
 * and ghl_get_workflow_executions replace the older "not available" versions of those names.
 * ghl_delete_workflow and ghl_publish_workflow stay defined by the builder module, which hands
 * them to `execute()` here when it only has a Private Integration key.
 */

import { Tool } from '@modelcontextprotocol/sdk/types.js';
import type { GHLToolClient, HttpMethod } from './ghl-tool-client.js';

const FAILURE_STATUSES = ['error', 'failed', 'failed_retry_limit_reached'];
const SOURCE_SYSTEM = 'ghl-mcp-bridge';

const LOCATION_PROP = {
  type: 'string',
  description: 'Sub-account (location). Uses the default if omitted.',
} as const;

const DEFINITION_PROP = {
  type: 'object',
  description:
    'Workflow definition: { name, triggers: [{ type, name, ... }], actions: [{ id, type, name, attributes }], ' +
    'edges: [{ from, to }], settings }. Step `type` keys and their fields come from ghl_get_workflow_step_types. ' +
    'What ghl_get_workflow returns is exactly what this accepts.',
  additionalProperties: true,
} as const;

function meta(access: 'read' | 'write' | 'delete', complexity: 'simple' | 'complex' = 'simple') {
  return { labels: { category: 'workflows', access, complexity } };
}

export class WorkflowApiTools {
  /** The Version header GoHighLevel accepted last; tried first on the next call. */
  private workingVersion: string | null = null;

  constructor(private ghlClient: GHLToolClient) {}

  getTools(): Tool[] {
    return [
      {
        name: 'ghl_get_workflow_step_types',
        description:
          'List the triggers and actions (step types) this sub-account can use in a workflow, with the fields each one needs. ' +
          'Call this before building or editing a workflow definition. Pass `query` to keep only entries that mention a word (e.g. "sms", "tag").',
        inputSchema: {
          type: 'object',
          properties: {
            locationId: LOCATION_PROP,
            query: { type: 'string', description: 'Optional text filter applied to the returned step types.' },
          },
          additionalProperties: false,
        },
        _meta: meta('read'),
      },
      {
        name: 'ghl_list_workflows_search',
        description:
          'Search workflows by name, status, folder or date (Workflows API). Returns summaries: id, name, status, folderId, updatedAt. ' +
          'Use `name` / `status` for the common cases or `filters` for anything else. Needs "Workflows API & MCP" on in Labs; ' +
          'ghl_list_workflows works without it.',
        inputSchema: {
          type: 'object',
          properties: {
            locationId: LOCATION_PROP,
            name: { type: 'string', description: 'Workflow name contains this text.' },
            status: { type: 'string', enum: ['draft', 'published'], description: 'Publish status.' },
            filters: {
              type: 'array',
              description:
                'Extra filters, combined with AND (max 20): { field, operator, value }. Fields: workflowId, name, status, type, ' +
                'customObjectType, folderId, updatedBy, createdAt, updatedAt. Operators: eq, not_eq, in, contains, not_contains (text); ' +
                'gt, gte, lt, lte (dates, ISO-8601). `in` takes an array.',
              items: { type: 'object', additionalProperties: true },
            },
            sort: {
              type: 'array',
              description: 'Sort order: [{ field, direction: "asc" | "desc" }]. Default: most recently updated first.',
              items: { type: 'object', additionalProperties: true },
            },
            limit: { type: 'number', description: 'Page size (default 20).' },
            offset: { type: 'number', description: 'Result offset. Do not combine with searchAfter.' },
            searchAfter: {
              type: 'array',
              items: { type: 'string' },
              description: 'Cursor from a previous response (`searchAfter`), sent back unchanged.',
            },
          },
          additionalProperties: false,
        },
        _meta: meta('read'),
      },
      {
        name: 'ghl_get_workflow',
        description:
          'Read one workflow in full: its name, status, version, triggers, actions (steps), the edges between steps and its settings. ' +
          'Needs the workflow ID (from ghl_list_workflows or ghl_list_workflows_search), never a name.',
        inputSchema: {
          type: 'object',
          properties: {
            locationId: LOCATION_PROP,
            workflowId: { type: 'string', description: 'Workflow ID.' },
          },
          required: ['workflowId'],
          additionalProperties: false,
        },
        _meta: meta('read'),
      },
      {
        name: 'check_workflow_definition',
        description:
          'Check a workflow definition for errors without saving anything. Returns `valid`, `errors` (block saving) and `warnings`. ' +
          'Checks run in stages, so fix the errors and check again. Run this before creating or updating a workflow.',
        inputSchema: {
          type: 'object',
          properties: { locationId: LOCATION_PROP, definition: DEFINITION_PROP },
          required: ['definition'],
          additionalProperties: false,
        },
        _meta: meta('read', 'complex'),
      },
      {
        name: 'ghl_create_workflow_from_definition',
        description:
          'Create a new workflow from a definition. It is always created as a DRAFT (nothing runs until it is published with ' +
          'ghl_update_workflow_status). GoHighLevel replaces the step IDs you send: use the IDs in the response for later edits.',
        inputSchema: {
          type: 'object',
          properties: { locationId: LOCATION_PROP, definition: DEFINITION_PROP },
          required: ['definition'],
          additionalProperties: false,
        },
        _meta: meta('write', 'complex'),
      },
      {
        name: 'ghl_update_workflow_definition',
        description:
          'REPLACE a workflow\'s whole definition. Any step that is not in the definition you send is deleted, and a contact waiting on a ' +
          'removed step will not continue. Safe order: set the workflow to draft (a published workflow cannot be overwritten), read it with ' +
          'ghl_get_workflow, change that definition, send all of it back with its `version` unchanged, then publish again.',
        inputSchema: {
          type: 'object',
          properties: {
            locationId: LOCATION_PROP,
            workflowId: { type: 'string', description: 'Workflow ID.' },
            definition: DEFINITION_PROP,
          },
          required: ['workflowId', 'definition'],
          additionalProperties: false,
        },
        _meta: meta('write', 'complex'),
      },
      {
        name: 'ghl_update_workflow_status',
        description:
          'Publish a workflow or set it back to draft. Publishing turns its triggers on for real contacts; GoHighLevel checks the whole ' +
          'workflow again first. Setting to draft turns triggers off and pauses contacts already in it at their next step.',
        inputSchema: {
          type: 'object',
          properties: {
            locationId: LOCATION_PROP,
            workflowId: { type: 'string', description: 'Workflow ID.' },
            status: {
              type: 'string',
              enum: ['published', 'draft', 'active', 'inactive'],
              description: '"published" (alias "active") or "draft" (alias "inactive").',
            },
          },
          required: ['workflowId', 'status'],
          additionalProperties: false,
        },
        _meta: meta('write'),
      },
      {
        name: 'ghl_get_workflow_executions',
        description:
          'Execution logs of one workflow, newest first: one record per step per run, with the outcome, the contact (name and email) and, ' +
          'for failed steps, the error. Use failuresOnly for "which steps failed and for whom", contactId for "what happened to this ' +
          'contact". Covers up to 30 days per call (default: the last 30) and goes back 60 days. Test runs are not included. ' +
          'For the next (older) page send action "next" with referenceId and referenceCreatedAt from `nextCursor` and the same filters.',
        inputSchema: {
          type: 'object',
          properties: {
            locationId: LOCATION_PROP,
            workflowId: { type: 'string', description: 'Workflow ID.' },
            failuresOnly: { type: 'boolean', description: 'Only failed steps (error, failed, failed_retry_limit_reached).' },
            statuses: {
              type: 'array',
              items: { type: 'string' },
              description:
                'Only these outcomes, e.g. added_to_workflow, success, error, failed, failed_retry_limit_reached, skipped, waiting, finished.',
            },
            types: { type: 'array', items: { type: 'string' }, description: 'Only these step types (max 10), e.g. email, sms.' },
            contactId: { type: 'string', description: 'Only logs for this contact.' },
            executionId: { type: 'string', description: 'Only the steps of one run (`workflowStatusId` of any record from it).' },
            recordId: { type: 'string', description: 'Only logs for one record (record-based workflows). Send with recordType.' },
            recordType: { type: 'string', description: 'Object type of recordId, e.g. opportunity.' },
            startDate: { type: 'string', description: 'Start of the range (ISO 8601). Send together with endDate.' },
            endDate: { type: 'string', description: 'End of the range (ISO 8601), at most 30 days after startDate.' },
            limit: { type: 'number', description: 'Records per page, 1-100 (default 15).' },
            action: { type: 'string', enum: ['first', 'next'], description: '"next" for the following (older) page.' },
            referenceId: { type: 'string', description: '`nextCursor.referenceId` from the previous response.' },
            referenceCreatedAt: { type: 'string', description: '`nextCursor.referenceCreatedAt` from the previous response, unchanged.' },
          },
          required: ['workflowId'],
          additionalProperties: false,
        },
        _meta: meta('read'),
      },
      {
        name: 'ghl_get_workflow_log_stats',
        description:
          'Count a workflow\'s log records, grouped by status, step, step type, removal reason or time. Answers "how many": enrollments ' +
          '(statuses: added_to_workflow), failures per step (failuresOnly + groupBy stepId), why contacts left (types: remove_from_workflow, ' +
          'groupBy removedReason), weekly trend (groupBy week). Up to 30 days per call, 60 days back.',
        inputSchema: {
          type: 'object',
          properties: {
            locationId: LOCATION_PROP,
            workflowId: { type: 'string', description: 'Workflow ID.' },
            groupBy: {
              type: 'array',
              items: { type: 'string', enum: ['status', 'type', 'stepId', 'removedReason', 'week', 'day', 'hour'] },
              description: 'Dimensions to group by (one time bucket at most). Default: status.',
            },
            failuresOnly: { type: 'boolean', description: 'Count only failed steps.' },
            statuses: { type: 'array', items: { type: 'string' }, description: 'Count only these outcomes.' },
            types: { type: 'array', items: { type: 'string' }, description: 'Count only these step types.' },
            removedReasons: { type: 'array', items: { type: 'string' }, description: 'Count only these removal reasons, e.g. end_of_workflow.' },
            startDate: { type: 'string', description: 'Start of the range (ISO 8601). Send together with endDate.' },
            endDate: { type: 'string', description: 'End of the range (ISO 8601), at most 30 days after startDate.' },
            timezone: { type: 'string', description: 'IANA timezone for week/day/hour buckets, e.g. America/New_York. Default UTC.' },
            limit: { type: 'number', description: 'Maximum grouped rows (default 1000, max 5000).' },
          },
          required: ['workflowId'],
          additionalProperties: false,
        },
        _meta: meta('read'),
      },
    ];
  }

  /** Registry entry point. */
  async executeWorkflowApiTool(name: string, params: Record<string, unknown>): Promise<unknown> {
    return this.execute(name, params || {});
  }

  /**
   * Also called by WorkflowBuilderTools for ghl_delete_workflow / ghl_publish_workflow when it
   * only has a Private Integration key.
   */
  async execute(name: string, params: Record<string, unknown>): Promise<unknown> {
    switch (name) {
      case 'ghl_get_workflow_step_types':
        return this.stepTypes(params);
      case 'ghl_list_workflows_search':
        return this.search(params);
      case 'ghl_get_workflow':
        return this.call('GET', `/workflows/${this.id(params)}/definition`, params, 'View Workflows (workflows.readonly)');
      case 'check_workflow_definition':
        return this.call('POST', '/workflows/definition/validate', params, 'Edit Workflows (workflows.write)', this.definition(params));
      case 'ghl_create_workflow_from_definition':
        return this.call('POST', '/workflows/', params, 'Edit Workflows (workflows.write)', this.definition(params));
      case 'ghl_update_workflow_definition':
        return this.updateDefinition(params);
      case 'ghl_update_workflow_status':
        return this.setStatus(params, String(params.status || ''));
      case 'ghl_publish_workflow':
        return this.setStatus(params, 'published');
      case 'ghl_delete_workflow':
        return this.remove(params);
      case 'ghl_get_workflow_executions':
        return this.logs(params);
      case 'ghl_get_workflow_log_stats':
        return this.logStats(params);
      default:
        throw new Error(`Unknown workflow API tool: ${name}`);
    }
  }

  // ─── Handlers ──────────────────────────────────────────────

  private async stepTypes(params: Record<string, unknown>): Promise<unknown> {
    const data = await this.call('GET', '/workflows/step-types', params, 'View Workflows (workflows.readonly)');
    const query = typeof params.query === 'string' ? params.query.trim().toLowerCase() : '';
    return query ? this.filterArrays(data, query, 2) : data;
  }

  private async search(params: Record<string, unknown>): Promise<unknown> {
    const filters = Array.isArray(params.filters) ? [...params.filters] : [];
    if (typeof params.name === 'string' && params.name.trim())
      filters.push({ field: 'name', operator: 'contains', value: params.name.trim() });
    if (typeof params.status === 'string' && params.status.trim())
      filters.push({ field: 'status', operator: 'eq', value: params.status.trim() });
    if (params.offset !== undefined && params.searchAfter !== undefined)
      throw new Error('Send offset or searchAfter, not both. Nothing was sent to GoHighLevel.');

    const body: Record<string, unknown> = {};
    if (filters.length) body.filters = filters;
    if (Array.isArray(params.sort) && params.sort.length) body.sort = params.sort;
    for (const key of ['limit', 'offset', 'searchAfter']) if (params[key] !== undefined) body[key] = params[key];
    return this.call('POST', '/workflows/search', params, 'View Workflows (workflows.readonly)', body);
  }

  private async updateDefinition(params: Record<string, unknown>): Promise<unknown> {
    const definition = this.definition(params);
    // The update replaces the whole workflow. `version` is GoHighLevel's guard against overwriting
    // an edit made in the builder since the definition was read; without it there is no guard.
    if (definition.version === undefined || definition.version === null)
      throw new Error(
        'ghl_update_workflow_definition needs the `version` that ghl_get_workflow returned, sent back unchanged: the update ' +
        'replaces the whole workflow, and the version is what stops it overwriting a newer edit. Read the workflow first, ' +
        'change that definition and send all of it back. Nothing was sent to GoHighLevel.'
      );
    return this.call('PUT', `/workflows/${this.id(params)}/definition`, params, 'Edit Workflows (workflows.write)', definition);
  }

  private async setStatus(params: Record<string, unknown>, requested: string): Promise<unknown> {
    const wanted = requested.trim().toLowerCase();
    const status = wanted === 'published' || wanted === 'active' ? 'published'
      : wanted === 'draft' || wanted === 'inactive' ? 'draft' : '';
    if (!status) throw new Error('status must be "published" or "draft". Nothing was sent to GoHighLevel.');
    return this.call('PUT', `/workflows/${this.id(params)}/status`, params, 'Publish Workflows (workflows.publish)', { status });
  }

  private async remove(params: Record<string, unknown>): Promise<unknown> {
    const workflowId = this.id(params);
    const data = await this.call('DELETE', `/workflows/${workflowId}`, params, 'Delete Workflows (workflows.delete)');
    return { success: true, message: `Workflow ${decodeURIComponent(workflowId)} deleted`, workflowId: decodeURIComponent(workflowId), response: data };
  }

  private async logs(params: Record<string, unknown>): Promise<unknown> {
    const query = new URLSearchParams();
    this.appendList(query, 'statuses', params.failuresOnly === true ? FAILURE_STATUSES : params.statuses);
    this.appendList(query, 'types', params.types);
    this.appendScalars(query, params, [
      'contactId', 'executionId', 'recordId', 'recordType', 'startDate', 'endDate', 'limit',
      'action', 'referenceId', 'referenceCreatedAt',
    ]);
    if (params.action === 'next' && (!params.referenceId || !params.referenceCreatedAt))
      throw new Error('action "next" needs referenceId and referenceCreatedAt from the previous response\'s nextCursor. Nothing was sent to GoHighLevel.');
    return this.call('GET', `/workflows/${this.id(params)}/logs`, params, 'View Workflow Logs (workflows.logs)', undefined, query);
  }

  private async logStats(params: Record<string, unknown>): Promise<unknown> {
    const query = new URLSearchParams();
    this.appendList(query, 'groupBy', params.groupBy);
    this.appendList(query, 'statuses', params.failuresOnly === true ? FAILURE_STATUSES : params.statuses);
    this.appendList(query, 'types', params.types);
    this.appendList(query, 'removedReasons', params.removedReasons);
    this.appendScalars(query, params, ['startDate', 'endDate', 'timezone', 'limit']);
    return this.call('GET', `/workflows/${this.id(params)}/logs/aggregate`, params, 'View Workflow Logs (workflows.logs)', undefined, query);
  }

  // ─── Request plumbing ──────────────────────────────────────

  private locationId(): string {
    const locationId = this.ghlClient.getConfig().locationId;
    if (!locationId) throw new Error('No sub-account (locationId) is configured for the workflow tools.');
    return locationId;
  }

  private id(params: Record<string, unknown>): string {
    const workflowId = typeof params.workflowId === 'string' ? params.workflowId.trim() : '';
    if (!workflowId) throw new Error('workflowId is required. Nothing was sent to GoHighLevel.');
    return encodeURIComponent(workflowId);
  }

  private definition(params: Record<string, unknown>): Record<string, unknown> {
    let definition: unknown = params.definition;
    if (typeof definition === 'string') {
      try { definition = JSON.parse(definition); } catch { throw new Error('definition is not valid JSON. Nothing was sent to GoHighLevel.'); }
    }
    if (!definition || typeof definition !== 'object' || Array.isArray(definition))
      throw new Error('definition must be an object. Nothing was sent to GoHighLevel.');
    const copy = { ...(definition as Record<string, unknown>) };
    // `source` is required by GoHighLevel: the name of the app that wrote the workflow.
    if (!copy.source) copy.source = { system: SOURCE_SYSTEM };
    return copy;
  }

  /** Version headers to try, in order. The API reference says v4; the support guide says v3. */
  private versions(): string[] {
    const pinned = (process.env.GHL_WORKFLOWS_API_VERSION || '').trim();
    if (pinned) return [pinned];
    const all = ['v4', 'v3'];
    return this.workingVersion ? [this.workingVersion, ...all.filter(v => v !== this.workingVersion)] : all;
  }

  private async call(
    method: HttpMethod,
    path: string,
    params: Record<string, unknown>,
    scope: string,
    body?: Record<string, unknown>,
    query: URLSearchParams = new URLSearchParams()
  ): Promise<unknown> {
    const locationId = this.locationId();
    // The bridge picks this instance from the same argument; never act in another sub-account.
    const requested = typeof params.locationId === 'string' ? params.locationId.trim() : '';
    if (requested && requested !== locationId)
      throw new Error(`Refusing: asked to act in sub-account "${requested}" but these workflow tools are bound to "${locationId}". Nothing was sent to GoHighLevel.`);

    const full = new URLSearchParams({ locationId });
    query.forEach((value, key) => full.append(key, value));
    const url = `${path}?${full.toString()}`;

    const versions = this.versions();
    let lastError: unknown;
    for (let i = 0; i < versions.length; i++) {
      try {
        const response = await this.ghlClient.makeRequest(method, url, body, { version: versions[i] });
        if (response && response.success === false) throw Object.assign(new Error(response.error?.message || 'Request failed'), { details: response.error?.details });
        this.workingVersion = versions[i];
        return response?.data ?? response;
      } catch (err) {
        lastError = err;
        if (i < versions.length - 1 && this.isVersionError(err)) continue;
        break;
      }
    }
    throw this.explain(lastError, locationId, scope);
  }

  private isVersionError(err: any): boolean {
    if (this.errorText(err).includes('WORKFLOW_API_NOT_ENABLED_FOR_LOCATION')) return false;
    return /version/i.test(String(err?.message || '')) && !/your version is outdated/i.test(String(err?.message || ''));
  }

  private errorText(err: any): string {
    let details = '';
    try { details = err?.details ? JSON.stringify(err.details) : ''; } catch { /* not serialisable */ }
    return `${err?.message || ''} ${details}`;
  }

  /** Turn GoHighLevel's answer into something a person can act on. */
  private explain(err: any, locationId: string, scope: string): Error {
    const text = this.errorText(err);
    const status = Number(err?.status) || Number((String(err?.message || '').match(/\((\d{3})\)/) || [])[1]) || 0;
    const original = String(err?.message || 'Unknown error');
    let details = '';
    try { details = err?.details ? ` Details: ${JSON.stringify(err.details).slice(0, 6000)}` : ''; } catch { /* ignore */ }

    if (text.includes('WORKFLOW_API_NOT_ENABLED_FOR_LOCATION'))
      return new Error(
        `The Workflows API is switched off for sub-account ${locationId}. In GoHighLevel open that sub-account's ` +
        `Settings → Labs and turn on "Workflows API & MCP" (it can take up to 15 minutes to apply), then try again. ` +
        `The key and its permissions are not the problem. Nothing was changed.`
      );
    if (status === 401)
      return new Error(
        `GoHighLevel refused the key for this workflow call (${original}). The Private Integration for sub-account ` +
        `${locationId} most likely lacks the permission "${scope}": add it under Settings → Private Integrations ` +
        `(search "workflows" in Scopes) and store the new token. Nothing was changed.`
      );
    if (status === 409)
      return new Error(`${original}. A published workflow cannot be overwritten: set it to draft with ghl_update_workflow_status, update it, then publish again.${details}`);
    if (/version is outdated/i.test(text))
      return new Error(`${original}. Someone changed this workflow after it was read. Read it again with ghl_get_workflow, re-apply the change and retry.`);
    return new Error(`${original}${details}`);
  }

  private appendList(query: URLSearchParams, key: string, value: unknown): void {
    const list = Array.isArray(value) ? value : typeof value === 'string' && value.trim() ? value.split(',') : [];
    const clean = list.map(item => String(item).trim()).filter(Boolean);
    if (clean.length) query.append(key, clean.join(','));
  }

  private appendScalars(query: URLSearchParams, params: Record<string, unknown>, keys: string[]): void {
    for (const key of keys) {
      const value = params[key];
      if (value !== undefined && value !== null && value !== '') query.append(key, String(value));
    }
  }

  /** Keep only array entries that mention `query`, down to `depth` levels of nesting. */
  private filterArrays(value: unknown, query: string, depth: number): unknown {
    if (Array.isArray(value)) return value.filter(item => JSON.stringify(item ?? '').toLowerCase().includes(query));
    if (depth > 0 && value && typeof value === 'object')
      return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, this.filterArrays(v, query, depth - 1)]));
    return value;
  }
}
