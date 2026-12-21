import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
   connectLobby,
   leaveLobby,
   disconnect,
   onLobbyClosed,
   onLobbySession,
   sendCloseLobby,
   sendJoin,
} from "./lobbySocket";

const transport = vi.hoisted(() => {
   const makeSocket = () => {
      const handlers: Record<string, (data?: unknown) => void> = {};
      return {
         handlers,
         connected: false,
         auth: {} as Record<string, string>,
         io: { opts: { query: {} as Record<string, string> } },
         on: vi.fn((event: string, cb: (data?: unknown) => void) => {
            handlers[event] = cb;
         }),
         connect: vi.fn(),
         disconnect: vi.fn(),
         removeAllListeners: vi.fn(),
         emit: vi.fn(),
      };
   };
   return { makeSocket, io: vi.fn() };
});

describe("leaving from game results", () => {
   it("waits for the lobby to confirm the seat and acknowledge leaving", async () => {
      const leaving = leaveLobby("ABC123", "host-token");
      expect(socket.emit).not.toHaveBeenCalled();
      socket.handlers.lobby_session({
         player_token: "host-token",
         seat_index: 0,
      });
      expect(socket.emit).toHaveBeenCalledWith("leave", expect.any(Function));
      expect(socket.disconnect).not.toHaveBeenCalled();
      socket.emit.mock.calls[0][1]();
      await leaving;
      expect(socket.disconnect).toHaveBeenCalledOnce();
   });

   it("allows leaving an already-closed lobby without recreating it", async () => {
      const leaving = leaveLobby("ABC123", "host-token");
      socket.handlers.lobby_closed();
      await leaving;
      expect(socket.emit).not.toHaveBeenCalled();
      expect(socket.disconnect).toHaveBeenCalledOnce();
   });

   it("allows leaving a vanished lobby when server refuses with LOBBY_NOT_FOUND", async () => {
      const leaving = leaveLobby("ABC123", "guest-token");
      socket.handlers.connect_error(
         Object.assign(new Error("Lobby not found"), {
            data: { code: "LOBBY_NOT_FOUND" },
         })
      );
      await leaving;
      expect(socket.emit).not.toHaveBeenCalled();
      expect(socket.disconnect).toHaveBeenCalledOnce();
   });

   it("reports connection failures instead of pretending the seat was released", async () => {
      const leaving = leaveLobby("ABC123", "host-token");
      const rejected = expect(leaving).rejects.toThrow(
         "Could not leave the lobby"
      );
      socket.handlers.connect_error();
      await rejected;
      expect(socket.emit).not.toHaveBeenCalled();
      expect(socket.disconnect).toHaveBeenCalledOnce();
   });

   it("rejects when game_started arrives while trying to leave", async () => {
      const leaving = leaveLobby("ABC123", "guest-token");
      const rejected = expect(leaving).rejects.toThrow(
         "Game has already started"
      );
      socket.handlers.game_started({ game_id: "game-2", difficulty: "easy" });
      await rejected;
      expect(socket.disconnect).toHaveBeenCalledOnce();
   });

   it("rejects when lobby_update reports playing status while trying to leave", async () => {
      const leaving = leaveLobby("ABC123", "guest-token");
      const rejected = expect(leaving).rejects.toThrow(
         "Game has already started"
      );
      socket.handlers.lobby_update({
         code: "ABC123",
         status: "playing",
         game_id: "game-2",
         seats: [],
      });
      await rejected;
      expect(socket.disconnect).toHaveBeenCalledOnce();
   });

   it("rejects when server leave ack indicates the game has already started", async () => {
      const leaving = leaveLobby("ABC123", "guest-token");
      const rejected = expect(leaving).rejects.toThrow(
         "Game has already started"
      );
      socket.handlers.lobby_session({
         player_token: "guest-token",
         seat_index: 1,
      });
      expect(socket.emit).toHaveBeenCalledWith("leave", expect.any(Function));
      socket.emit.mock.calls[0][1]({
         ok: false,
         error: "Game has already started",
      });
      await rejected;
      expect(socket.disconnect).toHaveBeenCalledOnce();
   });
});

vi.mock("socket.io-client", () => ({ io: transport.io }));

let socket: ReturnType<typeof transport.makeSocket>;
const subscriptions: (() => void)[] = [];

beforeEach(() => {
   vi.clearAllMocks();
   socket = transport.makeSocket();
   transport.io.mockReturnValue(socket);
});

afterEach(() => {
   disconnect();
   subscriptions.splice(0).forEach((unsubscribe) => unsubscribe());
});

describe("lobby connections", () => {
   it("retains the same lobby credential when a phone wakes and stops after leaving", () => {
      connectLobby("ABC123", "host-token");
      socket.handlers.lobby_session({
         player_token: "host-token",
         seat_index: 0,
      });
      document.dispatchEvent(new Event("visibilitychange"));
      expect(socket.disconnect).toHaveBeenCalledOnce();
      expect(socket.connect).toHaveBeenCalledTimes(2);
      expect(socket.auth).toEqual({
         lobby_code: "ABC123",
         player_token: "host-token",
      });
      disconnect();
      window.dispatchEvent(new Event("online"));
      expect(socket.connect).toHaveBeenCalledTimes(2);
   });
   it("sends the saved identity in namespace auth and receives initial confirmation", () => {
      const confirmed = vi.fn();
      subscriptions.push(onLobbySession(confirmed));
      const session = { player_token: "host-token", seat_index: 0 };
      socket.connect.mockImplementation(() => {
         socket.handlers.lobby_session(session);
      });

      connectLobby("ABC123", "host-token");

      expect(transport.io).toHaveBeenCalledWith(
         "/lobby",
         expect.objectContaining({
            path: "/hearts/socket.io",
            auth: { lobby_code: "ABC123", player_token: "host-token" },
         })
      );
      expect(confirmed).toHaveBeenCalledWith(session);
   });
   it("shows a reload requirement without restarting a retired transport", async () => {
      const { onError } = await import("./lobbySocket");
      const error = vi.fn();
      subscriptions.push(onError(error));
      connectLobby("ABC123");
      socket.handlers.connect_error({
         data: { code: "CLIENT_RELOAD_REQUIRED" },
      });
      expect(socket.disconnect).toHaveBeenCalledOnce();
      expect(error).toHaveBeenCalledWith(
         "This page has been updated. Please reload to reconnect."
      );
      window.dispatchEvent(new Event("online"));
      expect(socket.connect).toHaveBeenCalledOnce();
   });

   it("cancels an unfinished connection when leaving or returning", () => {
      connectLobby("ABC123", "host-token");
      expect(socket.connected).toBe(false);
      const abandoned = socket;
      socket = transport.makeSocket();
      transport.io.mockReturnValue(socket);

      connectLobby("ABC123", "host-token");

      expect(abandoned.disconnect).toHaveBeenCalledOnce();
      expect(abandoned.removeAllListeners).toHaveBeenCalledOnce();
      disconnect();
      expect(socket.disconnect).toHaveBeenCalledOnce();
   });

   it("keeps a joined seat on the current socket and on automatic reconnects", () => {
      connectLobby("ABC123");
      socket.connected = true;
      socket.handlers.join_ack({ player_token: "guest-token", seat_index: 1 });

      expect(socket.auth).toEqual({
         lobby_code: "ABC123",
         player_token: "guest-token",
      });
      expect(socket.io.opts.query).toEqual(socket.auth);
      expect(transport.io).toHaveBeenCalledOnce();
      expect(socket.disconnect).not.toHaveBeenCalled();
      sendCloseLobby();
      expect(socket.emit).toHaveBeenCalledWith("close_lobby");
   });

   it("drops invalid credentials from subsequent reconnects", () => {
      connectLobby("ABC123", "expired-token");
      socket.handlers.lobby_session({ player_token: null, seat_index: null });

      expect(socket.auth).toEqual({ lobby_code: "ABC123" });
      expect(socket.io.opts.query).toEqual({ lobby_code: "ABC123" });
   });

   it("notifies lobby closed and stops reconnects on LOBBY_NOT_FOUND connect_error", () => {
      const closed = vi.fn();
      subscriptions.push(onLobbyClosed(closed));
      connectLobby("ABC123", "guest-token");
      socket.handlers.connect_error(
         Object.assign(new Error("Lobby not found"), {
            data: { code: "LOBBY_NOT_FOUND" },
         })
      );
      expect(closed).toHaveBeenCalledOnce();
      expect(socket.disconnect).toHaveBeenCalledOnce();
      window.dispatchEvent(new Event("online"));
      expect(socket.connect).toHaveBeenCalledOnce();
   });

   it("returns whether sendJoin emitted on a connected socket", () => {
      connectLobby("ABC123");
      socket.connected = false;
      expect(sendJoin("Alice", "user", 1)).toBe(false);
      expect(socket.emit).not.toHaveBeenCalled();

      socket.connected = true;
      expect(sendJoin("Alice", "user", 1)).toBe(true);
      expect(socket.emit).toHaveBeenCalledWith("join", {
         name: "Alice",
         icon: "user",
         seat_preference: 1,
      });
   });
});
