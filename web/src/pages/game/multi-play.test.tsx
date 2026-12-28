import { act, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { HelmetProvider } from "react-helmet-async";
import { vi } from "vitest";
import MultiPlayPage from "./multi-play";
import type { GameState, PlayEvent, SpectatorSummary } from "@/types/game";
import type { GameStartedEvent } from "@/types/lobby";
import { createMockGameState } from "@/test/helpers";
import {
   ROUND_BANNER_MS,
   DEAL_HAND_MS,
   PASS_EXIT_MS,
   CARD_DELAY_MS,
   HOLD_MS,
   COLLECT_MS,
   BADGE_LINGER_MS,
   CLEAR_MS,
   NO_PASS_HOLD_MS,
} from "@/lib/constants";

const mocks = vi.hoisted(() => ({
   state: null as ((data: GameState) => void) | null,
   play: null as ((data: PlayEvent) => void) | null,
   trick: null as (() => void) | null,
   again: null as ((data: GameStartedEvent) => void) | null,
   playerConceded: null as
      | ((data: { seat_index: number; name: string; reason?: string }) => void)
      | null,
   terminated: null as (() => void) | null,
   gameOver: null as ((data: GameState) => void) | null,
   error: null as ((msg: string) => void) | null,
   hostChanged: null as ((data: { host_seat: number | null }) => void) | null,
   spectatorsUpdated: null as
      | ((data: { spectators: SpectatorSummary }) => void)
      | null,
   disconnected: null as (() => void) | null,
   isMobile: false,
   auth: {
      token: null as string | null,
      user: null as { id: string; email: string } | null,
      status: "unauthenticated" as
         | "loading"
         | "authenticated"
         | "unauthenticated",
   },
   sound: vi.fn(),
   connect: vi.fn(),
   sendPlay: vi.fn(() => true),
   sendPass: vi.fn(() => true),
   sendConcede: vi.fn(),
   sendRequestState: vi.fn(),
   leave: vi.fn(),
   recordGameStats: vi.fn(),
   unlockAchievement: vi.fn(),
}));

vi.mock("@/lib/multiplayerSocket", () => ({
   connectMulti: mocks.connect,
   disconnect: vi.fn(),
   sendPlay: mocks.sendPlay,
   sendPass: mocks.sendPass,
   sendConcede: mocks.sendConcede,
   sendRequestState: mocks.sendRequestState,
   onState: (cb: typeof mocks.state) => {
      mocks.state = cb;
      return vi.fn();
   },
   onPlay: (cb: typeof mocks.play) => {
      mocks.play = cb;
      return vi.fn();
   },
   onTrickComplete: (cb: typeof mocks.trick) => {
      mocks.trick = cb;
      return vi.fn();
   },
   onPlayAgainStarted: (cb: typeof mocks.again) => {
      mocks.again = cb;
      return vi.fn();
   },
   onPassReceived: vi.fn(() => vi.fn()),
   onPlayerConceded: (cb: typeof mocks.playerConceded) => {
      mocks.playerConceded = cb;
      return vi.fn();
   },
   onIdleWarning: vi.fn(() => vi.fn()),
   onGameTerminated: (cb: typeof mocks.terminated) => {
      mocks.terminated = cb;
      return vi.fn();
   },
   onGameOver: (cb: typeof mocks.gameOver) => {
      mocks.gameOver = cb;
      return vi.fn();
   },
   onError: (cb: typeof mocks.error) => {
      mocks.error = cb;
      return vi.fn();
   },
   onHostChanged: (cb: typeof mocks.hostChanged) => {
      mocks.hostChanged = cb;
      return vi.fn();
   },
   onSpectatorsUpdated: (cb: typeof mocks.spectatorsUpdated) => {
      mocks.spectatorsUpdated = cb;
      return vi.fn();
   },
   onDisconnect: (cb: typeof mocks.disconnected) => {
      mocks.disconnected = cb;
      return vi.fn();
   },
   onAchievementsUnlocked: vi.fn(() => vi.fn()),
}));
vi.mock("@/context/AuthContext", () => ({
   useAuth: () => mocks.auth,
}));
vi.mock("@/lib/lobbySocket", () => ({ leaveLobby: mocks.leave }));
vi.mock("@/lib/gameApi", () => ({
   recordGameStats: mocks.recordGameStats,
   unlockAchievement: mocks.unlockAchievement,
}));
vi.mock("@/context/SoundContext", () => ({
   useSound: () => ({ play: mocks.sound }),
}));
vi.mock("@/context/ToastContext", () => ({
   useToast: () => ({ addToast: vi.fn() }),
}));
vi.mock("@/hooks/useIsMobile", () => ({ useIsMobile: () => mocks.isMobile }));
vi.mock("@/components/Navbar", () => ({ triggerLogoFadeOut: vi.fn() }));
vi.mock("@/components/ui", () => ({
   PageLayout: ({ children }: { children: React.ReactNode }) => (
      <div>{children}</div>
   ),
   ButtonGroup: ({ children }: { children: React.ReactNode }) => (
      <div>{children}</div>
   ),
}));
vi.mock("@/components/game", async (importOriginal) => ({
   ...(await importOriginal<typeof import("@/components/game")>()),
   Hand: ({
      cards,
      legalCodes,
      onCardClick,
   }: {
      cards: string[];
      legalCodes?: Set<string>;
      onCardClick?: (card: string) => void;
   }) => (
      <div data-testid="hand">
         {cards.map((card) => (
            <button
               key={card}
               data-legal={legalCodes?.has(card) ? "true" : "false"}
               onClick={() => onCardClick?.(card)}
            >
               {card}
            </button>
         ))}
      </div>
   ),
   GameSeat: ({
      seatIndex,
      heartCount,
   }: {
      seatIndex: number;
      heartCount: number;
   }) => <div data-testid={`seat-${seatIndex}`}>{heartCount}</div>,
   Trick: ({ slots }: { slots?: ({ card: string } | null)[] }) => (
      <div data-testid="trick">
         {(slots ?? []).map((s) => s?.card ?? "_").join(",")}
      </div>
   ),
}));

function tick(ms: number) {
   act(() => {
      vi.advanceTimersByTime(ms);
   });
}
function emitState(overrides: Partial<GameState> = {}) {
   act(() =>
      mocks.state?.(
         createMockGameState({ my_seat: 1, whose_turn: 1, ...overrides })
      )
   );
}
function start(overrides: Partial<GameState> = {}) {
   render(
      <HelmetProvider>
         <MemoryRouter initialEntries={["/game/multi-play?game_id=first"]}>
            <MultiPlayPage />
         </MemoryRouter>
      </HelmetProvider>
   );
   emitState(overrides);
   tick(ROUND_BANNER_MS);
   tick(DEAL_HAND_MS);
}
function playTrick() {
   act(() => {
      for (const event of [
         { player_index: 2, card: "Ac" },
         { player_index: 3, card: "Qs" },
         { player_index: 0, card: "2h" },
         { player_index: 1, card: "3h" },
      ])
         mocks.play?.(event);
      mocks.trick?.();
   });
   for (let i = 0; i < 4; i++) tick(CARD_DELAY_MS);
   tick(HOLD_MS);
}

beforeEach(() => {
   vi.useFakeTimers();
   vi.clearAllMocks();
   mocks.auth = { token: null, user: null, status: "unauthenticated" };
   mocks.sendPlay.mockReset();
   mocks.sendPlay.mockReturnValue(true);
   mocks.sendPass.mockReset();
   mocks.sendPass.mockReturnValue(true);
   mocks.sendConcede.mockReset();
   mocks.sendRequestState.mockReset();
   mocks.leave.mockReset();
   mocks.leave.mockResolvedValue(undefined);
   mocks.recordGameStats.mockReset();
   mocks.recordGameStats.mockResolvedValue({
      ok: true,
      data: { newly_unlocked: [] },
   });
   mocks.unlockAchievement.mockReset();
   mocks.unlockAchievement.mockResolvedValue({
      ok: true,
      newly_unlocked: [],
   });
   mocks.playerConceded = null;
   mocks.spectatorsUpdated = null;
   mocks.isMobile = false;
   localStorage.clear();
   localStorage.setItem("hearts_mp_token_first", "player-token");
   localStorage.setItem("hearts_mp_seat_first", "1");
   localStorage.setItem("hearts_mp_lobby_first", "ABCDEF");
});

it("explains a game closed by concessions and returns to Play without a lobby request", () => {
   start();
   act(() => mocks.terminated?.());
   expect(screen.getByText("Game Closed")).toBeInTheDocument();
   expect(screen.getByText(/wasn't counted as completed/)).toBeInTheDocument();
   fireEvent.click(screen.getByRole("button", { name: "Back to Play" }));
   expect(mocks.leave).not.toHaveBeenCalled();
   expect(localStorage.getItem("hearts_mp_token_first")).toBeNull();
});

it.each([0, 1])(
   "lets seat %i leave from the end screen without creating or closing a lobby",
   async (seat) => {
      localStorage.setItem("hearts_mp_seat_first", String(seat));
      localStorage.setItem("hearts_lobby_token_ABCDEF", "player-token");
      start({
         game_over: true,
         winner_index: 0,
         my_seat: seat,
         my_hand: [],
         human_hand: [],
      });
      expect(
         screen.queryByRole("button", { name: "Home" })
      ).not.toBeInTheDocument();
      expect(
         screen.queryByRole("button", { name: "Create New Game" })
      ).not.toBeInTheDocument();
      expect(
         screen.getByRole("button", {
            name: seat === 0 ? "Play Again" : "Waiting for Host...",
         })
      ).toBeInTheDocument();
      await act(async () => {
         fireEvent.click(screen.getByRole("button", { name: "Leave Lobby" }));
      });
      expect(mocks.leave).toHaveBeenCalledExactlyOnceWith(
         "ABCDEF",
         "player-token"
      );
      expect(localStorage.getItem("hearts_lobby_token_ABCDEF")).toBeNull();
   }
);

it("keeps the lobby credentials and offers a retry if leaving fails", async () => {
   localStorage.setItem("hearts_lobby_token_ABCDEF", "player-token");
   mocks.leave.mockRejectedValueOnce(new Error("Could not leave the lobby."));
   start({ game_over: true, winner_index: 0, my_hand: [], human_hand: [] });
   await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Leave Lobby" }));
   });
   expect(screen.getByRole("alert")).toHaveTextContent(
      "Could not leave the lobby."
   );
   expect(localStorage.getItem("hearts_lobby_token_ABCDEF")).toBe(
      "player-token"
   );
   expect(screen.getByRole("button", { name: "Leave Lobby" })).toBeEnabled();
   await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Leave Lobby" }));
   });
   expect(mocks.leave).toHaveBeenCalledTimes(2);
   expect(localStorage.getItem("hearts_lobby_token_ABCDEF")).toBeNull();
});
afterEach(() => {
   vi.useRealTimers();
});

it("starts a rematch with fresh counts, credentials and seat", () => {
   start();
   playTrick();
   expect(screen.getByTestId("seat-2")).toHaveTextContent("15");
   act(() =>
      mocks.again?.({
         game_id: "second",
         difficulty: "easy",
         seats: [],
         seat_index: 3,
         player_token: "player-token",
         seat_assignments: [{ player_token: "player-token", seat_index: 3 }],
      })
   );
   expect(mocks.connect).toHaveBeenLastCalledWith(
      "second",
      "player-token",
      null
   );
   emitState({ my_seat: 3, whose_turn: 3 });
   tick(ROUND_BANNER_MS);
   tick(DEAL_HAND_MS);
   expect(screen.getByTestId("seat-2")).toHaveTextContent("0");
   expect(screen.getByText("Your turn!")).toBeVisible();
   playTrick();
   expect(screen.getByTestId("seat-2")).toHaveTextContent("15");
});

it("starts a rematch from targeted seat_index without seat_assignments and ignores unassigned events", () => {
   start();
   act(() =>
      mocks.again?.({
         game_id: "ignored-game",
         difficulty: "easy",
         seats: [],
         seat_index: null,
         player_token: null,
         seat_assignments: [],
      })
   );
   expect(localStorage.getItem("hearts_mp_token_ignored-game")).toBeNull();
   expect(mocks.connect).toHaveBeenCalledTimes(1);

   act(() =>
      mocks.again?.({
         game_id: "third",
         difficulty: "easy",
         seats: [],
         seat_index: 2,
         player_token: "player-token",
      })
   );
   expect(localStorage.getItem("hearts_mp_token_third")).toBe("player-token");
   expect(localStorage.getItem("hearts_mp_seat_third")).toBe("2");
   expect(mocks.connect).toHaveBeenLastCalledWith(
      "third",
      "player-token",
      null
   );
});

it("gives the player 15 seconds after dealing before reminding them", () => {
   start({ phase: "passing", legal_plays: [] });
   mocks.sound.mockClear();
   tick(14_999);
   expect(mocks.sound).not.toHaveBeenCalledWith("notification");
   tick(1);
   expect(mocks.sound).toHaveBeenCalledWith("notification");
});

it("starts the reminder after the no-pass announcement ends", () => {
   start({ pass_direction: "none" });
   mocks.sound.mockClear();
   tick(NO_PASS_HOLD_MS - DEAL_HAND_MS);
   tick(14_999);
   expect(mocks.sound).not.toHaveBeenCalledWith("notification");
   tick(1);
   expect(mocks.sound).toHaveBeenCalledWith("notification");
});

it("does not remind while waiting for other players to pass", () => {
   start({ phase: "passing", legal_plays: [] });
   fireEvent.click(screen.getByText("2c"));
   fireEvent.click(screen.getByText("5d"));
   fireEvent.click(screen.getByText("Js"));
   fireEvent.click(screen.getByRole("button", { name: /submit pass/i }));
   mocks.sound.mockClear();
   tick(20_000);
   expect(mocks.sound).not.toHaveBeenCalledWith("notification");
});

it("does not remind while the round summary is open", () => {
   start();
   emitState({
      round: 2,
      round_just_ended: true,
      phase: "passing",
      legal_plays: [],
   });
   tick(BADGE_LINGER_MS);
   mocks.sound.mockClear();
   tick(20_000);
   expect(mocks.sound).not.toHaveBeenCalledWith("notification");
});

it("keeps Round over visible after the final trick clears", () => {
   start({ my_hand: [], human_hand: [], legal_plays: [] });
   playTrick();
   expect(screen.getByText("Round over")).toBeVisible();
   tick(COLLECT_MS);
   expect(screen.queryByText("Your turn!")).not.toBeInTheDocument();
   expect(screen.getByText("Round over")).toBeVisible();
   tick(BADGE_LINGER_MS);
   tick(CLEAR_MS);
   expect(screen.getByText("Round over")).toBeVisible();
});

it("does not fall back to Your turn while the next trick is being prepared", () => {
   start();
   playTrick();
   tick(COLLECT_MS);
   expect(screen.queryByText("Your turn!")).not.toBeInTheDocument();
   tick(BADGE_LINGER_MS);
   expect(screen.queryByText("Your turn!")).not.toBeInTheDocument();
});

it("applies the completed pass before the initial banner reveals the hand", () => {
   render(
      <HelmetProvider>
         <MemoryRouter initialEntries={["/game/multi-play?game_id=first"]}>
            <MultiPlayPage />
         </MemoryRouter>
      </HelmetProvider>
   );
   emitState({
      phase: "passing",
      pass_submitted: true,
      my_hand: ["2c", "5d", "Js"],
      legal_plays: [],
   });
   emitState({ my_hand: ["3d", "4d", "6d"] });
   tick(ROUND_BANNER_MS);
   tick(DEAL_HAND_MS);
   expect(screen.getByTestId("hand")).toHaveTextContent("3d4d6d");
   expect(screen.queryByText("2c")).not.toBeInTheDocument();
});

it("enables Play Again for a migrated host on seat 2 and updates live on host_changed", () => {
   localStorage.setItem("hearts_mp_seat_first", "2");
   start({
      game_over: true,
      winner_index: 2,
      my_seat: 2,
      is_host: true,
      host_seat: 2,
      my_hand: [],
      human_hand: [],
   });
   expect(
      screen.getByRole("button", { name: "Play Again" })
   ).toBeInTheDocument();

   act(() => mocks.hostChanged?.({ host_seat: 1 }));
   expect(
      screen.getByRole("button", { name: "Waiting for Host..." })
   ).toBeDisabled();
});

it("keeps Play Again enabled for a migrated host on seat 2 when game_over follows state", () => {
   localStorage.setItem("hearts_mp_seat_first", "2");
   start({
      my_seat: 2,
      is_host: true,
      host_seat: 2,
      players: [
         { name: "Alice (Bot)", score: 20, card_count: 1, host: false },
         { name: "Bob", score: 30, card_count: 1, host: false },
         { name: "Carol", score: 10, card_count: 1, host: true },
         { name: "Dave", score: 90, card_count: 1, host: false },
      ],
   });
   emitState({
      game_over: true,
      winner_index: 2,
      my_seat: 2,
      is_host: true,
      host_seat: 2,
      my_hand: [],
      human_hand: [],
      players: [
         { name: "Alice (Bot)", score: 20, card_count: 0, host: false },
         { name: "Bob", score: 30, card_count: 0, host: false },
         { name: "Carol", score: 10, card_count: 0, host: true },
         { name: "Dave", score: 105, card_count: 0, host: false },
      ],
   });
   // Room-wide game_over event (spectator shape, my_seat=null) arrives immediately after state.
   act(() =>
      mocks.gameOver?.(
         createMockGameState({
            game_over: true,
            winner_index: 2,
            my_seat: null,
            host_seat: 2,
            my_hand: [],
            human_hand: [],
            players: [
               { name: "Alice (Bot)", score: 20, card_count: 0, host: false },
               { name: "Bob", score: 30, card_count: 0, host: false },
               { name: "Carol", score: 10, card_count: 0, host: true },
               { name: "Dave", score: 105, card_count: 0, host: false },
            ],
         })
      )
   );
   expect(
      screen.getByRole("button", { name: "Play Again" })
   ).toBeInTheDocument();
});

it("clears loading skeleton on pre-load socket errors and displays post-load errors", () => {
   render(
      <HelmetProvider>
         <MemoryRouter initialEntries={["/game/multi-play?game_id=first"]}>
            <MultiPlayPage />
         </MemoryRouter>
      </HelmetProvider>
   );
   act(() => mocks.error?.("Game not found"));
   expect(screen.getByRole("alert")).toHaveTextContent("Game not found");

   emitState();
   tick(ROUND_BANNER_MS);
   tick(DEAL_HAND_MS);
   expect(screen.queryByRole("alert")).not.toBeInTheDocument();

   act(() => mocks.error?.("Illegal play"));
   expect(screen.getByRole("alert")).toHaveTextContent("Illegal play");
});

it("blocks duplicate card plays synchronously until server responds or errors", () => {
   start({
      my_seat: 1,
      whose_turn: 1,
      my_hand: ["2c", "5d"],
      human_hand: ["2c", "5d"],
      legal_plays: ["2c", "5d"],
   });
   fireEvent.click(screen.getByText("2c"));
   fireEvent.click(screen.getByText("5d"));
   expect(mocks.sendPlay).toHaveBeenCalledTimes(1);
   expect(mocks.sendPlay).toHaveBeenCalledWith("2c");

   // Error clears the in-flight guard so the player can retry after recovery.
   act(() => mocks.error?.("Temporary error"));
   emitState({
      my_seat: 1,
      whose_turn: 1,
      my_hand: ["5d"],
      human_hand: ["5d"],
      legal_plays: ["5d"],
   });
   fireEvent.click(screen.getByText("5d"));
   expect(mocks.sendPlay).toHaveBeenCalledTimes(2);
});

it("waits for auth loading and never sends cards-session sentinel as auth_token", () => {
   mocks.auth = { token: null, user: null, status: "loading" };
   const { rerender } = render(
      <HelmetProvider>
         <MemoryRouter initialEntries={["/game/multi-play?game_id=first"]}>
            <MultiPlayPage />
         </MemoryRouter>
      </HelmetProvider>
   );
   expect(mocks.connect).not.toHaveBeenCalled();

   mocks.auth = {
      token: "cards-session",
      user: { id: "42", email: "alice@example.com" },
      status: "authenticated",
   };
   rerender(
      <HelmetProvider>
         <MemoryRouter initialEntries={["/game/multi-play?game_id=first"]}>
            <MultiPlayPage />
         </MemoryRouter>
      </HelmetProvider>
   );
   expect(mocks.connect).toHaveBeenCalledTimes(1);
   expect(mocks.connect).toHaveBeenCalledWith("first", "player-token", null);
});

it("shows ShootTheMoonOverlay before RoundSummaryOverlay instead of stacking them", () => {
   start({
      round: 1,
      players: [
         { name: "Alice", score: 0, card_count: 1 },
         { name: "Bob", score: 0, card_count: 1 },
         { name: "Carol", score: 0, card_count: 1 },
         { name: "Dave", score: 0, card_count: 1 },
      ],
   });
   emitState({
      round: 2,
      round_just_ended: true,
      phase: "passing",
      players: [
         { name: "Alice", score: 0, card_count: 13 },
         { name: "Bob", score: 26, card_count: 13 },
         { name: "Carol", score: 26, card_count: 13 },
         { name: "Dave", score: 26, card_count: 13 },
      ],
   });
   tick(BADGE_LINGER_MS);

   // ShootTheMoonOverlay is shown first; RoundSummaryOverlay is NOT stacked behind it.
   expect(screen.getByText(/shot the moon/i)).toBeInTheDocument();
   expect(screen.queryByText(/Round 1 Complete/i)).not.toBeInTheDocument();

   fireEvent.click(screen.getByRole("button", { name: /continue/i }));
   expect(screen.getByText(/Round 1 Complete/i)).toBeInTheDocument();
});

it("plays queenThrown SFX when Qs appears on the multiplayer table", () => {
   start();
   mocks.sound.mockClear();
   act(() => mocks.play?.({ player_index: 3, card: "Qs" }));
   tick(CARD_DELAY_MS);
   expect(mocks.sound).toHaveBeenCalledWith("queenThrown");
});

it("guards pass submission while disconnected without deadlocking the UI", () => {
   start({ phase: "passing", legal_plays: [] });
   mocks.sendPass.mockReturnValueOnce(false);
   fireEvent.click(screen.getByText("2c"));
   fireEvent.click(screen.getByText("5d"));
   fireEvent.click(screen.getByText("Js"));
   fireEvent.click(screen.getByRole("button", { name: /submit pass/i }));

   expect(screen.getByRole("alert")).toHaveTextContent(/disconnected/i);
   const passBtn = screen.getByRole("button", { name: /submit pass/i });
   expect(passBtn).toBeEnabled();

   // Once reconnected, submitting the preserved selection works normally.
   fireEvent.click(passBtn);
   expect(mocks.sendPass).toHaveBeenCalledTimes(2);
   tick(PASS_EXIT_MS);
   expect(
      screen.getAllByText("Waiting for other players...").length
   ).toBeGreaterThanOrEqual(2);
});

it("recovers pass UI on socket error or disconnect and applies mid-passing state updates", () => {
   start({ phase: "passing", legal_plays: [] });
   fireEvent.click(screen.getByText("2c"));
   fireEvent.click(screen.getByText("5d"));
   fireEvent.click(screen.getByText("Js"));
   fireEvent.click(screen.getByRole("button", { name: /submit pass/i }));

   // Server rejects pass while exiting: passTransition clears and Pass UI returns.
   act(() => mocks.error?.("Invalid pass"));
   expect(screen.getByRole("alert")).toHaveTextContent("Invalid pass");
   expect(mocks.sendRequestState).toHaveBeenCalled();
   emitState({ phase: "passing", pass_submitted: false, legal_plays: [] });
   expect(
      screen.getByRole("button", { name: /submit pass/i })
   ).toBeInTheDocument();

   // Resubmit and let exit finish; Waiting banner appears and mid-passing updates apply.
   fireEvent.click(screen.getByText("2c"));
   fireEvent.click(screen.getByText("5d"));
   fireEvent.click(screen.getByText("Js"));
   fireEvent.click(screen.getByRole("button", { name: /submit pass/i }));
   tick(PASS_EXIT_MS);

   // Center waiting overlay renders alongside phase hint.
   expect(screen.getAllByText("Waiting for other players...")).toHaveLength(2);

   // A mid-passing state update (e.g. another player conceding) is not swallowed.
   emitState({
      phase: "passing",
      pass_submitted: true,
      legal_plays: [],
      players: [
         { name: "Alice (Bot)", score: 0, card_count: 13 },
         { name: "Bob", score: 0, card_count: 13 },
         { name: "Carol", score: 0, card_count: 13 },
         { name: "Dave", score: 0, card_count: 13 },
      ],
   });
   expect(screen.getAllByText("Waiting for other players...")).toHaveLength(2);

   // Disconnect during waiting clears stale transition so reconnect pass_submitted=false works.
   act(() => mocks.disconnected?.());
   emitState({ phase: "passing", pass_submitted: false, legal_plays: [] });
   expect(
      screen.getByRole("button", { name: /submit pass/i })
   ).toBeInTheDocument();
});

it("guards disconnected play and reverts phantom optimistic play on error or state resync", () => {
   start({
      my_seat: 1,
      whose_turn: 1,
      my_hand: ["2c", "5d"],
      human_hand: ["2c", "5d"],
      legal_plays: ["2c", "5d"],
      current_trick: [],
   });

   // 1. Disconnected play leaves hand, legal plays, and table slots untouched.
   mocks.sendPlay.mockReturnValueOnce(false);
   fireEvent.click(screen.getByText("2c"));
   expect(screen.getByRole("alert")).toHaveTextContent(/disconnected/i);
   expect(screen.getByTestId("hand")).toHaveTextContent("2c5d");
   expect(screen.getByTestId("trick")).toHaveTextContent("_,_,_,_");

   // 2. Rejected optimistic play reverts hand and removes phantom card from table slots.
   fireEvent.click(screen.getByText("2c"));
   expect(screen.getByTestId("trick")).toHaveTextContent("2c,_,_,_");
   act(() => mocks.error?.("Illegal play"));
   expect(screen.getByTestId("hand")).toHaveTextContent("2c5d");
   expect(screen.getByTestId("trick")).toHaveTextContent("_,_,_,_");
   expect(mocks.sendRequestState).toHaveBeenCalled();

   // 3. Dropped play followed by authoritative state resync clears phantom card from slots and trickPlaysRef.
   emitState({
      my_seat: 1,
      whose_turn: 1,
      my_hand: ["2c", "5d"],
      human_hand: ["2c", "5d"],
      legal_plays: ["2c", "5d"],
      current_trick: [],
   });
   fireEvent.click(screen.getByText("5d"));
   expect(screen.getByTestId("trick")).toHaveTextContent("5d,_,_,_");
   act(() => mocks.disconnected?.());
   emitState({
      my_seat: 1,
      whose_turn: 1,
      my_hand: ["2c", "5d"],
      human_hand: ["2c", "5d"],
      legal_plays: ["2c", "5d"],
      current_trick: [],
   });
   expect(screen.getByTestId("trick")).toHaveTextContent("_,_,_,_");

   // Subsequent 4-card trick computes exact winner & hearts without phantom card corruption.
   playTrick();
   expect(screen.getByTestId("seat-2")).toHaveTextContent("15");
});

it("keeps player seated and preserves tokens when multiplayer concede fails or is disconnected, then succeeds on retry", () => {
   start({
      my_seat: 1,
      whose_turn: 1,
      my_hand: ["2c", "5d"],
      human_hand: ["2c", "5d"],
      legal_plays: ["2c", "5d"],
   });

   // 1. Disconnected / error ack does NOT switch to spectating or wipe tokens.
   mocks.sendConcede.mockImplementationOnce(
      (cb?: (ack: { status: string; message?: string }) => void) => {
         cb?.({
            status: "error",
            message: "Disconnected from game. Please wait to reconnect.",
         });
      }
   );
   fireEvent.click(screen.getByRole("button", { name: "Concede game" }));
   fireEvent.click(screen.getByRole("button", { name: "Concede" }));
   fireEvent.click(screen.getByRole("button", { name: "Yes" }));

   expect(screen.getByRole("alert")).toHaveTextContent(/disconnected/i);
   expect(
      screen.queryByText(/spectating after conceding/i)
   ).not.toBeInTheDocument();
   expect(localStorage.getItem("hearts_mp_token_first")).toBe("player-token");
   expect(localStorage.getItem("hearts_mp_seat_first")).toBe("1");
   expect(
      screen.getByRole("button", { name: "Concede game" })
   ).toBeInTheDocument();

   // 2. Retry succeeds with "conceded" ack: switches to spectating and clears seat credentials.
   mocks.sendConcede.mockImplementationOnce(
      (cb?: (ack: { status: string }) => void) => {
         cb?.({ status: "conceded" });
      }
   );
   fireEvent.click(screen.getByRole("button", { name: "Concede game" }));
   fireEvent.click(screen.getByRole("button", { name: "Concede" }));
   fireEvent.click(screen.getByRole("button", { name: "Yes" }));

   expect(screen.getByText(/spectating after conceding/i)).toBeInTheDocument();
   expect(localStorage.getItem("hearts_mp_token_first")).toBeNull();
   expect(localStorage.getItem("hearts_mp_seat_first")).toBeNull();
});

it("flushes buffered bot lead after pass transition and blocks plays until bot lead animates", () => {
   start({
      phase: "passing",
      pass_direction: "left",
      my_seat: 1,
      whose_turn: 0,
      my_hand: ["2c", "5d", "Js", "Qh", "Kd"],
      human_hand: ["2c", "5d", "Js", "Qh", "Kd"],
      legal_plays: [],
      current_trick: [],
   });

   // Submit 3 cards to pass
   fireEvent.click(screen.getByText("2c"));
   fireEvent.click(screen.getByText("5d"));
   fireEvent.click(screen.getByText("Js"));
   fireEvent.click(screen.getByRole("button", { name: /submit pass/i }));

   // Pass completes: server sends playing state with post-pass hand (void in clubs)
   emitState({
      phase: "playing",
      pass_direction: "left",
      my_seat: 1,
      whose_turn: 0,
      my_hand: ["Qh", "Kd", "3d", "4d", "5h"],
      human_hand: ["Qh", "Kd", "3d", "4d", "5h"],
      legal_plays: [],
      current_trick: [],
   });

   // While pass enter animation is still running, bot 0 leads 2c and server emits state for seat 1's turn
   act(() => mocks.play?.({ player_index: 0, card: "2c" }));
   emitState({
      phase: "playing",
      pass_direction: "left",
      my_seat: 1,
      whose_turn: 1,
      my_hand: ["Qh", "Kd", "3d", "4d", "5h"],
      human_hand: ["Qh", "Kd", "3d", "4d", "5h"],
      legal_plays: ["Qh", "Kd", "3d", "4d", "5h"],
      current_trick: [{ player_index: 0, card: "2c" }],
   });

   // Advance through pass exit + gap (500ms) + enter (1600ms)
   tick(PASS_EXIT_MS + 500 + 1600);

   // Bot 0's lead is now queued in usePlayQueue (busy === true) and not yet on the table.
   // Legal cards must NOT be highlighted and clicking must NOT send or inject a card ahead of 2c.
   expect(screen.getByText("Qh")).toHaveAttribute("data-legal", "false");
   fireEvent.click(screen.getByText("Qh"));
   expect(mocks.sendPlay).not.toHaveBeenCalled();
   expect(screen.getByTestId("trick")).toHaveTextContent("_,_,_,_");

   // Once CARD_DELAY_MS elapses, bot 0's 2c lands first in trickPlaysRef and the queued premove
   // plays Qh after it (never ahead of 2c).
   tick(CARD_DELAY_MS);
   expect(mocks.sendPlay).toHaveBeenCalledExactlyOnceWith("Qh");
   expect(screen.getByTestId("trick")).toHaveTextContent("Qh,_,_,2c");

   // Bots 2 and 3 follow clubs -> seat 2 wins with Ac (NOT seat 1's off-suit Qh!).
   act(() => {
      mocks.play?.({ player_index: 2, card: "Ac" });
      mocks.play?.({ player_index: 3, card: "3c" });
      mocks.trick?.();
   });
   tick(CARD_DELAY_MS);
   tick(CARD_DELAY_MS);
   tick(HOLD_MS);

   // Seat 2 won the 1 heart (Qh) because 2c was properly recorded as the lead suit.
   expect(screen.getByTestId("seat-2")).toHaveTextContent("1");
   expect(screen.getByTestId("seat-1")).toHaveTextContent("0");
});

it("defers pending state on no-pass round banner expiry until buffered bot lead animates", () => {
   render(
      <HelmetProvider>
         <MemoryRouter initialEntries={["/game/multi-play?game_id=first"]}>
            <MultiPlayPage />
         </MemoryRouter>
      </HelmetProvider>
   );

   // No-pass round: bot 0 leads 2c while initial round banner is visible.
   emitState({
      phase: "playing",
      pass_direction: "none",
      my_seat: 1,
      whose_turn: 0,
      my_hand: ["Qh", "Kd"],
      human_hand: ["Qh", "Kd"],
      legal_plays: [],
      current_trick: [],
   });
   act(() => mocks.play?.({ player_index: 0, card: "2c" }));
   emitState({
      phase: "playing",
      pass_direction: "none",
      my_seat: 1,
      whose_turn: 1,
      my_hand: ["Qh", "Kd"],
      human_hand: ["Qh", "Kd"],
      legal_plays: ["Qh", "Kd"],
      current_trick: [{ player_index: 0, card: "2c" }],
   });

   // Banner + no-pass hold expire; bot 0's buffered 2c starts draining before human can act.
   tick(ROUND_BANNER_MS);
   tick(NO_PASS_HOLD_MS);
   expect(screen.getByText("Qh")).toHaveAttribute("data-legal", "false");
   expect(mocks.sendPlay).not.toHaveBeenCalled();
   expect(screen.getByTestId("trick")).toHaveTextContent("_,_,_,_");

   // After bot 0's card lands, human's turn unlocks with 2c already on the table.
   tick(CARD_DELAY_MS);
   expect(screen.getByTestId("trick")).toHaveTextContent("_,_,_,2c");
   expect(screen.getByText("Qh")).toHaveAttribute("data-legal", "true");
   fireEvent.click(screen.getByText("Qh"));
   expect(mocks.sendPlay).toHaveBeenCalledExactlyOnceWith("Qh");
});

it("recovers a lost trick-13 optimistic play via watchdog when my_hand becomes empty, without polling during round summary", () => {
   start({
      my_seat: 1,
      whose_turn: 1,
      my_hand: ["Ah"],
      human_hand: ["Ah"],
      legal_plays: ["Ah"],
      current_trick: [
         { player_index: 2, card: "2h" },
         { player_index: 3, card: "3h" },
         { player_index: 0, card: "4h" },
      ],
   });

   // Optimistically play the final card of the round -> my_hand becomes [] and legal_plays becomes [].
   fireEvent.click(screen.getByText("Ah"));
   expect(mocks.sendPlay).toHaveBeenCalledExactlyOnceWith("Ah");
   mocks.sendRequestState.mockClear();

   // Server response is lost without disconnect -> watchdog MUST request state after stall threshold.
   tick(15_000);
   expect(mocks.sendRequestState).toHaveBeenCalledTimes(1);

   // Once round summary is open at end of round, watchdog must NOT issue spurious polls.
   emitState({
      round: 2,
      round_just_ended: true,
      phase: "passing",
      my_hand: [],
      human_hand: [],
      legal_plays: [],
   });
   tick(BADGE_LINGER_MS);
   mocks.sendRequestState.mockClear();
   tick(20_000);
   expect(mocks.sendRequestState).not.toHaveBeenCalled();
});

it("flushes buffered trick-13 events and round_just_ended after roundBanner/dealingHand clears without deadlocking", () => {
   render(
      <HelmetProvider>
         <MemoryRouter initialEntries={["/game/multi-play?game_id=first"]}>
            <MultiPlayPage />
         </MemoryRouter>
      </HelmetProvider>
   );

   // Initial reload on Round 3 Trick 13 right after seat 1 played Ah (roundBanner active).
   emitState({
      round: 3,
      phase: "playing",
      pass_direction: "across",
      my_seat: 1,
      whose_turn: 2,
      my_hand: [],
      human_hand: [],
      legal_plays: [],
      current_trick: [{ player_index: 1, card: "Ah" }],
      players: [
         { name: "Alice", score: 10, card_count: 1 },
         { name: "Bob", score: 20, card_count: 0 },
         { name: "Carol", score: 30, card_count: 1 },
         { name: "Dave", score: 40, card_count: 1 },
      ],
   });

   // While roundBanner is still active, Trick 13 finishes and Round 4 (no-pass) starts + bot 0 leads 2c.
   act(() => {
      mocks.play?.({ player_index: 2, card: "2h" });
      mocks.play?.({ player_index: 3, card: "3h" });
      mocks.play?.({ player_index: 0, card: "4h" });
      mocks.trick?.();
   });
   emitState({
      round: 4,
      round_just_ended: true,
      phase: "playing",
      pass_direction: "none",
      my_seat: 1,
      whose_turn: 0,
      my_hand: ["5c", "6d"],
      human_hand: ["5c", "6d"],
      legal_plays: [],
      current_trick: [],
      players: [
         { name: "Alice", score: 10, card_count: 13 },
         { name: "Bob", score: 24, card_count: 13 },
         { name: "Carol", score: 30, card_count: 13 },
         { name: "Dave", score: 40, card_count: 13 },
      ],
   });
   act(() => {
      mocks.play?.({ player_index: 0, card: "2c" });
   });
   emitState({
      round: 4,
      phase: "playing",
      pass_direction: "none",
      my_seat: 1,
      whose_turn: 1,
      my_hand: ["5c", "6d"],
      human_hand: ["5c", "6d"],
      legal_plays: ["5c"],
      current_trick: [{ player_index: 0, card: "2c" }],
      players: [
         { name: "Alice", score: 10, card_count: 12 },
         { name: "Bob", score: 24, card_count: 13 },
         { name: "Carol", score: 30, card_count: 13 },
         { name: "Dave", score: 40, card_count: 13 },
      ],
   });

   // Clear Round 3's roundBanner + dealingHand: Trick 13 buffered plays must flush (not deadlock),
   // while Round 4's 2c stays buffered until after Round 3's summary.
   tick(ROUND_BANNER_MS);
   tick(DEAL_HAND_MS);
   for (let i = 0; i < 3; i++) tick(CARD_DELAY_MS);
   expect(screen.getByTestId("trick")).toHaveTextContent("Ah,2h,3h,4h");
   tick(HOLD_MS);
   tick(COLLECT_MS);
   tick(BADGE_LINGER_MS);
   tick(CLEAR_MS);
   tick(BADGE_LINGER_MS);

   // Round 3 summary appears cleanly (Round 4's 2c did not bleed onto Round 3).
   expect(screen.getByText(/Round 3 Complete/i)).toBeInTheDocument();

   // Continue into Round 4 (no-pass): banner + no-pass hold clear, then Round 4's 2c animates.
   fireEvent.click(screen.getByRole("button", { name: /continue/i }));
   tick(ROUND_BANNER_MS);
   tick(NO_PASS_HOLD_MS);
   expect(screen.getByTestId("trick")).toHaveTextContent("_,_,_,_");
   tick(CARD_DELAY_MS);
   expect(screen.getByTestId("trick")).toHaveTextContent("_,_,_,2c");

   // Player can act normally and watchdog is NOT permanently disabled.
   expect(screen.getByText("5c")).toHaveAttribute("data-legal", "true");
   fireEvent.click(screen.getByText("5c"));
   expect(mocks.sendPlay).toHaveBeenCalledExactlyOnceWith("5c");

   mocks.sendRequestState.mockClear();
   tick(15_000);
   expect(mocks.sendRequestState).toHaveBeenCalled();
});

it("applies a round_just_ended deferred during roundSummary or roundBanner without orphaning it", () => {
   render(
      <HelmetProvider>
         <MemoryRouter initialEntries={["/game/multi-play?game_id=first"]}>
            <MultiPlayPage />
         </MemoryRouter>
      </HelmetProvider>
   );

   // Case 1: round_just_ended arrives during initial roundBanner with empty eventBuffer.
   emitState({
      round: 1,
      phase: "playing",
      my_seat: 1,
      whose_turn: 2,
      my_hand: [],
      human_hand: [],
      legal_plays: [],
      current_trick: [
         { player_index: 1, card: "Ah" },
         { player_index: 2, card: "2h" },
         { player_index: 3, card: "3h" },
         { player_index: 0, card: "4h" },
      ],
   });
   emitState({
      round: 2,
      round_just_ended: true,
      phase: "playing",
      pass_direction: "left",
      my_seat: 1,
      whose_turn: 0,
      my_hand: ["2c", "5d", "Js"],
      human_hand: ["2c", "5d", "Js"],
      legal_plays: [],
      current_trick: [],
   });

   tick(ROUND_BANNER_MS);
   tick(DEAL_HAND_MS);
   tick(BADGE_LINGER_MS);
   expect(screen.getByText(/Round 1 Complete/i)).toBeInTheDocument();

   // Case 2: while Round 1 summary is still open, Round 2 plays finish and round_just_ended arrives.
   act(() => {
      mocks.play?.({ player_index: 2, card: "Ac" });
      mocks.play?.({ player_index: 3, card: "Qs" });
      mocks.play?.({ player_index: 0, card: "2h" });
      mocks.play?.({ player_index: 1, card: "3h" });
      mocks.trick?.();
   });
   emitState({
      round: 3,
      round_just_ended: true,
      phase: "passing",
      pass_direction: "right",
      my_seat: 1,
      whose_turn: null,
      my_hand: ["2c", "5d", "Js"],
      human_hand: ["2c", "5d", "Js"],
      legal_plays: [],
      current_trick: [],
   });

   // Round 1 summary stays visible until dismissed.
   expect(screen.getByText(/Round 1 Complete/i)).toBeInTheDocument();

   // Dismiss Round 1 summary -> Round 2 banner/deal finish -> buffered Round 2 trick animates -> Round 2 summary shows.
   fireEvent.click(screen.getByRole("button", { name: /continue/i }));
   tick(ROUND_BANNER_MS);
   tick(DEAL_HAND_MS);
   for (let i = 0; i < 4; i++) tick(CARD_DELAY_MS);
   tick(HOLD_MS);
   tick(COLLECT_MS);
   tick(BADGE_LINGER_MS);
   tick(CLEAR_MS);
   tick(BADGE_LINGER_MS);
   expect(screen.getByText(/Round 2 Complete/i)).toBeInTheDocument();

   // Dismiss Round 2 summary -> Round 3 passing phase is completely unblocked.
   fireEvent.click(screen.getByRole("button", { name: /continue/i }));
   tick(ROUND_BANNER_MS);
   tick(DEAL_HAND_MS);
   expect(
      screen.getByRole("button", { name: /submit pass/i })
   ).toBeInTheDocument();
   mocks.sound.mockClear();
   tick(15_000);
   expect(mocks.sound).toHaveBeenCalledWith("notification");
});

it("preserves later-round game_over state when continuing RoundSummaryOverlay across multiple completed rounds", () => {
   localStorage.removeItem("hearts_mp_token_first");
   localStorage.removeItem("hearts_mp_seat_first");
   start({
      round: 1,
      my_seat: null,
      whose_turn: 0,
      my_hand: [],
      human_hand: [],
      legal_plays: [],
      players: [
         { name: "Alice", score: 0, card_count: 1 },
         { name: "Bob", score: 0, card_count: 1 },
         { name: "Carol", score: 0, card_count: 1 },
         { name: "Dave", score: 0, card_count: 1 },
      ],
   });

   // Round 1 completes -> Round 1 Complete overlay opens (roundEndStateRef = Round 2).
   emitState({
      round: 2,
      round_just_ended: true,
      phase: "passing",
      pass_direction: "right",
      my_seat: null,
      whose_turn: null,
      my_hand: [],
      human_hand: [],
      legal_plays: [],
      players: [
         { name: "Alice", score: 10, card_count: 13 },
         { name: "Bob", score: 20, card_count: 13 },
         { name: "Carol", score: 30, card_count: 13 },
         { name: "Dave", score: 40, card_count: 13 },
      ],
   });
   tick(BADGE_LINGER_MS);
   expect(screen.getByText(/Round 1 Complete/i)).toBeInTheDocument();

   // While Round 1 Complete is still open, Round 2 finishes (round: 3, round_just_ended: true).
   act(() => {
      mocks.play?.({ player_index: 2, card: "Ac" });
      mocks.play?.({ player_index: 3, card: "Qs" });
      mocks.play?.({ player_index: 0, card: "2h" });
      mocks.play?.({ player_index: 1, card: "3h" });
      mocks.trick?.();
   });
   emitState({
      round: 3,
      round_just_ended: true,
      phase: "passing",
      pass_direction: "across",
      my_seat: null,
      whose_turn: null,
      my_hand: [],
      human_hand: [],
      legal_plays: [],
      players: [
         { name: "Alice", score: 20, card_count: 13 },
         { name: "Bob", score: 40, card_count: 13 },
         { name: "Carol", score: 60, card_count: 13 },
         { name: "Dave", score: 80, card_count: 13 },
      ],
   });

   // Still while Round 1 Complete is open, Round 3 finishes with game_over: true.
   act(() => {
      mocks.play?.({ player_index: 0, card: "2c" });
      mocks.play?.({ player_index: 1, card: "4c" });
      mocks.play?.({ player_index: 2, card: "Qh" });
      mocks.play?.({ player_index: 3, card: "Kh" });
      mocks.trick?.();
   });
   const finalState = createMockGameState({
      round: 3,
      round_just_ended: false,
      game_over: true,
      winner_index: 0,
      phase: "playing",
      my_seat: null,
      whose_turn: null,
      my_hand: [],
      human_hand: [],
      legal_plays: [],
      players: [
         { name: "Alice", score: 25, card_count: 0 },
         { name: "Bob", score: 50, card_count: 0 },
         { name: "Carol", score: 75, card_count: 0 },
         { name: "Dave", score: 105, card_count: 0 },
      ],
   });
   act(() => {
      mocks.state?.(finalState);
      mocks.gameOver?.(finalState);
   });

   expect(screen.getByText(/Round 1 Complete/i)).toBeInTheDocument();
   expect(screen.queryByText("Alice won!")).not.toBeInTheDocument();

   // Click Continue on Round 1 Complete -> Round 2 plays animate -> Round 2 Complete opens.
   fireEvent.click(screen.getByRole("button", { name: /continue/i }));
   tick(ROUND_BANNER_MS);
   tick(DEAL_HAND_MS);
   for (let i = 0; i < 4; i++) tick(CARD_DELAY_MS);
   tick(HOLD_MS);
   tick(COLLECT_MS);
   tick(BADGE_LINGER_MS);
   tick(CLEAR_MS);
   tick(BADGE_LINGER_MS);
   expect(screen.getByText(/Round 2 Complete/i)).toBeInTheDocument();

   // Click Continue on Round 2 Complete -> Round 3 plays animate -> GameOverBlock renders cleanly.
   fireEvent.click(screen.getByRole("button", { name: /continue/i }));
   tick(ROUND_BANNER_MS);
   tick(DEAL_HAND_MS);
   for (let i = 0; i < 4; i++) tick(CARD_DELAY_MS);
   tick(HOLD_MS);
   tick(COLLECT_MS);
   tick(BADGE_LINGER_MS);
   tick(CLEAR_MS);
   expect(screen.getByText("Alice won!")).toBeInTheDocument();
   expect(screen.getByText("105")).toBeInTheDocument();
});

it("transitions live tab to conceded on cross-tab REST concede without idle message, pass UI, Play Again, or stats", () => {
   mocks.auth = {
      token: "cards-session",
      user: { id: "42", email: "alice@example.com" },
      status: "authenticated",
   };
   localStorage.setItem("hearts_mp_seat_first", "0");
   start({
      my_seat: 0,
      is_host: true,
      host_seat: 0,
      whose_turn: 0,
      my_hand: ["2c", "5d", "Js"],
      human_hand: ["2c", "5d", "Js"],
      legal_plays: ["2c"],
   });

   expect(
      screen.getByRole("button", { name: "Concede game" })
   ).toBeInTheDocument();

   // Another tab concedes via REST -> live tab receives player_conceded(reason="conceded") + spectator state.
   act(() =>
      mocks.playerConceded?.({
         seat_index: 0,
         name: "Alice",
         reason: "conceded",
      })
   );
   emitState({
      phase: "passing",
      pass_direction: "left",
      my_seat: null,
      my_hand: [],
      human_hand: [],
      legal_plays: [],
      players: [
         { name: "Alice (Bot)", score: 0, card_count: 13, conceded: true },
         { name: "Bob", score: 0, card_count: 13, conceded: false },
         { name: "Carol", score: 0, card_count: 13, conceded: false },
         { name: "Dave", score: 0, card_count: 13, conceded: false },
      ],
   });

   expect(screen.getByText(/spectating after conceding/i)).toBeInTheDocument();
   expect(
      screen.queryByText(/removed for inactivity/i)
   ).not.toBeInTheDocument();
   expect(
      screen.queryByRole("button", { name: "Concede game" })
   ).not.toBeInTheDocument();
   expect(
      screen.queryByRole("button", { name: /submit pass/i })
   ).not.toBeInTheDocument();
   expect(localStorage.getItem("hearts_mp_token_first")).toBeNull();
   expect(localStorage.getItem("hearts_mp_seat_first")).toBeNull();

   // When game eventually ends, Play Again / Waiting for Host are hidden and stats/achievements are skipped.
   const overState = createMockGameState({
      game_over: true,
      winner_index: 1,
      my_seat: null,
      host_seat: 1,
      my_hand: [],
      human_hand: [],
      legal_plays: [],
      players: [
         { name: "Alice (Bot)", score: 104, card_count: 0, conceded: true },
         { name: "Bob", score: 20, card_count: 0, conceded: false },
         { name: "Carol", score: 40, card_count: 0, conceded: false },
         { name: "Dave", score: 50, card_count: 0, conceded: false },
      ],
   });
   act(() => {
      mocks.state?.(overState);
      mocks.gameOver?.(overState);
   });

   expect(
      screen.queryByRole("button", { name: "Play Again" })
   ).not.toBeInTheDocument();
   expect(
      screen.queryByRole("button", { name: "Waiting for Host..." })
   ).not.toBeInTheDocument();
   expect(localStorage.getItem("hearts_lobby_token_ABCDEF")).toBeNull();
   expect(mocks.unlockAchievement).not.toHaveBeenCalled();
   expect(mocks.recordGameStats).not.toHaveBeenCalled();
});

it("transitions live tab to conceded when spectator state with players[seat].conceded arrives without player_conceded", () => {
   start({
      my_seat: 1,
      whose_turn: 1,
      my_hand: ["2c", "5d"],
      human_hand: ["2c", "5d"],
      legal_plays: ["2c"],
   });

   emitState({
      phase: "passing",
      pass_direction: "right",
      my_seat: null,
      my_hand: [],
      human_hand: [],
      legal_plays: [],
      players: [
         { name: "Alice", score: 0, card_count: 13, conceded: false },
         { name: "Bob (Bot)", score: 0, card_count: 13, conceded: true },
         { name: "Carol", score: 0, card_count: 13, conceded: false },
         { name: "Dave", score: 0, card_count: 13, conceded: false },
      ],
   });

   expect(screen.getByText(/spectating after conceding/i)).toBeInTheDocument();
   expect(
      screen.queryByRole("button", { name: "Concede game" })
   ).not.toBeInTheDocument();
   expect(
      screen.queryByRole("button", { name: /submit pass/i })
   ).not.toBeInTheDocument();
   expect(localStorage.getItem("hearts_mp_token_first")).toBeNull();
   expect(localStorage.getItem("hearts_mp_seat_first")).toBeNull();
});

it("queues multiple round_just_ended states in order with accurate per-round deltas and moon detection", () => {
   localStorage.removeItem("hearts_mp_token_first");
   localStorage.removeItem("hearts_mp_seat_first");
   start({
      round: 1,
      my_seat: null,
      whose_turn: 0,
      my_hand: [],
      human_hand: [],
      legal_plays: [],
      players: [
         { name: "Alice", score: 0, card_count: 1 },
         { name: "Bob", score: 0, card_count: 1 },
         { name: "Carol", score: 0, card_count: 1 },
         { name: "Dave", score: 0, card_count: 1 },
      ],
   });

   // Round 1 completes -> Round 1 Complete overlay opens.
   emitState({
      round: 2,
      round_just_ended: true,
      phase: "passing",
      pass_direction: "right",
      my_seat: null,
      whose_turn: null,
      my_hand: [],
      human_hand: [],
      legal_plays: [],
      players: [
         { name: "Alice", score: 10, card_count: 13 },
         { name: "Bob", score: 6, card_count: 13 },
         { name: "Carol", score: 4, card_count: 13 },
         { name: "Dave", score: 6, card_count: 13 },
      ],
   });
   tick(BADGE_LINGER_MS);
   expect(screen.getByText(/Round 1 Complete/i)).toBeInTheDocument();

   // While Round 1 Complete is open, Round 2 finishes (deltas: +6, +10, +6, +4).
   act(() => {
      mocks.play?.({ player_index: 2, card: "Ac" });
      mocks.play?.({ player_index: 3, card: "Qs" });
      mocks.play?.({ player_index: 0, card: "2h" });
      mocks.play?.({ player_index: 1, card: "3h" });
      mocks.trick?.();
   });
   const round3State = {
      round: 3,
      round_just_ended: true,
      phase: "passing" as const,
      pass_direction: "across" as const,
      my_seat: null,
      whose_turn: null as unknown as number,
      my_hand: [],
      human_hand: [],
      legal_plays: [],
      players: [
         { name: "Alice", score: 16, card_count: 13 },
         { name: "Bob", score: 16, card_count: 13 },
         { name: "Carol", score: 10, card_count: 13 },
         { name: "Dave", score: 10, card_count: 13 },
      ],
   };
   emitState(round3State);
   // Duplicate round_just_ended for round 3 must be deduplicated, not queued twice.
   emitState(round3State);

   // Still while Round 1 Complete is open, Round 3 finishes with Alice shooting the moon (deltas: 0, +26, +26, +26).
   act(() => {
      mocks.play?.({ player_index: 0, card: "2c" });
      mocks.play?.({ player_index: 1, card: "4c" });
      mocks.play?.({ player_index: 2, card: "Qh" });
      mocks.play?.({ player_index: 3, card: "Kh" });
      mocks.trick?.();
   });
   emitState({
      round: 4,
      round_just_ended: true,
      phase: "playing",
      pass_direction: "none",
      my_seat: null,
      whose_turn: 0,
      my_hand: [],
      human_hand: [],
      legal_plays: [],
      players: [
         { name: "Alice", score: 16, card_count: 13 },
         { name: "Bob", score: 42, card_count: 13 },
         { name: "Carol", score: 36, card_count: 13 },
         { name: "Dave", score: 36, card_count: 13 },
      ],
   });

   // Still while Round 1 Complete is open, Round 4 ends the game.
   const finalState = createMockGameState({
      round: 4,
      round_just_ended: false,
      game_over: true,
      winner_index: 0,
      phase: "playing",
      pass_direction: "none",
      my_seat: null,
      whose_turn: null as unknown as number,
      my_hand: [],
      human_hand: [],
      legal_plays: [],
      players: [
         { name: "Alice", score: 20, card_count: 0 },
         { name: "Bob", score: 104, card_count: 0 },
         { name: "Carol", score: 48, card_count: 0 },
         { name: "Dave", score: 46, card_count: 0 },
      ],
   });
   act(() => {
      mocks.state?.(finalState);
      mocks.gameOver?.(finalState);
   });

   // 1. Continue Round 1 Complete -> Round 2 animates -> Round 2 Complete shows exact single-round deltas (+6, +10, +6, +4).
   fireEvent.click(screen.getByRole("button", { name: /continue/i }));
   tick(ROUND_BANNER_MS);
   tick(DEAL_HAND_MS);
   for (let i = 0; i < 4; i++) tick(CARD_DELAY_MS);
   tick(HOLD_MS);
   tick(COLLECT_MS);
   tick(BADGE_LINGER_MS);
   tick(CLEAR_MS);
   tick(BADGE_LINGER_MS);
   expect(screen.getByText(/Round 2 Complete/i)).toBeInTheDocument();
   expect(screen.getByText("+10")).toBeInTheDocument();
   expect(screen.getByText("+4")).toBeInTheDocument();
   expect(screen.queryByText("+36")).not.toBeInTheDocument();
   expect(screen.queryByText("+26")).not.toBeInTheDocument();

   // 2. Continue Round 2 Complete -> Round 3 animates -> ShootTheMoonOverlay opens for Alice, then Round 3 Complete.
   fireEvent.click(screen.getByRole("button", { name: /continue/i }));
   tick(ROUND_BANNER_MS);
   tick(DEAL_HAND_MS);
   for (let i = 0; i < 4; i++) tick(CARD_DELAY_MS);
   tick(HOLD_MS);
   tick(COLLECT_MS);
   tick(BADGE_LINGER_MS);
   tick(CLEAR_MS);
   tick(BADGE_LINGER_MS);
   expect(screen.getByText(/shot the moon/i)).toBeInTheDocument();
   fireEvent.click(screen.getByRole("button", { name: /continue/i }));
   expect(screen.getByText(/Round 3 Complete/i)).toBeInTheDocument();
   expect(screen.getAllByText("+26")).toHaveLength(3);

   // 3. Continue Round 3 Complete -> Round 4 banner + no-pass hold finish -> GameOverBlock renders.
   fireEvent.click(screen.getByRole("button", { name: /continue/i }));
   tick(ROUND_BANNER_MS);
   tick(NO_PASS_HOLD_MS);
   expect(screen.getByText("Alice won!")).toBeInTheDocument();
   expect(screen.getByText("104")).toBeInTheDocument();
});

it("persists LOBBY_TOKEN_KEY for a guest even when state(game_over) runs cleanup before game_over event", () => {
   localStorage.setItem("hearts_mp_token_first", "host-token");
   localStorage.setItem("hearts_mp_seat_first", "0");
   localStorage.setItem("hearts_mp_lobby_first", "ABCDEF");
   localStorage.removeItem("hearts_lobby_token_ABCDEF");

   start({
      my_seat: 0,
      is_host: true,
      host_seat: 0,
      whose_turn: 0,
      my_hand: ["2c"],
      human_hand: ["2c"],
      legal_plays: ["2c"],
   });

   // state(game_over: true) arrives first while idle -> guest cleanup immediately deletes MP_* keys.
   emitState({
      game_over: true,
      winner_index: 0,
      my_seat: 0,
      is_host: true,
      host_seat: 0,
      my_hand: [],
      human_hand: [],
      legal_plays: [],
   });

   expect(localStorage.getItem("hearts_mp_token_first")).toBeNull();
   expect(localStorage.getItem("hearts_mp_lobby_first")).toBeNull();
   expect(localStorage.getItem("hearts_lobby_token_ABCDEF")).toBe("host-token");

   // Even if game_over arrives on a later tick after MP_* keys are gone, onMultiGameOver still uses in-memory refs.
   localStorage.removeItem("hearts_lobby_token_ABCDEF");
   act(() =>
      mocks.gameOver?.(
         createMockGameState({
            game_over: true,
            winner_index: 0,
            my_seat: null,
            host_seat: 0,
            my_hand: [],
            human_hand: [],
         })
      )
   );

   expect(localStorage.getItem("hearts_lobby_token_ABCDEF")).toBe("host-token");
   expect(
      screen.getByRole("button", { name: "Play Again" })
   ).toBeInTheDocument();
});

it("renders SpectatorsBox on desktop, updates live on spectators_updated, and hides it on mobile", () => {
   start({
      spectators: {
         users: [{ name: "Watcher", icon: "owl", you: false }],
         guestCount: 0,
      },
   });

   expect(
      screen.getByRole("button", { name: "1 spectator watching" })
   ).toHaveTextContent("1");

   act(() =>
      mocks.spectatorsUpdated?.({
         spectators: {
            users: [{ name: "Watcher", icon: "owl", you: false }],
            guestCount: 2,
         },
      })
   );
   expect(
      screen.getByRole("button", { name: "3 spectators watching" })
   ).toHaveTextContent("3");

   act(() =>
      mocks.spectatorsUpdated?.({
         spectators: { users: [], guestCount: 0 },
      })
   );
   expect(
      screen.queryByRole("button", { name: /spectator/i })
   ).not.toBeInTheDocument();
});

it("never renders SpectatorsBox on mobile even when spectators are watching", () => {
   mocks.isMobile = true;
   start({
      spectators: {
         users: [{ name: "Watcher", icon: "owl", you: false }],
         guestCount: 1,
      },
   });
   expect(
      screen.queryByRole("button", { name: /spectator/i })
   ).not.toBeInTheDocument();
});

it("preserves personalized spectator you badge and sort order when room-wide game_over omits spectators", () => {
   start({
      my_seat: null,
      my_hand: [],
      human_hand: [],
      legal_plays: [],
      spectators: {
         users: [
            { name: "Zoe", icon: "owl", you: true },
            { name: "maya", icon: "star", you: false },
         ],
         guestCount: 0,
      },
   });

   emitState({
      game_over: true,
      winner_index: 0,
      my_seat: null,
      my_hand: [],
      human_hand: [],
      legal_plays: [],
      spectators: {
         users: [
            { name: "Zoe", icon: "owl", you: true },
            { name: "maya", icon: "star", you: false },
         ],
         guestCount: 0,
      },
   });

   // Room-wide game_over broadcast omits `spectators`, preserving the personalized list.
   act(() =>
      mocks.gameOver?.(
         createMockGameState({
            game_over: true,
            winner_index: 0,
            my_seat: null,
            my_hand: [],
            human_hand: [],
         })
      )
   );

   fireEvent.click(
      screen.getByRole("button", { name: "2 spectators watching" })
   );
   const dialog = screen.getByRole("dialog", { name: "Spectators" });
   const items = dialog.querySelectorAll("li");
   expect(items).toHaveLength(2);
   expect(items[0]).toHaveTextContent("Zoe");
   expect(items[0]).toHaveTextContent("you");
   expect(items[1]).toHaveTextContent("maya");
   expect(items[1]).not.toHaveTextContent("you");
});
