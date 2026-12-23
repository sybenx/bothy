import { afterEach, describe, expect, it, vi } from "vitest";
import { frameShape, logPendingHeavyRead, noteHeavyRead, resetHeavyReads } from "../src/heavy-reads";

afterEach(() => {
  resetHeavyReads();
  vi.restoreAllMocks();
});

describe("heavy reads in the log", () => {
  it("describes a REQ without the ids, pubkeys or tag values in it", () => {
    const secret = "a".repeat(64);
    const shape = frameShape(JSON.stringify(["REQ", secret, { "#p": [secret], authors: [secret], kinds: [1, 7], limit: 20 }]));
    expect(shape).toEqual(["REQ", { "#p": "1 values", authors: "1 values", kinds: [1, 7], limit: 20 }]);
    expect(JSON.stringify(shape)).not.toContain(secret);
  });

  it("describes other frames by type and kind, and survives junk", () => {
    expect(frameShape('["EVENT",{"kind":1,"content":"private"}]')).toEqual(["EVENT", { kind: 1 }]);
    expect(frameShape('["REQ","x",null]')).toEqual(["REQ", "object"]);
    expect(frameShape("{")).toBe("not JSON");
    expect(frameShape(new ArrayBuffer(1))).toBe("binary");
  });

  it("repeats a finding so a 1-in-10 log sample catches it, then stops", () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    noteHeavyRead({ rows: 50_000 });
    for (let i = 0; i < 40; i++) logPendingHeavyRead();
    expect(log).toHaveBeenCalledTimes(20);
    expect(log).toHaveBeenCalledWith('{"heavyRead":{"rows":50000}}');
  });
});
