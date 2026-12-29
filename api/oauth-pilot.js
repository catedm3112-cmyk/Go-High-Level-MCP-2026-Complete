// OAuth-only, read-only MCP surface. Legacy bearer auth stays entirely separate.
const { createPublicKey, verify } = require("node:crypto");
const TOOLS = new Set(["list_locations", "get_location", "get_pipelines", "ghl_list_workflows"]);
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const locationId = /^[A-Za-z0-9_-]{1,80}$/;
const MAX_BODY = 65536;
function config(env = process.env) {
  try {
    const issuer = new URL(env.MCP_OAUTH_ISSUER);
    const resource = new URL(env.MCP_OAUTH_RESOURCE);
    if (issuer.protocol !== "https:" || resource.protocol !== "https:" ||
        issuer.username || issuer.password || issuer.search || issuer.hash ||
        resource.username || resource.password || resource.search || resource.hash ||
        !issuer.pathname.endsWith("/auth/v1") || resource.pathname !== "/mcp-oauth" ||
        !uuid.test(env.MCP_OAUTH_OWNER_ID || "")) return null;
    const clients = JSON.parse(env.MCP_OAUTH_CLIENTS || "{}");
    if (!clients || typeof clients !== "object" || Array.isArray(clients)) return null;
    const entries = Object.entries(clients);
    if (entries.some(([id, locations]) => !uuid.test(id) ||
        !Array.isArray(locations) || !locations.length || locations.some(id => typeof id !== "string" || !locationId.test(id)))) return null;
    return { issuer: issuer.href, resource: resource.href, owner: env.MCP_OAUTH_OWNER_ID, clients };
  } catch { return null; }
}
const jwksCache = new Map();
async function jwks(issuer, fetcher = fetch, force = false) {
  const old = jwksCache.get(issuer);
  if (!force && old && old.expires > Date.now()) return old.keys;
  const response = await fetcher(issuer + "/.well-known/jwks.json", {
    redirect: "error", signal: AbortSignal.timeout(6000), headers: { accept: "application/json" }
  });
  if (!response.ok) throw Error("Signing keys unavailable");
  const body = await response.json();
  if (!Array.isArray(body.keys) || body.keys.length > 50) throw Error("Invalid signing keys");
  jwksCache.set(issuer, { keys: body.keys, expires: Date.now() + 300000 });
  return body.keys;
}
function decode(part) { return JSON.parse(Buffer.from(part,"base64url").toString("utf8")); }
async function validate(token, cfg, {fetcher = fetch, now = Math.floor(Date.now()/1000)} = {}) {
  if (typeof token !== "string" || token.length > 16000 || !cfg) return null;
  try {
    const parts = token.split(".");
    if (parts.length !== 3 || parts.some(p => !/^[A-Za-z0-9_-]+$/.test(p))) return null;
    const header = decode(parts[0]), claims = decode(parts[1]);
    if (!["ES256","RS256","EdDSA"].includes(header.alg) || typeof header.kid !== "string" ||
        header.crit || header.jku || header.jwk || header.x5u) return null;
    // Never accept a general Supabase session token or a token issued for another MCP resource.
    const aud = typeof claims.aud === "string" ? [claims.aud] : claims.aud;
    if (claims.iss !== cfg.issuer || !Array.isArray(aud) || (aud.length !== 1 || aud[0] !== cfg.resource) ||
        claims.sub !== cfg.owner || claims.role !== "mcp_highlevel_pilot" || claims.is_anonymous !== false ||
        !Number.isFinite(claims.exp) || claims.exp <= now || !Number.isFinite(claims.iat) ||
        claims.iat > now + 30 || (claims.nbf !== undefined && (!Number.isFinite(claims.nbf) || claims.nbf > now)) ||
        typeof claims.client_id !== "string" || !Object.hasOwn(cfg.clients, claims.client_id)) return null;
    const compatible = k => k.kid === header.kid && (!k.alg || k.alg === header.alg) && (!k.use || k.use === "sig") &&
      ((header.alg === "ES256" && k.kty === "EC" && k.crv === "P-256") ||
       (header.alg === "RS256" && k.kty === "RSA") ||
       (header.alg === "EdDSA" && k.kty === "OKP" && k.crv === "Ed25519"));
    let keys = await jwks(cfg.issuer, fetcher);
    let key = keys.find(compatible);
    if (!key) { keys = await jwks(cfg.issuer, fetcher, true); key = keys.find(compatible); }
    if (!key) return null;
    const publicKey = createPublicKey({ key, format:"jwk" });
    const signature = Buffer.from(parts[2],"base64url");
    const opts = header.alg === "ES256" ? { key:publicKey, dsaEncoding:"ieee-p1363" } : publicKey;
    if (!verify(header.alg === "EdDSA" ? null : "sha256", Buffer.from(parts[0]+"."+parts[1]), opts, signature)) return null;
    return { locations: [...new Set(cfg.clients[claims.client_id])] };
  } catch { return null; }
}
function rpcError(id, code, message) { return {jsonrpc:"2.0",id:id??null,error:{code,message}}; }
function resourceMetadata(cfg) {
  return { resource: cfg.resource, authorization_servers:[cfg.issuer], bearer_methods_supported:["header"], resource_name:"GHL Master Bridge (read only)" };
}
async function dispatch(msg, access, processMessage) {
  if (!msg || typeof msg !== "object" || Array.isArray(msg) || msg.jsonrpc !== "2.0") return rpcError(null,-32600,"Invalid request");
  if (msg.method === "tools/list") {
    const result = await processMessage(msg,"read",t=>TOOLS.has(t.name));
    if (result.result?.tools) {
      result.result.tools = result.result.tools.filter(t=>TOOLS.has(t.name)).map(t=>{
        const schema = t.name === "list_locations" ? {type:"object",properties:{}} :
          {type:"object",properties:{locationId:{type:"string",enum:access.locations,description:"Authorized location ID"}},required:["locationId"]};
        if (t.name === "ghl_list_workflows") Object.assign(schema.properties,{limit:{type:"integer",minimum:1,maximum:50},skip:{type:"integer",minimum:0},status:{type:"string",enum:["active","inactive","draft"]}});
        return {...t,inputSchema:{...schema,additionalProperties:false}};
      });
    }
    return result;
  }
  if (msg.method === "tools/call") {
    const name = msg.params?.name, args = msg.params?.arguments ?? {};
    if (!TOOLS.has(name) || typeof args !== "object" || args === null || Array.isArray(args)) return rpcError(msg.id,-32001,"Tool not permitted");
    if (name === "list_locations") {
      if (Object.keys(args).length) return rpcError(msg.id,-32602,"No arguments accepted");
      const result = await processMessage(msg,"read",t=>TOOLS.has(t.name));
      try {
        const data = JSON.parse(result.result.content[0].text);
        const locations = data.locations.filter(l=>access.locations.includes(l.id));
        return {jsonrpc:"2.0",id:msg.id??null,result:{content:[{type:"text",text:JSON.stringify({locations,defaultLocationId:access.locations.includes(data.defaultLocationId)?data.defaultLocationId:null})}]}};
      } catch { return rpcError(msg.id,-32603,"Location list unavailable"); }
    }
    if (!access.locations.includes(args.locationId)) return rpcError(msg.id,-32001,"Explicit authorized location ID required");
    const safe = {locationId:args.locationId};
    const allowed = name === "ghl_list_workflows" ? ["locationId","limit","skip","status"] : ["locationId"];
    if (Object.keys(args).some(k=>!allowed.includes(k))) return rpcError(msg.id,-32602,"Unsupported argument");
    if (name === "ghl_list_workflows") {
      if (args.limit !== undefined && (!Number.isInteger(args.limit)||args.limit<1||args.limit>50)) return rpcError(msg.id,-32602,"Invalid limit");
      if (args.skip !== undefined && (!Number.isInteger(args.skip)||args.skip<0||args.skip>10000)) return rpcError(msg.id,-32602,"Invalid skip");
      if (args.status !== undefined && !["active","inactive","draft"].includes(args.status)) return rpcError(msg.id,-32602,"Invalid status");
      safe.limit = args.limit ?? 25;
      if (args.skip !== undefined) safe.skip=args.skip;
      if (args.status !== undefined) safe.status=args.status;
    }
    return processMessage({...msg,params:{name,arguments:safe}},"read",t=>TOOLS.has(t.name));
  }
  if (["initialize","ping"].includes(msg.method)) return processMessage(msg,"read",t=>TOOLS.has(t.name));
  return rpcError(msg.id,-32601,"Method not supported");
}
async function handle(req,res,pathname,processMessage) {
  const cfg = config();
  if (!cfg) return res.status(503).json({error:"OAuth pilot not configured"});
  if (pathname === "/.well-known/oauth-protected-resource/mcp-oauth") {
    if (req.method !== "GET") return res.status(405).end();
    return res.status(200).json(resourceMetadata(cfg));
  }
  const header=String(req.headers?.authorization||"");
  const match=/^Bearer ([^\s]+)$/i.exec(header);
  const access=match ? await validate(match[1],cfg) : null;
  if (!access) {
    res.setHeader("WWW-Authenticate",'Bearer resource_metadata="'+new URL("/.well-known/oauth-protected-resource/mcp-oauth",cfg.resource).href+'"');
    return res.status(401).json(rpcError(null,-32001,"OAuth authorization required"));
  }
  if (req.method !== "POST") {res.setHeader("Allow","POST");return res.status(405).end();}
  try {
    let body="";
    for await (const chunk of req) {
      body+=chunk.toString();
      if (Buffer.byteLength(body)>MAX_BODY) return res.status(413).json(rpcError(null,-32600,"Request too large"));
    }
    let msg;
    try {msg=JSON.parse(body);} catch {return res.status(400).json(rpcError(null,-32700,"Parse error"));}
    if (msg?.jsonrpc==="2.0" && msg.id===undefined && ["notifications/initialized","notifications/cancelled"].includes(msg.method)) return res.status(202).end();
    const out=await dispatch(msg,access,processMessage);
    return res.status(200).json(out);
  } catch { return res.status(500).json(rpcError(null,-32603,"Internal error")); }
}
module.exports={config,validate,dispatch,resourceMetadata,handle};
