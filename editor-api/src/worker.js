// The small server behind annakreil.com/edit/. It checks the editor password
// and is the only place that holds the GitHub token. Everything it saves
// becomes one commit in the website repository.

const TEXT_FILES = ["data.js", "about.html", "imprint.html", "privacy.html", "style.css"];

// images/projekt<N>/<file>. No spaces, slashes, % or leading dots in the file
// name, and no SVG because it can carry scripts.
const MEDIA_PATH =
  /^images\/projekt(0|[1-9][0-9]{0,14})\/[A-Za-z0-9_-][A-Za-z0-9._-]{0,150}\.(jpe?g|png|gif|webp|avif|mp4|m4v|webm|mov)$/i;

const SHA = /^[0-9a-f]{40}$/;
const SESSION_MS = 12 * 60 * 60 * 1000;
const MIN_PASSWORD_LENGTH = 16;
const LOGIN_TRIES_PER_MINUTE = 10;
const MAX_LOGIN_BYTES = 4 * 1024;
const MAX_PUBLISH_BYTES = 2 * 1024 * 1024;
const MAX_BLOB_BYTES = 50 * 1024 * 1024;

/** An error the editor is told about: only the code ever leaves the Worker. */
class ApiError extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin");
    const originAllowed = list(env.ALLOWED_ORIGINS).includes(origin);
    const cors = originAllowed
      ? {
          "Access-Control-Allow-Origin": origin,
          "Access-Control-Allow-Methods": "GET, POST",
          "Access-Control-Allow-Headers": "Authorization, Content-Type",
          "Access-Control-Max-Age": "86400",
        }
      : {};

    let status = 200;
    let body;
    try {
      if (origin && !originAllowed) throw new ApiError(403, "origin_not_allowed");
      if (request.method === "OPTIONS") {
        return new Response(null, { status: 204, headers: { ...cors, Vary: "Origin" } });
      }
      body = await route(request, env);
    } catch (error) {
      const known = error instanceof ApiError;
      if (!known) console.error("Unexpected error:", error?.name);
      status = known ? error.status : 500;
      body = { error: known ? error.code : "server_error" };
    }
    return Response.json(body, {
      status,
      headers: {
        ...cors,
        Vary: "Origin",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      },
    });
  },
};

async function route(request, env) {
  requireConfiguration(env);
  const action = `${request.method} ${new URL(request.url).pathname}`;
  if (action === "POST /login") return login(request, env);

  await requireSession(request, env);
  if (action === "GET /state") return readState(env);
  if (action === "POST /blob") return uploadBlob(request, env);
  if (action === "POST /publish") return publish(request, env);
  throw new ApiError(404, "not_found");
}

// Checked before everything else: without both secrets the session key would
// be guessable.
function requireConfiguration(env) {
  if (!env.GITHUB_TOKEN?.trim() || (env.EDITOR_PASSWORD ?? "").length < MIN_PASSWORD_LENGTH) {
    throw new ApiError(500, "not_configured");
  }
}

// ---------------------------------------------------------------- signing in

async function login(request, env) {
  if (!(await loginAllowed(request, env))) throw new ApiError(429, "too_many_attempts");

  const { password } = await readJson(request, MAX_LOGIN_BYTES);
  if (typeof password !== "string") throw new ApiError(400, "bad_request");
  if (!(await samePassword(password, env.EDITOR_PASSWORD))) {
    throw new ApiError(401, "wrong_password");
  }

  const expires = Date.now() + SESSION_MS;
  const signature = await crypto.subtle.sign("HMAC", await sessionKey(env), utf8(`session:${expires}`));
  return { token: `${expires}.${toHex(signature)}`, expires };
}

async function requireSession(request, env) {
  const match = /^Bearer ([0-9]{13})\.([0-9a-f]{64})$/.exec(request.headers.get("Authorization") ?? "");
  const valid =
    match &&
    (await crypto.subtle.verify("HMAC", await sessionKey(env), fromHex(match[2]), utf8(`session:${match[1]}`))) &&
    Number(match[1]) > Date.now();
  if (!valid) throw new ApiError(401, "signed_out");
}

// Made from both secrets, so changing either one signs everyone out.
async function sessionKey(env) {
  const secret = await sha256(JSON.stringify(["annakreil-editor session", env.EDITOR_PASSWORD, env.GITHUB_TOKEN]));
  return crypto.subtle.importKey("raw", secret, { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}

// Hashing first gives equal lengths; the loop never stops early, so timing
// says nothing about how close a guess was. NFC makes "ü" the same on every
// keyboard.
async function samePassword(given, expected) {
  const a = new Uint8Array(await sha256(given.normalize("NFC")));
  const b = new Uint8Array(await sha256(expected.normalize("NFC")));
  let difference = 0;
  for (let i = 0; i < a.length; i++) difference |= a[i] ^ b[i];
  return difference === 0;
}

async function loginAllowed(request, env) {
  const key = visitorKey(request.headers.get("CF-Connecting-IP") ?? "unknown");
  try {
    if (env.LOGIN_LIMITER) return (await env.LOGIN_LIMITER.limit({ key })).success;
  } catch {
    console.error("The login rate limiter failed; counting in memory instead.");
  }
  return allowedInMemory(key);
}

// One household usually owns a whole IPv6 /64 network, so count it as one.
function visitorKey(ip) {
  if (!ip.includes(":")) return ip;
  return [...ip.split("::")[0].split(":"), "0", "0", "0", "0"].slice(0, 4).join(":");
}

const attempts = new Map(); // visitor -> { count, resetAt }

function allowedInMemory(key) {
  const now = Date.now();
  for (const [visitor, entry] of attempts) {
    if (entry.resetAt <= now) attempts.delete(visitor);
  }
  const entry = attempts.get(key) ?? { count: 0, resetAt: now + 60_000 };
  if (entry.count >= LOGIN_TRIES_PER_MINUTE || (!attempts.has(key) && attempts.size >= 1000)) return false;
  entry.count += 1;
  attempts.set(key, entry);
  return true;
}

// ---------------------------------------------------------- reading the site

async function readState(env) {
  const head = await readHead(env);
  const entries = await readTree(env, (await github(env, "GET", `/git/commits/${head}`)).tree.sha);

  const files = {};
  await Promise.all(
    TEXT_FILES.map(async (path) => {
      const entry = entries.find((item) => item.path === path);
      if (!entry) throw new ApiError(502, "github_error");
      const blob = await github(env, "GET", `/git/blobs/${entry.sha}`);
      files[path] = decodeBase64Utf8(blob.content);
    }),
  );
  const media = entries.map((item) => item.path).filter((path) => path.startsWith("images/"));
  return { head, files, media };
}

async function readHead(env) {
  return (await github(env, "GET", `/git/ref/heads/${env.GITHUB_BRANCH}`)).object.sha;
}

async function readTree(env, sha) {
  const { tree, truncated } = await github(env, "GET", `/git/trees/${sha}?recursive=1`);
  if (truncated) throw new ApiError(502, "github_error"); // never work from half a list
  return tree.filter((item) => item.type === "blob");
}

// ---------------------------------------------------------- saving the site

async function uploadBlob(request, env) {
  requireSize(request, MAX_BLOB_BYTES);
  if (!request.body) throw new ApiError(400, "bad_request");
  const { sha } = await github(env, "POST", "/git/blobs", request.body);
  return { sha };
}

async function publish(request, env) {
  const { head, message, text, media, remove } = checkPublish(await readJson(request, MAX_PUBLISH_BYTES));

  if ((await readHead(env)) !== head) throw new ApiError(409, "changed_elsewhere");
  const baseTree = (await github(env, "GET", `/git/commits/${head}`)).tree.sha;

  const file = { mode: "100644", type: "blob" };
  const changes = [
    ...Object.entries(text).map(([path, content]) => ({ path, ...file, content })),
    ...media.map(({ path, sha }) => ({ path, ...file, sha })),
  ];
  if (remove.length) {
    // GitHub refuses to delete a file that is not there, so skip those.
    const existing = new Set((await readTree(env, baseTree)).map((item) => item.path));
    for (const path of remove) {
      if (existing.has(path)) changes.push({ path, ...file, sha: null });
    }
  }
  if (!changes.length) return { head };

  const tree = await github(env, "POST", "/git/trees", { base_tree: baseTree, tree: changes });
  if (tree.sha === baseTree) return { head }; // nothing actually changed
  const commit = await github(env, "POST", "/git/commits", { message, tree: tree.sha, parents: [head] });
  await moveBranch(env, head, commit.sha);
  return { head: commit.sha };
}

// Never forced: GitHub refuses when someone else saved in the meantime.
async function moveBranch(env, from, to) {
  try {
    await github(env, "PATCH", `/git/refs/heads/${env.GITHUB_BRANCH}`, { sha: to, force: false });
  } catch (error) {
    if (error.notFastForward) throw new ApiError(409, "changed_elsewhere");
    // Did it work after all (only the answer got lost), or did main move?
    const now = await readHead(env).catch(() => from);
    if (now === to) return;
    if (now !== from) throw new ApiError(409, "changed_elsewhere");
    throw error;
  }
}

function checkPublish({ head, message, text = {}, media = [], remove = [] }) {
  const badRequest = new ApiError(400, "bad_request");
  const badPath = new ApiError(400, "bad_path");

  if (typeof head !== "string" || !SHA.test(head)) throw badRequest;
  if (typeof message !== "string") throw badRequest;
  if (!isObject(text) || !Array.isArray(media) || !Array.isArray(remove)) throw badRequest;

  for (const [path, content] of Object.entries(text)) {
    if (!TEXT_FILES.includes(path)) throw badPath;
    if (typeof content !== "string") throw badRequest;
  }

  // Compared in lower case: 1.JPG and 1.jpg are the same file on many computers.
  const seen = new Set();
  const checkMediaPath = (path) => {
    if (!isMediaPath(path) || seen.has(path.toLowerCase())) throw badPath;
    seen.add(path.toLowerCase());
  };
  for (const item of media) {
    if (!isObject(item) || typeof item.sha !== "string" || !SHA.test(item.sha)) throw badRequest;
    checkMediaPath(item.path);
  }
  remove.forEach(checkMediaPath);

  const cleanMessage = message.replace(/[\s\p{Cc}]+/gu, " ").trim().slice(0, 200).toWellFormed();
  return { head, message: cleanMessage || "Update website", text, media, remove };
}

function isMediaPath(path) {
  return (
    typeof path === "string" &&
    path.startsWith("images/projekt") && // the pattern ignores case for the extension only
    !path.includes("..") &&
    MEDIA_PATH.test(path)
  );
}

// ------------------------------------------------------------------- GitHub

/** Calls the repository's API. A stream is passed on as is, an object as JSON. */
async function github(env, method, path, body) {
  const streaming = body instanceof ReadableStream;
  let response;
  let data;
  try {
    response = await fetch(`${env.GITHUB_API || "https://api.github.com"}/repos/${env.GITHUB_REPO}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${env.GITHUB_TOKEN.trim()}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "annakreil-editor",
        ...(body && { "Content-Type": "application/json" }),
      },
      body: streaming ? body : body && JSON.stringify(body),
      ...(streaming && { duplex: "half" }), // needed by Node, ignored by Workers
      redirect: "manual", // never carry the token to another address
      cache: "no-store",
    });
    data = await response.json();
  } catch {
    if (!response || response.ok) throw new ApiError(502, "github_error");
  }
  if (response.ok) return data;

  // The log gets the status only; GitHub's answer stays here.
  console.error(`GitHub answered ${response.status} to ${method} ${path.split("/")[2]}`);
  const error = new ApiError(502, tokenRejected(response, method, data) ? "github_token" : "github_error");
  error.notFastForward = response.status === 422 && /fast.?forward/i.test(data?.message ?? "");
  throw error;
}

function tokenRejected({ status, headers }, method, data) {
  if (/rate limit/i.test(data?.message ?? "")) return false;
  if (status === 401) return true;
  if (status === 403) return headers.get("X-RateLimit-Remaining") !== "0" && !headers.has("Retry-After");
  return status === 404 && method !== "GET"; // how GitHub says "you may not write here"
}

// ------------------------------------------------------------------ helpers

function list(value) {
  return (value ?? "").split(",").map((item) => item.trim()).filter(Boolean);
}

function isObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Browsers always send Content-Length; without one the size is unknown.
function requireSize(request, max) {
  const length = request.headers.get("Content-Length") ?? "";
  if (!/^[0-9]+$/.test(length) || Number(length) > max) throw new ApiError(413, "too_large");
}

async function readJson(request, max) {
  requireSize(request, max);
  const value = await request.json().catch(() => null);
  if (!isObject(value)) throw new ApiError(400, "bad_request");
  return value;
}

function utf8(text) {
  return new TextEncoder().encode(text);
}

function sha256(text) {
  return crypto.subtle.digest("SHA-256", utf8(text));
}

function decodeBase64Utf8(base64) {
  const bytes = Uint8Array.from(atob(base64.replace(/\s/g, "")), (char) => char.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

function toHex(buffer) {
  return Array.from(new Uint8Array(buffer), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function fromHex(hex) {
  return Uint8Array.from(hex.match(/../g), (pair) => parseInt(pair, 16));
}
