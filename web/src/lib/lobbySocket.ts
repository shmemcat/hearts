/**
 * Socket.IO client for the /lobby namespace.
 */

import { io, Socket } from "socket.io-client";
import {
   HEARTS_SOCKET_PATH,
   handleConnectionError,
   resumeOnWake,
} from "./transport";
import type {
   LobbyState,
   JoinAckEvent,
   GameStartedEvent,
   LobbySessionEvent,
} from "@/types/lobby";

let socket: Socket | null = null;
let stopWake = () => {};

type LobbyUpdateCb = (state: LobbyState) => void;
type JoinAckCb = (event: JoinAckEvent) => void;
type GameStartedCb = (event: GameStartedEvent) => void;
type ErrorCb = (message: string) => void;
type LobbyClosedCb = () => void;
type LobbySessionCb = (event: LobbySessionEvent) => void;

const lobbyUpdateListeners: LobbyUpdateCb[] = [];
const joinAckListeners: JoinAckCb[] = [];
const gameStartedListeners: GameStartedCb[] = [];
const errorListeners: ErrorCb[] = [];
const lobbyClosedListeners: LobbyClosedCb[] = [];
const lobbySessionListeners: LobbySessionCb[] = [];
const disconnectListeners: LobbyClosedCb[] = [];

export function connectLobby(code: string, playerToken?: string): void {
   disconnect();
   const query: Record<string, string> = { lobby_code: code };
   if (playerToken) query.player_token = playerToken;

   const connection = io("/lobby", {
      path: HEARTS_SOCKET_PATH,
      query,
      auth: { ...query },
      forceNew: true,
      transports: ["websocket", "polling"],
      autoConnect: false,
   });
   socket = connection;

   const rememberToken = (token: string | null) => {
      const identity: Record<string, string> = { lobby_code: code };
      if (token) identity.player_token = token;
      connection.auth = { ...identity };
      connection.io.opts.query = identity;
   };

   socket.on("lobby_update", (data: LobbyState) => {
      lobbyUpdateListeners.forEach((cb) => cb(data));
   });
   socket.on("join_ack", (data: JoinAckEvent) => {
      // The server already assigned this connection its seat. Keep the token
      // for automatic reconnects without opening a second connection.
      rememberToken(data.player_token);
      joinAckListeners.forEach((cb) => cb(data));
   });
   socket.on("lobby_session", (data: LobbySessionEvent) => {
      rememberToken(data.player_token);
      lobbySessionListeners.forEach((cb) => cb(data));
   });
   socket.on("disconnect", () => {
      disconnectListeners.forEach((cb) => cb());
   });
   socket.on("game_started", (data: GameStartedEvent) => {
      gameStartedListeners.forEach((cb) => cb(data));
   });
   socket.on("lobby_closed", () => {
      lobbyClosedListeners.forEach((cb) => cb());
   });
   socket.on("error", (data: { message?: string }) => {
      const msg =
         typeof data?.message === "string" ? data.message : "Lobby error";
      errorListeners.forEach((cb) => cb(msg));
   });
   stopWake = resumeOnWake(
      () => {
         connection.disconnect();
         connection.connect();
      },
      () => {
         if (!connection.connected) connection.connect();
      }
   );
   connection.on(
      "connect_error",
      (error: Error & { data?: { code?: string } }) => {
         if (error.data?.code === "CLIENT_RELOAD_REQUIRED") stopWake();
         if (
            error.data?.code === "LOBBY_NOT_FOUND" ||
            error.message === "LOBBY_NOT_FOUND"
         ) {
            stopWake();
            connection.disconnect();
            lobbyClosedListeners.forEach((cb) => cb());
            return;
         }
         handleConnectionError(connection, error, (message) =>
            errorListeners.forEach((cb) => cb(message))
         );
      }
   );
   connection.connect();
}

export function disconnect(): void {
   stopWake();
   if (socket) {
      socket.removeAllListeners();
      socket.disconnect();
      socket = null;
   }
}

export function sendJoin(
   name: string,
   icon?: string,
   seatPreference?: number
): boolean {
   if (!socket?.connected) return false;
   socket.emit("join", { name, icon, seat_preference: seatPreference });
   return true;
}

export function sendLeave(): void {
   if (socket?.connected) socket.emit("leave");
}

/** Leave a retained lobby from the results page, after its game socket has ended. */
export function leaveLobby(code: string, playerToken: string): Promise<void> {
   return new Promise((resolve, reject) => {
      const identity = { lobby_code: code, player_token: playerToken };
      const connection = io("/lobby", {
         path: HEARTS_SOCKET_PATH,
         query: identity,
         auth: identity,
         forceNew: true,
         reconnection: false,
         transports: ["websocket", "polling"],
         autoConnect: false,
      });
      let done = false;
      const timer = setTimeout(
         () =>
            finish(new Error("Could not leave the lobby. Please try again.")),
         10000
      );
      const finish = (error?: Error) => {
         if (done) return;
         done = true;
         clearTimeout(timer);
         connection.removeAllListeners();
         connection.disconnect();
         if (error) reject(error);
         else resolve();
      };
      connection.on("lobby_closed", () => finish());
      connection.on("game_started", () =>
         finish(new Error("Game has already started"))
      );
      connection.on("lobby_update", (state?: LobbyState) => {
         if (state?.status === "playing") {
            finish(new Error("Game has already started"));
         }
      });
      connection.on("lobby_session", (event: LobbySessionEvent) => {
         if (event.player_token !== playerToken || event.seat_index === null) {
            finish();
            return;
         }
         connection.emit("leave", (ack?: { ok?: boolean; error?: string }) => {
            if (ack && ack.ok === false) {
               finish(new Error(ack.error || "Could not leave the lobby."));
               return;
            }
            finish();
         });
      });
      connection.on(
         "connect_error",
         (error?: Error & { data?: { code?: string } }) => {
            if (
               error?.data?.code === "LOBBY_NOT_FOUND" ||
               error?.message === "LOBBY_NOT_FOUND"
            ) {
               finish();
               return;
            }
            finish(new Error("Could not leave the lobby. Please try again."));
         }
      );
      connection.on("error", (event?: { message?: string; code?: string }) => {
         if (event?.code === "LOBBY_NOT_FOUND") {
            finish();
            return;
         }
         finish(new Error(event?.message || "Could not leave the lobby."));
      });
      connection.connect();
   });
}

export function sendStartGame(difficulty: string): void {
   if (socket?.connected) socket.emit("start_game", { difficulty });
}

export function sendCloseLobby(): void {
   if (socket?.connected) socket.emit("close_lobby");
}

function makeSubscriber<T>(listeners: T[]) {
   return (cb: T): (() => void) => {
      listeners.push(cb);
      return () => {
         const i = listeners.indexOf(cb);
         if (i !== -1) listeners.splice(i, 1);
      };
   };
}

export const onLobbyUpdate = makeSubscriber(lobbyUpdateListeners);
export const onJoinAck = makeSubscriber(joinAckListeners);
export const onGameStarted = makeSubscriber(gameStartedListeners);
export const onLobbyClosed = makeSubscriber(lobbyClosedListeners);
export const onError = makeSubscriber(errorListeners);
export const onLobbySession = makeSubscriber(lobbySessionListeners);
export const onDisconnect = makeSubscriber(disconnectListeners);
