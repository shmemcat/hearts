/**
 * Socket.IO client for the /multi namespace (multiplayer gameplay).
 */

import { io, Socket } from "socket.io-client";
import {
   HEARTS_SOCKET_PATH,
   handleConnectionError,
   resumeOnWake,
} from "./transport";
import { COOKIE_SESSION } from "./sharedAccount";
import type { GameState, PlayEvent, SpectatorSummary } from "@/types/game";
import type { GameStartedEvent } from "@/types/lobby";

let socket: Socket | null = null;
let stopWake = () => {};

type StateCb = (state: GameState) => void;
type PlayCb = (event: PlayEvent) => void;
type VoidCb = () => void;
type PlayerConcededCb = (data: {
   seat_index: number;
   name: string;
   reason?: string;
}) => void;
type ErrorCb = (message: string) => void;
type AchievementsUnlockedCb = (data: { newly_unlocked: string[] }) => void;
type PlayAgainStartedCb = (event: GameStartedEvent) => void;
type HostChangedCb = (data: { host_seat: number | null }) => void;
type SpectatorsUpdatedCb = (data: { spectators: SpectatorSummary }) => void;

const stateListeners: StateCb[] = [];
const playListeners: PlayCb[] = [];
const trickCompleteListeners: VoidCb[] = [];
const passReceivedListeners: ((data: { seat_index: number }) => void)[] = [];
const playerConcededListeners: PlayerConcededCb[] = [];
const gameTerminatedListeners: VoidCb[] = [];
const gameOverListeners: StateCb[] = [];
const errorListeners: ErrorCb[] = [];
const idleWarningListeners: VoidCb[] = [];
const achievementsUnlockedListeners: AchievementsUnlockedCb[] = [];
const playAgainStartedListeners: PlayAgainStartedCb[] = [];
const hostChangedListeners: HostChangedCb[] = [];
const spectatorsUpdatedListeners: SpectatorsUpdatedCb[] = [];
const disconnectListeners: VoidCb[] = [];

export function connectMulti(
   gameId: string,
   playerToken?: string | null,
   jwtToken?: string | null
): void {
   disconnect();
   const query: Record<string, string> = {
      game_id: gameId,
      utc_offset_minutes: String(new Date().getTimezoneOffset()),
   };
   if (playerToken) query.player_token = playerToken;
   if (jwtToken && jwtToken !== COOKIE_SESSION) query.auth_token = jwtToken;

   socket = io("/multi", {
      path: HEARTS_SOCKET_PATH,
      query,
      forceNew: true,
      transports: ["websocket", "polling"],
      autoConnect: true,
   });

   const connection = socket;
   stopWake = resumeOnWake(
      () => {
         connection.disconnect();
         connection.connect();
      },
      () => {
         if (connection.connected) connection.emit("request_state");
         else connection.connect();
      }
   );
   socket.on("connect_error", (error: Error & { data?: { code?: string } }) => {
      if (error.data?.code === "CLIENT_RELOAD_REQUIRED") stopWake();
      handleConnectionError(connection, error, (message) =>
         errorListeners.forEach((cb) => cb(message))
      );
   });
   socket.on("state", (data: GameState) => {
      stateListeners.forEach((cb) => cb(data));
   });
   socket.on("play", (data: PlayEvent) => {
      playListeners.forEach((cb) => cb(data));
   });
   socket.on("trick_complete", () => {
      trickCompleteListeners.forEach((cb) => cb());
   });
   socket.on("pass_received", (data: { seat_index: number }) => {
      passReceivedListeners.forEach((cb) => cb(data));
   });
   socket.on(
      "player_conceded",
      (data: { seat_index: number; name: string; reason?: string }) => {
         playerConcededListeners.forEach((cb) => cb(data));
      }
   );
   socket.on("idle_warning", () => {
      idleWarningListeners.forEach((cb) => cb());
   });
   socket.on("game_terminated", () => {
      gameTerminatedListeners.forEach((cb) => cb());
   });
   socket.on("game_over", (data: GameState) => {
      gameOverListeners.forEach((cb) => cb(data));
   });
   socket.on("error", (data: { message?: string }) => {
      const msg =
         typeof data?.message === "string" ? data.message : "Multiplayer error";
      errorListeners.forEach((cb) => cb(msg));
   });
   socket.on("achievements_unlocked", (data: { newly_unlocked: string[] }) => {
      achievementsUnlockedListeners.forEach((cb) => cb(data));
   });
   socket.on("play_again_started", (data: GameStartedEvent) => {
      playAgainStartedListeners.forEach((cb) => cb(data));
   });
   socket.on("host_changed", (data: { host_seat: number | null }) => {
      hostChangedListeners.forEach((cb) => cb(data));
   });
   socket.on("spectators_updated", (data: { spectators: SpectatorSummary }) => {
      spectatorsUpdatedListeners.forEach((cb) => cb(data));
   });
   socket.on("disconnect", () => {
      disconnectListeners.forEach((cb) => cb());
   });
}

export function disconnect(): void {
   stopWake();
   if (socket) {
      socket.removeAllListeners();
      socket.disconnect();
      socket = null;
   }
}

export function isConnected(): boolean {
   return socket?.connected ?? false;
}

export function sendRequestState(): void {
   if (socket?.connected) socket.emit("request_state");
}

export function sendPlay(card: string): boolean {
   if (!socket?.connected) return false;
   socket.emit("play", { card });
   return true;
}

export function sendPass(cards: string[]): boolean {
   if (!socket?.connected) return false;
   socket.emit("pass", { cards });
   return true;
}

export function sendConcede(
   cb?: (data: { status: string; message?: string }) => void
): void {
   if (!socket?.connected) {
      cb?.({
         status: "error",
         message:
            "Disconnected from game. Please wait to reconnect and try again.",
      });
      return;
   }
   if (!cb) {
      socket.emit("concede");
      return;
   }
   let settled = false;
   const activeSocket = socket;
   const settle = (data: { status: string; message?: string }) => {
      if (settled) return;
      settled = true;
      activeSocket.off("disconnect", onDrop);
      cb(data);
   };
   const onDrop = () => {
      settle({
         status: "error",
         message:
            "Disconnected from game. Please wait to reconnect and try again.",
      });
   };
   activeSocket.once("disconnect", onDrop);
   activeSocket.emit(
      "concede",
      (ack: { status?: string; message?: string } | undefined) => {
         settle({
            status: typeof ack?.status === "string" ? ack.status : "error",
            message: typeof ack?.message === "string" ? ack.message : undefined,
         });
      }
   );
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

export const onState = makeSubscriber(stateListeners);
export const onPlay = makeSubscriber(playListeners);
export const onTrickComplete = makeSubscriber(trickCompleteListeners);
export const onPassReceived = makeSubscriber(passReceivedListeners);
export const onPlayerConceded = makeSubscriber(playerConcededListeners);
export const onIdleWarning = makeSubscriber(idleWarningListeners);
export const onGameTerminated = makeSubscriber(gameTerminatedListeners);
export const onGameOver = makeSubscriber(gameOverListeners);
export const onError = makeSubscriber(errorListeners);
export const onAchievementsUnlocked = makeSubscriber(
   achievementsUnlockedListeners
);
export const onPlayAgainStarted = makeSubscriber(playAgainStartedListeners);
export const onHostChanged = makeSubscriber(hostChangedListeners);
export const onSpectatorsUpdated = makeSubscriber(spectatorsUpdatedListeners);
export const onDisconnect = makeSubscriber(disconnectListeners);
