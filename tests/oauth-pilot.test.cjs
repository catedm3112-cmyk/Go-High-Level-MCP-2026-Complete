const test = require("node:test");
const assert = require("node:assert/strict");
const {generateKeyPairSync,sign}=require("node:crypto");
const {config,validate,dispatch,resourceMetadata}=require("../api/oauth-pilot.js");
const resource="https://bridge.example.test/mcp-oauth", issuer="https://identity.example.test/auth/v1";
const owner="11111111-1111-4111-8111-111111111111",client="22222222-2222-4222-8222-222222222222";
const locs=["TruTerra-test","DCRE-test","TruBuilt-test"];
const env={MCP_OAUTH_RESOURCE:resource,MCP_OAUTH_ISSUER:issuer,MCP_OAUTH_OWNER_ID:owner,MCP_OAUTH_CLIENTS:JSON.stringify({[client]:locs})};
const cfg=config(env);
const {privateKey,publicKey}=generateKeyPairSync("ec",{namedCurve:"P-256"});
const key={...publicKey.export({format:"jwk"}),kid:"key1",alg:"ES256",use:"sig"};
const fetcher=async url=>{assert.equal(url,issuer+"/.well-known/jwks.json");return {ok:true,json:async()=>({keys:[key]})};};
const now=1700000000;
const enc=v=>Buffer.from(JSON.stringify(v)).toString("base64url");
function token(overrides={},headerOverrides={}){
  const header=enc({alg:"ES256",kid:"key1",...headerOverrides});
  const payload=enc({iss:issuer,aud:resource,sub:owner,client_id:client,role:"mcp_highlevel_pilot",is_anonymous:false,iat:now-1,exp:now+60,...overrides});
  const data=header+"."+payload;
  return data+"."+sign("sha256",Buffer.from(data),{key:privateKey,dsaEncoding:"ieee-p1363"}).toString("base64url");
}
test("disabled without explicit config",()=>{assert.equal(config({}),null);assert.deepEqual(config({...env,MCP_OAUTH_CLIENTS:"{}"}).clients,{});assert.equal(config({...env,MCP_OAUTH_RESOURCE:"http://bridge.example.test/mcp-oauth"}),null)});
test("metadata uses fixed HTTPS resource and provider",()=>{assert.equal(resourceMetadata(cfg).resource,resource);assert.deepEqual(resourceMetadata(cfg).authorization_servers,[issuer])});
test("valid dedicated OAuth JWT accepted",async()=>assert.deepEqual(await validate(token(),cfg,{fetcher,now}),{locations:locs}));
for(const [name,overrides] of Object.entries({generic:{aud:"authenticated"},wrong_resource:{aud:"https://other.example.test/mcp-oauth"},wrong_owner:{sub:"other"},wrong_client:{client_id:"other"},session:{client_id:undefined},expired:{exp:now},anonymous:{is_anonymous:true},future:{nbf:now+1},wrong_issuer:{iss:"https://evil.example.test/auth/v1"},wrong_role:{role:"service_role"}, ordinary_user_role:{role:"authenticated"}, additional_audience:{aud:[resource,"authenticated"]}})){
 test("reject "+name,async()=>assert.equal(await validate(token(overrides),cfg,{fetcher,now}),null));
}
test("reject none and bad signature",async()=>{assert.equal(await validate(token({}, {alg:"none"}),cfg,{fetcher,now}),null);const bits=token().split(".");bits[2]=Buffer.alloc(64).toString("base64url");assert.equal(await validate(bits.join("."),cfg,{fetcher,now}),null)});
const calls=[];
const mock=async(msg,scope)=>{calls.push({msg,scope});if(msg.method==="tools/list") return {result:{tools:[{name:"list_locations"},{name:"get_location"},{name:"get_pipelines"},{name:"ghl_list_workflows"},{name:"send_sms"}]}};if(msg.params?.name==="list_locations")return {result:{content:[{text:JSON.stringify({locations:[...locs,"private"].map(id=>({id})),defaultLocationId:locs[0]})}]}};return {result:{ok:true}};};
const call=(name,args)=>({jsonrpc:"2.0",id:1,method:"tools/call",params:{name,arguments:args}});
for(const loc of locs) test("workflow read dispatch: "+loc,async()=>{assert.deepEqual(await dispatch(call("ghl_list_workflows",{locationId:loc,limit:1}),{locations:locs},mock),{result:{ok:true}});assert.equal(calls.at(-1).scope,"read");assert.equal(calls.at(-1).msg.params.arguments.locationId,loc)});
test("reject write/direct hidden tool, cross-account, omitted ID, confirmed execution",async()=>{const before=calls.length;for(const msg of [call("send_sms",{locationId:locs[0]}),call("crm_prepare_contact_update",{locationId:locs[0],executeConfirmed:true}),call("ghl_list_workflows",{locationId:"private"}),call("get_location",{}),call("get_location",{locationId:locs[0],executeConfirmed:true})])assert.ok((await dispatch(msg,{locations:locs},mock)).error);assert.equal(calls.length,before)});
test("list only allowlisted tools and accounts",async()=>{const r=await dispatch({jsonrpc:"2.0",id:1,method:"tools/list"},{locations:[locs[0]]},mock);assert.equal(r.result.tools.length,4);assert.deepEqual(r.result.tools.find(t=>t.name==="get_location").inputSchema.properties.locationId.enum,[locs[0]]);const l=await dispatch(call("list_locations",{}),{locations:[locs[1]]},mock);assert.deepEqual(JSON.parse(l.result.content[0].text).locations,[{id:locs[1]}])});
