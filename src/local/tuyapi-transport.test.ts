import { createServer, type Server, type Socket } from "node:net";
import type { AddressInfo } from "node:net";
import { createRequire } from "node:module";
import { afterEach, describe, expect, it, vi } from "vitest";

// tuyapi always talks to port 6668: the fake plug's port is put in its place.
let port = 0;
vi.mock("tuyapi", async (original) => {
  const Real = ((await original()) as { default: new (o: object) => object }).default;
  return {
    default: class extends Real {
      constructor(options: object) {
        super({ ...options, port });
      }
    },
  };
});

const { TuyapiTransport } = await import("./tuyapi-transport.js");
const { MessageParser } = createRequire(import.meta.url)("tuyapi/lib/message-parser") as {
  MessageParser: new (o: object) => {
    parse(b: Buffer): { commandByte: number; payload: { dps: object } }[];
    encode(o: object): Buffer;
  };
};

let server: Server | undefined;
let socket: Socket | undefined;
afterEach(() => {
  socket?.destroy();
  server?.close();
});

describe("TuyapiTransport on a 3.3 device with a 22-character id", () => {
  it("asks for the named DPs and joins the messages of the reply", async () => {
    const key = ["TEST", "ONLY", "KEY", "01"].join("_");
    const asked: object[] = [];
    server = createServer((s) => {
      socket = s;
      const parser = new MessageParser({ key, version: "3.3" });
      const say = (dps: object) =>
        s.write(parser.encode({ data: { dps }, commandByte: 8, encrypted: true, sequenceN: 0 }));
      s.on("error", () => undefined);
      s.on("data", (chunk: Buffer) => {
        for (const m of parser.parse(chunk)) {
          if (m.commandByte !== 13) continue;
          asked.push(m.payload.dps);
          say({ "1": true });
          setTimeout(() => say({ "19": 173 }), 20);
        }
      });
    });
    await new Promise<void>((done) => server?.listen(0, "127.0.0.1", done));
    port = (server.address() as AddressInfo).port;
    const transport = new TuyapiTransport({
      host: "127.0.0.1",
      deviceId: "a".repeat(22),
      localKey: key,
      protocolVersion: "3.3",
      namedDps: ["1", "19"],
      isWhole: (dps) => "1" in dps && "19" in dps,
    });
    await transport.connect();
    expect(await transport.getAll()).toEqual({ "1": true, "19": 173 });
    expect(asked).toEqual([{ "1": null, "19": null }]);
    transport.disconnect();
  });
});
