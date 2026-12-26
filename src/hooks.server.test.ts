import { expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { handle } from "./hooks.server";

const routes = join(dirname(fileURLToPath(import.meta.url)), "routes");
const all = readdirSync(routes, { recursive: true, encoding: "utf8" })
  .filter((file) => file.endsWith(`${sep}+server.ts`))
  .map((file) => `/${dirname(file).split(sep).join("/")}`);

const endpoints = all.filter((id) => id.startsWith("/api/"));

async function ask(id: string | null, path: string, headers: Record<string, string>, method = "POST") {
  const url = new URL(path, "http://127.0.0.1:4188");
  const request = new Request(url, { method, headers });
  let reached = false;
  const event = { request, url, route: { id } } as unknown as Parameters<typeof handle>[0]["event"];
  const answer = await handle({ event, resolve: async () => ((reached = true), new Response("ok")) });
  return [answer.status, reached];
}

const foreign = { origin: "https://example.com", "content-type": "text/plain" };

it("guards every endpoint, however its address is written", async () => {
  expect(endpoints).toContain("/api/review-batches");
  expect(endpoints).toContain("/api/brain/support-review-batch-send");
  for (const id of endpoints) {
    for (const path of [id, id.replace("/api", "/%61pi"), id.replace("/api", "/%61%70%69"), `${id}/`]) {
      expect([path, ...(await ask(id, path, foreign))]).toEqual([path, 403, false]);
    }
  }
});

it("has nothing outside /api that takes more than a read", () => {
  for (const id of all.filter((id) => !endpoints.includes(id))) {
    expect([id, readFileSync(join(routes, id, "+server.ts"), "utf8").match(/export (?:const|async function|function) (?!GET\b|HEAD\b)[A-Z]+\b|\bfallback\b/g)]).toEqual([id, null]);
  }
});

it("lets the own page post, and leaves pages alone", async () => {
  const own = { "sec-fetch-site": "same-origin", "content-type": "application/json" };
  expect(await ask("/api/review-batches", "/api/review-batches", own)).toEqual([200, true]);
  expect(await ask("/[product]", "/notes", { "sec-fetch-site": "cross-site" }, "GET")).toEqual([200, true]);
  expect(await ask(null, "/nothing-here", {}, "GET")).toEqual([200, true]);
});
