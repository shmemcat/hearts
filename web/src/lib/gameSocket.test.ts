import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { connect, disconnect } from "./gameSocket";

const transport = vi.hoisted(() => {
   const makeSocket = () => ({
      connected: false,
      io: {
         on: vi.fn(),
         removeAllListeners: vi.fn(),
      },
      on: vi.fn(),
      disconnect: vi.fn(),
      removeAllListeners: vi.fn(),
      emit: vi.fn(),
   });
   return { makeSocket, io: vi.fn() };
});

vi.mock("socket.io-client", () => ({ io: transport.io }));

describe("gameSocket.disconnect", () => {
   let socket: ReturnType<typeof transport.makeSocket>;

   beforeEach(() => {
      vi.clearAllMocks();
      socket = transport.makeSocket();
      transport.io.mockReturnValue(socket);
   });

   afterEach(() => {
      disconnect();
   });

   it("disconnects an in-progress connecting socket without leaking it", () => {
      connect("solo-123");
      expect(socket.connected).toBe(false);

      disconnect();

      expect(socket.io.removeAllListeners).toHaveBeenCalledOnce();
      expect(socket.removeAllListeners).toHaveBeenCalledOnce();
      expect(socket.disconnect).toHaveBeenCalledOnce();
   });
});
