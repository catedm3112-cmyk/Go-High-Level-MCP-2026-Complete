/**
 * Public Workflows API tools (GoHighLevel Labs, 2026-12). These check the request each tool
 * sends and the guards that send nothing. They do not establish what GoHighLevel answers.
 */
import { WorkflowApiTools } from '../../src/tools/workflow-api-tools';
import { WorkflowBuilderTools } from '../../src/tools/workflow-builder-tools';
import { ToolRegistry } from '../../src/tool-registry';

const LOC = 'locBound';

type Sent = { method: string; path: string; body: any; version?: string };

function ghlError(status: number, message: string, details?: unknown): Error {
  return Object.assign(new Error(`GHL API Error (${status}): ${message}`), { status, details });
}

function makeClient(respond: (req: Sent) => unknown = () => ({ ok: true })) {
  const sent: Sent[] = [];
  const client: any = {
    getConfig: () => ({ locationId: LOC, accessToken: 'pit-key' }),
    makeRequest: async (method: string, path: string, body?: any, options?: { version: string }) => {
      const req = { method, path, body, version: options?.version };
      sent.push(req);
      const out = respond(req);
      if (out instanceof Error) throw out;
      return { success: true, data: out };
    },
  };
  return { client, sent, tools: new WorkflowApiTools(client) };
}

describe('WorkflowApiTools requests', () => {
  const savedEnv = process.env.GHL_WORKFLOWS_API_VERSION;
  beforeEach(() => { delete process.env.GHL_WORKFLOWS_API_VERSION; });
  afterAll(() => { if (savedEnv !== undefined) process.env.GHL_WORKFLOWS_API_VERSION = savedEnv; });

  it('reads a definition for the bound sub-account with the v4 header', async () => {
    const { tools, sent } = makeClient(() => ({ name: 'wf', version: 3 }));
    const out = await tools.execute('ghl_get_workflow', { workflowId: 'wf 1' });
    expect(sent).toEqual([{ method: 'GET', path: `/workflows/wf%201/definition?locationId=${LOC}`, body: undefined, version: 'v4' }]);
    expect(out).toEqual({ name: 'wf', version: 3 });
  });

  it('falls back to v3 on a version error and remembers it', async () => {
    const { tools, sent } = makeClient(req => req.version === 'v4' ? ghlError(401, 'version header was not found') : { ok: 1 });
    await tools.execute('ghl_get_workflow', { workflowId: 'a' });
    await tools.execute('ghl_get_workflow', { workflowId: 'b' });
    expect(sent.map(r => r.version)).toEqual(['v4', 'v3', 'v3']);
  });

  it('sends only the pinned version when GHL_WORKFLOWS_API_VERSION is set', async () => {
    process.env.GHL_WORKFLOWS_API_VERSION = 'v3';
    const { tools, sent } = makeClient(() => ghlError(401, 'version header was not found'));
    await expect(tools.execute('ghl_get_workflow', { workflowId: 'a' })).rejects.toThrow();
    expect(sent.map(r => r.version)).toEqual(['v3']);
  });

  it('builds search filters from name and status', async () => {
    const { tools, sent } = makeClient();
    await tools.execute('ghl_list_workflows_search', { name: 'intake', status: 'draft', limit: 5 });
    expect(sent[0].method).toBe('POST');
    expect(sent[0].path).toBe(`/workflows/search?locationId=${LOC}`);
    expect(sent[0].body).toEqual({
      filters: [
        { field: 'name', operator: 'contains', value: 'intake' },
        { field: 'status', operator: 'eq', value: 'draft' },
      ],
      limit: 5,
    });
  });

  it('validates and creates with a source, without touching the caller\'s object', async () => {
    const { tools, sent } = makeClient();
    const definition = { name: 'x', triggers: [], actions: [], edges: [] };
    await tools.execute('check_workflow_definition', { definition });
    await tools.execute('ghl_create_workflow_from_definition', { definition: JSON.stringify(definition) });
    expect(sent.map(r => `${r.method} ${r.path}`)).toEqual([
      `POST /workflows/definition/validate?locationId=${LOC}`,
      `POST /workflows/?locationId=${LOC}`,
    ]);
    expect(sent[0].body.source).toEqual({ system: 'ghl-mcp-bridge' });
    expect(sent[1].body.name).toBe('x');
    expect(definition).not.toHaveProperty('source');
  });

  it('maps status aliases and publishes through the status endpoint', async () => {
    const { tools, sent } = makeClient();
    await tools.execute('ghl_update_workflow_status', { workflowId: 'w', status: 'active' });
    await tools.execute('ghl_update_workflow_status', { workflowId: 'w', status: 'inactive' });
    await tools.execute('ghl_publish_workflow', { workflowId: 'w' });
    expect(sent.map(r => [r.method, r.path, r.body.status])).toEqual([
      ['PUT', `/workflows/w/status?locationId=${LOC}`, 'published'],
      ['PUT', `/workflows/w/status?locationId=${LOC}`, 'draft'],
      ['PUT', `/workflows/w/status?locationId=${LOC}`, 'published'],
    ]);
  });

  it('deletes through DELETE /workflows/{id}', async () => {
    const { tools, sent } = makeClient();
    const out: any = await tools.execute('ghl_delete_workflow', { workflowId: 'w' });
    expect(sent[0]).toMatchObject({ method: 'DELETE', path: `/workflows/w?locationId=${LOC}` });
    expect(out.workflowId).toBe('w');
  });

  it('turns failuresOnly into the three failure statuses for logs and statistics', async () => {
    const { tools, sent } = makeClient();
    await tools.execute('ghl_get_workflow_executions', { workflowId: 'w', failuresOnly: true, contactId: 'c1', limit: 50 });
    await tools.execute('ghl_get_workflow_log_stats', { workflowId: 'w', failuresOnly: true, groupBy: ['stepId', 'type'], timezone: 'America/New_York' });
    const logs = new URL(`http://x${sent[0].path}`);
    expect(logs.pathname).toBe('/workflows/w/logs');
    expect(Object.fromEntries(logs.searchParams)).toEqual({
      locationId: LOC, statuses: 'error,failed,failed_retry_limit_reached', contactId: 'c1', limit: '50',
    });
    const stats = new URL(`http://x${sent[1].path}`);
    expect(stats.pathname).toBe('/workflows/w/logs/aggregate');
    expect(Object.fromEntries(stats.searchParams)).toEqual({
      locationId: LOC, groupBy: 'stepId,type', statuses: 'error,failed,failed_retry_limit_reached', timezone: 'America/New_York',
    });
  });

  it('filters step types locally by query', async () => {
    const { tools } = makeClient(() => ({ triggers: [{ type: 'contact_created' }], actions: [{ type: 'sms' }, { type: 'add_contact_tag' }] }));
    const out: any = await tools.execute('ghl_get_workflow_step_types', { query: 'SMS' });
    expect(out).toEqual({ triggers: [], actions: [{ type: 'sms' }] });
  });
});

describe('WorkflowApiTools guards (nothing is sent)', () => {
  it.each([
    ['ghl_get_workflow', {}],
    ['ghl_update_workflow_status', { workflowId: 'w', status: 'paused' }],
    ['ghl_update_workflow_definition', { workflowId: 'w', definition: { name: 'x', actions: [] } }],
    ['ghl_create_workflow_from_definition', { definition: 'not json' }],
    ['ghl_list_workflows_search', { offset: 0, searchAfter: ['1'] }],
    ['ghl_get_workflow_executions', { workflowId: 'w', action: 'next' }],
    ['ghl_get_workflow', { workflowId: 'w', locationId: 'someOtherLocation' }],
  ] as [string, Record<string, unknown>][])('%s %j', async (tool, args) => {
    const { tools, sent } = makeClient();
    await expect(tools.execute(tool, args)).rejects.toThrow();
    expect(sent).toHaveLength(0);
  });

  it('sends an update that carries the version it read', async () => {
    const { tools, sent } = makeClient();
    await tools.execute('ghl_update_workflow_definition', { workflowId: 'w', definition: { name: 'x', version: 7, actions: [] } });
    expect(sent[0]).toMatchObject({ method: 'PUT', path: `/workflows/w/definition?locationId=${LOC}` });
    expect(sent[0].body.version).toBe(7);
  });
});

describe('WorkflowApiTools error messages', () => {
  it('says where to turn the Labs switch on, without retrying another version', async () => {
    const { tools, sent } = makeClient(() => ghlError(403, 'Forbidden', { code: 'WORKFLOW_API_NOT_ENABLED_FOR_LOCATION' }));
    await expect(tools.execute('ghl_get_workflow', { workflowId: 'w' })).rejects.toThrow(/Settings → Labs.*Workflows API & MCP/);
    expect(sent).toHaveLength(1);
  });

  it('names the missing permission on 401', async () => {
    const { tools } = makeClient(() => ghlError(401, 'The token is not authorized for this scope.'));
    await expect(tools.execute('ghl_delete_workflow', { workflowId: 'w' })).rejects.toThrow(/Delete Workflows \(workflows\.delete\)/);
  });

  it('keeps validation details in the message', async () => {
    const { tools } = makeClient(() => ghlError(422, 'Validation failed', { errors: [{ ruleId: 'ASSET_SMS_TEMPLATE_NOT_FOUND' }] }));
    await expect(tools.execute('check_workflow_definition', { definition: { name: 'x' } })).rejects.toThrow(/ASSET_SMS_TEMPLATE_NOT_FOUND/);
  });

  it('explains an outdated version without treating it as a header problem', async () => {
    const { tools, sent } = makeClient(() => ghlError(422, 'Your version is outdated'));
    await expect(tools.execute('ghl_update_workflow_definition', { workflowId: 'w', definition: { version: 1 } }))
      .rejects.toThrow(/Read it again with ghl_get_workflow/);
    expect(sent).toHaveLength(1);
  });
});

describe('registration', () => {
  const savedEnv = { ...process.env };
  afterEach(() => { process.env = { ...savedEnv }; });

  it('replaces the old "not available" workflow tools and keeps one definition per name', () => {
    const { client } = makeClient();
    const registry = new ToolRegistry(client);
    const names = registry.getAllToolNames();
    for (const name of [
      'ghl_get_workflow_step_types', 'ghl_list_workflows_search', 'ghl_get_workflow', 'check_workflow_definition',
      'ghl_create_workflow_from_definition', 'ghl_update_workflow_definition', 'ghl_update_workflow_status',
      'ghl_get_workflow_executions', 'ghl_get_workflow_log_stats', 'ghl_delete_workflow', 'ghl_publish_workflow',
    ]) expect(names.filter(n => n === name)).toHaveLength(1);
    const def = registry.getAllToolDefinitions([]).find(t => t.name === 'ghl_get_workflow')!;
    expect(def.description).not.toMatch(/Unavailable/);
  });

  it('routes ghl_get_workflow through the registry to the public API', async () => {
    const { client, sent } = makeClient(() => ({ name: 'wf' }));
    const registry = new ToolRegistry(client);
    await registry.callTool('ghl_get_workflow', { workflowId: 'w' });
    expect(sent).toEqual([{ method: 'GET', path: `/workflows/w/definition?locationId=${LOC}`, body: undefined, version: 'v4' }]);
  });

  it('with a key only, the builder hands delete and publish to the public API and names a replacement for the rest', async () => {
    for (const k of ['GHL_FIREBASE_API_KEY', 'GHL_FIREBASE_REFRESH_TOKEN', 'GHL_REFRESH_TOKEN', 'GHL_AUTH_REFRESH_TOKEN']) delete process.env[k];
    process.env.HOME = '/nonexistent-home';
    const { client, sent, tools } = makeClient();
    const builder = new WorkflowBuilderTools(client, tools);

    const deleted = await builder.executeWorkflowBuilderTool('ghl_delete_workflow', { workflowId: 'w', locationId: LOC });
    expect(deleted.isError).toBeFalsy();
    const published = await builder.executeWorkflowBuilderTool('ghl_publish_workflow', { workflowId: 'w' });
    expect(published.isError).toBeFalsy();
    expect(sent.map(r => `${r.method} ${r.path}`)).toEqual([
      `DELETE /workflows/w?locationId=${LOC}`,
      `PUT /workflows/w/status?locationId=${LOC}`,
    ]);

    const created = await builder.executeWorkflowBuilderTool('ghl_create_workflow', { name: 'n' });
    expect(created.isError).toBe(true);
    expect(created.content[0].text).toMatch(/ghl_create_workflow_from_definition/);
    expect(sent).toHaveLength(2);
  });
});
