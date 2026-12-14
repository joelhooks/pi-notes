import { describe, expect, it } from "vitest";
import { isDocumentHostProcess, readProcessTable, type ProcessRow } from "./host-process";

const host: ProcessRow[] = [
  { pid: 100, ppid: 1, command: "/usr/bin/bun run dev" },
  { pid: 101, ppid: 100, command: "node /opt/pi-notes/node_modules/.bin/vite dev --host 127.0.0.1" },
  { pid: 200, ppid: 1, command: "/usr/bin/bun run dev" },
  { pid: 300, ppid: 1, command: "sleep 30" },
  { pid: 301, ppid: 300, command: "node /x/node_modules/.bin/vite dev" },
];

describe("isDocumentHostProcess", () => {
  it("accepts bun run dev with a vite dev child", () => {
    expect(isDocumentHostProcess(100, host)).toBe(true);
  });

  it("rejects a bun run dev without vite, a recycled pid, and a missing pid", () => {
    expect(isDocumentHostProcess(200, host)).toBe(false);
    expect(isDocumentHostProcess(300, host)).toBe(false);
    expect(isDocumentHostProcess(999, host)).toBe(false);
  });

  it("reads the live process table", () => {
    expect(readProcessTable().some((row) => row.pid === process.pid)).toBe(true);
  });
});
