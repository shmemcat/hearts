import {
   act,
   fireEvent,
   screen,
   waitFor,
   within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { vi, beforeEach, afterEach } from "vitest";
import PlayGamePage from "./single-play";
import { renderWithProviders, createMockGameState } from "@/test/helpers";
import type { PlayEvent, PlayResponse } from "@/types/game";
import type { GameSocketState } from "@/lib/gameSocket";
import {
   BADGE_LINGER_MS,
   CARD_DELAY_MS,
   CLEAR_MS,
   COLLECT_MS,
   HOLD_MS,
   PASS_EXIT_MS,
   ROUND_BANNER_MS,
   DEAL_HAND_MS,
   GAME_POLL_TIMEOUT_MS,
} from "@/lib/constants";

// ── Mock gameSocket (prevent real socket connections) ─────────────────
const socketMocks = vi.hoisted(() => ({
   isConnected: vi.fn(() => false),
   sendAdvance: vi.fn(),
   sendPlay: vi.fn(),
   onPlay: null as ((ev: PlayEvent) => void) | null,
   onTrickComplete: null as (() => void) | null,
   onState: null as ((state: GameSocketState) => void) | null,
   onError: null as ((msg: string) => void) | null,
   onDisconnect: null as (() => void) | null,
   onReconnect: null as (() => void) | null,
}));
vi.mock("@/lib/gameSocket", () => ({
   connect: vi.fn(),
   disconnect: vi.fn(),
   isConnected: () => socketMocks.isConnected(),
   onPlay: (cb: (ev: PlayEvent) => void) => {
      socketMocks.onPlay = cb;
      return vi.fn();
   },
   onTrickComplete: (cb: () => void) => {
      socketMocks.onTrickComplete = cb;
      return vi.fn();
   },
   onState: (cb: (state: GameSocketState) => void) => {
      socketMocks.onState = cb;
      return vi.fn();
   },
   onError: (cb: (msg: string) => void) => {
      socketMocks.onError = cb;
      return vi.fn();
   },
   onDisconnect: (cb: () => void) => {
      socketMocks.onDisconnect = cb;
      return vi.fn();
   },
   onReconnect: (cb: () => void) => {
      socketMocks.onReconnect = cb;
      return vi.fn();
   },
   sendAdvance: (...args: unknown[]) => socketMocks.sendAdvance(...args),
   sendPlay: (...args: unknown[]) => socketMocks.sendPlay(...args),
}));

// ── Mock gameApi ─────────────────────────────────────────────────────
const mockGetGameState = vi.fn();
const mockSubmitPlay = vi.fn();
const mockAdvanceGame = vi.fn();
const mockSubmitPass = vi.fn();
const mockConcedeGame = vi.fn();
vi.mock("@/lib/gameApi", () => ({
   getGameState: (...args: unknown[]) => mockGetGameState(...args),
   submitPlay: (...args: unknown[]) => mockSubmitPlay(...args),
   advanceGame: (...args: unknown[]) => mockAdvanceGame(...args),
   submitPass: (...args: unknown[]) => mockSubmitPass(...args),
   concedeGame: (...args: unknown[]) => mockConcedeGame(...args),
   recordGameStats: vi.fn(),
}));

// jsdom doesn't support Web Animations API
if (!HTMLElement.prototype.getAnimations) {
   HTMLElement.prototype.getAnimations = () => [];
}
if (!HTMLElement.prototype.animate) {
   HTMLElement.prototype.animate = () =>
      ({
         cancel: () => {},
         finish: () => {},
         play: () => {},
      } as unknown as Animation);
}

const GAME_ID = "test-game-123";

function makePlayingState() {
   return createMockGameState({
      phase: "playing",
      whose_turn: 0,
      human_hand: ["2c", "5d", "Js", "Ah", "3c", "7h"],
      legal_plays: ["2c", "5d", "Js", "Ah", "3c", "7h"],
      current_trick: [null, null, null, null],
   });
}

/**
 * Render the play page and wait until the playing-phase hand is interactive.
 * The "Your turn" hint only appears when the round banner and deal animation
 * are both finished and it's the human's turn.
 */
async function renderAndWaitForPlayableHand() {
   const user = userEvent.setup();
   renderWithProviders(<PlayGamePage />, {
      route: `/game/single-play?game_id=${GAME_ID}`,
   });
   await screen.findByText("Your turn", {}, { timeout: 5000 });
   return user;
}

beforeEach(() => {
   mockGetGameState.mockReset();
   mockSubmitPlay.mockReset();
   mockAdvanceGame.mockReset();
   mockSubmitPass.mockReset();
   mockConcedeGame.mockReset();
   socketMocks.isConnected.mockReset();
   socketMocks.isConnected.mockReturnValue(false);
   socketMocks.sendAdvance.mockReset();
   socketMocks.sendPlay.mockReset();
   socketMocks.onPlay = null;
   socketMocks.onTrickComplete = null;
   socketMocks.onState = null;
   socketMocks.onError = null;
   socketMocks.onDisconnect = null;
   socketMocks.onReconnect = null;
});

afterEach(() => {
   vi.restoreAllMocks();
});

describe("PlayGamePage – double-click guard", () => {
   it("ignores a second card click while the first play is still in flight", async () => {
      mockGetGameState.mockResolvedValue({
         ok: true,
         data: makePlayingState(),
      });

      let resolvePlay!: (value: { ok: true; data: PlayResponse }) => void;
      mockSubmitPlay.mockReturnValue(
         new Promise((resolve) => {
            resolvePlay = resolve;
         })
      );

      const user = await renderAndWaitForPlayableHand();

      const card2c = screen.getByRole("button", { name: "Card 2 of c" });
      const card5d = screen.getByRole("button", { name: "Card 5 of d" });

      // Click the first card
      await user.click(card2c);

      expect(mockSubmitPlay).toHaveBeenCalledTimes(1);
      expect(mockSubmitPlay).toHaveBeenCalledWith(GAME_ID, { card: "2c" });

      // Click a second card immediately (before the first play resolves)
      await user.click(card5d);

      // submitPlay should still only have been called once — the guard blocked it
      expect(mockSubmitPlay).toHaveBeenCalledTimes(1);

      // Clean up: resolve the pending promise
      resolvePlay({
         ok: true,
         data: {
            ...createMockGameState({
               phase: "playing",
               whose_turn: 0,
               human_hand: ["5d", "Js", "Ah", "3c", "7h"],
               legal_plays: ["5d", "Js", "Ah", "3c", "7h"],
               current_trick: [
                  { player_index: 0, card: "2c" },
                  null,
                  null,
                  null,
               ],
            }),
            intermediate_plays: [],
         },
      });

      await waitFor(() => {
         expect(mockSubmitPlay).toHaveBeenCalledTimes(1);
      });
   }, 10000);

   it("re-enables play after the in-flight request resolves", async () => {
      mockGetGameState.mockResolvedValue({
         ok: true,
         data: makePlayingState(),
      });

      const nextState = createMockGameState({
         phase: "playing",
         whose_turn: 0,
         human_hand: ["5d", "Js", "Ah", "3c", "7h"],
         legal_plays: ["5d"],
         current_trick: [null, null, null, null],
      });

      mockSubmitPlay.mockResolvedValueOnce({
         ok: true,
         data: { ...nextState, intermediate_plays: [] } as PlayResponse,
      });

      const user = await renderAndWaitForPlayableHand();

      await user.click(screen.getByRole("button", { name: "Card 2 of c" }));
      expect(mockSubmitPlay).toHaveBeenCalledTimes(1);

      // Wait for the response to apply and the guard to reset — we can
      // detect this because "Your turn" reappears after the new state
      // settles.
      await waitFor(() => {
         expect(
            screen.getByRole("button", { name: "Card 5 of d" })
         ).toBeInTheDocument();
      });

      // Set up the next play mock
      mockSubmitPlay.mockResolvedValueOnce({
         ok: true,
         data: {
            ...createMockGameState({
               phase: "playing",
               whose_turn: 0,
               human_hand: ["Js", "Ah", "3c", "7h"],
               legal_plays: ["Js"],
               current_trick: [null, null, null, null],
            }),
            intermediate_plays: [],
         } as PlayResponse,
      });

      // Second card should now be playable (guard was reset)
      await user.click(screen.getByRole("button", { name: "Card 5 of d" }));
      expect(mockSubmitPlay).toHaveBeenCalledTimes(2);
      expect(mockSubmitPlay).toHaveBeenLastCalledWith(GAME_ID, {
         card: "5d",
      });
   }, 10000);

   it("re-enables play after a failed request", async () => {
      mockGetGameState
         .mockResolvedValueOnce({ ok: true, data: makePlayingState() })
         .mockResolvedValue({ ok: true, data: makePlayingState() });

      mockSubmitPlay.mockResolvedValueOnce({
         ok: false,
         error: "Server error",
      });

      const user = await renderAndWaitForPlayableHand();

      await user.click(screen.getByRole("button", { name: "Card 2 of c" }));
      expect(mockSubmitPlay).toHaveBeenCalledTimes(1);

      // Error should display (confirms the promise resolved and guard reset)
      await waitFor(() => {
         expect(screen.getByRole("alert")).toHaveTextContent("Server error");
      });
   }, 10000);

   it("resets playInFlightRef after WebSocket recovery poll restores state", async () => {
      vi.useFakeTimers();
      try {
         socketMocks.isConnected.mockReturnValue(true);
         mockGetGameState.mockResolvedValue({
            ok: true,
            data: makePlayingState(),
         });

         renderWithProviders(<PlayGamePage />, {
            route: `/game/single-play?game_id=${GAME_ID}`,
         });
         await act(async () => {
            await Promise.resolve();
         });
         await act(async () => {
            vi.advanceTimersByTime(ROUND_BANNER_MS);
         });
         await act(async () => {
            vi.advanceTimersByTime(DEAL_HAND_MS);
         });
         expect(screen.getByText("Your turn")).toBeInTheDocument();

         // Play over WS; server response is dropped (no WS state event arrives).
         fireEvent.click(screen.getByRole("button", { name: "Card 2 of c" }));
         expect(socketMocks.sendPlay).toHaveBeenCalledTimes(1);
         expect(socketMocks.sendPlay).toHaveBeenCalledWith("2c");

         // Recovery poll fires after GAME_POLL_TIMEOUT_MS and restores state.
         await act(async () => {
            vi.advanceTimersByTime(GAME_POLL_TIMEOUT_MS);
            await Promise.resolve();
         });

         // Clicking again must NOT be permanently frozen by playInFlightRef.
         fireEvent.click(screen.getByRole("button", { name: "Card 2 of c" }));
         expect(socketMocks.sendPlay).toHaveBeenCalledTimes(2);
      } finally {
         vi.useRealTimers();
      }
   });

   it("resets playInFlightRef on WebSocket disconnect so retry works after recovery", async () => {
      vi.useFakeTimers();
      try {
         socketMocks.isConnected.mockReturnValue(true);
         mockGetGameState.mockResolvedValue({
            ok: true,
            data: makePlayingState(),
         });

         renderWithProviders(<PlayGamePage />, {
            route: `/game/single-play?game_id=${GAME_ID}`,
         });
         await act(async () => {
            await Promise.resolve();
         });
         await act(async () => {
            vi.advanceTimersByTime(ROUND_BANNER_MS);
         });
         await act(async () => {
            vi.advanceTimersByTime(DEAL_HAND_MS);
         });

         fireEvent.click(screen.getByRole("button", { name: "Card 2 of c" }));
         expect(socketMocks.sendPlay).toHaveBeenCalledTimes(1);

         act(() => socketMocks.onDisconnect?.());
         expect(
            screen.getByText(/Reconnecting to server/i)
         ).toBeInTheDocument();

         // Recovery poll restores state and subsequent click sends play.
         await act(async () => {
            vi.advanceTimersByTime(GAME_POLL_TIMEOUT_MS);
            await Promise.resolve();
         });
         fireEvent.click(screen.getByRole("button", { name: "Card 5 of d" }));
         expect(socketMocks.sendPlay).toHaveBeenCalledTimes(2);
         expect(socketMocks.sendPlay).toHaveBeenLastCalledWith("5d");
      } finally {
         vi.useRealTimers();
      }
   });

   it("blocks unvalidated card plays during WS disconnect window and falls back to REST after recovery poll without reconnect", async () => {
      vi.useFakeTimers();
      try {
         socketMocks.isConnected.mockReturnValue(true);
         const initialState = createMockGameState({
            phase: "playing",
            whose_turn: 0,
            human_hand: ["2c", "5d", "Js"],
            legal_plays: ["2c"],
            current_trick: [null, null, null, null],
         });
         const recoveredState = createMockGameState({
            phase: "playing",
            whose_turn: 0,
            human_hand: ["5d", "Js"],
            legal_plays: ["5d"],
            current_trick: [null, null, null, null],
         });
         const afterRestPlayState = createMockGameState({
            phase: "playing",
            whose_turn: 0,
            human_hand: ["Js"],
            legal_plays: ["Js"],
            current_trick: [null, null, null, null],
         });
         mockGetGameState
            .mockResolvedValueOnce({ ok: true, data: initialState })
            .mockResolvedValue({ ok: true, data: recoveredState });
         mockSubmitPlay.mockResolvedValue({
            ok: true,
            data: {
               ...afterRestPlayState,
               intermediate_plays: [],
            } as PlayResponse,
         });

         renderWithProviders(<PlayGamePage />, {
            route: `/game/single-play?game_id=${GAME_ID}`,
         });
         await act(async () => {
            await Promise.resolve();
         });
         await act(async () => {
            vi.advanceTimersByTime(ROUND_BANNER_MS);
         });
         await act(async () => {
            vi.advanceTimersByTime(DEAL_HAND_MS);
         });
         expect(screen.getByText("Your turn")).toBeInTheDocument();

         // 1. Optimistic WS play clears legal_plays to []
         fireEvent.click(screen.getByRole("button", { name: "Card 2 of c" }));
         expect(socketMocks.sendPlay).toHaveBeenCalledTimes(1);
         expect(socketMocks.sendPlay).toHaveBeenCalledWith("2c");

         // 2. WS drops before server responds (and does not reconnect)
         socketMocks.isConnected.mockReturnValue(false);
         act(() => socketMocks.onDisconnect?.());
         expect(
            screen.getByText(/Reconnecting to server/i)
         ).toBeInTheDocument();

         // 3. Clicking another card during disconnect window must NOT fire REST submitPlay or crash to error screen
         fireEvent.click(screen.getByRole("button", { name: "Card 5 of d" }));
         expect(mockSubmitPlay).not.toHaveBeenCalled();
         expect(socketMocks.sendPlay).toHaveBeenCalledTimes(1);
         expect(screen.queryByRole("alert")).not.toBeInTheDocument();

         // 4. Recovery poll restores authoritative state while WS is still disconnected (no onReconnect)
         await act(async () => {
            vi.advanceTimersByTime(GAME_POLL_TIMEOUT_MS);
            await Promise.resolve();
         });

         // Illegal card remains blocked; legal card falls back cleanly to REST submitPlay
         fireEvent.click(screen.getByRole("button", { name: "Card J of s" }));
         expect(mockSubmitPlay).not.toHaveBeenCalled();
         expect(socketMocks.sendPlay).toHaveBeenCalledTimes(1);

         await act(async () => {
            fireEvent.click(
               screen.getByRole("button", { name: "Card 5 of d" })
            );
            await Promise.resolve();
         });
         expect(mockSubmitPlay).toHaveBeenCalledTimes(1);
         expect(mockSubmitPlay).toHaveBeenCalledWith(GAME_ID, { card: "5d" });
         expect(socketMocks.sendPlay).toHaveBeenCalledTimes(1);
         expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      } finally {
         vi.useRealTimers();
      }
   });

   it("blocks unvalidated card plays during WS disconnect window and recovers via WS state on reconnect", async () => {
      vi.useFakeTimers();
      try {
         socketMocks.isConnected.mockReturnValue(true);
         mockGetGameState.mockResolvedValue({
            ok: true,
            data: createMockGameState({
               phase: "playing",
               whose_turn: 0,
               human_hand: ["2c", "5d", "Js"],
               legal_plays: ["2c"],
               current_trick: [null, null, null, null],
            }),
         });

         renderWithProviders(<PlayGamePage />, {
            route: `/game/single-play?game_id=${GAME_ID}`,
         });
         await act(async () => {
            await Promise.resolve();
         });
         await act(async () => {
            vi.advanceTimersByTime(ROUND_BANNER_MS);
         });
         await act(async () => {
            vi.advanceTimersByTime(DEAL_HAND_MS);
         });

         // Optimistic WS play clears legal_plays to []
         fireEvent.click(screen.getByRole("button", { name: "Card 2 of c" }));
         expect(socketMocks.sendPlay).toHaveBeenCalledTimes(1);

         // WS drops; clicking another card must not trigger REST submitPlay or fatal error
         socketMocks.isConnected.mockReturnValue(false);
         act(() => socketMocks.onDisconnect?.());
         fireEvent.click(screen.getByRole("button", { name: "Card 5 of d" }));
         expect(mockSubmitPlay).not.toHaveBeenCalled();
         expect(socketMocks.sendPlay).toHaveBeenCalledTimes(1);
         expect(screen.queryByRole("alert")).not.toBeInTheDocument();

         // Even after onReconnect fires before fresh state arrives, empty legal_plays still blocks plays
         socketMocks.isConnected.mockReturnValue(true);
         act(() => socketMocks.onReconnect?.());
         fireEvent.click(screen.getByRole("button", { name: "Card 5 of d" }));
         expect(mockSubmitPlay).not.toHaveBeenCalled();
         expect(socketMocks.sendPlay).toHaveBeenCalledTimes(1);
         expect(screen.queryByRole("alert")).not.toBeInTheDocument();

         // Server pushes fresh authoritative state on reconnect
         act(() => {
            socketMocks.onState?.(
               createMockGameState({
                  phase: "playing",
                  whose_turn: 0,
                  human_hand: ["5d", "Js"],
                  legal_plays: ["5d"],
                  current_trick: [null, null, null, null],
               })
            );
         });

         fireEvent.click(screen.getByRole("button", { name: "Card 5 of d" }));
         expect(socketMocks.sendPlay).toHaveBeenCalledTimes(2);
         expect(socketMocks.sendPlay).toHaveBeenLastCalledWith("5d");
         expect(mockSubmitPlay).not.toHaveBeenCalled();
         expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      } finally {
         vi.useRealTimers();
      }
   });
});

describe("PlayGamePage – solo concede error handling", () => {
   it("does not mark game conceded when concedeGame returns ok:false or rejects, and allows retry", async () => {
      mockGetGameState.mockResolvedValue({
         ok: true,
         data: makePlayingState(),
      });
      mockConcedeGame
         .mockResolvedValueOnce({ ok: false, error: "Temporary failure" })
         .mockRejectedValueOnce(new Error("Network down"))
         .mockResolvedValueOnce({ ok: true, newly_unlocked: [] });

      const user = await renderAndWaitForPlayableHand();

      // 1. Server returns ok:false -> stay in game, display error.
      await user.click(screen.getByRole("button", { name: "Concede game" }));
      await user.click(screen.getByRole("button", { name: "Concede" }));
      await user.click(screen.getByRole("button", { name: "Yes" }));
      await waitFor(() => {
         expect(screen.getByRole("alert")).toHaveTextContent(
            "Temporary failure"
         );
      });
      expect(screen.queryByText("Game Conceded")).not.toBeInTheDocument();

      // 2. Network rejection -> caught cleanly, still not conceded.
      await user.click(screen.getByRole("button", { name: "Concede game" }));
      await user.click(screen.getByRole("button", { name: "Concede" }));
      await user.click(screen.getByRole("button", { name: "Yes" }));
      await waitFor(() => {
         expect(screen.getByRole("alert")).toHaveTextContent("Network down");
      });
      expect(screen.queryByText("Game Conceded")).not.toBeInTheDocument();

      // 3. Retry succeeds -> Game Conceded modal shown.
      await user.click(screen.getByRole("button", { name: "Concede game" }));
      await user.click(screen.getByRole("button", { name: "Concede" }));
      await user.click(screen.getByRole("button", { name: "Yes" }));
      expect(await screen.findByText("Game Conceded")).toBeInTheDocument();
   }, 15000);
});

describe("PlayGamePage – reconnect and recovery regressions", () => {
   it("re-sends WS advance on AI turn after disconnect/reconnect pushes same turn state", async () => {
      vi.useFakeTimers();
      try {
         socketMocks.isConnected.mockReturnValue(true);
         const aiTurnState = createMockGameState({
            phase: "playing",
            whose_turn: 2,
            human_hand: ["5d", "Js"],
            legal_plays: [],
            current_trick: [null, null, null, null],
         });
         mockGetGameState.mockResolvedValue({ ok: true, data: aiTurnState });

         renderWithProviders(<PlayGamePage />, {
            route: `/game/single-play?game_id=${GAME_ID}`,
         });
         await act(async () => {
            await Promise.resolve();
         });

         // Initial AI turn sends advance once.
         expect(socketMocks.sendAdvance).toHaveBeenCalledTimes(1);

         // WS drops before server handles advance, then reconnects and pushes
         // authoritative state with the exact same phase and whose_turn.
         socketMocks.isConnected.mockReturnValue(false);
         act(() => socketMocks.onDisconnect?.());
         socketMocks.isConnected.mockReturnValue(true);
         act(() => socketMocks.onReconnect?.());
         act(() => socketMocks.onState?.(aiTurnState));

         expect(socketMocks.sendAdvance).toHaveBeenCalledTimes(2);
         expect(mockAdvanceGame).not.toHaveBeenCalled();
      } finally {
         vi.useRealTimers();
      }
   });

   it("recovers a stuck AI turn via REST advanceGame when WS disconnects and never reconnects", async () => {
      vi.useFakeTimers();
      try {
         socketMocks.isConnected.mockReturnValue(true);
         const aiTurnState = createMockGameState({
            phase: "playing",
            whose_turn: 2,
            human_hand: ["5d", "Js"],
            legal_plays: [],
            current_trick: [null, null, null, null],
         });
         const humanTurnState = createMockGameState({
            phase: "playing",
            whose_turn: 0,
            human_hand: ["5d", "Js"],
            legal_plays: ["5d", "Js"],
            current_trick: [
               { player_index: 2, card: "3d" },
               { player_index: 3, card: "4d" },
               null,
               null,
            ],
         });
         mockGetGameState.mockResolvedValue({ ok: true, data: aiTurnState });
         mockAdvanceGame.mockResolvedValue({
            ok: true,
            data: {
               ...humanTurnState,
               intermediate_plays: [],
            } as PlayResponse,
         });

         renderWithProviders(<PlayGamePage />, {
            route: `/game/single-play?game_id=${GAME_ID}`,
         });
         await act(async () => {
            await Promise.resolve();
         });
         expect(socketMocks.sendAdvance).toHaveBeenCalledTimes(1);

         // WS drops and never reconnects.
         socketMocks.isConnected.mockReturnValue(false);
         act(() => socketMocks.onDisconnect?.());

         // Recovery poll fires after GAME_POLL_TIMEOUT_MS, re-fetches state,
         // and triggers REST advanceGame fallback.
         await act(async () => {
            vi.advanceTimersByTime(GAME_POLL_TIMEOUT_MS);
            await Promise.resolve();
            await Promise.resolve();
         });

         expect(mockAdvanceGame).toHaveBeenCalledTimes(1);
         expect(mockAdvanceGame).toHaveBeenCalledWith(GAME_ID);
      } finally {
         vi.useRealTimers();
      }
   });

   it("resyncs displaySlots and trickPlaysRef on WS reconnect so re-playing Qs does not duplicate points or trigger false Shoot the Moon", async () => {
      vi.useFakeTimers();
      try {
         socketMocks.isConnected.mockReturnValue(true);
         const initialState = createMockGameState({
            phase: "playing",
            whose_turn: 0,
            human_hand: ["Qs", "5d"],
            legal_plays: ["Qs", "5d"],
            current_trick: [null, null, null, null],
         });
         mockGetGameState.mockResolvedValue({ ok: true, data: initialState });

         renderWithProviders(<PlayGamePage />, {
            route: `/game/single-play?game_id=${GAME_ID}`,
         });
         await act(async () => {
            await Promise.resolve();
         });
         await act(async () => {
            vi.advanceTimersByTime(ROUND_BANNER_MS);
         });
         await act(async () => {
            vi.advanceTimersByTime(DEAL_HAND_MS);
         });

         // Optimistically play Qs -> card appears in Current trick immediately.
         fireEvent.click(screen.getByRole("button", { name: "Card Q of s" }));
         const trickRegion = screen.getByRole("region", {
            name: "Current trick",
         });
         expect(within(trickRegion).getByText("Q")).toBeInTheDocument();

         // WS drops before server receives Qs, then reconnects with empty trick.
         socketMocks.isConnected.mockReturnValue(false);
         act(() => socketMocks.onDisconnect?.());
         socketMocks.isConnected.mockReturnValue(true);
         act(() => socketMocks.onReconnect?.());
         act(() => socketMocks.onState?.(initialState));

         // Stale optimistic Qs must be cleared from the trick table.
         expect(within(trickRegion).queryByText("Q")).not.toBeInTheDocument();

         // Re-play Qs and complete the trick with 3 non-point spades (player 0 wins Qs = 13 pts).
         fireEvent.click(screen.getByRole("button", { name: "Card Q of s" }));
         expect(socketMocks.sendPlay).toHaveBeenCalledTimes(2);
         act(() => {
            socketMocks.onPlay?.({ player_index: 0, card: "Qs" });
            socketMocks.onPlay?.({ player_index: 1, card: "2s" });
            socketMocks.onPlay?.({ player_index: 2, card: "3s" });
            socketMocks.onPlay?.({ player_index: 3, card: "4s" });
            socketMocks.onTrickComplete?.();
            socketMocks.onState?.(
               createMockGameState({
                  phase: "playing",
                  whose_turn: 0,
                  human_hand: ["5d"],
                  legal_plays: ["5d"],
                  current_trick: [null, null, null, null],
               })
            );
         });

         // Drain the 3 AI plays + HOLD_MS so trickResult renders and updates
         // heartsPerPlayer, then finish COLLECT_MS + count-up interval.
         await act(async () => {
            vi.advanceTimersByTime(CARD_DELAY_MS * 3 + HOLD_MS);
         });
         await act(async () => {
            vi.advanceTimersByTime(COLLECT_MS + 600);
         });

         // Must NOT double-count Qs (13+13=26) or trigger false Shoot the Moon.
         expect(screen.queryByText("Shot the Moon!")).not.toBeInTheDocument();
         expect(screen.getByText("♥ 13")).toBeInTheDocument();
      } finally {
         vi.useRealTimers();
      }
   });

   it("waits for 4th-card trick_complete animation before applying REST fallback state", async () => {
      vi.useFakeTimers();
      try {
         socketMocks.isConnected.mockReturnValue(false);
         const threeOnTable = createMockGameState({
            phase: "playing",
            whose_turn: 0,
            human_hand: ["As", "5d"],
            legal_plays: ["As"],
            current_trick: [
               { player_index: 1, card: "2s" },
               { player_index: 2, card: "3s" },
               { player_index: 3, card: "4s" },
            ],
         });
         const nextLeadState = createMockGameState({
            phase: "playing",
            whose_turn: 0,
            human_hand: ["5d"],
            legal_plays: ["5d"],
            current_trick: [],
         });
         mockGetGameState.mockResolvedValue({ ok: true, data: threeOnTable });
         mockSubmitPlay.mockResolvedValue({
            ok: true,
            data: {
               ...nextLeadState,
               intermediate_plays: [{ player_index: 0, card: "As" }],
               round_just_ended: false,
            } as PlayResponse,
         });

         renderWithProviders(<PlayGamePage />, {
            route: `/game/single-play?game_id=${GAME_ID}`,
         });
         await act(async () => {
            await Promise.resolve();
         });
         await act(async () => {
            vi.advanceTimersByTime(ROUND_BANNER_MS);
         });
         await act(async () => {
            vi.advanceTimersByTime(DEAL_HAND_MS);
         });

         await act(async () => {
            fireEvent.click(
               screen.getByRole("button", { name: "Card A of s" })
            );
            await Promise.resolve();
         });

         // During HOLD_MS, all 4 trick cards must still be visible (not wiped early).
         const trickRegion = screen.getByRole("region", {
            name: "Current trick",
         });
         expect(within(trickRegion).getByText("A")).toBeInTheDocument();
         expect(within(trickRegion).getByText("2")).toBeInTheDocument();

         // After HOLD_MS + COLLECT_MS, trick clears and next state is applied.
         await act(async () => {
            vi.advanceTimersByTime(HOLD_MS + COLLECT_MS);
         });
         expect(within(trickRegion).queryByText("A")).not.toBeInTheDocument();
         expect(screen.getByText("Your turn")).toBeInTheDocument();
      } finally {
         vi.useRealTimers();
      }
   });

   it("runs recovery poll on trick 13 even when optimistic play leaves human_hand empty", async () => {
      vi.useFakeTimers();
      try {
         socketMocks.isConnected.mockReturnValue(true);
         const trick13State = createMockGameState({
            phase: "playing",
            whose_turn: 0,
            human_hand: ["Ah"],
            legal_plays: ["Ah"],
            current_trick: [
               { player_index: 1, card: "2h" },
               { player_index: 2, card: "3h" },
               { player_index: 3, card: "4h" },
            ],
         });
         mockGetGameState.mockResolvedValue({ ok: true, data: trick13State });

         renderWithProviders(<PlayGamePage />, {
            route: `/game/single-play?game_id=${GAME_ID}`,
         });
         await act(async () => {
            await Promise.resolve();
         });
         await act(async () => {
            vi.advanceTimersByTime(ROUND_BANNER_MS);
         });
         await act(async () => {
            vi.advanceTimersByTime(DEAL_HAND_MS);
         });

         // Play the final card of the round optimistically -> human_hand becomes [].
         fireEvent.click(screen.getByRole("button", { name: "Card A of h" }));
         expect(socketMocks.sendPlay).toHaveBeenCalledTimes(1);
         expect(mockGetGameState).toHaveBeenCalledTimes(1);

         // WS drops and never delivers response. Recovery poll MUST still fire.
         socketMocks.isConnected.mockReturnValue(false);
         act(() => socketMocks.onDisconnect?.());

         await act(async () => {
            vi.advanceTimersByTime(GAME_POLL_TIMEOUT_MS);
            await Promise.resolve();
         });

         expect(mockGetGameState).toHaveBeenCalledTimes(2);
         expect(
            screen.getByRole("button", { name: "Card A of h" })
         ).toBeInTheDocument();
      } finally {
         vi.useRealTimers();
      }
   });

   it("does not fire duplicate WS advance on concurrent getGameState + on_connect state, and still re-sends on disconnect/reconnect", async () => {
      vi.useFakeTimers();
      try {
         socketMocks.isConnected.mockReturnValue(true);
         const aiTurnState = createMockGameState({
            round: 4,
            pass_direction: "none",
            phase: "playing",
            whose_turn: 2,
            human_hand: ["5d", "Js"],
            legal_plays: [],
            current_trick: [null, null, null, null],
         });
         mockGetGameState.mockResolvedValue({ ok: true, data: aiTurnState });

         renderWithProviders(<PlayGamePage />, {
            route: `/game/single-play?game_id=${GAME_ID}`,
         });
         await act(async () => {
            await Promise.resolve();
         });

         // getGameState resolved while socket is connected -> advance #1 sent.
         expect(socketMocks.sendAdvance).toHaveBeenCalledTimes(1);

         // Server's initial on_connect "state" arrives with the same AI turn ->
         // must NOT clear advanceSentRef or fire a duplicate advance.
         act(() => socketMocks.onState?.({ ...aiTurnState }));
         expect(socketMocks.sendAdvance).toHaveBeenCalledTimes(1);
         expect(mockAdvanceGame).not.toHaveBeenCalled();
         expect(screen.queryByRole("alert")).not.toBeInTheDocument();

         // Even if a benign race error arrives while advance is in flight,
         // it must not unmount the game onto a fatal error screen.
         act(() => socketMocks.onError?.("Already human's turn"));
         expect(screen.queryByRole("alert")).not.toBeInTheDocument();

         // Disconnect + reconnect pushing the same AI turn must cleanly re-send advance.
         socketMocks.isConnected.mockReturnValue(false);
         act(() => socketMocks.onDisconnect?.());
         socketMocks.isConnected.mockReturnValue(true);
         act(() => socketMocks.onReconnect?.());
         act(() => socketMocks.onState?.({ ...aiTurnState }));
         expect(socketMocks.sendAdvance).toHaveBeenCalledTimes(2);
      } finally {
         vi.useRealTimers();
      }
   });

   it("defers WS on_connect state during passTransition without rendering duplicate hands, firing early aiTurn, or reverting to stale result", async () => {
      vi.useFakeTimers();
      try {
         socketMocks.isConnected.mockReturnValue(true);
         const passingState = createMockGameState({
            round: 1,
            phase: "passing",
            pass_direction: "left",
            whose_turn: null,
            human_hand: ["2c", "3c", "4c", "5d", "6d", "7d"],
            legal_plays: [],
            current_trick: [],
         });
         const postPassResult = createMockGameState({
            round: 1,
            phase: "playing",
            pass_direction: "left",
            whose_turn: 2,
            human_hand: ["5d", "6d", "7d", "Ah", "Kh", "Qh"],
            legal_plays: [],
            current_trick: [],
         });
         const newerWsState = createMockGameState({
            round: 1,
            phase: "playing",
            pass_direction: "left",
            whose_turn: 3,
            human_hand: ["5d", "6d", "7d", "Ah", "Kh", "Qh"],
            legal_plays: [],
            current_trick: [{ player_index: 2, card: "2c" }],
         });

         mockGetGameState.mockResolvedValue({ ok: true, data: passingState });
         mockSubmitPass.mockResolvedValue({ ok: true, data: postPassResult });

         renderWithProviders(<PlayGamePage />, {
            route: `/game/single-play?game_id=${GAME_ID}`,
         });
         await act(async () => {
            await Promise.resolve();
         });
         await act(async () => {
            vi.advanceTimersByTime(ROUND_BANNER_MS);
         });
         await act(async () => {
            vi.advanceTimersByTime(DEAL_HAND_MS);
         });

         // Select 3 cards and submit pass -> enters 2.5s passTransition.
         fireEvent.click(screen.getByRole("button", { name: "Card 2 of c" }));
         fireEvent.click(screen.getByRole("button", { name: "Card 3 of c" }));
         fireEvent.click(screen.getByRole("button", { name: "Card 4 of c" }));
         fireEvent.click(screen.getByRole("button", { name: "Submit Pass" }));
         expect(mockSubmitPass).toHaveBeenCalledTimes(1);

         // WS on_connect emits playing-phase state mid-exiting.
         act(() => socketMocks.onState?.({ ...postPassResult }));

         // Must NOT render a second <Hand> or fire aiTurn early.
         expect(
            screen.getAllByRole("group", { name: "Your hand" })
         ).toHaveLength(1);
         expect(socketMocks.sendAdvance).not.toHaveBeenCalled();

         // Advance through exit -> gap -> entering.
         await act(async () => {
            vi.advanceTimersByTime(PASS_EXIT_MS);
            await Promise.resolve();
         });
         await act(async () => {
            vi.advanceTimersByTime(500);
         });

         // A newer WS playing state arrives during entering (with 2c already on table).
         act(() => socketMocks.onState?.({ ...newerWsState }));
         expect(
            screen.getAllByRole("group", { name: "Your hand" })
         ).toHaveLength(1);
         expect(socketMocks.sendAdvance).not.toHaveBeenCalled();

         // Finish entering animation -> applies latest authoritative state cleanly.
         await act(async () => {
            vi.advanceTimersByTime(1600);
         });

         expect(
            screen.getAllByRole("group", { name: "Your hand" })
         ).toHaveLength(1);
         const trickRegion = screen.getByRole("region", {
            name: "Current trick",
         });
         expect(within(trickRegion).getByText("2")).toBeInTheDocument();
         expect(socketMocks.sendAdvance).toHaveBeenCalledTimes(1);
      } finally {
         vi.useRealTimers();
      }
   });

   it("cancels handleSubmitPass timers cleanly on unmount and on concede", async () => {
      vi.useFakeTimers();
      try {
         socketMocks.isConnected.mockReturnValue(true);
         const passingState = createMockGameState({
            round: 1,
            phase: "passing",
            pass_direction: "left",
            whose_turn: null,
            human_hand: ["2c", "3c", "4c", "5d", "6d", "7d"],
            legal_plays: [],
            current_trick: [],
         });
         const postPassResult = createMockGameState({
            round: 1,
            phase: "playing",
            pass_direction: "left",
            whose_turn: 2,
            human_hand: ["5d", "6d", "7d", "Ah", "Kh", "Qh"],
            legal_plays: [],
            current_trick: [],
         });

         // 1) Unmount mid-passTransition cancels pending timers.
         mockGetGameState.mockResolvedValue({ ok: true, data: passingState });
         mockSubmitPass.mockResolvedValue({ ok: true, data: postPassResult });

         const { unmount } = renderWithProviders(<PlayGamePage />, {
            route: `/game/single-play?game_id=${GAME_ID}`,
         });
         await act(async () => {
            await Promise.resolve();
         });
         await act(async () => {
            vi.advanceTimersByTime(ROUND_BANNER_MS);
         });
         await act(async () => {
            vi.advanceTimersByTime(DEAL_HAND_MS);
         });

         fireEvent.click(screen.getByRole("button", { name: "Card 2 of c" }));
         fireEvent.click(screen.getByRole("button", { name: "Card 3 of c" }));
         fireEvent.click(screen.getByRole("button", { name: "Card 4 of c" }));
         fireEvent.click(screen.getByRole("button", { name: "Submit Pass" }));
         await act(async () => {
            vi.advanceTimersByTime(PASS_EXIT_MS);
            await Promise.resolve();
         });

         unmount();
         await act(async () => {
            vi.advanceTimersByTime(3000);
         });
         expect(socketMocks.sendAdvance).not.toHaveBeenCalled();

         // 2) Concede mid-passTransition cancels pending timers and blocks post-pass advance.
         mockConcedeGame.mockResolvedValue({ ok: true, newly_unlocked: [] });
         renderWithProviders(<PlayGamePage />, {
            route: `/game/single-play?game_id=${GAME_ID}`,
         });
         await act(async () => {
            await Promise.resolve();
         });
         await act(async () => {
            vi.advanceTimersByTime(ROUND_BANNER_MS);
         });
         await act(async () => {
            vi.advanceTimersByTime(DEAL_HAND_MS);
         });

         fireEvent.click(screen.getByRole("button", { name: "Card 2 of c" }));
         fireEvent.click(screen.getByRole("button", { name: "Card 3 of c" }));
         fireEvent.click(screen.getByRole("button", { name: "Card 4 of c" }));
         fireEvent.click(screen.getByRole("button", { name: "Submit Pass" }));
         await act(async () => {
            vi.advanceTimersByTime(PASS_EXIT_MS);
            await Promise.resolve();
         });

         fireEvent.click(screen.getByRole("button", { name: "Concede game" }));
         fireEvent.click(screen.getByRole("button", { name: "Concede" }));
         await act(async () => {
            fireEvent.click(screen.getByRole("button", { name: "Yes" }));
            await Promise.resolve();
         });
         expect(screen.getByText("Game Conceded")).toBeInTheDocument();

         await act(async () => {
            vi.advanceTimersByTime(3000);
         });
         expect(screen.getByText("Game Conceded")).toBeInTheDocument();
         expect(socketMocks.sendAdvance).not.toHaveBeenCalled();
      } finally {
         vi.useRealTimers();
      }
   });

   it("ignores racing WS on_connect state while REST advanceGame is in flight so round-end deltas and heart counts stay intact", async () => {
      vi.useFakeTimers();
      try {
         socketMocks.isConnected.mockReturnValue(false);
         const initialState = createMockGameState({
            round: 2,
            phase: "playing",
            whose_turn: 1,
            human_hand: [],
            legal_plays: [],
            players: [
               { name: "You", score: 10 },
               { name: "Alice", score: 20 },
               { name: "Bob", score: 30 },
               { name: "Carol", score: 40 },
            ],
            current_trick: [{ player_index: 0, card: "2s" }],
         });
         const postRoundPlayers = [
            { name: "You", score: 10 },
            { name: "Alice", score: 20 },
            { name: "Bob", score: 43 },
            { name: "Carol", score: 40 },
         ];
         const postRoundBase = createMockGameState({
            round: 3,
            phase: "passing",
            pass_direction: "across",
            whose_turn: null,
            human_hand: ["2c", "3c", "4c"],
            legal_plays: [],
            players: postRoundPlayers,
            current_trick: [],
         });

         let resolveAdvance!: (value: { ok: true; data: PlayResponse }) => void;
         mockGetGameState.mockResolvedValue({ ok: true, data: initialState });
         mockAdvanceGame.mockReturnValue(
            new Promise((resolve) => {
               resolveAdvance = resolve;
            })
         );

         renderWithProviders(<PlayGamePage />, {
            route: `/game/single-play?game_id=${GAME_ID}`,
         });
         await act(async () => {
            await Promise.resolve();
         });
         expect(mockAdvanceGame).toHaveBeenCalledTimes(1);

         // WS finishes handshake while REST advanceGame is still in flight and
         // emits post-advance state without round_just_ended.
         socketMocks.isConnected.mockReturnValue(true);
         act(() => socketMocks.onState?.({ ...postRoundBase }));

         // Now REST advanceGame resolves with the authoritative plays + round_just_ended.
         await act(async () => {
            resolveAdvance({
               ok: true,
               data: {
                  ...postRoundBase,
                  round_just_ended: true,
                  intermediate_plays: [
                     { player_index: 1, card: "Qs" },
                     { player_index: 2, card: "As" },
                     { player_index: 3, card: "3s" },
                  ],
               } as PlayResponse,
            });
            await Promise.resolve();
         });

         // Drain 3 AI plays + trick_complete animation.
         await act(async () => {
            vi.advanceTimersByTime(
               CARD_DELAY_MS * 3 +
                  HOLD_MS +
                  COLLECT_MS +
                  BADGE_LINGER_MS +
                  CLEAR_MS +
                  100
            );
         });

         // Must NOT trigger false Shoot the Moon or zero out RoundSummaryOverlay deltas.
         expect(screen.queryByText("Shot the Moon!")).not.toBeInTheDocument();
         expect(screen.getByText("Round 2 Complete")).toBeInTheDocument();
         expect(screen.getByText("+13")).toBeInTheDocument();
      } finally {
         vi.useRealTimers();
      }
   });

   it("ignores racing WS on_connect state while REST submitPlay is in flight so Qs is not double-counted", async () => {
      vi.useFakeTimers();
      try {
         socketMocks.isConnected.mockReturnValue(false);
         const initialState = createMockGameState({
            round: 1,
            phase: "playing",
            whose_turn: 0,
            human_hand: ["2d", "4s"],
            legal_plays: ["2d", "4s"],
            current_trick: [null, null, null, null],
         });
         const afterFirstPlayState = createMockGameState({
            round: 1,
            phase: "playing",
            whose_turn: 0,
            human_hand: ["4s"],
            legal_plays: ["4s"],
            current_trick: [{ player_index: 3, card: "Qs" }],
         });
         const afterSecondPlayState = createMockGameState({
            round: 1,
            phase: "playing",
            whose_turn: 0,
            human_hand: [],
            legal_plays: [],
            current_trick: [],
         });

         let resolvePlay!: (value: { ok: true; data: PlayResponse }) => void;
         mockGetGameState.mockResolvedValue({ ok: true, data: initialState });
         mockSubmitPlay.mockReturnValueOnce(
            new Promise((resolve) => {
               resolvePlay = resolve;
            })
         );

         renderWithProviders(<PlayGamePage />, {
            route: `/game/single-play?game_id=${GAME_ID}`,
         });
         await act(async () => {
            await Promise.resolve();
         });
         await act(async () => {
            vi.advanceTimersByTime(ROUND_BANNER_MS);
         });
         await act(async () => {
            vi.advanceTimersByTime(DEAL_HAND_MS);
         });

         // Human plays 2d over REST fallback while socket is disconnected.
         fireEvent.click(screen.getByRole("button", { name: "Card 2 of d" }));
         expect(mockSubmitPlay).toHaveBeenCalledTimes(1);

         // WS connects mid-flight and emits the post-play state containing Qs on trick 2.
         socketMocks.isConnected.mockReturnValue(true);
         act(() => socketMocks.onState?.({ ...afterFirstPlayState }));

         // REST submitPlay resolves with trick 1 plays + AI 3 leading Qs on trick 2.
         await act(async () => {
            resolvePlay({
               ok: true,
               data: {
                  ...afterFirstPlayState,
                  intermediate_plays: [
                     { player_index: 0, card: "2d" },
                     { player_index: 1, card: "3d" },
                     { player_index: 2, card: "4d" },
                     { player_index: 3, card: "5d" },
                     { player_index: 3, card: "Qs" },
                  ],
               } as PlayResponse,
            });
            await Promise.resolve();
         });

         // Drain trick 1 (3 AI plays + trick_complete) + trick 2 lead (Qs).
         await act(async () => {
            vi.advanceTimersByTime(
               CARD_DELAY_MS * 4 + HOLD_MS + COLLECT_MS + CLEAR_MS + 100
            );
         });

         // Complete trick 2 over WS so AI 3 wins Qs (13 pts, NOT 26).
         fireEvent.click(screen.getByRole("button", { name: "Card 4 of s" }));
         act(() => {
            socketMocks.onPlay?.({ player_index: 0, card: "4s" });
            socketMocks.onPlay?.({ player_index: 1, card: "2s" });
            socketMocks.onPlay?.({ player_index: 2, card: "3s" });
            socketMocks.onTrickComplete?.();
            socketMocks.onState?.({ ...afterSecondPlayState });
         });

         // Flush trickResult first so heartsPerPlayer updates before count-up runs.
         await act(async () => {
            vi.advanceTimersByTime(CARD_DELAY_MS * 2 + HOLD_MS);
         });
         await act(async () => {
            vi.advanceTimersByTime(
               COLLECT_MS + BADGE_LINGER_MS + CLEAR_MS + 600
            );
         });

         expect(screen.queryByText("Shot the Moon!")).not.toBeInTheDocument();
         expect(screen.getByText("♥ 13")).toBeInTheDocument();
      } finally {
         vi.useRealTimers();
      }
   });

   it("defers GameOverBlock until ShootTheMoonOverlay Continue on a trick-13 game-ending moon without double-counting +26", async () => {
      vi.useFakeTimers();
      try {
         socketMocks.isConnected.mockReturnValue(true);
         const startPlayers = [
            { name: "You", score: 20 },
            { name: "Alice", score: 80 },
            { name: "Bob", score: 75 },
            { name: "Carol", score: 90 },
         ];
         const finalPlayers = [
            { name: "You", score: 20 },
            { name: "Alice", score: 106 },
            { name: "Bob", score: 101 },
            { name: "Carol", score: 116 },
         ];
         const initialState = createMockGameState({
            round: 4,
            phase: "playing",
            whose_turn: 0,
            human_hand: ["As"],
            legal_plays: ["As"],
            players: startPlayers,
            current_trick: [null, null, null, null],
         });
         const gameOverState = createMockGameState({
            round: 4,
            phase: "playing",
            whose_turn: null,
            human_hand: [],
            legal_plays: [],
            players: finalPlayers,
            current_trick: [],
            game_over: true,
            winner_index: 0,
            round_just_ended: false,
         });

         mockGetGameState.mockResolvedValue({ ok: true, data: initialState });

         renderWithProviders(<PlayGamePage />, {
            route: `/game/single-play?game_id=${GAME_ID}`,
         });
         await act(async () => {
            await Promise.resolve();
         });
         await act(async () => {
            vi.advanceTimersByTime(ROUND_BANNER_MS);
         });
         await act(async () => {
            vi.advanceTimersByTime(DEAL_HAND_MS);
         });

         // Play As and stream 4 tricks totaling 26 pts for player 0, ending on trick 13 with game_over.
         fireEvent.click(screen.getByRole("button", { name: "Card A of s" }));
         act(() => {
            // Trick A: 15 pts (Qs + 2h + 3h)
            socketMocks.onPlay?.({ player_index: 0, card: "As" });
            socketMocks.onPlay?.({ player_index: 1, card: "Qs" });
            socketMocks.onPlay?.({ player_index: 2, card: "2h" });
            socketMocks.onPlay?.({ player_index: 3, card: "3h" });
            socketMocks.onTrickComplete?.();
            // Trick B: 4 pts (19 total)
            socketMocks.onPlay?.({ player_index: 0, card: "Ah" });
            socketMocks.onPlay?.({ player_index: 1, card: "4h" });
            socketMocks.onPlay?.({ player_index: 2, card: "5h" });
            socketMocks.onPlay?.({ player_index: 3, card: "6h" });
            socketMocks.onTrickComplete?.();
            // Trick C: 4 pts (23 total)
            socketMocks.onPlay?.({ player_index: 0, card: "Kh" });
            socketMocks.onPlay?.({ player_index: 1, card: "7h" });
            socketMocks.onPlay?.({ player_index: 2, card: "8h" });
            socketMocks.onPlay?.({ player_index: 3, card: "9h" });
            socketMocks.onTrickComplete?.();
            // Trick D (trick 13): 3 pts (26 total -> Shoot the Moon + game_over)
            socketMocks.onPlay?.({ player_index: 0, card: "Qh" });
            socketMocks.onPlay?.({ player_index: 1, card: "Th" });
            socketMocks.onPlay?.({ player_index: 2, card: "Jh" });
            socketMocks.onPlay?.({ player_index: 3, card: "3c" });
            socketMocks.onTrickComplete?.();
            socketMocks.onState?.(gameOverState);
         });

         // Drain all 4 tricks step-by-step so React effects run on each trickResult.
         // Drain all 4 tricks, letting React commit trickResult on each trick.
         // Trick A had 3 queued plays (As was shown immediately); B/C/D have 4 each.
         for (const queuedPlays of [3, 4, 4, 4]) {
            await act(async () => {
               vi.advanceTimersByTime(CARD_DELAY_MS * queuedPlays + HOLD_MS);
            });
            await act(async () => {
               vi.advanceTimersByTime(COLLECT_MS + BADGE_LINGER_MS + CLEAR_MS);
            });
         }

         // ShootTheMoonOverlay is open and GameOverBlock MUST be deferred until Continue.
         expect(screen.getByText("Shot the Moon!")).toBeInTheDocument();
         expect(screen.queryByText("You won!")).not.toBeInTheDocument();

         // Click Continue -> ShootTheMoonOverlay closes and GameOverBlock appears cleanly.
         fireEvent.click(screen.getByRole("button", { name: "Continue" }));
         expect(screen.queryByText("Shot the Moon!")).not.toBeInTheDocument();
         expect(screen.getByText("You won!")).toBeInTheDocument();

         // Seat scores behind GameOverBlock must NOT double-count +26 (132/127/142).
         expect(screen.queryByText("132")).not.toBeInTheDocument();
         expect(screen.queryByText("127")).not.toBeInTheDocument();
         expect(screen.queryByText("142")).not.toBeInTheDocument();
         expect(screen.getAllByText("106").length).toBeGreaterThanOrEqual(2);
         expect(screen.getAllByText("101").length).toBeGreaterThanOrEqual(2);
         expect(screen.getAllByText("116").length).toBeGreaterThanOrEqual(2);
      } finally {
         vi.useRealTimers();
      }
   });

   it("resets moonAdjustmentRef when an earlier-trick moon shot later ends the game on trick 13", async () => {
      vi.useFakeTimers();
      try {
         socketMocks.isConnected.mockReturnValue(true);
         const startPlayers = [
            { name: "You", score: 20 },
            { name: "Alice", score: 80 },
            { name: "Bob", score: 75 },
            { name: "Carol", score: 90 },
         ];
         const finalPlayers = [
            { name: "You", score: 20 },
            { name: "Alice", score: 106 },
            { name: "Bob", score: 101 },
            { name: "Carol", score: 116 },
         ];
         const initialState = createMockGameState({
            round: 4,
            phase: "playing",
            whose_turn: 0,
            human_hand: ["As", "2d"],
            legal_plays: ["As"],
            players: startPlayers,
            current_trick: [null, null, null, null],
         });
         const trick13ReadyState = createMockGameState({
            round: 4,
            phase: "playing",
            whose_turn: 0,
            human_hand: ["2d"],
            legal_plays: ["2d"],
            players: startPlayers,
            current_trick: [],
            game_over: false,
         });
         const gameOverState = createMockGameState({
            round: 4,
            phase: "playing",
            whose_turn: null,
            human_hand: [],
            legal_plays: [],
            players: finalPlayers,
            current_trick: [],
            game_over: true,
            winner_index: 0,
            round_just_ended: false,
         });

         mockGetGameState.mockResolvedValue({ ok: true, data: initialState });

         renderWithProviders(<PlayGamePage />, {
            route: `/game/single-play?game_id=${GAME_ID}`,
         });
         await act(async () => {
            await Promise.resolve();
         });
         await act(async () => {
            vi.advanceTimersByTime(ROUND_BANNER_MS);
         });
         await act(async () => {
            vi.advanceTimersByTime(DEAL_HAND_MS);
         });

         // Player 0 hits 26 points on trick 12 (before trick 13).
         fireEvent.click(screen.getByRole("button", { name: "Card A of s" }));
         act(() => {
            socketMocks.onPlay?.({ player_index: 0, card: "As" });
            socketMocks.onPlay?.({ player_index: 1, card: "Qs" });
            socketMocks.onPlay?.({ player_index: 2, card: "2h" });
            socketMocks.onPlay?.({ player_index: 3, card: "3h" });
            socketMocks.onTrickComplete?.();
            socketMocks.onPlay?.({ player_index: 0, card: "Ah" });
            socketMocks.onPlay?.({ player_index: 1, card: "4h" });
            socketMocks.onPlay?.({ player_index: 2, card: "5h" });
            socketMocks.onPlay?.({ player_index: 3, card: "6h" });
            socketMocks.onTrickComplete?.();
            socketMocks.onPlay?.({ player_index: 0, card: "Kh" });
            socketMocks.onPlay?.({ player_index: 1, card: "7h" });
            socketMocks.onPlay?.({ player_index: 2, card: "8h" });
            socketMocks.onPlay?.({ player_index: 3, card: "9h" });
            socketMocks.onTrickComplete?.();
            socketMocks.onPlay?.({ player_index: 0, card: "Qh" });
            socketMocks.onPlay?.({ player_index: 1, card: "Th" });
            socketMocks.onPlay?.({ player_index: 2, card: "Jh" });
            socketMocks.onPlay?.({ player_index: 3, card: "3c" });
            socketMocks.onTrickComplete?.();
            socketMocks.onState?.(trick13ReadyState);
         });

         // Drain all 4 tricks, letting React commit trickResult on each trick.
         // Trick A had 3 queued plays (As was shown immediately); B/C/D have 4 each.
         for (const queuedPlays of [3, 4, 4, 4]) {
            await act(async () => {
               vi.advanceTimersByTime(CARD_DELAY_MS * queuedPlays + HOLD_MS);
            });
            await act(async () => {
               vi.advanceTimersByTime(COLLECT_MS + BADGE_LINGER_MS + CLEAR_MS);
            });
         }

         // Click Continue on mid-round moon -> sets moonAdjustmentRef = [0, 26, 26, 26].
         expect(screen.getByText("Shot the Moon!")).toBeInTheDocument();
         fireEvent.click(screen.getByRole("button", { name: "Continue" }));
         expect(screen.queryByText("Shot the Moon!")).not.toBeInTheDocument();

         // Play trick 13 (0 points) -> server ends game with already-scored players [20, 106, 101, 116].
         fireEvent.click(screen.getByRole("button", { name: "Card 2 of d" }));
         act(() => {
            socketMocks.onPlay?.({ player_index: 0, card: "2d" });
            socketMocks.onPlay?.({ player_index: 1, card: "3d" });
            socketMocks.onPlay?.({ player_index: 2, card: "4d" });
            socketMocks.onPlay?.({ player_index: 3, card: "5d" });
            socketMocks.onTrickComplete?.();
            socketMocks.onState?.(gameOverState);
         });

         await act(async () => {
            vi.advanceTimersByTime(
               CARD_DELAY_MS * 3 + HOLD_MS + COLLECT_MS + CLEAR_MS + 100
            );
         });

         expect(screen.getByText("You won!")).toBeInTheDocument();
         // Seat scores behind GameOverBlock must NOT add +26 on top of final scores.
         expect(screen.queryByText("132")).not.toBeInTheDocument();
         expect(screen.queryByText("127")).not.toBeInTheDocument();
         expect(screen.queryByText("142")).not.toBeInTheDocument();
         expect(screen.getAllByText("106").length).toBeGreaterThanOrEqual(2);
         expect(screen.getAllByText("101").length).toBeGreaterThanOrEqual(2);
         expect(screen.getAllByText("116").length).toBeGreaterThanOrEqual(2);
      } finally {
         vi.useRealTimers();
      }
   });

   it("preserves round_just_ended when WS reconnect state arrives during trick-13 animation", async () => {
      vi.useFakeTimers();
      try {
         socketMocks.isConnected.mockReturnValue(true);
         const startPlayers = [
            { name: "You", score: 0 },
            { name: "Alice", score: 0 },
            { name: "Bob", score: 0 },
            { name: "Carol", score: 0 },
         ];
         const nextPlayers = [
            { name: "You", score: 4 },
            { name: "Alice", score: 0 },
            { name: "Bob", score: 0 },
            { name: "Carol", score: 0 },
         ];
         const initialState = createMockGameState({
            round: 1,
            phase: "playing",
            whose_turn: 0,
            human_hand: ["Ah"],
            legal_plays: ["Ah"],
            players: startPlayers,
            current_trick: [null, null, null, null],
         });
         const roundEndState = createMockGameState({
            round: 2,
            phase: "passing",
            pass_direction: "right",
            whose_turn: null,
            human_hand: ["2c", "3c", "4c"],
            legal_plays: [],
            players: nextPlayers,
            current_trick: [],
            game_over: false,
            round_just_ended: true,
         });
         const reconnectState = createMockGameState({
            round: 2,
            phase: "passing",
            pass_direction: "right",
            whose_turn: null,
            human_hand: ["2c", "3c", "4c"],
            legal_plays: [],
            players: nextPlayers,
            current_trick: [],
            game_over: false,
         });
         delete (reconnectState as { round_just_ended?: boolean })
            .round_just_ended;

         mockGetGameState.mockResolvedValue({ ok: true, data: initialState });

         renderWithProviders(<PlayGamePage />, {
            route: `/game/single-play?game_id=${GAME_ID}`,
         });
         await act(async () => {
            await Promise.resolve();
         });
         await act(async () => {
            vi.advanceTimersByTime(ROUND_BANNER_MS);
         });
         await act(async () => {
            vi.advanceTimersByTime(DEAL_HAND_MS);
         });

         // Play trick 13; queue is active while 3 AI plays animate.
         fireEvent.click(screen.getByRole("button", { name: "Card A of h" }));
         act(() => {
            socketMocks.onPlay?.({ player_index: 0, card: "Ah" });
            socketMocks.onPlay?.({ player_index: 1, card: "2h" });
            socketMocks.onPlay?.({ player_index: 2, card: "3h" });
            socketMocks.onPlay?.({ player_index: 3, card: "4h" });
            socketMocks.onTrickComplete?.();
            socketMocks.onState?.(roundEndState);
         });

         // Mid-animation WS reconnect sends on_connect state omitting round_just_ended.
         await act(async () => {
            vi.advanceTimersByTime(CARD_DELAY_MS);
         });
         act(() => {
            socketMocks.onDisconnect?.();
            socketMocks.onReconnect?.();
            socketMocks.onState?.(reconnectState);
         });

         // Finish trick-13 animation -> RoundSummaryOverlay must still appear!
         await act(async () => {
            vi.advanceTimersByTime(
               CARD_DELAY_MS * 2 +
                  HOLD_MS +
                  COLLECT_MS +
                  BADGE_LINGER_MS +
                  CLEAR_MS +
                  100
            );
         });

         expect(screen.getByText(/Round 1 Complete/i)).toBeInTheDocument();

         // Continue advances cleanly to Round 2 with its round banner.
         fireEvent.click(screen.getByRole("button", { name: /continue/i }));
         expect(screen.getAllByText("Round 2").length).toBeGreaterThanOrEqual(
            2
         );
      } finally {
         vi.useRealTimers();
      }
   });

   it("preserves round_just_ended when WS reconnect state arrives while mid-round ShootTheMoonOverlay is open", async () => {
      vi.useFakeTimers();
      try {
         socketMocks.isConnected.mockReturnValue(true);
         const startPlayers = [
            { name: "You", score: 0 },
            { name: "Alice", score: 0 },
            { name: "Bob", score: 0 },
            { name: "Carol", score: 0 },
         ];
         const nextPlayers = [
            { name: "You", score: 0 },
            { name: "Alice", score: 26 },
            { name: "Bob", score: 26 },
            { name: "Carol", score: 26 },
         ];
         const initialState = createMockGameState({
            round: 1,
            phase: "playing",
            whose_turn: 0,
            human_hand: ["As"],
            legal_plays: ["As"],
            players: startPlayers,
            current_trick: [null, null, null, null],
         });
         const roundEndState = createMockGameState({
            round: 2,
            phase: "passing",
            pass_direction: "right",
            whose_turn: null,
            human_hand: ["2c", "3c", "4c"],
            legal_plays: [],
            players: nextPlayers,
            current_trick: [],
            game_over: false,
            round_just_ended: true,
         });
         const reconnectState = createMockGameState({
            round: 2,
            phase: "passing",
            pass_direction: "right",
            whose_turn: null,
            human_hand: ["2c", "3c", "4c"],
            legal_plays: [],
            players: nextPlayers,
            current_trick: [],
            game_over: false,
         });
         delete (reconnectState as { round_just_ended?: boolean })
            .round_just_ended;

         mockGetGameState.mockResolvedValue({ ok: true, data: initialState });

         renderWithProviders(<PlayGamePage />, {
            route: `/game/single-play?game_id=${GAME_ID}`,
         });
         await act(async () => {
            await Promise.resolve();
         });
         await act(async () => {
            vi.advanceTimersByTime(ROUND_BANNER_MS);
         });
         await act(async () => {
            vi.advanceTimersByTime(DEAL_HAND_MS);
         });

         // Player 0 hits 26 points on trick 13 -> ShootTheMoonOverlay opens and defers round_just_ended.
         fireEvent.click(screen.getByRole("button", { name: "Card A of s" }));
         act(() => {
            socketMocks.onPlay?.({ player_index: 0, card: "As" });
            socketMocks.onPlay?.({ player_index: 1, card: "Qs" });
            socketMocks.onPlay?.({ player_index: 2, card: "2h" });
            socketMocks.onPlay?.({ player_index: 3, card: "3h" });
            socketMocks.onTrickComplete?.();
            socketMocks.onPlay?.({ player_index: 0, card: "Ah" });
            socketMocks.onPlay?.({ player_index: 1, card: "4h" });
            socketMocks.onPlay?.({ player_index: 2, card: "5h" });
            socketMocks.onPlay?.({ player_index: 3, card: "6h" });
            socketMocks.onTrickComplete?.();
            socketMocks.onPlay?.({ player_index: 0, card: "Kh" });
            socketMocks.onPlay?.({ player_index: 1, card: "7h" });
            socketMocks.onPlay?.({ player_index: 2, card: "8h" });
            socketMocks.onPlay?.({ player_index: 3, card: "9h" });
            socketMocks.onTrickComplete?.();
            socketMocks.onPlay?.({ player_index: 0, card: "Qh" });
            socketMocks.onPlay?.({ player_index: 1, card: "Th" });
            socketMocks.onPlay?.({ player_index: 2, card: "Jh" });
            socketMocks.onPlay?.({ player_index: 3, card: "3c" });
            socketMocks.onTrickComplete?.();
            socketMocks.onState?.(roundEndState);
         });

         for (const queuedPlays of [3, 4, 4, 4]) {
            await act(async () => {
               vi.advanceTimersByTime(CARD_DELAY_MS * queuedPlays + HOLD_MS);
            });
            await act(async () => {
               vi.advanceTimersByTime(COLLECT_MS + BADGE_LINGER_MS + CLEAR_MS);
            });
         }

         expect(screen.getByText("Shot the Moon!")).toBeInTheDocument();
         expect(
            screen.queryByText(/Round 1 Complete/i)
         ).not.toBeInTheDocument();

         // WS reconnects while ShootTheMoonOverlay is open (!isActive()) with state omitting round_just_ended.
         act(() => {
            socketMocks.onDisconnect?.();
            socketMocks.onReconnect?.();
            socketMocks.onState?.(reconnectState);
         });

         // ShootTheMoonOverlay remains open and RoundSummaryOverlay is still deferred.
         expect(screen.getByText("Shot the Moon!")).toBeInTheDocument();
         expect(
            screen.queryByText(/Round 1 Complete/i)
         ).not.toBeInTheDocument();

         // Click Continue on ShootTheMoonOverlay -> RoundSummaryOverlay must appear (not skipped!).
         fireEvent.click(screen.getByRole("button", { name: "Continue" }));
         expect(screen.queryByText("Shot the Moon!")).not.toBeInTheDocument();
         expect(screen.getByText(/Round 1 Complete/i)).toBeInTheDocument();

         // Click Continue on RoundSummaryOverlay -> advances to Round 2 with uncorrupted scores (26, not 52).
         fireEvent.click(screen.getByRole("button", { name: /continue/i }));
         await act(async () => {
            vi.advanceTimersByTime(ROUND_BANNER_MS + DEAL_HAND_MS);
         });
         expect(screen.queryByText("52")).not.toBeInTheDocument();
         expect(screen.getAllByText("26").length).toBeGreaterThanOrEqual(3);
      } finally {
         vi.useRealTimers();
      }
   });
});
