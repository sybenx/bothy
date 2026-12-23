// Sealed signals (relay.ts handleSignal, kind 21059): typing, seen and call
// setup between members, delivered live to the recipient and never stored.
import { env, exports } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  MAX_GIFT_WRAPS_PER_IP_PER_WINDOW,
  MAX_SIGNALS_PER_SENDER_PER_WINDOW,
  SIGNAL_AWAY_MESSAGE,
  SIGNAL_MAX_BYTES,
} from "../src/limits";
import { SIGNAL_KIND } from "../src/nostr";
import type { Relay } from "../src/relay";
import { signEvent, type NostrEvent } from "./helpers/event";
import { isolateStorage } from "./helpers/isolate";
import { callManagement } from "./helpers/management";
import { randomKeypair, type Keypair } from "./helpers/keys";
import { collectStored, connectRelay, publish, type RelayConn } from "./helpers/socket";

isolateStorage();

const mutableEnv = env as unknown as Record<string, unknown>;

let nextIp = 0;
function freshIp(): string {
  nextIp++;
  return `172.29.${(nextIp >> 8) & 0xff}.${nextIp & 0xff}`;
}

async function newMember(): Promise<Keypair> {
  const member = randomKeypair();
  expect((await callManagement("allowpubkey", [member.pubkeyHex])).result).toBe(true);
  return member;
}

async function authenticate(conn: RelayConn, who: Keypair): Promise<void> {
  conn.send(["REQ", "challengeTrigger", { kinds: [1059] }]);
  const [, challenge] = await conn.nextMessage();
  await conn.nextMessage();
  conn.send([
    "AUTH",
    signEvent(who.secretKeyHex, {
      kind: 22242,
      tags: [
        ["relay", "wss://example.com"],
        ["challenge", challenge as string],
      ],
    }),
  ]);
  const [, , ok] = await conn.nextMessage();
  expect(ok).toBe(true);
}

async function connectAs(who: Keypair | null, ip = freshIp()): Promise<RelayConn> {
  const conn = await connectRelay(ip);
  if (who !== null) await authenticate(conn, who);
  return conn;
}

function signal(to: string, content = "sealed", kind = SIGNAL_KIND): NostrEvent {
  return signEvent(randomKeypair().secretKeyHex, { kind, tags: [["p", to]], content });
}

// Opens a live subscription for the signals addressed to `who` and waits
// for its EOSE.
async function listen(conn: RelayConn, who: Keypair, subId = "signals"): Promise<void> {
  expect(await collectStored(conn, subId, [{ kinds: [SIGNAL_KIND], "#p": [who.pubkeyHex] }])).toEqual([]);
}

async function nothingArrives(conn: RelayConn): Promise<void> {
  await expect(conn.nextMessage(300)).rejects.toThrow(/no message/);
}

describe("sealed signals", () => {
  it("are advertised on NIP-11", async () => {
    const info = await (
      await exports.default.fetch(new Request("https://example.com/", { headers: { Accept: "application/nostr+json" } }))
    ).json<Record<string, unknown>>();
    expect(info.signals).toEqual({ v: 2 });
  });

  it("reach only the p-tagged member's live subscription, and are never stored", async () => {
    const alice = await newMember();
    const bob = await newMember();
    const carol = await newMember();
    const bobConn = await connectAs(bob);
    const carolConn = await connectAs(carol);
    await listen(bobConn, bob);
    // Carol asks for Bob's signals: refused or simply never served.
    carolConn.send(["REQ", "peek", { kinds: [SIGNAL_KIND], "#p": [bob.pubkeyHex] }]);
    await carolConn.nextMessage();
    await listen(carolConn, carol, "own");

    const aliceConn = await connectAs(alice);
    const event = signal(bob.pubkeyHex);
    expect(await publish(aliceConn, event)).toEqual(["OK", event.id, true, ""]);

    expect(await bobConn.nextMessage()).toEqual(["EVENT", "signals", event]);
    await nothingArrives(carolConn);

    // A later REQ finds nothing, and nothing is in the database.
    const later = await connectAs(bob);
    expect(await collectStored(later, "again", [{ kinds: [SIGNAL_KIND], "#p": [bob.pubkeyHex] }])).toEqual([]);
    const rows = await runInDurableObject(env.RELAY.get(env.RELAY.idFromName("relay")), (_i: Relay, state) =>
      state.storage.sql.exec(`SELECT id FROM events WHERE id = ?`, event.id).toArray(),
    );
    expect(rows).toEqual([]);
    for (const conn of [aliceConn, bobConn, carolConn, later]) conn.close();
  });

  it("say when nobody was listening: closed, only reading mail, or signed in as someone else", async () => {
    const alice = await newMember();
    const bob = await newMember();
    const conn = await connectAs(alice);
    const answer = async () => (await publish(conn, signal(bob.pubkeyHex))).slice(2);
    expect(SIGNAL_AWAY_MESSAGE).toMatch(/^away: /);
    expect(await answer()).toEqual([true, SIGNAL_AWAY_MESSAGE]);
    // Open, but not asking for signals.
    const bobConn = await connectAs(bob);
    await collectStored(bobConn, "mail", [{ kinds: [1059], "#p": [bob.pubkeyHex] }]);
    expect(await answer()).toEqual([true, SIGNAL_AWAY_MESSAGE]);
    // The sender's own subscription is not the recipient's.
    await listen(conn, alice, "own");
    expect(await answer()).toEqual([true, SIGNAL_AWAY_MESSAGE]);
    await listen(bobConn, bob);
    expect(await answer()).toEqual([true, ""]);
    // Closed by the relay, whether or not his side has noticed.
    await runInDurableObject(env.RELAY.get(env.RELAY.idFromName("relay")), (_i: Relay, state) => {
      for (const ws of state.getWebSockets()) {
        const own = JSON.stringify(ws.deserializeAttachment()).includes(bob.pubkeyHex);
        if (own) ws.close(1000, "bye");
      }
    });
    expect(await answer()).toEqual([true, SIGNAL_AWAY_MESSAGE]);
    for (const c of [conn, bobConn]) c.close();
  });

  it("are refused from a connection that is not a member, or not authenticated", async () => {
    const bob = await newMember();
    const stranger = await connectAs(randomKeypair());
    const anonymous = await connectAs(null);
    const event = signal(bob.pubkeyHex);
    expect(await publish(stranger, event)).toEqual(["OK", event.id, false, "restricted: signals are for this home's members"]);
    // Not authenticated yet: a challenge and auth-required, so the client authenticates and sends it again.
    const early = signal(bob.pubkeyHex);
    anonymous.send(["EVENT", early]);
    expect((await anonymous.nextMessage())[0]).toBe("AUTH");
    expect(await anonymous.nextMessage()).toEqual(["OK", early.id, false, "auth-required: signals are for this home's members"]);
    for (const conn of [stranger, anonymous]) conn.close();
  });

  it("ask an unauthenticated subscription to authenticate", async () => {
    const anonymous = await connectAs(null);
    anonymous.send(["REQ", "s", { kinds: [SIGNAL_KIND], "#p": [randomKeypair().pubkeyHex] }]);
    expect((await anonymous.nextMessage())[0]).toBe("AUTH");
    expect(await anonymous.nextMessage()).toEqual(["CLOSED", "s", "auth-required: authentication required to read signals"]);
    anonymous.close();
  });

  it("are refused when addressed to nobody in the home, or too big", async () => {
    const alice = await newMember();
    const conn = await connectAs(alice);
    const nobody = signal(randomKeypair().pubkeyHex);
    expect((await publish(conn, nobody))[2]).toBe(false);
    // Exactly at the cap goes through: call setup carries SDP.
    const overhead = JSON.stringify(signal(alice.pubkeyHex, "")).length;
    const full = signal(alice.pubkeyHex, "x".repeat(SIGNAL_MAX_BYTES - overhead));
    expect(JSON.stringify(full).length).toBe(SIGNAL_MAX_BYTES);
    expect(await publish(conn, full)).toEqual(["OK", full.id, true, SIGNAL_AWAY_MESSAGE]);
    const big = signal(alice.pubkeyHex, "x".repeat(SIGNAL_MAX_BYTES - overhead + 1));
    expect(await publish(conn, big)).toEqual([
      "OK",
      big.id,
      false,
      `invalid: a signal can be at most ${SIGNAL_MAX_BYTES} bytes`,
    ]);
    conn.close();
  });

  it("do not count against the gift wrap limit, and have their own", async () => {
    const alice = await newMember();
    const bob = await newMember();
    const ip = freshIp();
    const conn = await connectAs(alice, ip);
    for (let i = 0; i < MAX_GIFT_WRAPS_PER_IP_PER_WINDOW + 3; i++) {
      expect((await publish(conn, signal(bob.pubkeyHex)))[2]).toBe(true);
    }
    // Mail from the same address still goes through.
    const wrap = signal(bob.pubkeyHex, "mail", 1059);
    expect((await publish(conn, wrap))[2]).toBe(true);

    // The signal limit, per sender, whatever the address. Lowered through
    // its env var so the test does not send 600; the raised default is
    // covered in test/gift-wrap-limits.test.ts.
    mutableEnv.MAX_SIGNALS_PER_MEMBER_PER_MINUTE = "20";
    let refused = "";
    let sent = 0;
    const other = await connectAs(alice);
    try {
      for (let i = 0; i <= 20 && refused === ""; i++) {
        const [, , ok, message] = await publish(other, signal(bob.pubkeyHex));
        if (ok) sent++;
        else refused = message;
      }
    } finally {
      delete mutableEnv.MAX_SIGNALS_PER_MEMBER_PER_MINUTE;
    }
    // The 8 above, on another address, count too: one counter per sender.
    expect(sent).toBe(20 - (MAX_GIFT_WRAPS_PER_IP_PER_WINDOW + 3));
    expect(refused).toBe("rate-limited: too many signals, slow down");
    conn.close();
    other.close();
  });
});
