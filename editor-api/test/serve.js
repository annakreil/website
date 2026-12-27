// Runs the Worker on this computer against a fake GitHub, to try the editor in
// a browser. Nothing here can reach the real GitHub or the live site.
//
//   node test/serve.js --repo <path to a throw-away clone> --port 8787 \
//     --origin http://localhost:8080 --password <at least 16 characters>
//
// Publishing moves the main branch inside that clone but not its checked-out
// files; `git -C <clone> reset --hard` brings them up to date.

import { execFileSync } from "node:child_process";
import http from "node:http";
import { Readable } from "node:stream";
import { parseArgs } from "node:util";
import worker from "../src/worker.js";
import { blockOutsideRequests, startFakeGitHub } from "./fake-github.js";

const { values } = parseArgs({
  options: {
    repo: { type: "string" },
    port: { type: "string", default: "8787" },
    origin: { type: "string", default: "http://localhost:8080" },
    password: { type: "string" },
  },
});
if (!values.repo || (values.password ?? "").length < 16) {
  console.error("Needed: --repo <throw-away clone> --password <at least 16 characters>");
  process.exit(1);
}

try {
  execFileSync("git", ["-C", values.repo, "rev-parse", "--verify", "refs/heads/main"], { stdio: "ignore" });
} catch {
  console.error(`${values.repo} has no local "main" branch. Make one with: git -C ${values.repo} branch main HEAD`);
  process.exit(1);
}

blockOutsideRequests();
const github = await startFakeGitHub({ repo: values.repo, token: "fake-token" });
const env = {
  EDITOR_PASSWORD: values.password,
  GITHUB_TOKEN: "fake-token",
  GITHUB_API: github.url,
  GITHUB_REPO: "annakreil/website",
  GITHUB_BRANCH: "main",
  ALLOWED_ORIGINS: values.origin,
};

http
  .createServer(async (req, res) => {
    const hasBody = req.method !== "GET" && req.method !== "HEAD" && req.method !== "OPTIONS";
    const request = new Request(`http://localhost:${values.port}${req.url}`, {
      method: req.method,
      headers: { ...req.headers, "cf-connecting-ip": "127.0.0.1" },
      ...(hasBody && { body: Readable.toWeb(req), duplex: "half" }),
    });
    const response = await worker.fetch(request, env);
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(Buffer.from(await response.arrayBuffer()));
    console.log(req.method, req.url, response.status);
  })
  .listen(Number(values.port), "127.0.0.1", () => {
    console.log(`Worker: http://localhost:${values.port} (allowed page: ${values.origin})`);
    console.log(`Fake GitHub: ${github.url}, repository ${values.repo}`);
  });
