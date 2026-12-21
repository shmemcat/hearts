import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { connectMulti, disconnect, sendConcede } from "./multiplayerSocket";

const transport = vi.hoisted(() => {
   const makeSocket = () => {
      const handlers: Record<string, ((data?: unknown) => void)[]> = {};
      const add = (event: string, cb: (data?: unknown) => void) => {
         (handlers[event] ??= []).push(cb);
      };
      const remove = (event: string, cb: (data?: unknown) => void) => {
         const list = handlers[event];
         if (!list) return;
         const idx = list.indexOf(cb);
         if (idx !== -1) list.splice(idx, 1);
      };
      return {
         handlers,
         connected: false,
         on: vi.fn(add),
         once: vi.fn((event: string, cb: (data?: unknown) => void) => {
            const wrapped = (data?: unknown) => {
               remove(event, wrapped);
               cb(data);
            };
            add(event, wrapped);
         }),
         off: vi.fn(remove),
         connect: vi.fn(),
         disconnect: vi.fn(),
         removeAllListeners: vi.fn(),
         emit: vi.fn(),
         trigger(event: string, data?: unknown) {
            for (const cb of [...(handlers[event] ?? [])]) cb(data);
         },
      };
   };
   return { makeSocket, io: vi.fn() };
});

vi.mock("socket.io-client", () => ({ io: transport.io }));

let socket: ReturnType<typeof transport.makeSocket>;

beforeEach(() => {
   vi.clearAllMocks();
   socket = transport.makeSocket();
   transport.io.mockReturnValue(socket);
});

afterEach(() => {
   disconnect();
});

describe("sendConcede", () => {
   it("invokes callback with error status when socket is disconnected", () => {
      connectMulti("game-1", "tok-1");
      socket.connected = false;
      const cb = vi.fn();
      sendConcede(cb);
      expect(socket.emit).not.toHaveBeenCalled();
      expect(cb).toHaveBeenCalledExactlyOnceWith(
         expect.objectContaining({ status: "error" })
      );
   });

   it("invokes callback with error status if socket drops before ack arrives", () => {
      connectMulti("game-1", "tok-1");
      socket.connected = true;
      const cb = vi.fn();
      sendConcede(cb);
      expect(socket.emit).toHaveBeenCalledWith("concede", expect.any(Function));

      socket.trigger("disconnect");
      expect(cb).toHaveBeenCalledExactlyOnceWith(
         expect.objectContaining({ status: "error" })
      );

      // Late ack after disconnect is ignored.
      const ackFn = socket.emit.mock.calls[0][1] as (data: {
         status: string;
      }) => void;
      ackFn({ status: "conceded" });
      expect(cb).toHaveBeenCalledTimes(1);
   });

   it("forwards conceded/terminated ack and removes disconnect listener", () => {
      connectMulti("game-1", "tok-1");
      socket.connected = true;
      const cb = vi.fn();
      sendConcede(cb);

      const ackFn = socket.emit.mock.calls[0][1] as (data: {
         status: string;
      }) => void;
      ackFn({ status: "conceded" });
      expect(cb).toHaveBeenCalledExactlyOnceWith({
         status: "conceded",
         message: undefined,
      });

      socket.trigger("disconnect");
      expect(cb).toHaveBeenCalledTimes(1);
   });
});
