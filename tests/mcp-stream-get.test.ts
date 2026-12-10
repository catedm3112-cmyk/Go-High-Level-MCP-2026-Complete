// A Streamable HTTP client opens the optional server-to-client stream with
// `GET <endpoint>` + `Accept: text/event-stream`. This server offers no such stream,
// and the spec's answer for that is 405. Answering 200 (the pre-2.3.7 behaviour) reads
// as "stream opened, then closed", and SDK clients reconnect about once a second.
const handler = require("../api/mcp-full.js");

function mockRes() {
  const headers: Record<string, unknown> = {};
  const res: any = {
    statusCode: 200,
    body: undefined as unknown,
    ended: false,
    setHeader(name: string, value: unknown) { headers[name.toLowerCase()] = value; return res; },
    getHeader(name: string) { return headers[name.toLowerCase()]; },
    status(code: number) { res.statusCode = code; return res; },
    json(payload: unknown) { res.body = payload; res.ended = true; return res; },
    end(payload?: unknown) { if (payload !== undefined) res.body = payload; res.ended = true; return res; },
  };
  return res;
}

function get(url: string, accept?: string) {
  return {
    method: "GET",
    url,
    headers: { authorization: "Bearer test-token", ...(accept ? { accept } : {}) },
  };
}

describe("GET on the Streamable HTTP endpoints", () => {
  const originalToken = process.env.MCP_TOKEN;
  let logSpy: jest.SpyInstance;

  beforeEach(() => {
    process.env.MCP_TOKEN = "test-token";
    logSpy = jest.spyOn(console, "log").mockImplementation(() => undefined);
  });

  afterEach(() => {
    logSpy.mockRestore();
    if (originalToken === undefined) delete process.env.MCP_TOKEN;
    else process.env.MCP_TOKEN = originalToken;
  });

  for (const url of ["/mcp", "/mcp-full", "/mcp-gpt", "/mcp?x=1"]) {
    it(`answers a stream request on ${url} with 405 and Allow: POST`, async () => {
      const res = mockRes();
      await handler(get(url, "text/event-stream"), res);
      expect(res.statusCode).toBe(405);
      expect(res.getHeader("Allow")).toBe("POST");
      expect(res.ended).toBe(true);
    });
  }

  it("treats a mixed Accept header that includes text/event-stream as a stream request", async () => {
    const res = mockRes();
    await handler(get("/mcp", "application/json, text/event-stream"), res);
    expect(res.statusCode).toBe(405);
  });

  it("logs the stream request once, with the caller's user agent and no token", async () => {
    const res = mockRes();
    const req = get("/mcp", "text/event-stream");
    (req.headers as Record<string, string>)["user-agent"] = "node";
    await handler(req, res);
    const lines = logSpy.mock.calls.map(c => String(c[0]));
    const line = lines.find(l => l.includes("GET-stream"));
    expect(line).toBeDefined();
    expect(JSON.parse(line as string)).toEqual(expect.objectContaining({ ep: "/mcp", ua: "node" }));
    expect(lines.join("\n")).not.toContain("test-token");
  });

  it("still requires the token before answering", async () => {
    const res = mockRes();
    const req = get("/mcp", "text/event-stream");
    req.headers.authorization = "Bearer wrong";
    await handler(req, res);
    expect(res.statusCode).toBe(401);
  });
});
