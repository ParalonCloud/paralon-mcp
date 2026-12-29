// Smoke test: spawn the MCP server over stdio, list tools, and call the
// read-only tools end-to-end through the MCP protocol. With a 'rental' key it
// checks list_gpus and get_balance; with a 'nodes' key, list_my_nodes,
// get_my_node and get_earnings, plus the error paths of the change tools on a
// node that does not exist (nothing is changed). With a 'render' key, an
// upload that is never sent and the error paths of the render tools.
//   PARALON_API_KEY=prlc_... node smoke-test.mjs
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const key = process.env.PARALON_API_KEY || "";

const transport = new StdioClientTransport({
  command: "node",
  args: [new URL("./server.js", import.meta.url).pathname],
  env: { ...process.env, PARALON_API_KEY: key },
});

const client = new Client({ name: "smoke", version: "1.1.0" }, { capabilities: {} });
await client.connect(transport);

const call = async (name, args = {}) => {
  const r = await client.callTool({ name, arguments: args });
  return { data: JSON.parse(r.content[0].text), isError: r.isError === true };
};

const { tools } = await client.listTools();
console.log("TOOLS:", tools.map((t) => t.name).join(", "));

// Without a key (CI): the server starts and lists its tools, and the tools a
// release must carry are there. Nothing reaches the API.
if (!key) {
  const want = ["list_gpus", "create_rental", "get_rental", "update_rental", "destroy_rental", "create_render_upload", "create_render", "get_render", "get_render_files", "continue_render", "cancel_render", "list_my_nodes", "get_earnings"];
  const missing = want.filter((n) => !tools.some((t) => t.name === n));
  const rent = tools.find((t) => t.name === "create_rental");
  const unannotated = tools.filter((t) => !t.annotations?.title || typeof t.annotations.readOnlyHint !== "boolean").map((t) => t.name);
  if (unannotated.length) {
    console.error("FAIL: tools without a title or readOnlyHint", unannotated);
    process.exit(1);
  }
  if (missing.length || !rent?.inputSchema?.properties?.max_price_per_hour) {
    console.error("FAIL: missing tools", missing, "or create_rental without max_price_per_hour");
    process.exit(1);
  }
  console.log("No PARALON_API_KEY: tool list checked, API calls skipped.");
  await client.close();
  process.exit(0);
}

const gpus = await call("list_gpus");
console.log("list_gpus:", gpus.data.total, "GPUs, isError:", gpus.isError);

const bal = await call("get_balance");
console.log("get_balance:", bal.data.balance, bal.data.currency, "isError:", bal.isError);

// Rendering: an empty upload and error paths, so nothing is rendered or charged.
const renders = await call("get_render");
if (renders.isError) {
  console.log("get_render:", renders.data.error, "(no 'render' scope on this key; render tools skipped)");
} else {
  console.log("get_render:", renders.data.renders.length, "renders");
  const none = "00000000-0000-4000-8000-000000000000";
  const up = await call("create_render_upload", { file_name: "smoke.blend", file_size: 70000000 });
  const ok = !up.isError && up.data.send.length === 2 && up.data.send[1].offset + up.data.send[1].size === 70000000 && up.data.account;
  console.log("create_render_upload:", ok ? "ok" : `UNEXPECTED ${JSON.stringify(up.data)}`);
  if (!ok) process.exitCode = 1;
  for (const [tool, args, want] of [
    ["create_render_upload", {}, "invalid_request"],
    ["create_render", { upload_id: up.data.upload_id }, "invalid_request"],
    ["create_render", { upload_id: up.data.upload_id, use_credits: false }, "upload_incomplete"],
    ["get_render", { render_id: none }, "not_found"],
    ["get_render_files", { render_id: none }, "not_found"],
    ["cancel_render", { render_id: none }, "not_found"],
    ["continue_render", { render_id: none }, "invalid_request"],
    ["continue_render", { render_id: none, use_credits: false }, "not_found"],
    ["continue_render", { group_id: none, use_credits: false }, "not_found"],
    ["get_render", { group_id: none }, "not_found"],
    ["get_render_files", { group_id: none }, "not_found"],
    ["cancel_render", { group_id: none }, "not_found"],
    ["create_render", { upload_id: up.data.upload_id, use_credits: false, shots: [{ camera: "A" }, { camera: "B" }] }, "upload_incomplete"],
  ]) {
    const r = await call(tool, args);
    const good = r.isError && r.data.error === want;
    console.log(`${tool} (${want}):`, good ? "ok" : `UNEXPECTED ${JSON.stringify(r.data)}`);
    if (!good) process.exitCode = 1;
  }
}

const nodes = await call("list_my_nodes");
if (nodes.isError) {
  console.log("list_my_nodes:", nodes.data.error, "(no 'nodes' scope on this key; provider tools skipped)");
} else {
  console.log("list_my_nodes:", nodes.data.nodes.length, "nodes:", nodes.data.nodes.map((n) => `${n.name}=${n.state}`).join(", "));
  if (nodes.data.nodes.length) {
    const one = await call("get_my_node", { node_id: nodes.data.nodes[0].id });
    const g = (one.data.metrics?.gpus || [])[0] || {};
    console.log("get_my_node:", one.data.name, one.data.state, `load ${g.utilization_pct ?? "-"}% temp ${g.temperature_c ?? "-"}C`, "isError:", one.isError);
  }
  const earn = await call("get_earnings", { days: 7 });
  console.log("get_earnings:", earn.data.days?.length, "days, total", earn.data.total, "balance", earn.data.earnings_balance, "isError:", earn.isError);

  // Error paths only: a node that does not exist, and bad input.
  const none = "00000000-0000-4000-8000-000000000000";
  for (const [tool, args, want] of [
    ["get_my_node", { node_id: none }, "node_not_found"],
    ["get_node_install_command", { node_id: none }, "node_not_found"],
    ["set_node_available", { node_id: none, available: false }, "node_not_found"],
    ["set_node_price", { node_id: none, price_per_hour: 1 }, "node_not_found"],
    ["update_node", { node_id: none }, "invalid_request"],
    ["reclaim_spot_node", { node_id: none }, "node_not_found"],
    ["add_node", { name: "x", type: "quantum" }, "invalid_request"],
  ]) {
    const r = await call(tool, args);
    const ok = r.isError && r.data.error === want;
    console.log(`${tool} (${want}):`, ok ? "ok" : `UNEXPECTED ${JSON.stringify(r.data)}`);
    if (!ok) process.exitCode = 1;
  }
}

await client.close();
console.log(process.exitCode ? "FAILED" : "OK");
