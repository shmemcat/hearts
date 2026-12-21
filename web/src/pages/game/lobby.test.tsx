import { act, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { HelmetProvider } from "react-helmet-async";
import { beforeEach, expect, it, vi } from "vitest";
import LobbyPage from "./lobby";
import type {
   LobbyState,
   LobbySessionEvent,
   JoinAckEvent,
} from "@/types/lobby";

const mocks = vi.hoisted(() => ({
   update: null as ((state: LobbyState) => void) | null,
   session: null as ((event: LobbySessionEvent) => void) | null,
   joined: null as ((event: JoinAckEvent) => void) | null,
   started: null as
      | ((event: import("@/types/lobby").GameStartedEvent) => void)
      | null,
   closed: null as (() => void) | null,
   disconnected: null as (() => void) | null,
   error: null as ((message: string) => void) | null,
   getLobbyState: vi.fn(),
   connect: vi.fn(),
   disconnect: vi.fn(),
   close: vi.fn(),
   join: vi.fn(() => true),
   leave: vi.fn(),
   sound: vi.fn(),
}));

vi.mock("@/lib/lobbyApi", () => ({ getLobbyState: mocks.getLobbyState }));
vi.mock("@/lib/lobbySocket", () => ({
   connectLobby: mocks.connect,
   disconnect: mocks.disconnect,
   sendCloseLobby: mocks.close,
   sendJoin: mocks.join,
   leaveLobby: mocks.leave,
   sendStartGame: vi.fn(),
   onLobbyUpdate: (cb: typeof mocks.update) => {
      mocks.update = cb;
      return vi.fn();
   },
   onLobbySession: (cb: typeof mocks.session) => {
      mocks.session = cb;
      return vi.fn();
   },
   onJoinAck: (cb: typeof mocks.joined) => {
      mocks.joined = cb;
      return vi.fn();
   },
   onLobbyClosed: (cb: typeof mocks.closed) => {
      mocks.closed = cb;
      return vi.fn();
   },
   onDisconnect: (cb: typeof mocks.disconnected) => {
      mocks.disconnected = cb;
      return vi.fn();
   },
   onError: (cb: typeof mocks.error) => {
      mocks.error = cb;
      return vi.fn();
   },
   onGameStarted: (cb: typeof mocks.started) => {
      mocks.started = cb;
      return vi.fn();
   },
}));
vi.mock("@/context/AuthContext", () => ({
   useAuth: () => ({ user: null }),
}));
vi.mock("@/context/SoundContext", () => ({
   useSound: () => ({ play: mocks.sound }),
}));
vi.mock("@/components/Navbar", () => ({ triggerLogoFadeOut: vi.fn() }));
vi.mock("@/components/ui", () => ({
   PageLayout: ({ children }: { children: React.ReactNode }) => (
      <div>{children}</div>
   ),
   ButtonGroup: ({ children }: { children: React.ReactNode }) => (
      <div>{children}</div>
   ),
}));

const tokenKey = "hearts_lobby_token_ABC123";
const lobby: LobbyState = {
   code: "ABC123",
   status: "waiting",
   game_id: null,
   seats: [
      { index: 0, status: "human", name: "Host", host: true },
      { index: 1, status: "empty" },
      { index: 2, status: "empty" },
      { index: 3, status: "empty" },
   ],
};

function renderLobby() {
   return render(
      <HelmetProvider>
         <MemoryRouter initialEntries={["/game/lobby/ABC123"]}>
            <Routes>
               <Route path="/game/lobby/:code" element={<LobbyPage />} />
               <Route path="/game/multi-play" element={<div />} />
            </Routes>
         </MemoryRouter>
      </HelmetProvider>
   );
}

beforeEach(() => {
   vi.clearAllMocks();
   mocks.join.mockReset();
   mocks.join.mockReturnValue(true);
   localStorage.setItem(tokenKey, "host-token");
   mocks.getLobbyState.mockResolvedValue({ ok: true, data: lobby });
});

it("restores host controls after leaving and returning", async () => {
   const first = renderLobby();
   await screen.findByDisplayValue("ABC123");
   expect(screen.queryByRole("button", { name: "Close Lobby" })).toBeNull();
   act(() => mocks.session?.({ player_token: "host-token", seat_index: 0 }));
   expect(
      screen.getByRole("button", { name: "Close Lobby" })
   ).toBeInTheDocument();
   first.unmount();
   expect(mocks.disconnect).toHaveBeenCalledOnce();

   renderLobby();
   await screen.findByDisplayValue("ABC123");
   expect(mocks.connect).toHaveBeenLastCalledWith("ABC123", "host-token");
   act(() => mocks.session?.({ player_token: "host-token", seat_index: 0 }));
   fireEvent.click(screen.getByRole("button", { name: "Close Lobby" }));

   expect(mocks.close).toHaveBeenCalledOnce();
   expect(localStorage.getItem(tokenKey)).toBe("host-token");
   act(() => mocks.closed?.());
   expect(screen.getByText("Lobby has been closed.")).toBeInTheDocument();
   expect(localStorage.getItem(tokenKey)).toBeNull();
});

it("moves the host crown and controls to the next host without reconnecting", async () => {
   localStorage.setItem(tokenKey, "guest-token");
   const joinedLobby: LobbyState = {
      ...lobby,
      seats: [
         lobby.seats[0],
         { index: 1, status: "human", name: "Later", host: false },
         lobby.seats[2],
         { index: 3, status: "human", name: "First", host: false },
      ],
   };
   mocks.getLobbyState.mockResolvedValue({ ok: true, data: joinedLobby });
   renderLobby();
   await screen.findByDisplayValue("ABC123");
   act(() => mocks.session?.({ player_token: "guest-token", seat_index: 3 }));
   expect(screen.queryByRole("button", { name: "Close Lobby" })).toBeNull();

   act(() =>
      mocks.update?.({
         ...joinedLobby,
         seats: [
            { index: 0, status: "empty" },
            joinedLobby.seats[1],
            joinedLobby.seats[2],
            { ...joinedLobby.seats[3], host: true },
         ],
      })
   );

   expect(
      screen.getByRole("button", { name: "Close Lobby" })
   ).toBeInTheDocument();
   expect(
      screen.getByRole("button", { name: /Start Game/ })
   ).toBeInTheDocument();
   expect(screen.getAllByTitle("Host")).toHaveLength(1);
   expect(screen.getByTitle("Host").parentElement).toHaveTextContent("First");
   expect(mocks.connect).toHaveBeenCalledOnce();
});

it("lets the host leave the lobby without closing it for the group", async () => {
   renderLobby();
   await screen.findByDisplayValue("ABC123");
   act(() => mocks.session?.({ player_token: "host-token", seat_index: 0 }));

   await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Leave Lobby" }));
   });

   expect(mocks.leave).toHaveBeenCalledOnce();
   expect(mocks.close).not.toHaveBeenCalled();
   expect(localStorage.getItem(tokenKey)).toBeNull();
   expect(screen.queryByRole("button", { name: "Close Lobby" })).toBeNull();
});

it("preserves the host token after a rejected close so the host can retry", async () => {
   renderLobby();
   await screen.findByDisplayValue("ABC123");
   act(() => mocks.session?.({ player_token: "host-token", seat_index: 0 }));
   fireEvent.click(screen.getByRole("button", { name: "Close Lobby" }));
   act(() => mocks.error?.("Only the host can close the lobby"));

   expect(screen.getByRole("alert")).toHaveTextContent("Only the host");
   expect(localStorage.getItem(tokenKey)).toBe("host-token");
   fireEvent.click(screen.getByRole("button", { name: "Close Lobby" }));
   expect(mocks.close).toHaveBeenCalledTimes(2);
   expect(screen.queryByRole("alert")).toBeNull();
});

it("keeps the saved seat if the server cannot confirm leaving", async () => {
   renderLobby();
   await screen.findByDisplayValue("ABC123");
   act(() => mocks.session?.({ player_token: "host-token", seat_index: 0 }));
   mocks.leave.mockRejectedValueOnce(new Error("Couldn’t reach the lobby."));
   await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Leave Lobby" }));
   });
   expect(localStorage.getItem(tokenKey)).toBe("host-token");
   expect(
      screen.getByRole("button", { name: "Close Lobby" })
   ).toBeInTheDocument();
   expect(screen.getByText("Couldn’t reach the lobby.")).toBeInTheDocument();
});

it("waits for fresh confirmation after a connection drops without losing the token", async () => {
   renderLobby();
   await screen.findByDisplayValue("ABC123");
   act(() => mocks.session?.({ player_token: "host-token", seat_index: 0 }));
   act(() => mocks.disconnected?.());
   expect(screen.queryByRole("button", { name: "Close Lobby" })).toBeNull();
   expect(localStorage.getItem(tokenKey)).toBe("host-token");

   act(() => mocks.session?.({ player_token: "host-token", seat_index: 0 }));
   expect(
      screen.getByRole("button", { name: "Close Lobby" })
   ).toBeInTheDocument();
});

it("clears an invalid saved seat and lets the visitor join again", async () => {
   renderLobby();
   await screen.findByDisplayValue("ABC123");
   act(() => mocks.session?.({ player_token: null, seat_index: null }));

   expect(localStorage.getItem(tokenKey)).toBeNull();
   expect(screen.queryByRole("button", { name: "Close Lobby" })).toBeNull();
   expect(
      screen.getAllByRole("button", { name: /Select\s*Seat/ })
   ).toHaveLength(3);
});

it("keeps the existing connection when a seat is assigned", async () => {
   localStorage.removeItem(tokenKey);
   renderLobby();
   await screen.findByPlaceholderText("Your name");
   act(() => mocks.joined?.({ player_token: "guest-token", seat_index: 2 }));

   expect(localStorage.getItem(tokenKey)).toBe("guest-token");
   expect(mocks.connect).toHaveBeenCalledOnce();
   expect(mocks.disconnect).not.toHaveBeenCalled();
   expect(
      screen.getByRole("button", { name: "Leave Lobby" })
   ).toBeInTheDocument();
});

it("keeps newer socket state when the initial request arrives late", async () => {
   let finishRequest!: (result: { ok: true; data: LobbyState }) => void;
   mocks.getLobbyState.mockReturnValue(
      new Promise((resolve) => {
         finishRequest = resolve;
      })
   );
   renderLobby();
   act(() => {
      mocks.session?.({ player_token: "host-token", seat_index: 0 });
      mocks.update?.({
         ...lobby,
         seats: [
            { index: 0, status: "human", name: "Host", host: false },
            { index: 1, status: "human", name: "NewHost", host: true },
            { index: 2, status: "empty" },
            { index: 3, status: "empty" },
         ],
      });
   });
   await act(async () => finishRequest({ ok: true, data: lobby }));

   expect(screen.queryByRole("button", { name: "Close Lobby" })).toBeNull();
   expect(
      screen.getByRole("button", { name: "Leave Lobby" })
   ).toBeInTheDocument();
});

it("shows a finished lobby as closed instead of offering stale host controls", async () => {
   mocks.getLobbyState.mockResolvedValue({
      ok: true,
      data: { ...lobby, status: "finished" },
   });
   renderLobby();

   expect(
      await screen.findByText("Lobby has been closed.")
   ).toBeInTheDocument();
   expect(screen.queryByRole("button", { name: "Close Lobby" })).toBeNull();
});

it("stores only the recipient's own seat credentials from targeted game_started events", async () => {
   localStorage.setItem(tokenKey, "guest-token");
   renderLobby();
   await screen.findByDisplayValue("ABC123");
   act(() => mocks.session?.({ player_token: "guest-token", seat_index: 2 }));

   act(() =>
      mocks.started?.({
         game_id: "game-99",
         difficulty: "easy",
         seat_index: 2,
         player_token: "guest-token",
         seats: lobby.seats,
      })
   );

   expect(localStorage.getItem("hearts_mp_token_game-99")).toBe("guest-token");
   expect(localStorage.getItem("hearts_mp_seat_game-99")).toBe("2");
   expect(localStorage.getItem("hearts_mp_lobby_game-99")).toBe("ABC123");
   expect(localStorage.getItem(tokenKey)).toBeNull();
});

it("does not store multiplayer seat credentials when a visitor receives game_started without a seat", async () => {
   localStorage.removeItem(tokenKey);
   renderLobby();
   await screen.findByPlaceholderText("Your name");

   act(() =>
      mocks.started?.({
         game_id: "game-spec",
         difficulty: "easy",
         seat_index: null,
         player_token: null,
         seat_assignments: [],
         seats: lobby.seats,
      })
   );

   expect(localStorage.getItem("hearts_mp_token_game-spec")).toBeNull();
   expect(localStorage.getItem("hearts_mp_seat_game-spec")).toBeNull();
});

it("disables seat selection buttons while a join request is in flight and re-enables on error", async () => {
   localStorage.removeItem(tokenKey);
   renderLobby();
   const nameInput = await screen.findByPlaceholderText("Your name");
   fireEvent.change(nameInput, { target: { value: "Alice" } });

   const buttons = screen.getAllByRole("button", { name: /Select\s*Seat/ });
   expect(buttons).toHaveLength(3);

   fireEvent.click(buttons[0]);
   fireEvent.click(buttons[1]);

   expect(mocks.join).toHaveBeenCalledTimes(1);
   expect(mocks.join).toHaveBeenCalledWith("Alice", undefined, 1);
   for (const btn of screen.getAllByRole("button", { name: /Select\s*Seat/ })) {
      expect(btn).toBeDisabled();
   }

   // On server error, seat buttons re-enable so the visitor can choose another seat.
   act(() => mocks.error?.("Seat is already taken"));
   expect(screen.getByRole("alert")).toHaveTextContent("Seat is already taken");
   const retriedButtons = screen.getAllByRole("button", {
      name: /Select\s*Seat/,
   });
   for (const btn of retriedButtons) {
      expect(btn).toBeEnabled();
   }
   fireEvent.click(retriedButtons[1]);
   expect(mocks.join).toHaveBeenCalledTimes(2);
   expect(mocks.join).toHaveBeenLastCalledWith("Alice", undefined, 2);
});

it("allows visitors to replace bot seats in a Play Again waiting lobby", async () => {
   localStorage.removeItem(tokenKey);
   const playAgainLobby: LobbyState = {
      code: "ABC123",
      status: "waiting",
      game_id: null,
      seats: [
         { index: 0, status: "human", name: "Host", host: true },
         { index: 1, status: "human", name: "Bob", host: false },
         { index: 2, status: "ai", name: "Bot 1", icon: "robot" },
         { index: 3, status: "ai", name: "Bot 2", icon: "robot" },
      ],
   };
   mocks.getLobbyState.mockResolvedValue({ ok: true, data: playAgainLobby });
   renderLobby();

   const nameInput = await screen.findByPlaceholderText("Your name");
   expect(screen.queryByText("Lobby is full")).not.toBeInTheDocument();
   const buttons = screen.getAllByRole("button", { name: /Select\s*Seat/ });
   expect(buttons).toHaveLength(2);

   fireEvent.change(nameInput, { target: { value: "Carol" } });
   fireEvent.click(buttons[0]);
   expect(mocks.join).toHaveBeenCalledWith("Carol", undefined, 2);
});

it("shows Lobby is full only when all four seats are human", async () => {
   localStorage.removeItem(tokenKey);
   const fullHumanLobby: LobbyState = {
      code: "ABC123",
      status: "waiting",
      game_id: null,
      seats: [
         { index: 0, status: "human", name: "Host", host: true },
         { index: 1, status: "human", name: "Bob", host: false },
         { index: 2, status: "human", name: "Carol", host: false },
         { index: 3, status: "human", name: "Dave", host: false },
      ],
   };
   mocks.getLobbyState.mockResolvedValue({ ok: true, data: fullHumanLobby });
   renderLobby();

   expect(await screen.findByText("Lobby is full")).toBeInTheDocument();
   expect(screen.queryByPlaceholderText("Your name")).not.toBeInTheDocument();
   expect(
      screen.queryByRole("button", { name: /Select\s*Seat/ })
   ).not.toBeInTheDocument();
});
