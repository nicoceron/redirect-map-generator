// End to end: the built CLI, run as a user runs it, on real files and sitemaps served locally.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const run = (args, cwd) =>
  new Promise((resolve) => execFile(process.execPath, [cli, ...args], { cwd }, (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stdout, stderr })));

const oldUrls = [
  "https://old.example/",
  "https://old.example/about-us.html",
  "https://old.example/blog/2021/05/how-to-plan-a-migration/",
  "https://old.example/services/web-design/",
  "https://old.example/services/retired-thing/",
  "https://old.example/team",
];
const newUrls = [
  "https://www.new.example/",
  "https://www.new.example/about/",
  "https://www.new.example/blog/how-to-plan-a-migration/",
  "https://www.new.example/services/",
  "https://www.new.example/services/website-design/",
  "https://www.new.example/team/",
];
const urlset = (urls) => `<?xml version="1.0"?><urlset>${urls.map((u) => `<url><loc>${u}</loc></url>`).join("")}</urlset>`;

let dir;
let server;
let origin;
const file = async (name, lines) => {
  await writeFile(join(dir, name), lines.join("\n"));
  return join(dir, name);
};
const map = async (oldLines, newLines, ...args) => {
  const result = await run(["--old", await file("old.txt", oldLines), "--new", await file("new.txt", newLines), ...args], dir);
  assert.equal(result.code, 0, result.stderr);
  return result;
};

before(async () => {
  dir = await mkdtemp(join(tmpdir(), "redirect-map-generator-"));
  server = createServer((request, response) => {
    const routes = {
      "/sitemap.xml": `<sitemapindex><sitemap><loc>${origin}/pages.xml</loc></sitemap><sitemap><loc>${origin}/posts.xml.gz</loc></sitemap></sitemapindex>`,
      "/pages.xml": urlset(oldUrls.slice(0, 2)),
      "/posts.xml.gz": gzipSync(urlset(oldUrls.slice(2))),
      "/new.xml": urlset(newUrls),
    };
    const body = routes[request.url];
    response.writeHead(body ? 200 : 404).end(body);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  server.closeAllConnections?.();
  server.close();
  await rm(dir, { recursive: true });
});

test("matches a sitemap index and its gzipped child against a new sitemap", async () => {
  const { code, stdout, stderr } = await run(["--old", `${origin}/sitemap.xml`, "--new", `${origin}/new.xml`]);
  assert.equal(code, 0, stderr);
  const rows = Object.fromEntries(stdout.trim().split("\n").slice(1).map((line) => [line.split(",")[0], line.split(",").slice(1, 3)]));
  assert.deepEqual(rows["/team"], ["/team/", "same"]);
  assert.deepEqual(rows["/blog/2021/05/how-to-plan-a-migration/"], ["/blog/how-to-plan-a-migration/", "slug"]);
  assert.deepEqual(rows["/services/web-design/"], ["/services/website-design/", "similar"]);
  assert.deepEqual(rows["/services/retired-thing/"], ["/services/", "parent"]);
  assert.equal(rows["/"], undefined, "an unchanged address needs no redirect");
  assert.match(stderr, /6 old URLs, 6 new URLs: 1 keep their address, 5 need a redirect\./);
});

test("writes every format for the same map", async () => {
  const one = [["https://a.example/old-page/"], ["https://a.example/new-page/", "https://a.example/"], "--threshold", "0.1", "--format"];
  const write = async (format, ...args) => (await map(...one, format, ...args)).stdout;
  assert.equal(await write("netlify"), "/old-page/ /new-page/ 301\n");
  assert.equal(await write("cloudflare-bulk"), "a.example/old-page/,https://a.example/new-page/,301\n");
  assert.match(await write("apache"), /^RedirectMatch 301 \^\/old-page\/\?\$ \/new-page\/$/m);
  assert.match(await write("nginx", "--status", "308"), /^location = \/old-page\/ \{ return 308 \/new-page\/; \}$/m);
  assert.deepEqual(JSON.parse(await write("vercel", "--status", "308")).redirects, [{ source: "/old-page/", destination: "/new-page/", permanent: true }]);
  assert.match(await write("nextjs"), /"statusCode": 301/);
  assert.match(await write("astro"), /"\/old-page\/": "\/new-page\/"/);
  assert.equal(await write("shopify"), "Redirect from,Redirect to\n/old-page/,/new-page/\n");
});

test("a domain change makes targets absolute", async () => {
  const { stdout } = await map(["https://old.example/pricing"], ["https://new.example/pricing/"], "--format", "netlify");
  assert.equal(stdout, "/pricing https://new.example/pricing/ 301\n");
});

test("reads a CSV crawl export, keeps query strings and writes the format's usual file", async () => {
  const csv = await file("crawl.csv", ["Address,Status", "https://a.example/one?y=1,200", "/two,301"]);
  const sitemap = await file("new.xml", [urlset(["https://a.example/x/one?y=1&amp;z=2", "https://a.example/x/two"])]);
  const { code, stdout, stderr } = await run(["--old", csv, "--new", sitemap, "--format", "csv", "--out", "auto"], dir);
  assert.equal(code, 0, stderr);
  assert.equal(stdout, "");
  assert.equal(await readFile(join(dir, "redirect-map.csv"), "utf8"), "old_url,new_url,match,score,problems\n/one?y=1,/x/one?y=1&z=2,slug,0.95,\n/two,/x/two,slug,0.95,\n");
});

test("flags pages sent to the home page", async () => {
  const { stdout, stderr } = await map(["https://a.example/zzz"], ["https://a.example/"]);
  assert.match(stdout, /^\/zzz,\/,parent,0\.1,home$/m);
  assert.match(stderr, /Check: 1 to the home page/);
});

test("help exits 0; missing options, an unknown format and an unreachable sitemap exit 2", async () => {
  assert.equal((await run(["--help"])).code, 0);
  assert.equal((await run([])).code, 2);
  const list = await file("list.txt", ["/a"]);
  assert.match((await run(["--old", list, "--new", list, "--format", "iis"])).stderr, /Unknown format "iis"/);
  const gone = await run(["--old", `${origin}/gone.xml`, "--new", list]);
  assert.equal(gone.code, 2);
  assert.match(gone.stderr, /answered HTTP 404/);
});
