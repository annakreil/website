// A stand-in for the few GitHub endpoints the Worker uses, on top of a local
// git repository. It only runs local git commands and never uses the network.

import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Starts the server on 127.0.0.1. Publishing moves the branch in `repo`, so
 * always pass a throw-away clone.
 *
 * `intercept(request)` may return { status, body, headers } to fake a failure;
 * it may also be replaced later through the returned object.
 */
export async function startFakeGitHub({ repo, token, name = "annakreil/website", port = 0, intercept }) {
  const fake = { requests: [], intercept };

  const server = http.createServer(async (req, res) => {
    const { pathname, searchParams } = new URL(req.url, "http://localhost");
    const seen = { method: req.method, path: pathname, headers: req.headers };
    fake.requests.push(seen);
    let answer;
    try {
      answer = await fake.intercept?.(seen);
      answer ??= await handle(req, pathname, searchParams);
    } catch (error) {
      answer = { status: 422, body: { message: `Unprocessable: ${error.message}` } };
    }
    res.writeHead(answer.status, { "Content-Type": "application/json", ...answer.headers });
    res.end(JSON.stringify(answer.body));
    req.resume();
  });

  async function handle(req, pathname, query) {
    if (!req.headers["user-agent"]) return reply(403, { message: "User-Agent required" });
    if (req.headers.authorization !== `Bearer ${token}`) return reply(401, { message: "Bad credentials" });
    const prefix = `/repos/${name}/git/`;
    if (!pathname.startsWith(prefix)) return reply(404, { message: "Not Found" });

    const [kind, ...rest] = pathname.slice(prefix.length).split("/");
    const id = rest.join("/");
    const git = (args, options) => runGit(repo, args, options);
    const text = async (args, options) => (await git(args, options)).toString().trim();

    if (req.method === "GET") {
      if (kind === "ref") {
        const sha = await text(["rev-parse", "--verify", `refs/${id}`]);
        return reply(200, { ref: `refs/${id}`, object: { type: "commit", sha } });
      }
      if (!/^[0-9a-f]{40}$/.test(id)) return reply(404, { message: "Not Found" });
      if (kind === "commits") {
        return reply(200, { sha: id, tree: { sha: await text(["rev-parse", `${id}^{tree}`]) } });
      }
      if (kind === "trees") {
        const recursive = query.has("recursive") ? ["-r", "-t"] : [];
        const lines = (await text(["ls-tree", "-z", ...recursive, id])).split("\0").filter(Boolean);
        const tree = lines.map((line) => {
          const [, mode, type, sha, path] = /^(\d+) (\w+) (\w+)\t([^]*)$/.exec(line);
          return { path, mode, type, sha };
        });
        return reply(200, { sha: id, tree, truncated: false });
      }
      if (kind === "blobs") {
        // GitHub breaks base64 into lines of 60 characters.
        const content = (await git(["cat-file", "blob", id])).toString("base64").replace(/.{1,60}/g, "$&\n");
        return reply(200, { sha: id, encoding: "base64", content });
      }
    }

    const body = JSON.parse(await readBody(req));

    if (req.method === "POST" && kind === "blobs") {
      const input = Buffer.from(body.content, body.encoding === "base64" ? "base64" : "utf8");
      return reply(201, { sha: await text(["hash-object", "-w", "--stdin"], { input }) });
    }
    if (req.method === "POST" && kind === "trees") return reply(201, { sha: await writeTree(body, text) });
    if (req.method === "POST" && kind === "commits") {
      const parents = body.parents.flatMap((parent) => ["-p", parent]);
      const sha = await text(["commit-tree", body.tree, ...parents], { input: body.message });
      return reply(201, { sha });
    }
    if (req.method === "PATCH" && kind === "refs") {
      const old = await text(["rev-parse", "--verify", `refs/${id}`]);
      const forward = await git(["merge-base", "--is-ancestor", old, body.sha]).then(() => true, () => false);
      if (!forward && !body.force) return reply(422, { message: "Update is not a fast forward" });
      await git(["update-ref", `refs/${id}`, body.sha, old]);
      return reply(200, { ref: `refs/${id}`, object: { type: "commit", sha: body.sha } });
    }
    return reply(404, { message: "Not Found" });
  }

  async function writeTree({ base_tree, tree }, text) {
    const folder = await mkdtemp(join(tmpdir(), "fake-github-"));
    const env = { GIT_INDEX_FILE: join(folder, "index") };
    try {
      await text(["read-tree", base_tree], { env });
      const existing = new Set((await text(["ls-files", "-z"], { env })).split("\0"));
      let input = "";
      for (const { path, mode, sha, content } of tree) {
        if (sha === null) {
          if (!existing.has(path)) throw new Error("GitRPC::BadObjectState");
          input += `0 ${"0".repeat(40)}\t${path}\n`;
          continue;
        }
        const blob = sha ?? (await text(["hash-object", "-w", "--stdin"], { input: content }));
        if ((await text(["cat-file", "-t", blob])) !== "blob") throw new Error("not a blob");
        input += `${mode} ${blob}\t${path}\n`;
      }
      await text(["update-index", "--add", "--index-info"], { env, input });
      return await text(["write-tree"], { env });
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  }

  await new Promise((resolve, reject) => server.once("error", reject).listen(port, "127.0.0.1", resolve));
  fake.url = `http://127.0.0.1:${server.address().port}`;
  fake.close = () =>
    new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections();
    });
  return fake;
}

/** Makes any request that is not to this computer fail. */
export function blockOutsideRequests() {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const { hostname } = new URL(url instanceof Request ? url.url : url);
    if (hostname !== "127.0.0.1") throw new Error(`Blocked a request to ${hostname}`);
    return realFetch(url, init);
  };
}

function reply(status, body) {
  return { status, body };
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks).toString();
}

function runGit(repo, args, { input = "", env = {} } = {}) {
  return new Promise((resolve, reject) => {
    const identity = {
      GIT_AUTHOR_NAME: "fake-github",
      GIT_AUTHOR_EMAIL: "fake@example.invalid",
      GIT_COMMITTER_NAME: "fake-github",
      GIT_COMMITTER_EMAIL: "fake@example.invalid",
    };
    const child = spawn("git", ["-C", repo, "-c", "commit.gpgsign=false", ...args], {
      env: { ...process.env, ...identity, ...env },
    });
    const out = [];
    let problems = "";
    child.stdout.on("data", (chunk) => out.push(chunk));
    child.stderr.on("data", (chunk) => (problems += chunk));
    child.on("error", reject);
    child.on("close", (code) =>
      code === 0 ? resolve(Buffer.concat(out)) : reject(new Error(problems.trim() || `git ${args[0]} failed`)),
    );
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });
}
