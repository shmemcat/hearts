"""Tests for lobby management functions."""

import time
import pytest

from hearts_server.lobby import (
    create_lobby,
    get_lobby,
    join_lobby,
    leave_lobby,
    migrate_host,
    start_game,
    cleanup_expired,
    reset_store,
    _EXPIRY_SECONDS,
)


@pytest.fixture(autouse=True)
def clean_store():
    reset_store()
    yield
    reset_store()


class TestCreateLobby:
    def test_creates_with_host_at_seat_0(self):
        lobby = create_lobby("Alice")
        assert lobby.seats[0] is not None
        assert lobby.seats[0].name == "Alice"
        assert lobby.seats[0].player_token == lobby.host_token
        assert lobby.status == "waiting"

    def test_unique_6_char_code(self):
        lobby = create_lobby("Alice")
        assert len(lobby.code) == 6
        assert lobby.code.isalnum()

    def test_host_token_mapped(self):
        lobby = create_lobby("Alice")
        assert lobby.player_tokens[lobby.host_token] == 0

    def test_ai_fills_counter_clockwise(self):
        lobby = create_lobby("Host", num_ai=2)
        assert lobby.seats[3] is not None
        assert lobby.seats[3].is_ai
        assert lobby.seats[3].name == "Bot 1"
        assert lobby.seats[2] is not None
        assert lobby.seats[2].is_ai
        assert lobby.seats[2].name == "Bot 2"
        assert lobby.seats[1] is None

    def test_max_3_ai(self):
        lobby = create_lobby("Host", num_ai=5)
        ai_count = sum(1 for s in lobby.seats if s and s.is_ai)
        assert ai_count == 3


class TestJoinLobby:
    def test_guest_fills_clockwise(self):
        lobby = create_lobby("Host")
        idx, token = join_lobby(lobby.code, "Alice")
        assert idx == 1
        assert lobby.seats[1].name == "Alice"
        idx2, _ = join_lobby(lobby.code, "Bob")
        assert idx2 == 2

    def test_returns_seat_and_token(self):
        lobby = create_lobby("Host")
        idx, token = join_lobby(lobby.code, "Guest")
        assert isinstance(idx, int)
        assert isinstance(token, str)
        assert len(token) == 32  # uuid hex

    def test_guest_replaces_ai(self):
        lobby = create_lobby("Host", num_ai=3)
        idx, _ = join_lobby(lobby.code, "Human")
        assert idx == 1
        assert not lobby.seats[1].is_ai
        assert lobby.seats[1].name == "Human"

    def test_raises_for_full_lobby(self):
        lobby = create_lobby("Host")
        join_lobby(lobby.code, "A")
        join_lobby(lobby.code, "B")
        join_lobby(lobby.code, "C")
        with pytest.raises(ValueError, match="full"):
            join_lobby(lobby.code, "D")

    def test_seat_preference_selects_specific_seat(self):
        lobby = create_lobby("Host")
        idx, _ = join_lobby(lobby.code, "Alice", seat_preference=3)
        assert idx == 3
        assert lobby.seats[3].name == "Alice"

    def test_seat_preference_replaces_ai(self):
        lobby = create_lobby("Host", num_ai=2)
        idx, _ = join_lobby(lobby.code, "Alice", seat_preference=3)
        assert idx == 3
        assert lobby.seats[3].name == "Alice"
        assert not lobby.seats[3].is_ai

    def test_seat_preference_raises_for_taken_seat(self):
        lobby = create_lobby("Host")
        with pytest.raises(ValueError, match="Seat is already taken"):
            join_lobby(lobby.code, "Alice", seat_preference=0)
        join_lobby(lobby.code, "Alice", seat_preference=2)
        with pytest.raises(ValueError, match="already taken"):
            join_lobby(lobby.code, "Bob", seat_preference=2)

    def test_seat_preference_raises_for_invalid_number(self):
        lobby = create_lobby("Host")
        with pytest.raises(ValueError, match="Invalid seat number"):
            join_lobby(lobby.code, "Alice", seat_preference=-1)
        with pytest.raises(ValueError, match="Invalid seat number"):
            join_lobby(lobby.code, "Bob", seat_preference=4)
        with pytest.raises(ValueError, match="Invalid seat number"):
            join_lobby(lobby.code, "Carol", seat_preference=5)

    def test_seat_preference_zero_claims_empty_seat_after_host_leaves(self):
        lobby = create_lobby("Host")
        _, successor_token = join_lobby(lobby.code, "Alice", seat_preference=1)
        leave_lobby(lobby.code, lobby.host_token)
        assert lobby.seats[0] is None
        assert lobby.host_token == successor_token

        idx, bob_token = join_lobby(lobby.code, "Bob", seat_preference=0)
        assert idx == 0
        assert lobby.seats[0] is not None
        assert lobby.seats[0].name == "Bob"
        assert lobby.player_tokens[bob_token] == 0
        assert lobby.host_token == successor_token

    def test_auto_assign_claims_empty_seat_zero_when_other_seats_full(self):
        lobby = create_lobby("Host")
        _, a_token = join_lobby(lobby.code, "A")
        join_lobby(lobby.code, "B")
        join_lobby(lobby.code, "C")
        leave_lobby(lobby.code, lobby.host_token)
        assert lobby.seats[0] is None
        assert lobby.host_token == a_token

        idx, d_token = join_lobby(lobby.code, "D")
        assert idx == 0
        assert lobby.seats[0] is not None
        assert lobby.seats[0].name == "D"
        assert lobby.player_tokens[d_token] == 0

    def test_auto_assign_replaces_ai_in_seat_zero_when_other_seats_human(self):
        from hearts_server.lobby import Seat

        lobby = create_lobby("Host")
        join_lobby(lobby.code, "A")
        join_lobby(lobby.code, "B")
        join_lobby(lobby.code, "C")
        leave_lobby(lobby.code, lobby.host_token)
        lobby.seats[0] = Seat(name="Bot 1", is_ai=True, icon="robot")

        idx, _ = join_lobby(lobby.code, "D")
        assert idx == 0
        assert lobby.seats[0] is not None
        assert not lobby.seats[0].is_ai
        assert lobby.seats[0].name == "D"

    def test_raises_for_nonexistent_lobby(self):
        with pytest.raises(ValueError, match="not found"):
            join_lobby("ZZZZZZ", "Test")

    def test_raises_for_started_lobby(self):
        lobby = create_lobby("Host")
        start_game(lobby.code, "easy")
        with pytest.raises(ValueError, match="already started"):
            join_lobby(lobby.code, "Late")


class TestLeaveLobby:
    def test_removes_player(self):
        lobby = create_lobby("Host")
        _, token = join_lobby(lobby.code, "Guest")
        freed = leave_lobby(lobby.code, token)
        assert freed == 1
        assert lobby.seats[1] is None

    def test_clears_token_mapping(self):
        lobby = create_lobby("Host")
        _, token = join_lobby(lobby.code, "Guest")
        leave_lobby(lobby.code, token)
        assert token not in lobby.player_tokens

    def test_returns_none_for_unknown_token(self):
        lobby = create_lobby("Host")
        result = leave_lobby(lobby.code, "nonexistent_token")
        assert result is None

    def test_host_leave_triggers_migration(self):
        lobby = create_lobby("Host")
        _, guest_token = join_lobby(lobby.code, "Guest")
        leave_lobby(lobby.code, lobby.host_token)
        assert lobby.host_token == guest_token

    def test_returns_none_and_preserves_state_when_playing(self):
        lobby = create_lobby("Host")
        _, guest_token = join_lobby(lobby.code, "Guest")
        host_token = lobby.host_token
        start_game(lobby.code, "easy")

        assert leave_lobby(lobby.code, guest_token) is None
        assert leave_lobby(lobby.code, host_token) is None
        assert lobby.status == "playing"
        assert lobby.host_token == host_token
        assert lobby.player_tokens == {host_token: 0, guest_token: 1}
        assert lobby.seats[0] is not None and lobby.seats[0].player_token == host_token
        assert lobby.seats[1] is not None and lobby.seats[1].player_token == guest_token


class TestMigrateHost:
    def test_transfers_in_join_order_regardless_of_seat_choice(self):
        lobby = create_lobby("Host", num_ai=3)
        _, first = join_lobby(lobby.code, "First", seat_preference=3)
        _, second = join_lobby(lobby.code, "Second", seat_preference=1)
        _, third = join_lobby(lobby.code, "Third", seat_preference=2)

        for departing, successor in (
            (lobby.host_token, first),
            (first, second),
            (second, third),
        ):
            leave_lobby(lobby.code, departing)
            assert lobby.host_token == successor
            assert lobby.status == "waiting"

    def test_rejoining_player_goes_to_end_of_host_succession(self):
        lobby = create_lobby("Host")
        _, first = join_lobby(lobby.code, "First")
        _, second = join_lobby(lobby.code, "Second")
        leave_lobby(lobby.code, first)
        seat, returning = join_lobby(lobby.code, "Returning")
        assert seat == 1

        leave_lobby(lobby.code, lobby.host_token)
        assert lobby.host_token == second
        leave_lobby(lobby.code, second)
        assert lobby.host_token == returning

    def test_transfers_to_next_human(self):
        lobby = create_lobby("Host")
        _, guest_token = join_lobby(lobby.code, "Guest")
        old_host = lobby.host_token
        leave_lobby(lobby.code, old_host)
        assert lobby.host_token == guest_token

    def test_returns_new_host_token(self):
        lobby = create_lobby("Host")
        _, guest_token = join_lobby(lobby.code, "Guest")
        old_host = lobby.host_token
        lobby.seats[0] = None
        del lobby.player_tokens[old_host]
        new_token = migrate_host(lobby.code)
        assert new_token == guest_token

    def test_finishes_lobby_if_no_humans(self):
        lobby = create_lobby("Host", num_ai=3)
        lobby.seats[0] = None
        del lobby.player_tokens[lobby.host_token]
        result = migrate_host(lobby.code)
        assert result is None
        assert lobby.status == "finished"


class TestStartGame:
    def test_fills_empty_seats_with_bots(self):
        lobby = create_lobby("Host")
        join_lobby(lobby.code, "Guest")
        start_game(lobby.code, "easy")
        assert lobby.seats[2] is not None
        assert lobby.seats[2].is_ai
        assert lobby.seats[3] is not None
        assert lobby.seats[3].is_ai

    def test_marks_status_playing(self):
        lobby = create_lobby("Host")
        start_game(lobby.code, "easy")
        assert lobby.status == "playing"

    def test_returns_game_id(self):
        lobby = create_lobby("Host")
        game_id = start_game(lobby.code, "easy")
        assert isinstance(game_id, str)
        assert len(game_id) == 32
        assert lobby.game_id == game_id

    def test_raises_for_nonexistent(self):
        with pytest.raises(ValueError, match="not found"):
            start_game("ZZZZZZ", "easy")

    def test_raises_for_already_started(self):
        lobby = create_lobby("Host")
        start_game(lobby.code, "easy")
        with pytest.raises(ValueError, match="already started"):
            start_game(lobby.code, "easy")

    def test_assigns_unique_lowest_bot_names_around_existing_ai_seats(self):
        from hearts_server.lobby import Seat

        # Play Again scenario: human leaves seat 1 while Bot 1 & Bot 2 occupy seats 2 & 3.
        lobby = create_lobby("Host")
        lobby.seats[2] = Seat(name="Bot 1", is_ai=True, icon="robot")
        lobby.seats[3] = Seat(name="Bot 2", is_ai=True, icon="robot")
        start_game(lobby.code, "easy")

        bot_names = [s.name for s in lobby.seats if s and s.is_ai]
        assert len(bot_names) == len(set(bot_names)) == 3
        assert lobby.seats[1].name == "Bot 3"

        # create_lobby with num_ai=1 puts Bot 1 in seat 3; starting fills seats 1 & 2 uniquely.
        lobby2 = create_lobby("Host", num_ai=1)
        start_game(lobby2.code, "easy")
        bot_names2 = [s.name for s in lobby2.seats if s and s.is_ai]
        assert len(bot_names2) == len(set(bot_names2)) == 3
        assert set(bot_names2) == {"Bot 1", "Bot 2", "Bot 3"}

        # Existing Bot 2 in seat 2 -> empty seats 1 & 3 pick lowest unused: Bot 1, Bot 3.
        lobby3 = create_lobby("Host")
        lobby3.seats[2] = Seat(name="Bot 2", is_ai=True, icon="robot")
        start_game(lobby3.code, "easy")
        assert lobby3.seats[1].name == "Bot 1"
        assert lobby3.seats[2].name == "Bot 2"
        assert lobby3.seats[3].name == "Bot 3"


class TestExpiration:
    def test_occupied_lobby_survives_inactivity(self):
        lobby = create_lobby("Host")
        lobby.last_activity = time.time() - _EXPIRY_SECONDS - 1
        assert get_lobby(lobby.code) is lobby

    def test_cleanup_expired_preserves_occupied_lobbies(self):
        lobby = create_lobby("Host")
        code = lobby.code
        lobby.last_activity = time.time() - _EXPIRY_SECONDS - 1
        cleanup_expired()
        assert get_lobby(code) is lobby

    def test_active_lobby_not_expired(self):
        lobby = create_lobby("Host")
        lobby.last_activity = time.time()
        assert get_lobby(lobby.code) is not None


class TestToDict:
    def test_host_marker_follows_the_successor(self):
        lobby = create_lobby("Host")
        _, successor = join_lobby(lobby.code, "First", seat_preference=3)
        join_lobby(lobby.code, "Later", seat_preference=1)
        assert [s["index"] for s in lobby.to_dict()["seats"] if s.get("host")] == [0]

        leave_lobby(lobby.code, lobby.host_token)

        assert lobby.host_token == successor
        assert [s["index"] for s in lobby.to_dict()["seats"] if s.get("host")] == [3]

    def test_serializes_lobby(self):
        lobby = create_lobby("Host", num_ai=1)
        join_lobby(lobby.code, "Guest")
        d = lobby.to_dict()
        assert d["code"] == lobby.code
        assert d["status"] == "waiting"
        assert len(d["seats"]) == 4
        assert d["seats"][0]["status"] == "human"
        assert d["seats"][0]["name"] == "Host"

    def test_empty_seats_shown(self):
        lobby = create_lobby("Host")
        d = lobby.to_dict()
        assert d["seats"][1]["status"] == "empty"
        assert d["seats"][2]["status"] == "empty"

    def test_ai_seats_shown(self):
        lobby = create_lobby("Host", num_ai=1)
        d = lobby.to_dict()
        assert d["seats"][3]["status"] == "ai"
        assert d["seats"][3]["name"] == "Bot 1"

    def test_no_raw_player_tokens_exposed(self):
        lobby = create_lobby("Host")
        join_lobby(lobby.code, "Guest")
        d = lobby.to_dict()
        for seat in d["seats"]:
            assert "player_token" not in seat
