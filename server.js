#!/usr/bin/env node
// MCP server for the ParalonCloud Rental API, Render API and Provider API.
//
// Exposes the REST API (https://paraloncloud.com/api/v1) as MCP tools so an AI
// agent can browse GPUs, rent one with JupyterLab or SSH, poll it for the
// connection, and stop it; register the SSH public keys an SSH rental logs in
// with; render a Blender scene and get its files;
// and, for a GPU provider, manage their own nodes: list them with live GPU
// load and temperature, add one and get its install command, take it off the
// market and back, set its price, reclaim a spot node, and read earnings.
//
// Config lives in the MCP client, not here. The server reads two env vars:
//   PARALON_API_KEY   (required)  a prlc_ key: the 'rental' scope for the
//                                 rental tools, 'render' for the Blender
//                                 render tools, 'nodes' for the provider
//                                 tools (one key can have them all)
//   PARALON_BASE_URL  (optional)  defaults to https://paraloncloud.com/api/v1
//
// Safety notes baked into the tool descriptions: create_rental and
// destroy_rental move money (per-minute billing), so the client should confirm
// them with the user. create_render uses the account's free minutes, and its
// credits only when the call says use_credits: true. Renting is asynchronous — create returns a pending
// rental_id; call get_rental until status is "running" for the connection URL.

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import http from "node:http";

const BASE_URL = (process.env.PARALON_BASE_URL || "https://paraloncloud.com/api/v1").replace(/\/$/, "");
const API_KEY = process.env.PARALON_API_KEY || "";

// Hosted mode (MCP_HTTP_PORT set): one process serves many users over
// Streamable HTTP, each request with its own key in the Authorization header.
// The key and the caller's address travel with the request through
// AsyncLocalStorage, so every API call below uses the caller's key, never
// another user's and never one from the environment.
const HTTP_PORT = process.env.MCP_HTTP_PORT ? Number(process.env.MCP_HTTP_PORT) : 0;
const requestContext = new AsyncLocalStorage();

// One thin REST helper. Returns { ok, status, data } — never throws on HTTP
// errors, so a tool can surface the API's own error message to the agent.
// Where an OAuth client learns how to sign in to this server (hosted mode).
const RESOURCE_METADATA =
  process.env.PARALON_RESOURCE_METADATA || "https://paraloncloud.com/.well-known/oauth-protected-resource/mcp";

async function api(method, path, { body, headers } = {}) {
  const ctx = requestContext.getStore();
  const key = HTTP_PORT ? ctx?.key || "" : API_KEY;
  if (!key) {
    return {
      ok: false,
      status: 0,
      data: {
        error: "missing_api_key",
        message:
          "Set PARALON_API_KEY in your MCP client config: a prlc_ key with the 'rental' scope for rentals, 'render' (Rendering) for Blender renders, or 'nodes' (My nodes) for your own nodes (create one at https://paraloncloud.com/console).",
      },
    };
  }
  try {
    const res = await fetch(`${BASE_URL}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${key}`,
        // Hosted mode calls the API on the internal network: pass the
        // caller's address so the API's per-IP guard (failed keys) counts
        // each user, not this server.
        ...(ctx?.clientIP ? { "CF-Connecting-IP": ctx.clientIP } : {}),
        ...(body ? { "Content-Type": "application/json" } : {}),
        ...headers,
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    let data = null;
    try {
      data = await res.json();
    } catch {
      data = {};
    }
    return { ok: res.ok, status: res.status, data };
  } catch (e) {
    return { ok: false, status: 0, data: { error: "network_error", message: String(e) } };
  }
}

// Wrap a result as an MCP text response. Non-OK responses are flagged isError
// so the agent knows the call failed, with the API's message included.
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function reply(result, note) {
  let data = result.data;
  // A key without the scope: say how to fix it, not just "forbidden".
  if (!result.ok && data && data.error === "insufficient_scope") {
    data = {
      ...data,
      how_to_fix:
        "In https://paraloncloud.com/console → API keys, open this key's settings and turn on the scope it names: 'GPU rentals' for the rental tools, 'Rendering' for the render tools, 'My nodes' for the node and earnings tools. An app connected by signing in gets it when it is disconnected and connected again, with that box ticked.",
    };
  }
  const payload = note ? { note, ...data } : data;
  return {
    content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
    isError: !result.ok,
  };
}

const invalid = (message) => reply({ ok: false, data: { error: "invalid_request", message } });

// The next parts of an upload that have not arrived, each with its place in
// the file and the address to send it to. The API signs 20 at a time.
const PARTS_AT_ONCE = 20;
function uploadParts(up, urls) {
  return Object.entries(urls || {})
    .map(([n, url]) => {
      const offset = (Number(n) - 1) * up.part_size;
      return { part: Number(n), offset, size: Math.min(up.part_size, up.file_size - offset), url };
    })
    .sort((a, b) => a.part - b.part);
}

const ONE_ID = "Send render_id, or group_id for a render of several cameras: one of them.";
const renderPath = (a) => (a.group_id ? `/renders/groups/${encodeURIComponent(a.group_id)}` : `/renders/${encodeURIComponent(a.render_id)}`);

// A render's or a shot's settings as the API takes them.
function renderBody({ video, shots, ...body }) {
  if (video === "with_frames") body.video = true;
  if (video === "only") body.video = "only";
  if (video === "none") body.video = false;
  return body;
}

// A group with what is worth reading of each camera: 20 full renders are long.
function groupSummary(g) {
  const keep = ["id", "scene", "camera", "view_layer", "status", "frames_done", "frames_total", "eta_seconds", "queue_position", "video", "credits_used", "can_continue", "test_frames", "rest", "missing_files", "error"];
  return { ...g, renders: (g.renders || []).map((r) => Object.fromEntries(keep.filter((k) => r[k] != null).map((k) => [k, r[k]]))) };
}

const RENDER_ACTIVE = ["queued", "starting", "running"];

// What a render and each of its shots can set.
const RENDER_SETTINGS = {
  scene: { type: "string", description: "A scene of the file, by its exact name. Default: the one the file was saved on." },
  camera: { type: "string", description: "A camera of that scene, by its exact name in Blender. Default: the scene's active camera, or the ones on its timeline markers." },
  view_layer: { type: "string", description: "Only this view layer, by its exact name, without the compositor. Default: as the file has it." },
  frame: { type: "integer", minimum: 1, description: "One frame. Without it and without a range: the frame the file was saved on." },
  frame_start: { type: "integer", minimum: 0, description: "First frame of an animation, together with frame_end." },
  frame_end: { type: "integer", minimum: 1, description: "Last frame of an animation (up to 10,000 frames)." },
  video: { type: "string", enum: ["none", "with_frames", "only"], description: "For an animation: 'with_frames' for the frames and an MP4, 'only' for the MP4 alone, 'none' (default) for the frames alone." },
  video_fps: { type: "number", minimum: 1, maximum: 240, description: "Frames per second of the MP4. Default: the file's." },
  format: { type: "string", enum: ["PNG", "JPEG", "EXR"], description: "Image format. Default PNG. EXR has no video." },
  engine: { type: "string", enum: ["CYCLES", "EEVEE", "WORKBENCH"], description: "Default: the file's." },
  samples: { type: "integer", minimum: 1, description: "Default: the file's." },
  resolution_x: { type: "integer", minimum: 1, description: "Pixels, together with resolution_y. Default: the file's." },
  resolution_y: { type: "integer", minimum: 1, description: "Pixels, together with resolution_x. Default: the file's." },
};

const TOOLS = [
  {
    name: "list_gpus",
    description:
      "GPU nodes free to rent now. Each has node_id, gpus (model, vram_mb, compute_cap: the CUDA architecture), price_per_hour in USD for the whole node, list_price_per_hour, country, verified, and: reserved_for_you (a node its provider keeps for this account or its organization; listed first, seen by nobody else), spot (discounted, and its provider can take it back with two minutes' notice), restricted_internet with unreachable_services (the node's network cannot reach services such as GitHub, Hugging Face, PyPI or Docker Hub; null when not checked yet), ssh (can start with SSH access) and templates (the app slugs this node can start with). Read-only, no cost.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "list_templates",
    description:
      "The apps a rental can start with, installed, running and opened in the browser by their own link: ComfyUI (image and video generation), Open WebUI with Ollama (chat with open models), Unsloth Studio (fine-tuning). Each has a slug, the pinned version a rental gets, and what a machine needs (min_vram_gb per GPU, min_disk_gb). Read-only, no cost.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "get_balance",
    description:
      "The account's money in USD: balance (credits to spend) and earnings_balance (what a GPU provider has earned and not withdrawn yet). Rentals are billed from the credits per minute, and renders per finished frame once the free render minutes are used. It is the money of the account, or of the team, the connection belongs to. The free render minutes are not in it. Read-only, no cost.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "create_rental",
    description:
      "Starts a rental of one GPU node, billed per minute from the account's credits at the price locked when it starts. Asynchronous: returns a rental_id with status 'pending'; the machine and its secure link are usually ready 20 to 40 seconds later. Without hours the rental runs until it is stopped; with hours it stops itself after that many hours and the files on the machine are deleted then. With max_price_per_hour, a node that now costs more is refused with price_changed and the new price, and nothing is started or charged. Each call carries a new idempotency key, so a retried request does not start a second machine.",
    inputSchema: {
      type: "object",
      properties: {
        node_id: { type: "string", description: "The node_id of a free GPU node." },
        type: {
          type: "string",
          enum: ["jupyter", "ssh"],
          description: "How the machine is reached. 'jupyter' (default): JupyterLab in the browser, by a link with its token. 'ssh': a root shell over SSH (commands, file copies, VS Code Remote-SSH); only on a node with ssh: true, and only when the account has an SSH public key saved, since every saved key is installed on the machine.",
        },
        hours: {
          type: "integer",
          minimum: 1,
          maximum: 720,
          description: "Optional auto-stop: the rental stops itself after this many whole hours, and its files are deleted then. Without it, the rental runs until it is stopped.",
        },
        template: {
          type: "string",
          description: "Optional app slug (e.g. 'comfyui') to install and start on the machine; only on a node whose templates contain it. Same price; the app comes up a minute or two after the machine and has its own link with a token. It starts with no models.",
        },
        name: { type: "string", description: "Optional label for the rental." },
        max_price_per_hour: {
          type: "number",
          exclusiveMinimum: 0,
          description: "The highest price per hour (USD) to rent at. If the node costs more when the rental starts, it is refused with price_changed and nothing is started or charged.",
        },
      },
      required: ["node_id"],
      additionalProperties: false,
    },
  },
  {
    name: "get_rental",
    description:
      "One rental: status, price, expires_at (its auto-stop, or null), and connection details. For JupyterLab, connection.access_url (a link with its token); for SSH, connection.ssh_command (it connects through Cloudflare, so the computer holding the private key needs Cloudflare's tunnel client). With an app, app.state (installing, starting, ready or failed) and, once ready, connection.app_url (a link with its token). Links with a token work for whoever has them. While a new rental is still starting, this waits up to about 24 seconds and returns as soon as it is ready; connection_pending is false once the link works. Read-only.",
    inputSchema: {
      type: "object",
      properties: { rental_id: { type: "string", description: "The rental's id, from its start or from the list of rentals." } },
      required: ["rental_id"],
      additionalProperties: false,
    },
  },
  {
    name: "list_rentals",
    description:
      "The account's rentals: active ones by default (running and billing), or all of them with status 'all'. Read-only.",
    inputSchema: {
      type: "object",
      properties: {
        status: { type: "string", enum: ["active", "all"], description: "'active' (default) or 'all'." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "update_rental",
    description:
      "Changes a running rental's auto-stop or name. hours: a new auto-stop that many whole hours from now (1 to 720), earlier or later than before; null removes the auto-stop, and the rental then runs and bills until it is stopped. When a rental reaches its auto-stop it is stopped and its files are deleted. A new auto-stop needs a balance that covers the rental until then (insufficient_credits otherwise). A free trial rental keeps its length (fixed_length). name: a new label; an empty string clears it.",
    inputSchema: {
      type: "object",
      properties: {
        rental_id: { type: "string", description: "The rental's id, from its start or from the list of rentals." },
        hours: {
          type: ["integer", "null"],
          minimum: 1,
          maximum: 720,
          description: "Whole hours from now for the auto-stop, or null to remove it. Leave out to keep the auto-stop as it is.",
        },
        name: { type: "string", description: "A new label; an empty string clears it. Leave out to keep it." },
      },
      required: ["rental_id"],
      additionalProperties: false,
    },
  },
  {
    name: "destroy_rental",
    description:
      "Stops a rental and its billing. The machine and its files are deleted. Stopping a rental that is already stopped changes nothing.",
    inputSchema: {
      type: "object",
      properties: { rental_id: { type: "string", description: "The rental's id, from its start or from the list of rentals." } },
      required: ["rental_id"],
      additionalProperties: false,
    },
  },

  {
    name: "list_ssh_keys",
    description:
      "The SSH public keys saved for this account's person. Each SSH rental they start installs all of them. Read-only, no cost.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "add_ssh_key",
    description:
      "Saves an SSH public key, so SSH rentals accept it (it also shows on the account's SSH keys page). Takes the one line of a public key file; a private key is refused. A key added after a rental started is not on that rental. No cost.",
    inputSchema: {
      type: "object",
      properties: {
        public_key: { type: "string", description: "One OpenSSH public key line: 'ssh-ed25519 AAAA… comment' (ed25519, ecdsa, or rsa of 2048 bits or more)." },
        name: { type: "string", description: "Optional label, e.g. 'laptop'. Defaults to the key's comment." },
      },
      required: ["public_key"],
      additionalProperties: false,
    },
  },
  {
    name: "delete_ssh_key",
    description:
      "Deletes a saved SSH public key by its id. New SSH rentals no longer accept it; a rental already running keeps it until it stops.",
    inputSchema: {
      type: "object",
      properties: { key_id: { type: "string", description: "The key's id, from the list of SSH keys." } },
      required: ["key_id"],
      additionalProperties: false,
    },
  },

  // ---- Blender rendering (key needs the 'render' scope)
  {
    name: "create_render_upload",
    description:
      "Opens an upload for a Blender scene, up to 20 GB, and returns its upload_id and the addresses the file is sent to, straight to storage: for each part its offset and size in bytes and a url that takes an HTTP PUT for 6 hours, up to 20 parts of 64 MB at a time. The file itself does not pass through this tool. With the upload_id of an open upload it returns the parts that have not arrived yet, for a file of more than 20 parts or an upload that was cut. Also returns what the account can render with: free_minutes_left, credits_available in USD, price_per_4090_hour, and the Blender versions. An upload is deleted a day after its last render. No cost. The file is a .blend with its textures packed, or a .zip of the project's folder when the scene uses files that a .blend cannot hold: baked simulation caches (the blendcache folder beside the .blend, fluid caches), Alembic, USD, VDB, image sequences, linked .blend files. Called again with the upload_id once every part has arrived, it closes the upload and, for a ZIP, returns scenes (the .blend files in it, each with its project_file) and project_file (the one rendered by default, null when one has to be chosen).",
    inputSchema: {
      type: "object",
      properties: {
        file_name: { type: "string", description: "The file's name, ending in .blend or .zip, e.g. 'scene.blend'. For a new upload." },
        file_size: { type: "integer", minimum: 1, description: "The exact size of the file in bytes. For a new upload." },
        upload_id: { type: "string", description: "An open upload, to get the parts still missing, or the scenes of a ZIP once all have arrived. Without file_name and file_size." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "create_render",
    description:
      "Starts a render of an uploaded Blender scene on NVIDIA RTX GPUs: one frame, or an animation (frame_start and frame_end) with an optional MP4, from the file's own camera, from one named in camera, or from up to 20 of them with shots. The account's free render minutes are used first. With use_credits true, its credits pay for the rest, by the time each finished frame took, up to max_credits when it is sent, otherwise up to the balance; with false, nothing is ever charged and the render stops when the free minutes end. Settings left out are read from the file. Returns the render's id at once; it renders in the background. With shots it returns a group_id and one render per camera: on free minutes they go one after another, on credits at the same time, and the price is the same as one by one. With test true, an animation of 10 frames or more renders only 6 of its frames, at final quality, and stops: the way to see how it looks and about what the rest costs before paying for all of it. One upload can be rendered several times.",
    inputSchema: {
      type: "object",
      properties: {
        upload_id: { type: "string", description: "The upload_id of a scene whose parts have all been sent." },
        use_credits: { type: "boolean", description: "true: free minutes first, then the account's credits. false: free minutes only." },
        max_credits: { type: "number", minimum: 0.01, maximum: 100000, description: "The most the whole render may take from the credits, in USD; free minutes do not count. Only with use_credits true. An animation ends at the last whole frame it covers and can be continued with a higher one; a frame that costs more is stopped and not charged." },
        test: { type: "boolean", description: "true: only 6 frames across the animation, at final quality. Once they are done, get_render has rest (what the others come to), and continue_render renders them in the same render; the 6 are not paid again. Needs frame_start and frame_end, 10 frames or more. With shots, for every animation among them." },
        ...RENDER_SETTINGS,
        shots: {
          type: "array",
          minItems: 1,
          maxItems: 20,
          description: "Several cameras of the scene in one render, one entry each. An entry has its own settings, and what it leaves out is taken from the settings beside shots, then from the file.",
          items: { type: "object", properties: RENDER_SETTINGS, additionalProperties: false },
        },
        project_file: { type: "string", description: "For a ZIP: the .blend of it to render, with its folders, exactly as in scenes of create_render_upload. Default: the only one, or the only one nearest the top of the folders." },
        blender_version: { type: "string", description: "One of the offered versions, e.g. '4.5'. Default: chosen from the file." },
      },
      required: ["upload_id", "use_credits"],
      additionalProperties: false,
    },
  },
  {
    name: "get_render",
    description:
      "One render: status (queued, starting, running, completed, failed, cancelled), frames_done of frames_total, eta_seconds, the settings it uses, free_minutes_used, credits_used and credits_estimate in USD, error, and url (its page on paraloncloud.com). While it is under way this waits up to about 24 seconds and returns as soon as it ends. frame_end before frame_end_asked means the minutes, the credits or max_credits ended first; queue_position is its place while it waits for a free GPU; can_continue says whether continue_render can still render the missing frames. test_frames is set while the render is a test (only those frames), and rest is then about what the others come to: frames, minutes_low to minutes_high of compute time, credits_low to credits_high in USD. missing_files names textures and linked files the scene uses that are not in the .blend, which look wrong or are absent in the picture until it is packed and uploaded again. With group_id: a render of several cameras, with the status of the whole (also partial: some frames are missing), its totals, and the id, camera, status and progress of each. Without either: the account's newest 20 renders. Read-only.",
    inputSchema: {
      type: "object",
      properties: {
        render_id: { type: "string", description: "One render." },
        group_id: { type: "string", description: "A render of several cameras, as create_render returned it for shots." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "get_render_files",
    description:
      "Download links for a render's files: the MP4 (video) and the frames, 20 at a time in frame order; next_after is where the next page starts, null on the last. The links work for an hour, for whoever has them. Frames of an animation are there as soon as each is finished. Files are kept for 7 days after the render ended. With group_id: the MP4 and the first frames of every camera, 20 frames in all; the rest of a camera's frames come with its render_id. Read-only.",
    inputSchema: {
      type: "object",
      properties: {
        render_id: { type: "string", description: "One render, or one camera of a group." },
        group_id: { type: "string", description: "Every camera of a render of several." },
        after: { type: "integer", description: "next_after of the previous answer. With render_id." },
        limit: { type: "integer", minimum: 1, maximum: 200, description: "Frames in one answer. Default 20. With render_id." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "continue_render",
    description:
      "Renders the missing frames of an animation whose can_continue is true, in the same render: the rest after a test, or after it stopped because the minutes or credits ended, was cancelled, or failed. The finished frames are kept and not paid again, and the MP4 is made with all of them. The free render minutes are used first; with use_credits true the account's credits pay for the rest, up to max_credits, otherwise up to the balance; with false nothing is ever charged. With group_id: every camera of a render of several that lacks frames. Possible for 7 days after it stopped.",
    inputSchema: {
      type: "object",
      properties: {
        render_id: { type: "string", description: "One render, or one camera of a group." },
        group_id: { type: "string", description: "Every camera of a render of several." },
        use_credits: { type: "boolean", description: "true: free minutes first, then the account's credits. false: free minutes only." },
        max_credits: { type: "number", minimum: 0.01, maximum: 100000, description: "The most the whole render may take from the credits, in USD, with what it has already used (credits_used): not the amount to add. Default: the limit it has, if any." },
      },
      required: ["use_credits"],
      additionalProperties: false,
    },
  },
  {
    name: "cancel_render",
    description:
      "Stops a render that is queued or under way: one, or with group_id every camera of a render of several. The finished frames are kept, and what they cost stays charged; nothing more is.",
    inputSchema: {
      type: "object",
      properties: {
        render_id: { type: "string", description: "One render, or one camera of a group; the others go on." },
        group_id: { type: "string", description: "Every camera of a render of several." },
      },
      additionalProperties: false,
    },
  },

  // ---- Provider tools: the account's own nodes (key needs the 'nodes' scope)
  {
    name: "list_my_nodes",
    description:
      "For GPU providers: the GPU nodes this account provides (needs the nodes permission). For each: state (available, rented, paused, not_verified, not_ready, offline), GPUs and VRAM, price (default, allowed min and max, custom, what a renter pays), verification, reputation, the current rental (never the renter), and live metrics from the last minute: per-GPU load %, temperature °C, power W and VRAM, plus host CPU and memory. Read-only.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "get_my_node",
    description: "For GPU providers: one of the account's nodes: its state (available, rented, paused, not_verified, not_ready, offline), GPUs and VRAM, price with its allowed range, verification, reputation, the current rental (never the renter), and live load, temperature, power and memory from the last minute. The same fields as the node list, for one node. Read-only.",
    inputSchema: {
      type: "object",
      properties: { node_id: { type: "string", description: "The node's id." } },
      required: ["node_id"],
      additionalProperties: false,
    },
  },
  {
    name: "add_node",
    description:
      "For GPU providers: adds a node to the account and returns the install command for the machine. The command contains the node's secret token. The node comes online once the command has run on the machine, then goes through the GPU check. At most 20 new nodes an hour per key.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "A label for the node, up to 100 characters." },
        type: { type: "string", enum: ["gpu", "cpu", "mac"], description: "'gpu' (default), 'cpu' or 'mac'." },
        os: { type: "string", enum: ["linux", "windows"], description: "Operating system of the machine: 'linux' (default) or 'windows'." },
        available: { type: "boolean", description: "On the market as soon as it is ready. Default true." },
        spot: { type: "boolean", description: "A spot node: discounted and reclaimable (GPU only). Default false." },
      },
      required: ["name"],
      additionalProperties: false,
    },
  },
  {
    name: "get_node_install_command",
    description:
      "For GPU providers: the install command for an existing node, to reinstall it or move it to another machine. It contains the node's secret token. Read-only.",
    inputSchema: {
      type: "object",
      properties: { node_id: { type: "string", description: "The node's id, from the node list." } },
      required: ["node_id"],
      additionalProperties: false,
    },
  },
  {
    name: "set_node_available",
    description:
      "For GPU providers: takes a node off the market (available false) or puts it back (available true). Off stops new rentals at once; a rental already running goes on to its end.",
    inputSchema: {
      type: "object",
      properties: {
        node_id: { type: "string", description: "The node's id, from the node list." },
        available: { type: "boolean", description: "true: on the market. false: off it." },
      },
      required: ["node_id", "available"],
      additionalProperties: false,
    },
  },
  {
    name: "set_node_price",
    description:
      "For GPU providers: sets a node's price in USD per hour for the whole node (what the renter pays; the provider receives it minus the platform fee), or null for the platform default. It must be within the node's price.min and price.max (50% to 300% of the default). A running rental keeps its price. Not available on a spot node.",
    inputSchema: {
      type: "object",
      properties: {
        node_id: { type: "string", description: "The node's id, from the node list." },
        price_per_hour: { type: ["number", "null"], description: "USD per hour, or null for the default price." },
      },
      required: ["node_id", "price_per_hour"],
      additionalProperties: false,
    },
  },
  {
    name: "update_node",
    description:
      "For GPU providers: changes several things on a node at once: name, spot (refused while the node is rented; turning spot on clears a custom price), available, price_per_hour (USD per hour, or null for the default). Only the fields sent change.",
    inputSchema: {
      type: "object",
      properties: {
        node_id: { type: "string", description: "The node's id, from the node list." },
        name: { type: "string", description: "A new label, up to 100 characters." },
        spot: { type: "boolean", description: "true: a spot node, discounted and reclaimable. false: a regular one." },
        available: { type: "boolean", description: "true: on the market. false: off it." },
        price_per_hour: { type: ["number", "null"], description: "USD per hour for the whole node, or null for the default price." },
      },
      required: ["node_id"],
      additionalProperties: false,
    },
  },
  {
    name: "reclaim_spot_node",
    description:
      "For GPU providers: takes a spot node back for the owner's own use. Rentals and other work go off it; a spot rental running on it stops two minutes later, and its renter is told. Spot nodes only. The node stays off the market until it is put back.",
    inputSchema: {
      type: "object",
      properties: { node_id: { type: "string", description: "The node's id, from the node list." } },
      required: ["node_id"],
      additionalProperties: false,
    },
  },
  {
    name: "get_node_access",
    description:
      "For GPU providers: who can rent a node. An empty list (private: false) means everyone; otherwise only the people (email), email domains and organizations listed see the node and can rent it. Read-only.",
    inputSchema: {
      type: "object",
      properties: { node_id: { type: "string", description: "The node's id, from the node list." } },
      required: ["node_id"],
      additionalProperties: false,
    },
  },
  {
    name: "set_node_access",
    description:
      "For GPU providers: sets who can rent a node, replacing the whole list. Each entry is {kind: \"email\", value: \"ana@company.com\"}, {kind: \"domain\", value: \"company.com\"} or {kind: \"org\", value: \"<organization name or ID>\"}. A non-empty list makes the node private: only those listed see it and can rent it, and ParalonCloud places no other work on it, so it earns from their rentals only. An empty list opens it to everyone again. People and organizations added are told by email.",
    inputSchema: {
      type: "object",
      properties: {
        node_id: { type: "string", description: "The node's id, from the node list." },
        entries: {
          type: "array",
          description: "Everyone who can rent the node. An empty list opens it to all.",
          maxItems: 50,
          items: {
            type: "object",
            properties: {
              kind: { type: "string", enum: ["email", "domain", "org"], description: "One person, everyone with an email at a domain, or an organization." },
              value: { type: "string", description: "The email address, the domain, or the organization's name or ID." },
            },
            required: ["kind", "value"],
            additionalProperties: false,
          },
        },
      },
      required: ["node_id", "entries"],
      additionalProperties: false,
    },
  },
  {
    name: "get_earnings",
    description:
      "For GPU providers: the account's earnings in USD by UTC day for the last days days (default 30, max 366): rentals per node and inference, after the platform fee; the total; the balance that can be withdrawn now; and what running rentals have billed so far. Payouts are not available here. Read-only.",
    inputSchema: {
      type: "object",
      properties: { days: { type: "integer", minimum: 1, maximum: 366, description: "How many days back, today included. Default 30." } },
      additionalProperties: false,
    },
  },
];

// MCP tool annotations: a title, and whether a tool only reads, changes
// something, or undoes something (stops a GPU, deletes a key, takes a spot
// node back). Clients use them to decide what to confirm; Anthropic's
// connector directory and OpenAI's plugin review require them, all three
// hints explicit on every tool. A tool that spends credits or changes what
// renters pay or see is marked destructive, so clients confirm it first.
// openWorldHint is false except where a tool lets people outside the account
// in (set_node_access).
const READ = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
const SPEND = (idempotent) => ({ readOnlyHint: false, destructiveHint: true, idempotentHint: idempotent, openWorldHint: false });
const WRITE = (idempotent) => ({ readOnlyHint: false, destructiveHint: false, idempotentHint: idempotent, openWorldHint: false });
const UNDO = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false };
const ANNOTATIONS = {
  list_gpus: { title: "List rentable GPUs", ...READ },
  list_templates: { title: "List rental app templates", ...READ },
  get_balance: { title: "Get credit balance", ...READ },
  // Spends credits per minute; the price ceiling and the automatic
  // idempotency key keep a repeat from starting a second GPU, but each call
  // is a new rental, so it is not idempotent.
  create_rental: { title: "Rent a GPU (spends credits)", ...SPEND(false) },
  get_rental: { title: "Get a rental and its connection", ...READ },
  list_rentals: { title: "List rentals", ...READ },
  // Sets the auto-stop to a time from now: the same call twice gives two
  // slightly different times, so not idempotent.
  update_rental: { title: "Change a rental's auto-stop or name", ...SPEND(false) },
  destroy_rental: { title: "Stop a rental (stops billing)", ...UNDO },
  list_ssh_keys: { title: "List SSH keys", ...READ },
  add_ssh_key: { title: "Add an SSH key", ...WRITE(false) },
  delete_ssh_key: { title: "Delete an SSH key", ...UNDO },
  create_render_upload: { title: "Open an upload for a Blender scene", ...WRITE(false) },
  // Each call is a new render, on the free minutes and maybe credits.
  create_render: { title: "Render a Blender scene (may spend credits)", ...SPEND(false) },
  get_render: { title: "Get a render's progress", ...READ },
  get_render_files: { title: "Get a render's files", ...READ },
  // A second call while it renders is refused, and starts nothing more.
  continue_render: { title: "Render the rest of a render (may spend credits)", ...SPEND(true) },
  cancel_render: { title: "Stop a render", ...UNDO },
  list_my_nodes: { title: "List my GPU nodes", ...READ },
  get_my_node: { title: "Get one of my nodes", ...READ },
  add_node: { title: "Add a GPU node", ...WRITE(false) },
  get_node_install_command: { title: "Get a node's install command", ...READ },
  set_node_available: { title: "Put a node on or off the market", ...WRITE(true) },
  set_node_price: { title: "Set a node's price", ...SPEND(true) },
  update_node: { title: "Update a node", ...SPEND(true) },
  reclaim_spot_node: { title: "Take a spot node back (stops its rental)", ...UNDO },
  get_node_access: { title: "Get who can rent a node", ...READ },
  // Replaces the whole list: entries left out lose access.
  set_node_access: { title: "Set who can rent a node", readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
  get_earnings: { title: "Get provider earnings", ...READ },
};
for (const t of TOOLS) {
  if (!ANNOTATIONS[t.name]) throw new Error(`tool ${t.name} has no annotations`);
  t.annotations = ANNOTATIONS[t.name];
}

function createServer() {
const server = new Server(
  { name: "paraloncloud", version: "1.16.0" },
  { capabilities: { tools: {} } }
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args = {} } = request.params;

  switch (name) {
    case "list_gpus":
      return reply(await api("GET", "/gpus"));

    case "get_balance":
      return reply(await api("GET", "/balance"));

    case "list_templates":
      return reply(await api("GET", "/templates"));

    case "create_rental": {
      if (!args.node_id) {
        return reply({ ok: false, data: { error: "invalid_request", message: "node_id is required." } });
      }
      const body = { node_id: args.node_id, type: args.type || "jupyter" };
      if (args.hours != null) body.hours = args.hours;
      if (args.name) body.name = args.name;
      if (args.template) body.template = args.template;
      if (args.max_price_per_hour != null) body.max_price_per_hour = args.max_price_per_hour;
      const result = await api("POST", "/rentals", {
        body,
        headers: { "Idempotency-Key": randomUUID() },
      });
      return reply(
        result,
        result.ok
          ? (body.template
              ? `The rental is starting with ${body.template}: the machine is usually ready in 20 to 40 seconds, the app a minute or two later. Its link appears in the rental's connection.app_url.`
              : body.type === "ssh"
              ? "The rental is starting: usually ready in 20 to 40 seconds. The SSH command appears in the rental's connection.ssh_command."
              : "The rental is starting: usually ready in 20 to 40 seconds. The JupyterLab link appears in the rental's connection.access_url.")
          : result.data && result.data.error === "price_changed"
          ? `Not rented: the price changed to $${result.data.price_per_hour}/h (the ceiling was $${body.max_price_per_hour}/h). Nothing was started or charged.`
          : undefined
      );
    }

    case "get_rental": {
      if (!args.rental_id) {
        return reply({ ok: false, data: { error: "invalid_request", message: "rental_id is required." } });
      }
      const path = `/rentals/${encodeURIComponent(args.rental_id)}`;
      // Provisioning + the secure tunnel take ~20-40s. Instead of returning a
      // "pending" that makes the agent hammer this tool, wait here: poll every
      // 3s for up to ~24s and return as soon as the connection is ready (or the
      // budget runs out). One or two calls cover the whole startup.
      // A template's app comes up after the machine: wait for it the same way.
      const appPending = (d) => !!d?.app && d.status === "running" && (d.app.state === "installing" || d.app.state === "starting");
      let result = await api("GET", path);
      let waited = 0;
      while (result.ok && result.data && (result.data.connection_pending === true || appPending(result.data)) && waited < 24000) {
        await sleep(3000);
        waited += 3000;
        result = await api("GET", path);
      }
      return reply(result);
    }

    case "list_rentals": {
      const q = args.status === "all" ? "?status=all" : "";
      return reply(await api("GET", `/rentals${q}`));
    }

    case "update_rental": {
      if (!args.rental_id) {
        return reply({ ok: false, data: { error: "invalid_request", message: "rental_id is required." } });
      }
      const body = {};
      if (args.hours !== undefined) body.hours = args.hours;
      if (args.name !== undefined) body.name = args.name;
      if (!Object.keys(body).length) {
        return reply({ ok: false, data: { error: "invalid_request", message: "Send hours (whole hours from now, or null to remove the auto-stop) and/or name." } });
      }
      const result = await api("PATCH", `/rentals/${encodeURIComponent(args.rental_id)}`, { body });
      return reply(
        result,
        result.ok
          ? (result.data && result.data.expires_at
              ? `The rental now stops at ${result.data.expires_at} (UTC) and its files are deleted then.`
              : "hours" in body
              ? "The rental has no auto-stop now: it runs and bills per minute until it is stopped."
              : undefined)
          : undefined
      );
    }

    case "destroy_rental": {
      if (!args.rental_id) {
        return reply({ ok: false, data: { error: "invalid_request", message: "rental_id is required." } });
      }
      return reply(await api("DELETE", `/rentals/${encodeURIComponent(args.rental_id)}`));
    }

    case "list_ssh_keys":
      return reply(await api("GET", "/ssh-keys"));

    case "add_ssh_key": {
      if (!args.public_key) {
        return reply({ ok: false, data: { error: "invalid_request", message: "public_key is required: the line of a .pub file." } });
      }
      if (/PRIVATE KEY/.test(args.public_key)) {
        return reply({ ok: false, data: { error: "invalid_request", message: "That is a private key: only a public key (the one line of a .pub file) is accepted." } });
      }
      const body = { public_key: args.public_key };
      if (args.name) body.name = args.name;
      return reply(await api("POST", "/ssh-keys", { body }));
    }

    case "delete_ssh_key": {
      if (!args.key_id) {
        return reply({ ok: false, data: { error: "invalid_request", message: "key_id is required." } });
      }
      return reply(await api("DELETE", `/ssh-keys/${encodeURIComponent(args.key_id)}`));
    }

    // ---- Blender rendering
    case "create_render_upload": {
      const fresh = !args.upload_id;
      if (fresh && (!args.file_name || !args.file_size)) {
        return invalid("file_name and file_size (the file's exact size in bytes) are required for a new upload.");
      }
      if (!fresh && (args.file_name || args.file_size)) {
        return invalid("Send upload_id alone to go on with an upload, or file_name and file_size for a new one.");
      }
      const path = "/renders/uploads";
      let up = fresh
        ? await api("POST", path, { body: { file_name: args.file_name, file_size: args.file_size } })
        : await api("GET", `${path}/${encodeURIComponent(args.upload_id)}`);
      if (!up.ok) return reply(up);
      // All of it is there: closed, which reads what a ZIP holds.
      if (!fresh && up.data.status === "uploading" && (up.data.done || []).length === up.data.parts) {
        const closed = await api("POST", `${path}/${encodeURIComponent(args.upload_id)}/complete`);
        if (!closed.ok) return reply(closed);
        up = { ok: true, data: { ...up.data, ...closed.data } };
      }
      const { id, status, file_size, part_size, parts, done = [] } = up.data;
      const arrived = new Set(done);
      const missing = [];
      for (let n = 1; n <= (parts || 0) && status === "uploading"; n++) if (!arrived.has(n)) missing.push(n);
      let urls = up.data.urls;
      if (missing.length && !Object.keys(urls || {}).length) {
        const more = await api("POST", `${path}/${id}/parts`, { body: { parts: missing.slice(0, PARTS_AT_ONCE) } });
        if (!more.ok) return reply(more);
        urls = more.data.urls;
      }
      const send = missing.length ? uploadParts(up.data, urls) : [];
      const options = await api("GET", "/renders/options");
      const o = options.ok ? options.data : {};
      return reply(
        {
          ok: true,
          data: {
            upload_id: id,
            status,
            file_size,
            parts_total: parts,
            parts_missing: missing.length,
            send,
            ...(up.data.scenes ? { scenes: up.data.scenes, project_file: up.data.project_file } : {}),
            account: options.ok
              ? { free_minutes_left: o.free_minutes_left, credits_available: o.credits_available, price_per_4090_hour: o.price_per_4090_hour }
              : null,
            blender_versions: o.blender_versions,
            default_blender_version: o.default_blender_version,
          },
        },
        !missing.length
          ? up.data.scenes && !up.data.project_file
            ? "Every part has arrived. The ZIP has more than one scene: ask the user which one if it is not clear, and send its project_file to create_render."
            : "Every part has arrived: the scene can be rendered."
          : parts === 1
          ? 'One part, the whole file: an HTTP PUT of the file to send[0].url, without an Authorization header (curl -T "<file>" "<url>"). Once it answers 200, the scene can be rendered.'
          : `The file is ${parts} parts. Each entry of send is an HTTP PUT of the size bytes that start at offset, without an Authorization header.${missing.length > send.length ? ` ${missing.length - send.length} more parts come after these, from this tool with the upload_id.` : ""} Once each has answered 200, the scene can be rendered.`
      );
    }

    case "create_render": {
      if (!args.upload_id) return invalid("upload_id is required.");
      if (typeof args.use_credits !== "boolean") {
        return invalid("use_credits is required: true (free minutes, then the account's credits) or false (free minutes only).");
      }
      const body = renderBody(args);
      if (args.shots) body.shots = args.shots.map(renderBody);
      const result = await api("POST", "/renders", { body });
      if (result.ok && result.data.group_id && args.shots) result.data = groupSummary(result.data);
      if (!result.ok && result.data?.error === "free_minutes_used") {
        result.data.message = "The account's free render minutes are used, and use_credits is false. Nothing was started or charged.";
      }
      return reply(
        result,
        result.ok
          ? `${args.test ? "The test is started: 6 frames of the animation, then it stops until continue_render." : "The render is started."} Its progress is in get_render${args.shots ? ", by group_id," : ""} and on its page. ${args.use_credits ? "The account's credits pay for frames once its free minutes are used." : "It uses the free minutes only."}`
          : undefined
      );
    }

    case "get_render": {
      if (args.render_id && args.group_id) return invalid(ONE_ID);
      if (!args.render_id && !args.group_id) {
        const list = await api("GET", "/renders");
        if (list.ok) {
          const keep = ["id", "url", "status", "file_name", "camera", "group_id", "frame_start", "frame_end", "frames_done", "frames_total", "video", "error", "created_at", "files_until"];
          list.data = { renders: (list.data.renders || []).slice(0, 20).map((r) => Object.fromEntries(keep.map((k) => [k, r[k]]))) };
        }
        return reply(list);
      }
      // As get_rental: wait here instead of being asked again and again.
      const path = renderPath(args);
      let result = await api("GET", path);
      for (let waited = 0; result.ok && RENDER_ACTIVE.includes(result.data.status) && waited < 24000; waited += 4000) {
        await sleep(4000);
        const next = await api("GET", path);
        if (!next.ok) break; // the last good answer is worth more than a blip
        result = next;
      }
      if (result.ok && args.group_id) result.data = groupSummary(result.data);
      return reply(result);
    }

    case "get_render_files": {
      if (!args.render_id === !args.group_id) return invalid(ONE_ID);
      if (args.group_id) {
        if (args.after != null || args.limit != null) return invalid("after and limit go with render_id: each camera of the group has its own.");
        const group = await api("GET", renderPath(args));
        if (!group.ok) return reply(group);
        const renders = group.data.renders || [];
        const each = Math.max(1, Math.floor(20 / Math.max(1, renders.length)));
        const files = await Promise.all(renders.map((r) => (r.frames_done ? api("GET", `/renders/${r.id}/files?limit=${each}`) : null)));
        return reply({
          ok: true,
          data: {
            group_id: group.data.group_id,
            status: group.data.status,
            renders: renders.map((r, i) => ({
              render_id: r.id,
              camera: r.camera,
              status: r.status,
              frames_done: r.frames_done,
              frames_total: r.frames_total,
              ...(files[i]?.ok ? { frames: files[i].data.frames, next_after: files[i].data.next_after, video: files[i].data.video } : { frames: [] }),
              ...(files[i] && !files[i].ok ? { error: files[i].data?.message || "Its files could not be listed. Ask with its render_id." } : {}),
            })),
          },
        });
      }
      const q = new URLSearchParams({ limit: String(args.limit || 20) });
      if (args.after != null) q.set("after", String(args.after));
      return reply(await api("GET", `/renders/${encodeURIComponent(args.render_id)}/files?${q}`));
    }

    case "continue_render": {
      if (!args.render_id === !args.group_id) return invalid(ONE_ID);
      if (typeof args.use_credits !== "boolean") {
        return invalid("use_credits is required: true (free minutes, then the account's credits) or false (free minutes only).");
      }
      const result = await api("POST", `${renderPath(args)}/continue`, { body: { use_credits: args.use_credits, max_credits: args.max_credits } });
      if (result.ok && args.group_id) result.data = groupSummary(result.data);
      if (!result.ok && result.data?.error === "free_minutes_used") {
        result.data.message = "The account's free render minutes are used, and use_credits is false. Nothing was started or charged.";
      }
      return reply(result, result.ok ? "The missing frames are rendering, in the same render. Its progress is in get_render." : undefined);
    }

    case "cancel_render":
      if (!args.render_id === !args.group_id) return invalid(ONE_ID);
      {
        const result = await api("POST", `${renderPath(args)}/cancel`);
        if (result.ok && args.group_id) result.data = groupSummary(result.data);
        return reply(result);
      }

    // ---- Provider tools
    case "list_my_nodes":
      return reply(await api("GET", "/nodes"));

    case "get_my_node":
    case "get_node_install_command":
    case "reclaim_spot_node": {
      if (!args.node_id) {
        return reply({ ok: false, data: { error: "invalid_request", message: "node_id is required." } });
      }
      const id = encodeURIComponent(args.node_id);
      if (name === "get_my_node") return reply(await api("GET", `/nodes/${id}`));
      if (name === "get_node_install_command") return reply(await api("GET", `/nodes/${id}/command`));
      const result = await api("POST", `/nodes/${id}/reclaim`);
      return reply(
        result,
        result.ok ? "The node is in use: no new rentals or inference until it is put back on the market." : undefined
      );
    }

    case "add_node": {
      if (!args.name) {
        return reply({ ok: false, data: { error: "invalid_request", message: "name is required." } });
      }
      const body = { name: args.name };
      for (const k of ["type", "os", "available", "spot"]) if (args[k] !== undefined) body[k] = args[k];
      const result = await api("POST", "/nodes", { body });
      return reply(
        result,
        result.ok
          ? "Node added. docker_command installs it on the machine and holds the node's secret token. The node shows online once it has run, then goes through the GPU check."
          : undefined
      );
    }

    case "set_node_available":
    case "set_node_price":
    case "update_node": {
      if (!args.node_id) {
        return reply({ ok: false, data: { error: "invalid_request", message: "node_id is required." } });
      }
      const body = {};
      for (const k of ["name", "spot", "available", "price_per_hour"]) if (args[k] !== undefined) body[k] = args[k];
      if (name === "set_node_available" && typeof args.available !== "boolean") {
        return reply({ ok: false, data: { error: "invalid_request", message: "available must be true or false." } });
      }
      if (name === "set_node_price" && !("price_per_hour" in args)) {
        return reply({ ok: false, data: { error: "invalid_request", message: "price_per_hour is required (a number in USD, or null for the default)." } });
      }
      if (Object.keys(body).length === 0) {
        return reply({ ok: false, data: { error: "invalid_request", message: "Nothing to change: send name, spot, available or price_per_hour." } });
      }
      return reply(await api("PATCH", `/nodes/${encodeURIComponent(args.node_id)}`, { body }));
    }

    case "get_node_access":
    case "set_node_access": {
      if (!args.node_id) {
        return reply({ ok: false, data: { error: "invalid_request", message: "node_id is required." } });
      }
      const path = `/nodes/${encodeURIComponent(args.node_id)}/access`;
      if (name === "get_node_access") return reply(await api("GET", path));
      if (!Array.isArray(args.entries)) {
        return reply({ ok: false, data: { error: "invalid_request", message: "entries is required: the whole list, [] for everyone." } });
      }
      const result = await api("PUT", path, { body: { entries: args.entries } });
      return reply(
        result,
        result.ok
          ? result.data && result.data.private
            ? "The node is private: only the listed renters see and rent it, and no ParalonCloud workloads run on it."
            : "The node is open to everyone again."
          : undefined
      );
    }

    case "get_earnings": {
      const q = args.days ? `?days=${encodeURIComponent(args.days)}` : "";
      return reply(await api("GET", `/earnings${q}`));
    }

    default:
      return { content: [{ type: "text", text: `Unknown tool: ${name}` }], isError: true };
  }
});

return server;
}

if (HTTP_PORT) {
  await serveHTTP(HTTP_PORT);
} else {
  const server = createServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  // Log to stderr only — stdout is the MCP protocol channel.
  console.error(
    `ParalonCloud MCP server running (base: ${BASE_URL}, key: ${API_KEY ? "set" : "MISSING — set PARALON_API_KEY"})`
  );
}

// Hosted mode: stateless Streamable HTTP. Every POST is a complete exchange
// with a fresh server and transport, so no session or key outlives it.
// Nothing is logged about a request but its method and status; never a key.
async function serveHTTP(port) {
  const { StreamableHTTPServerTransport } = await import("@modelcontextprotocol/sdk/server/streamableHttp.js");
  const MAX_BODY = 1024 * 1024;
  const json = (res, status, obj, extra = {}) => {
    res.writeHead(status, { "Content-Type": "application/json", ...extra });
    res.end(JSON.stringify(obj));
  };
  const rpcError = (res, status, message, extra) =>
    json(res, status, { jsonrpc: "2.0", error: { code: -32000, message }, id: null }, extra);

  const httpServer = http.createServer(async (req, res) => {
    const path = (req.url || "/").split("?")[0].replace(/\/+$/, "") || "/";
    if (path === "/health") return json(res, 200, { ok: true, version: "1.16.0" });
    if (path !== "/mcp" && path !== "/") return json(res, 404, { error: "not_found" });
    if (req.method !== "POST") {
      // Stateless: no server-to-client stream and no session to end.
      return rpcError(res, 405, "Method not allowed: this server is stateless, use POST.", { Allow: "POST" });
    }
    const auth = req.headers["authorization"] || "";
    const key = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
    if (!key) {
      return rpcError(
        res,
        401,
        "Missing API key: connect with OAuth, or send Authorization: Bearer <prlc_ key>. Create a key at https://paraloncloud.com/console (API keys).",
        // resource_metadata tells an OAuth-capable client (Claude, ChatGPT)
        // where to sign the person in (RFC 9728); a client that only knows
        // API keys ignores it.
        { "WWW-Authenticate": `Bearer realm="paraloncloud", resource_metadata="${RESOURCE_METADATA}"` }
      );
    }
    let size = 0;
    const chunks = [];
    for await (const c of req) {
      size += c.length;
      if (size > MAX_BODY) return rpcError(res, 413, "Request too large.");
      chunks.push(c);
    }
    let body;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      return json(res, 400, { jsonrpc: "2.0", error: { code: -32700, message: "Parse error" }, id: null });
    }
    const clientIP = String(req.headers["cf-connecting-ip"] || req.headers["x-real-ip"] || "").split(",")[0].trim();
    await requestContext.run({ key, clientIP }, async () => {
      const server = createServer();
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      res.on("close", () => {
        transport.close();
        server.close();
      });
      try {
        await server.connect(transport);
        await transport.handleRequest(req, res, body);
      } catch (e) {
        if (!res.headersSent) rpcError(res, 500, "Internal error.");
        console.error(`mcp: ${req.method} failed: ${e && e.message}`);
      }
    });
  });
  httpServer.requestTimeout = 120000;
  httpServer.listen(port, () => console.error(`ParalonCloud MCP server (HTTP) on :${port}, base ${BASE_URL}`));
}
