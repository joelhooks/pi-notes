import { describe, expect, it } from "vitest";
import { refuseApiRequest } from "./api-guard";

const host = "127.0.0.1:4188";
const json = { "content-type": "application/json" };
const ask = (method: string, headers: Record<string, string>) => refuseApiRequest(method, new Headers({ host, ...headers }));

describe("the Document Host's /api", () => {
  it("lets its own pages and programs without a browser in", () => {
    expect(ask("POST", { ...json, "sec-fetch-site": "same-origin", origin: `http://${host}` })).toBeUndefined();
    expect(ask("POST", { "content-type": "application/json; charset=utf-8" })).toBeUndefined();
    expect(ask("GET", { "sec-fetch-site": "same-origin" })).toBeUndefined();
    expect(ask("GET", { "sec-fetch-site": "none" })).toBeUndefined();
    expect(ask("HEAD", {})).toBeUndefined();
  });

  it("knows its pages behind an https proxy, with and without Sec-Fetch-Site", () => {
    for (const name of ["pi-notes-4188.localhost", "box.example.ts.net:8443"]) {
      expect(ask("POST", { ...json, host: name, origin: `https://${name}` })).toBeUndefined();
      expect(ask("POST", { ...json, origin: `https://${name}`, "sec-fetch-site": "same-origin" })).toBeUndefined();
    }
  });

  it.each([
    ["POST", { ...json, "sec-fetch-site": "cross-site", origin: "https://example.com" }],
    ["POST", { "content-type": "text/plain", "sec-fetch-site": "cross-site", origin: "https://example.com" }],
    ["POST", { ...json, "sec-fetch-site": "same-site", origin: "http://127.0.0.1:3000" }],
    ["POST", { ...json, "sec-fetch-site": "none" }],
    ["GET", { "sec-fetch-site": "cross-site" }],
    ["GET", { "sec-fetch-site": "same-site" }],
    ["POST", { ...json, origin: "https://example.com" }],
    ["POST", { ...json, origin: "null" }],
    ["POST", { ...json, origin: "http://127.0.0.1:3000" }],
    ["GET", { origin: "https://example.com" }],
  ])("refuses another website: %s %j", (method, headers) => {
    expect(ask(method, headers)).toBe("another website");
  });

  it.each(["text/plain", "application/x-www-form-urlencoded", "multipart/form-data; boundary=x", "application/jsonp", ""])("takes no %j", (type) => {
    expect(ask("POST", type ? { "content-type": type } : {})).toBe("application/json only");
    expect(ask("DELETE", { "content-type": type, "sec-fetch-site": "same-origin" })).toBe("application/json only");
  });
});
