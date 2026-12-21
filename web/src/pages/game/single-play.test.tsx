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
   CARD_DELAY_MS,
   COLLECT_MS,
   HOLD_MS,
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
const mockConcedeGame = vi.fn();
vi.mock("@/lib/gameApi", () => ({
   getGameState: (...args: unknown[]) => mockGetGameState(...args),
   submitPlay: (...args: unknown[]) => mockSubmitPlay(...args),
   advanceGame: (...args: unknown[]) => mockAdvanceGame(...args),
   submitPass: vi.fn(),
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
});
