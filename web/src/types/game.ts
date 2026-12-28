/**
 * Types for the game API: state from GET /games/:id and bodies for start/pass/play.
 */

export type GamePhase = "passing" | "playing";
export type PassDirection = "left" | "right" | "across" | "none";

export type GamePlayer = {
   name: string;
   score: number;
   card_count: number;
   icon?: string;
   host?: boolean;
   conceded?: boolean;
};

export type CurrentTrickSlot = {
   player_index: number;
   card: string;
} | null;

export type SpectatorUser = {
   name: string;
   icon: string;
   you?: boolean;
};

export type SpectatorSummary = {
   users: SpectatorUser[];
   guestCount: number;
};

/** Response from GET /games/:id and from POST pass / POST play */
export type GameState = {
   phase: GamePhase;
   round: number;
   pass_direction: PassDirection;
   players: GamePlayer[];
   human_hand: string[];
   legal_plays: string[];
   current_trick: CurrentTrickSlot[];
   whose_turn: number;
   hearts_broken: boolean;
   game_over: boolean;
   winner_index: number | null;
   human_moon_shots: number;
   human_hearts_broken: number;
   difficulty?: string;
   /** Multiplayer-only: the player's hand (alias for human_hand) */
   my_hand?: string[];
   /** Multiplayer-only: this player's seat index (null for spectators) */
   my_seat?: number | null;
   /** Multiplayer-only: current host seat index */
   host_seat?: number | null;
   /** Multiplayer-only: whether this player is the current host */
   is_host?: boolean;
   /** Multiplayer-only: whether the pass has been submitted */
   pass_submitted?: boolean;
   /** Multiplayer-only: live spectator summary */
   spectators?: SpectatorSummary;
   /** Whether a round just ended (used by WS state events) */
   round_just_ended?: boolean;
};

/** Response from POST /games/start */
export type StartGameResponse = {
   game_id: string;
};

/** Body for POST /games/start (optional) */
export type StartGameBody = {
   player_name?: string;
   difficulty?: string;
};

/** Body for POST /games/:id/pass */
export type SubmitPassBody = {
   cards: [string, string, string];
};

/** Body for POST /games/:id/play */
export type SubmitPlayBody = {
   card: string;
};

/** One play in the sequence (human then AIs) after a submit_play. */
export type PlayEvent = {
   player_index: number;
   card: string;
};

/** POST /games/:id/play response includes state plus animation hints. */
export type PlayResponse = GameState & {
   intermediate_plays?: PlayEvent[];
   round_just_ended?: boolean;
};
