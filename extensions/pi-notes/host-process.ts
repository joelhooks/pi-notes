/**
 * Is a recorded pid still a Document Host? Before killing a recorded host that stopped answering,
 * make sure the pid was not recycled: it must be `bun run dev` with a `vite dev` child.
 * `ps -A -o pid=,ppid=,command=` works on Linux and macOS alike.
 */
import { execFileSync } from "node:child_process";

export type ProcessRow = { pid: number; ppid: number; command: string };

export function readProcessTable(): ProcessRow[] {
  try {
    const out = execFileSync("ps", ["-A", "-o", "pid=,ppid=,command="], { encoding: "utf8", timeout: 2_000, maxBuffer: 16 * 1024 * 1024 });
    return out.split("\n").flatMap((line) => {
      const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
      return match ? [{ pid: Number(match[1]), ppid: Number(match[2]), command: match[3]! }] : [];
    });
  } catch {
    return [];
  }
}

const BUN_RUN_DEV = /(^|\/)bun\s+run\s+dev(\s|$)/;
const VITE_DEV = /(^|[\s/])vite(\.js|\.mjs)?\s+dev(\s|$)/;

/** `pid` is `bun run dev` and one of its children is `vite dev`. */
export function isDocumentHostProcess(pid: number, rows: ProcessRow[] = readProcessTable()) {
  const leader = rows.find((row) => row.pid === pid);
  if (!leader || !BUN_RUN_DEV.test(leader.command)) return false;
  return rows.some((row) => row.ppid === pid && VITE_DEV.test(row.command));
}
