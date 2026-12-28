// Several cameras in one render, against an API played here: what is sent, and
// what comes back to the agent. No key and no network.
//   node group-test.mjs
import assert from "node:assert/strict";
import http from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const G = "7c1f5f0e-2f6a-4f0e-8d53-1b7f0c5f9e21";
const render = (id, camera, status, done, total) => ({ id, camera, status, frames_done: done, frames_total: total, engine: "CYCLES", group_id: G, error: null });
let renders = [render("r1", "Front", "running", 3, 5), render("r2", "Side", "queued", 0, 1)];
let polls = 0;
const seen = [];
const server = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (d) => (raw += d));
  req.on("end", () => {
    seen.push({ call: `${req.method} ${req.url}`, body: raw ? JSON.parse(raw) : null });
    const group = (status) => ({ group_id: G, url: "https://x/g", status, frames_done: 3, frames_total: 6, renders });
    let status = 200, out;
    if (req.method === "POST" && req.url === "/renders") {
      status = 201;
      out = JSON.parse(raw).shots ? group("queued") : render("r9", null, "queued", 0, 1);
    } else if (req.url === `/renders/groups/${G}/cancel`) out = group("cancelled");
    else if (req.url === `/renders/groups/${G}`) out = group(++polls < 2 ? "running" : "partial");
    else if (req.url.startsWith("/renders/r1/files")) out = { frames: [{ frame: 1, name: "a.png", url: "u" }], next_after: 1, video: null };
    else (status = 404), (out = { error: "not_found", message: "no" });
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(out));
  });
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const client = new Client({ name: "group-test", version: "1.0.0" }, { capabilities: {} });
await client.connect(
  new StdioClientTransport({
    command: "node",
    args: [new URL("./server.js", import.meta.url).pathname],
    env: { ...process.env, PARALON_API_KEY: "prlc_test", PARALON_BASE_URL: `http://127.0.0.1:${server.address().port}` },
  })
);
const call = async (name, args) => {
  const r = await client.callTool({ name, arguments: args });
  return { data: JSON.parse(r.content[0].text), isError: r.isError === true };
};

// What is sent: video as the API takes it, for the whole and for each camera.
let r = await call("create_render", {
  upload_id: "u",
  use_credits: false,
  samples: 64,
  video: "with_frames",
  shots: [{ camera: "Front", frame_start: 1, frame_end: 5 }, { camera: "Side", frame: 1, video: "none" }],
});
assert.deepEqual(seen.at(-1).body, {
  upload_id: "u",
  use_credits: false,
  samples: 64,
  video: true,
  shots: [{ camera: "Front", frame_start: 1, frame_end: 5 }, { camera: "Side", frame: 1, video: false }],
});
assert.equal(r.data.group_id, G);
assert.deepEqual(r.data.renders[1], { id: "r2", camera: "Side", status: "queued", frames_done: 0, frames_total: 1 });

// One camera is a render as any other.
await call("create_render", { upload_id: "u", use_credits: false, camera: "Side", frame: 1 });
assert.deepEqual(seen.at(-1).body, { upload_id: "u", use_credits: false, camera: "Side", frame: 1 });

// Followed to its end, "partial" included.
r = await call("get_render", { group_id: G });
assert.equal(r.data.status, "partial");
assert.equal(polls, 2);

// Files of every camera, and none asked for one that has no frame yet.
seen.length = 0;
r = await call("get_render_files", { group_id: G });
assert.deepEqual(seen.map((s) => s.call), [`GET /renders/groups/${G}`, "GET /renders/r1/files?limit=10"]);
assert.equal(r.data.renders[0].frames[0].name, "a.png");
assert.equal(r.data.renders[0].next_after, 1);
assert.deepEqual(r.data.renders[1].frames, []);

r = await call("cancel_render", { group_id: G });
assert.equal(r.data.status, "cancelled");

// One id, not both and not none.
for (const [tool, args] of [
  ["get_render", { render_id: "r1", group_id: G }],
  ["get_render_files", {}],
  ["get_render_files", { group_id: G, after: 3 }],
  ["cancel_render", {}],
  ["cancel_render", { render_id: "r1", group_id: G }],
]) {
  r = await call(tool, args);
  assert.ok(r.isError && r.data.error === "invalid_request", `${tool} ${JSON.stringify(args)}`);
}
await client.close();
server.close();
console.log("GROUPS OK");
