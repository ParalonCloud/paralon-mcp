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
    } else if (req.url.endsWith("/continue")) out = req.url.includes("groups") ? group("queued") : render("r1", "Front", "queued", 3, 5);
    else if (req.url === `/renders/groups/${G}/cancel`) out = group("cancelled");
    else if (req.url === `/renders/groups/${G}`) out = group(++polls < 2 ? "running" : "partial");
    else if (req.url.startsWith("/renders/r1/files")) out = { frames: [{ frame: 1, name: "a.png", url: "u" }], next_after: 1, video: null };
    else if (req.url === "/renders/uploads/zip") out = { id: "zip", status: "uploading", file_size: 9, part_size: 9, parts: 1, done: [1] };
    else if (req.url === "/renders/uploads/zip/complete") out = { id: "zip", status: "ready", blender_version: null, project_file: null, scenes: [{ project_file: "f/a.blend", blender_version: "4.5" }, { project_file: "f/b.blend", blender_version: "4.5" }] };
    else if (req.url === "/renders/options") out = { blender_versions: [] };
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

// A ZIP whose parts have arrived: closed, and its scenes listed.
{
  const z = await call("create_render_upload", { upload_id: "zip" });
  assert.equal(z.data.status, "ready");
  assert.equal(z.data.project_file, null);
  assert.deepEqual(z.data.scenes.map((x) => x.project_file), ["f/a.blend", "f/b.blend"]);
  assert.match(JSON.stringify(z.data), /more than one scene/);
  await call("create_render", { upload_id: "zip", use_credits: false, project_file: "f/b.blend" });
  assert.deepEqual(seen.at(-1).body, { upload_id: "zip", use_credits: false, project_file: "f/b.blend" });
}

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

// A test, what the rest comes to, and the rest.
const rest = { frames: 4, minutes_low: 1, minutes_high: 2, credits_low: 0.1, credits_high: 0.2 };
renders = [{ ...render("r1", "Front", "completed", 6, 6), can_continue: true, test_frames: [1, 2, 3, 5, 8, 10], rest, missing_files: { total: 1, files: [{ name: "wood.png", kind: "texture" }] } }];
await call("create_render", { upload_id: "u", use_credits: true, frame_start: 1, frame_end: 10, test: true });
assert.deepEqual(seen.at(-1).body, { upload_id: "u", use_credits: true, frame_start: 1, frame_end: 10, test: true });
r = await call("get_render", { group_id: G });
assert.deepEqual(r.data.renders[0].rest, rest);
assert.equal(r.data.renders[0].missing_files.files[0].name, "wood.png");
r = await call("continue_render", { group_id: G, use_credits: false });
assert.deepEqual(seen.at(-1), { call: `POST /renders/groups/${G}/continue`, body: { use_credits: false } });
assert.equal(r.data.status, "queued");
await call("create_render", { upload_id: "u", use_credits: true, max_credits: 1.5, frame: 1 });
assert.deepEqual(seen.at(-1).body, { upload_id: "u", use_credits: true, max_credits: 1.5, frame: 1 });
await call("continue_render", { render_id: "r1", use_credits: true, max_credits: 3 });
assert.deepEqual(seen.at(-1).body, { use_credits: true, max_credits: 3 });
r = await call("continue_render", { render_id: "r1", use_credits: true });
assert.deepEqual(seen.at(-1), { call: "POST /renders/r1/continue", body: { use_credits: true } });

r = await call("cancel_render", { group_id: G });
assert.equal(r.data.status, "cancelled");

// One id, not both and not none.
for (const [tool, args] of [
  ["get_render", { render_id: "r1", group_id: G }],
  ["get_render_files", {}],
  ["get_render_files", { group_id: G, after: 3 }],
  ["continue_render", { use_credits: true }],
  ["continue_render", { render_id: "r1" }],
  ["cancel_render", {}],
  ["cancel_render", { render_id: "r1", group_id: G }],
]) {
  r = await call(tool, args);
  assert.ok(r.isError && r.data.error === "invalid_request", `${tool} ${JSON.stringify(args)}`);
}
await client.close();
server.close();
console.log("GROUPS OK");
