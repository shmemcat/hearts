import { useTurnIndicator } from "@/context/TurnSoundContext";
import { Helmet } from "react-helmet-async";
import { Link, useSearchParams, useNavigate } from "react-router-dom";
import { useCallback, useEffect, useRef, useState } from "react";

import { Button } from "@/components/Buttons";
import {
   ConcedeButton,
   ConcedeModal,
   GameOverBlock,
   GameSeat,
   Hand,
   HeartIcon,
   InfoButton,
   InfoModal,
   InfoPill,
   MobileGameTable,
   PhaseHint,
   RoundSummaryOverlay,
   ShootTheMoonOverlay,
   SpectatorsBox,
   Trick,
   PlayerIcon,
} from "@/components/game";
import type { ShootTheMoonData } from "@/components/game/ShootTheMoonOverlay";
import { triggerLogoFadeOut } from "@/components/Navbar";
import { PageLayout, ButtonGroup } from "@/components/ui";
import { usePlayQueue, type QueueItem } from "@/hooks/usePlayQueue";
import {
   connectMulti,
   disconnect as disconnectMulti,
   sendPlay as sendMultiPlay,
   sendPass as sendMultiPass,
   sendConcede as sendMultiConcede,
   sendRequestState as sendMultiRequestState,
   onState as onMultiState,
   onPlay as onMultiPlay,
   onTrickComplete as onMultiTrickComplete,
   onPassReceived as onMultiPassReceived,
   onPlayerConceded as onMultiPlayerConceded,
   onGameTerminated as onMultiGameTerminated,
   onGameOver as onMultiGameOver,
   onError as onMultiError,
   onAchievementsUnlocked as onMultiAchievementsUnlocked,
   onPlayAgainStarted as onMultiPlayAgainStarted,
   onHostChanged as onMultiHostChanged,
   onSpectatorsUpdated as onMultiSpectatorsUpdated,
   onDisconnect as onMultiDisconnect,
} from "@/lib/multiplayerSocket";
import { COOKIE_SESSION } from "@/lib/sharedAccount";
import { reorderSlotsForTableLayout, getShortName } from "@/lib/playUtils";
import type {
   CurrentTrickSlot,
   GameState,
   PlayEvent,
   SpectatorSummary,
} from "@/types/game";
import {
   PLAY_PAGE_LAYOUT_CLASS,
   ROUND_BANNER_MS,
   DEAL_HAND_MS,
   PASS_EXIT_MS,
   NO_PASS_HOLD_MS,
   BADGE_LINGER_MS,
} from "@/lib/constants";
import { useIsMobile } from "@/hooks/useIsMobile";
import { useAuth } from "@/context/AuthContext";
import { useSound } from "@/context/SoundContext";
import { useToast } from "@/context/ToastContext";
import { resolveUnlockId } from "@/lib/achievements";
import { recordGameStats, unlockAchievement } from "@/lib/gameApi";
import { leaveLobby } from "@/lib/lobbySocket";
import { FontAwesomeIcon } from "@fortawesome/react-fontawesome";
import handStyles from "@/components/game/Hand.module.css";
import styles from "@/styles/play.module.css";

const MP_TOKEN_KEY = (gameId: string) => `hearts_mp_token_${gameId}`;
const MP_SEAT_KEY = (gameId: string) => `hearts_mp_seat_${gameId}`;
const MP_LOBBY_KEY = (gameId: string) => `hearts_mp_lobby_${gameId}`;
const LOBBY_TOKEN_KEY = (code: string) => `hearts_lobby_token_${code}`;

function buildTrickSlots(currentTrick: CurrentTrickSlot[]): {
   slots: CurrentTrickSlot[];
   plays: PlayEvent[];
} {
   const slots: CurrentTrickSlot[] = [null, null, null, null];
   const plays: PlayEvent[] = [];
   for (const s of currentTrick) {
      if (
         s &&
         typeof s.player_index === "number" &&
         s.player_index >= 0 &&
         s.player_index < 4
      ) {
         slots[s.player_index] = s;
         plays.push(s);
      }
   }
   return { slots, plays };
}

export default function MultiPlayPage() {
   const [searchParams] = useSearchParams();
   const gameId = searchParams.get("game_id") ?? "";
   return <MultiplayerGame key={gameId} gameId={gameId} />;
}

function MultiplayerGame({ gameId }: { gameId: string }) {
   const isMobile = useIsMobile();
   const { token: jwtToken, status: authStatus } = useAuth();
   const socketAuthToken =
      jwtToken && jwtToken !== COOKIE_SESSION ? jwtToken : null;
   const { play: playSound } = useSound();
   const { addToast } = useToast();
   const navigate = useNavigate();

   const [playerToken] = useState<string | null>(() =>
      gameId ? localStorage.getItem(MP_TOKEN_KEY(gameId)) : null
   );
   const [savedSeat] = useState<string | null>(() =>
      gameId ? localStorage.getItem(MP_SEAT_KEY(gameId)) : null
   );
   const [lobbyCode] = useState<string | null>(() =>
      gameId ? localStorage.getItem(MP_LOBBY_KEY(gameId)) : null
   );
   const isSpectator = !playerToken;

   // ── Core UI state ──────────────────────────────────────────────────
   const [loading, setLoading] = useState(true);
   const [state, setState] = useState<GameState | null>(null);
   const [error, setError] = useState<string | null>(null);
   const [hostSeatOverride, setHostSeatOverride] = useState<number | null>(
      null
   );
   const [spectators, setSpectators] = useState<SpectatorSummary>({
      users: [],
      guestCount: 0,
   });
   useEffect(() => {
      setHostSeatOverride(null);
      setSpectators({ users: [], guestCount: 0 });
   }, [gameId]);
   const [leavingLobby, setLeavingLobby] = useState(false);
   const [leaveError, setLeaveError] = useState<string | null>(null);
   const handleLeaveLobby = async () => {
      if (leavingLobby) return;
      setLeavingLobby(true);
      setLeaveError(null);
      try {
         if (lobbyCode && playerToken) await leaveLobby(lobbyCode, playerToken);
         leftLobbyRef.current = true;
         localStorage.removeItem(MP_TOKEN_KEY(gameId));
         localStorage.removeItem(MP_SEAT_KEY(gameId));
         localStorage.removeItem(MP_LOBBY_KEY(gameId));
         if (lobbyCode) localStorage.removeItem(LOBBY_TOKEN_KEY(lobbyCode));
         navigate("/play");
      } catch (error) {
         setLeaveError(
            error instanceof Error
               ? error.message
               : "Could not leave the lobby."
         );
         setLeavingLobby(false);
      }
   };
   const [infoModalOpen, setInfoModalOpen] = useState(false);
   const [concedeModalOpen, setConcedeModalOpen] = useState(false);
   const [conceded, setConceded] = useState(false);
   const [idleKicked, setIdleKicked] = useState(false);
   const [terminated, setTerminated] = useState(false);
   const [passSelection, setPassSelection] = useState<Set<string>>(new Set());
   const [passSubmitted, setPassSubmitted] = useState(false);
   const [roundSummary, setRoundSummary] = useState<{
      deltas: number[];
      round: number;
      players: { name: string; score: number; icon?: string }[];
   } | null>(null);
   const [shootTheMoon, setShootTheMoon] = useState<ShootTheMoonData | null>(
      null
   );
   const [heartsPerPlayer, setHeartsPerPlayer] = useState<number[]>([
      0, 0, 0, 0,
   ]);
   const [heartsVisuallyBroken, setHeartsVisuallyBroken] = useState(false);
   const [noPassHold, setNoPassHold] = useState(false);
   const [roundBanner, setRoundBanner] = useState<{ round: number } | null>(
      null
   );
   const [dealingHand, setDealingHand] = useState(false);
   const [roundEndHold, setRoundEndHold] = useState(false);
   const [roundFinished, setRoundFinished] = useState(false);
   const [passTransition, setPassTransition] = useState<{
      phase: "exiting" | "gap" | "entering";
      displayHand: string[];
      exitingCodes?: Set<string>;
      exitDir?: "left" | "right" | "up";
      enteringCodes?: Set<string>;
      enterDir?: "left" | "right" | "above";
   } | null>(null);
   const [nudgeShake, setNudgeShake] = useState(false);
   const [nudgeResetKey, setNudgeResetKey] = useState(0);

   const liveSeat: number | null =
      state?.my_seat ?? (savedSeat != null ? parseInt(savedSeat, 10) : null);

   // ── Refs ─────────────────────────────────────────────────────────
   const pendingStateRef = useRef<GameState | null>(null);
   const lastHumanCardRef = useRef<string | null>(null);
   const playInFlightRef = useRef(false);
   const concedeInFlightRef = useRef(false);
   const stateRef = useRef(state);
   stateRef.current = state;
   const mySeatRef = useRef(liveSeat);
   if (liveSeat != null) mySeatRef.current = liveSeat;

   const mySeat = mySeatRef.current;
   const loadingRef = useRef(loading);
   loadingRef.current = loading;
   const prevScoresRef = useRef<number[]>([0, 0, 0, 0]);
   const moonOverlayActiveRef = useRef(false);
   const midRoundMoonShownRef = useRef(false);
   const moonAdjustmentRef = useRef<number[]>([0, 0, 0, 0]);
   const passedCardsRef = useRef<Set<string> | null>(null);
   const prePassHandRef = useRef<string[] | null>(null);
   const passExitDirRef = useRef<"left" | "right" | "up">("left");
   const passEnterDirRef = useRef<"left" | "right" | "above">("right");
   const passExitStartRef = useRef<number>(0);
   const roundEndStateRef = useRef<GameState | null>(null);
   const lastSocketEventRef = useRef<number>(0);
   const concededRef = useRef(conceded);
   concededRef.current = conceded;
   const terminatedRef = useRef(terminated);
   terminatedRef.current = terminated;
   const playerTokenRef = useRef(playerToken);
   playerTokenRef.current = playerToken;
   const lobbyCodeRef = useRef(lobbyCode);
   lobbyCodeRef.current = lobbyCode;
   const leftLobbyRef = useRef(false);
   const pendingRoundEndsRef = useRef<
      { preEvents: QueueItem[]; roundEndState: GameState }[]
   >([]);
   const visualHoldRef = useRef(false);
   visualHoldRef.current = !!(
      roundBanner ||
      dealingHand ||
      noPassHold ||
      passTransition ||
      roundSummary ||
      roundEndHold ||
      shootTheMoon
   );
   const animationHoldRef = useRef(false);
   animationHoldRef.current = !!(
      roundBanner ||
      dealingHand ||
      noPassHold ||
      roundSummary ||
      roundEndHold ||
      shootTheMoon ||
      pendingRoundEndsRef.current.length > 0
   );
   const passTransitionRef = useRef(passTransition);
   passTransitionRef.current = passTransition;
   const passTimersRef = useRef<ReturnType<typeof setTimeout>[]>([]);
   const optimisticPlayRef = useRef<{
      prevState: GameState;
      seat: number;
      card: string;
   } | null>(null);
   const eventBufferRef = useRef<QueueItem[]>([]);

   const clearPassTimers = useCallback(() => {
      for (const t of passTimersRef.current) {
         clearTimeout(t);
      }
      passTimersRef.current = [];
   }, []);

   const clearPassTransitionState = useCallback(() => {
      clearPassTimers();
      passTransitionRef.current = null;
      setPassTransition(null);
      passedCardsRef.current = null;
      prePassHandRef.current = null;
   }, [clearPassTimers]);

   useEffect(() => () => clearPassTimers(), [clearPassTimers]);

   // ── Premove ───────────────────────────────────────────────────────
   const [premoveCard, setPremoveCardState] = useState<string | null>(null);
   const premoveCardRef = useRef<string | null>(null);
   const setPremoveCard = useCallback((code: string | null) => {
      premoveCardRef.current = code;
      setPremoveCardState(code);
   }, []);

   // ── Play queue (animation) ────────────────────────────────────────
   const applyPendingState = useCallback(() => {
      const nextRoundEnd = pendingRoundEndsRef.current[0];
      let pending: GameState | null = null;
      if (nextRoundEnd) {
         if (visualHoldRef.current || passTransitionRef.current) {
            return;
         }
         if (nextRoundEnd.preEvents.length > 0) {
            const preEvents = nextRoundEnd.preEvents.splice(0);
            for (const item of preEvents) {
               enqueueRef.current(item);
            }
            return;
         }
         if (moonOverlayActiveRef.current) {
            return;
         }
         pendingRoundEndsRef.current.shift();
         pending = nextRoundEnd.roundEndState;
      } else {
         pending = pendingStateRef.current;
         if (!pending) return;
         pendingStateRef.current = null;
      }

      if (pending.round_just_ended) {
         roundEndStateRef.current = pending;
         const deltas = pending.players.map(
            (p: { score: number }, i: number) =>
               p.score - prevScoresRef.current[i]
         );
         prevScoresRef.current = pending.players.map(
            (p: { score: number }) => p.score
         );
         const currentRound = stateRef.current?.round ?? 1;
         const roundPlayers = pending.players.map(
            (p: { name: string; score: number; icon?: string }) => ({
               name: p.name,
               score: p.score,
               icon: p.icon,
            })
         );

         // Hold briefly so the last trick's heart-delta badge is visible
         // before the round summary modal covers the table.
         setRoundEndHold(true);
         visualHoldRef.current = true;
         animationHoldRef.current = true;

         setTimeout(() => {
            if (midRoundMoonShownRef.current) {
               midRoundMoonShownRef.current = false;
               setShootTheMoon(null);
            } else {
               const zeroCount = deltas.filter((d: number) => d === 0).length;
               const twentySixCount = deltas.filter(
                  (d: number) => d === 26
               ).length;
               if (zeroCount === 1 && twentySixCount === 3) {
                  const shooterIdx = deltas.indexOf(0);
                  moonOverlayActiveRef.current = true;
                  setShootTheMoon({
                     shooterIndex: shooterIdx,
                     deltas,
                     round: currentRound,
                     players: roundPlayers,
                  });
               } else {
                  setShootTheMoon(null);
               }
            }

            setRoundSummary({
               deltas,
               round: currentRound,
               players: roundPlayers,
            });
            setRoundEndHold(false);
         }, BADGE_LINGER_MS);

         return;
      }

      // If we just submitted a pass and the new state has our post-pass hand,
      // run the pass enter animation before applying state.
      const passedSet = passedCardsRef.current;
      const oldHand = prePassHandRef.current;
      const newHand = pending.my_hand ?? pending.human_hand ?? [];

      if (
         pending.phase === "playing" &&
         passedSet &&
         oldHand &&
         newHand.length > 0 &&
         !Array.from(passedSet).some((c: string) => newHand.includes(c))
      ) {
         clearPassTimers();
         passedCardsRef.current = null;
         prePassHandRef.current = null;

         const remainingHand = oldHand.filter((c) => !passedSet.has(c));
         const remainingSet = new Set(remainingHand);
         const received = newHand.filter((c: string) => !remainingSet.has(c));
         const receivedSet = new Set(received);

         // Apply state immediately so trick area / turn indicators stay current.
         // The Hand component uses passTransition.displayHand during animation,
         // so the visual pass animation still works independently of game state.
         setState(pending);
         prevScoresRef.current = pending.players.map(
            (p: { score: number }) => p.score
         );
         setPassSubmitted(pending.pass_submitted ?? false);

         const elapsed = Date.now() - passExitStartRef.current;
         const exitRemaining = Math.max(0, PASS_EXIT_MS - elapsed);

         const runGapAndEnter = () => {
            const gapTransition = {
               phase: "gap" as const,
               displayHand: remainingHand,
            };
            passTransitionRef.current = gapTransition;
            setPassTransition(gapTransition);

            const enterTimer = setTimeout(() => {
               const enterTransition = {
                  phase: "entering" as const,
                  displayHand: newHand,
                  enteringCodes: receivedSet,
                  enterDir: passEnterDirRef.current,
               };
               passTransitionRef.current = enterTransition;
               setPassTransition(enterTransition);

               const finishTimer = setTimeout(() => {
                  passTransitionRef.current = null;
                  setPassTransition(null);
               }, 1600);
               passTimersRef.current.push(finishTimer);
            }, 500);
            passTimersRef.current.push(enterTimer);
         };

         if (exitRemaining > 0) {
            passTimersRef.current.push(
               setTimeout(runGapAndEnter, exitRemaining)
            );
         } else {
            runGapAndEnter();
         }
         return;
      }

      // Authoritative pass-phase reset (e.g. rejected pass or reconnect):
      // never swallow state with pass_submitted=false behind a stale transition.
      if (
         pending.phase === "passing" &&
         !pending.pass_submitted &&
         (passTransitionRef.current || passedCardsRef.current)
      ) {
         clearPassTransitionState();
      }

      // Defer state during an active pass transition so bot plays can
      // animate before legal-play highlighting appears.
      if (passTransitionRef.current) {
         pendingStateRef.current = pending;
         return;
      }

      // Never downgrade from a personalized game-over state to a spectator one.
      if (
         stateRef.current?.game_over &&
         stateRef.current.my_seat != null &&
         pending.game_over &&
         pending.my_seat == null
      ) {
         return;
      }

      setState(pending);
      prevScoresRef.current = pending.players.map(
         (p: { score: number }) => p.score
      );
      setPassSubmitted(pending.pass_submitted ?? false);

      if (pending.phase === "passing") {
         resetRef.current();
      } else if (
         pending.phase === "playing" &&
         Array.isArray(pending.current_trick) &&
         eventBufferRef.current.length === 0 &&
         pendingRoundEndsRef.current.length === 0
      ) {
         const { slots, plays } = buildTrickSlots(pending.current_trick);
         setSlotsRef.current(slots, plays);
      }
   }, [clearPassTimers, clearPassTransitionState]);

   const applyPendingRef = useRef(applyPendingState);
   applyPendingRef.current = applyPendingState;

   const onIdle = useCallback(() => {
      applyPendingRef.current();
   }, []);

   const {
      displaySlots,
      busy,
      currentTurn,
      trickResult,
      collectTarget,
      enqueue,
      showImmediately,
      revertImmediate,
      setSlots,
      reset,
      isActive,
   } = usePlayQueue({ onIdle, humanSeat: mySeat });

   const resetRef = useRef(reset);
   resetRef.current = reset;
   const setSlotsRef = useRef(setSlots);
   setSlotsRef.current = setSlots;
   const enqueueRef = useRef(enqueue);
   enqueueRef.current = enqueue;

   // Keep the final-trick hint after the collection animation clears its cards.
   const myHandEmpty = (state?.my_hand ?? state?.human_hand ?? []).length === 0;
   useEffect(() => {
      if (
         state?.phase === "playing" &&
         myHandEmpty &&
         displaySlots.every((slot) => slot?.card)
      ) {
         setRoundFinished(true);
      }
   }, [state?.phase, myHandEmpty, displaySlots]);

   // ── WebSocket connect / disconnect ─────────────────────────────────
   useEffect(() => {
      if (!gameId || authStatus === "loading") return;
      connectMulti(gameId, playerToken, socketAuthToken);

      const retryTimer = setTimeout(() => {
         if (loadingRef.current) {
            sendMultiRequestState();
         }
      }, 3000);

      return () => {
         clearTimeout(retryTimer);
         playInFlightRef.current = false;
         concedeInFlightRef.current = false;
         disconnectMulti();
      };
   }, [gameId, playerToken, socketAuthToken, authStatus]);

   // ── WebSocket subscriptions ────────────────────────────────────────
   useEffect(() => {
      if (!gameId) return;

      const unsubState = onMultiState((data: GameState) => {
         lastSocketEventRef.current = Date.now();
         playInFlightRef.current = false;
         optimisticPlayRef.current = null;
         setError(null);
         const seat = mySeatRef.current;
         if (
            !isSpectator &&
            !concededRef.current &&
            seat !== null &&
            data.my_seat === null &&
            data.players[seat]?.conceded === true
         ) {
            concededRef.current = true;
            setConceded(true);
            setConcedeModalOpen(false);
            localStorage.removeItem(MP_TOKEN_KEY(gameId));
            localStorage.removeItem(MP_SEAT_KEY(gameId));
         }
         if (data.host_seat !== undefined) {
            setHostSeatOverride(null);
         }
         if (data.spectators) {
            setSpectators(data.spectators);
         }
         if (loadingRef.current) {
            setLoading(false);
            setState(data);
            prevScoresRef.current = data.players.map(
               (p: { score: number }) => p.score
            );
            setPassSubmitted(data.pass_submitted ?? false);
            if (data.phase === "playing" && data.current_trick) {
               const { slots, plays } = buildTrickSlots(data.current_trick);
               setSlots(slots, plays);
            }
            setRoundBanner({ round: data.round });
            visualHoldRef.current = true;
            animationHoldRef.current = true;
            return;
         }
         if (data.round_just_ended) {
            if (roundEndStateRef.current?.round === data.round) {
               roundEndStateRef.current = data;
            } else {
               const existing = pendingRoundEndsRef.current.find(
                  (entry) => entry.roundEndState.round === data.round
               );
               if (existing) {
                  existing.roundEndState = data;
               } else {
                  pendingRoundEndsRef.current.push({
                     preEvents: eventBufferRef.current.splice(0),
                     roundEndState: data,
                  });
               }
            }
            animationHoldRef.current = true;
            const head = pendingRoundEndsRef.current[0];
            if (
               head &&
               !isActive() &&
               !visualHoldRef.current &&
               !passTransitionRef.current &&
               head.preEvents.length === 0
            ) {
               applyPendingRef.current();
            }
         } else {
            // Don't let a spectator-reconnect state (my_seat=null) overwrite
            // a pending personalized game-over state that has valid my_seat.
            const existing = pendingStateRef.current;
            if (
               existing?.game_over &&
               existing.my_seat != null &&
               data.game_over &&
               data.my_seat == null
            ) {
               return;
            }
            pendingStateRef.current = data;
            if (
               !isActive() &&
               !animationHoldRef.current &&
               eventBufferRef.current.length === 0 &&
               pendingRoundEndsRef.current.length === 0
            ) {
               applyPendingRef.current();
            }
         }
      });

      const unsubPlay = onMultiPlay((ev: PlayEvent) => {
         lastSocketEventRef.current = Date.now();
         const seat = mySeatRef.current;
         const isOwnEcho =
            seat !== null &&
            ev.player_index === seat &&
            ev.card === lastHumanCardRef.current;
         if (isOwnEcho) {
            lastHumanCardRef.current = null;
            optimisticPlayRef.current = null;
            return;
         }
         if (animationHoldRef.current || passTransitionRef.current) {
            eventBufferRef.current.push({ type: "play", event: ev });
         } else {
            enqueue({ type: "play", event: ev });
         }
      });

      const unsubTrick = onMultiTrickComplete(() => {
         lastSocketEventRef.current = Date.now();
         if (animationHoldRef.current || passTransitionRef.current) {
            eventBufferRef.current.push({ type: "trick_complete" });
         } else {
            enqueue({ type: "trick_complete" });
         }
      });

      const unsubPassReceived = onMultiPassReceived(() => {
         setPassSubmitted(true);
      });

      const unsubConceded = onMultiPlayerConceded((data) => {
         const seat = mySeatRef.current;
         if (seat !== null && data.seat_index === seat) {
            concededRef.current = true;
            setConceded(true);
            setConcedeModalOpen(false);
            if (data.reason === "idle") {
               setIdleKicked(true);
               // Don't remove localStorage here -- playerToken is a dependency
               // of the connect effect, so changing it would trigger a socket
               // reconnect and drop the game_terminated event that follows.
               // The game_terminated handler handles localStorage cleanup.
            } else {
               localStorage.removeItem(MP_TOKEN_KEY(gameId));
               localStorage.removeItem(MP_SEAT_KEY(gameId));
            }
         }
      });

      const unsubTerminated = onMultiGameTerminated(() => {
         playInFlightRef.current = false;
         setTerminated(true);
         localStorage.removeItem(MP_TOKEN_KEY(gameId));
         localStorage.removeItem(MP_SEAT_KEY(gameId));
      });

      const unsubGameOver = onMultiGameOver((data: GameState) => {
         playInFlightRef.current = false;
         if (data.host_seat !== undefined) {
            setHostSeatOverride(null);
         }
         if (data.spectators) {
            setSpectators(data.spectators);
         }
         if (!pendingStateRef.current) {
            const current = stateRef.current;
            pendingStateRef.current =
               current && data.my_seat == null && current.my_seat != null
                  ? {
                       ...data,
                       my_seat: current.my_seat,
                       is_host: data.is_host ?? current.is_host,
                       host_seat: data.host_seat ?? current.host_seat,
                       players: data.players.map((p, i) => ({
                          ...p,
                          host: p.host ?? current.players[i]?.host,
                       })),
                    }
                  : data;
         }
         if (
            !isActive() &&
            !animationHoldRef.current &&
            eventBufferRef.current.length === 0 &&
            pendingRoundEndsRef.current.length === 0
         ) {
            applyPendingRef.current();
         }
         const token = playerTokenRef.current;
         const lobby = lobbyCodeRef.current;
         if (
            token &&
            lobby &&
            !concededRef.current &&
            !terminatedRef.current &&
            !leftLobbyRef.current &&
            !isSpectator
         ) {
            localStorage.setItem(LOBBY_TOKEN_KEY(lobby), token);
         }
         // Token cleanup is handled by the statsCleanup effect so we
         // don't trigger a spectator reconnect before stats are recorded.
      });

      const unsubError = onMultiError((msg: string) => {
         playInFlightRef.current = false;
         lastHumanCardRef.current = null;
         const opt = optimisticPlayRef.current;
         if (opt) {
            optimisticPlayRef.current = null;
            revertImmediate(opt.seat, opt.card);
            setState(opt.prevState);
         }
         if (
            stateRef.current?.phase === "passing" ||
            passTransitionRef.current?.phase === "exiting" ||
            passedCardsRef.current
         ) {
            clearPassTransitionState();
            setPassSubmitted(stateRef.current?.pass_submitted ?? false);
         }
         setError(msg);
         if (loadingRef.current) {
            setLoading(false);
         } else {
            sendMultiRequestState();
         }
      });

      const unsubHostChanged = onMultiHostChanged((data) => {
         setHostSeatOverride(data.host_seat);
      });

      const unsubSpectators = onMultiSpectatorsUpdated((data) => {
         if (data?.spectators) {
            setSpectators(data.spectators);
         }
      });

      const unsubDisconnect = onMultiDisconnect(() => {
         playInFlightRef.current = false;
         concedeInFlightRef.current = false;
         lastHumanCardRef.current = null;
         optimisticPlayRef.current = null;
         if (
            stateRef.current?.phase === "passing" ||
            passTransitionRef.current?.phase === "exiting"
         ) {
            clearPassTransitionState();
            setPassSubmitted(stateRef.current?.pass_submitted ?? false);
         }
      });

      const unsubAchievements = onMultiAchievementsUnlocked((data) => {
         const { newly_unlocked } = data;
         for (const unlockId of newly_unlocked) {
            const info = resolveUnlockId(unlockId);
            if (info) {
               addToast({
                  achievementId: unlockId,
                  name: info.name,
                  icon: <FontAwesomeIcon icon={info.def.icon} />,
                  tier: info.tier,
               });
            }
         }
      });

      const unsubPlayAgain = onMultiPlayAgainStarted((event) => {
         const newGameId = event.game_id;
         const token = event.player_token ?? playerToken;
         if (token && lobbyCode) {
            const seatIndex =
               event.seat_index ??
               event.seat_assignments?.find((a) => a.player_token === token)
                  ?.seat_index;
            if (seatIndex != null) {
               localStorage.setItem(MP_TOKEN_KEY(newGameId), token);
               localStorage.setItem(MP_SEAT_KEY(newGameId), String(seatIndex));
               localStorage.setItem(MP_LOBBY_KEY(newGameId), lobbyCode);
               localStorage.setItem(LOBBY_TOKEN_KEY(lobbyCode), token);
               navigate(
                  `/game/multi-play?game_id=${encodeURIComponent(newGameId)}`
               );
            }
         }
      });

      return () => {
         unsubState();
         unsubPlay();
         unsubTrick();
         unsubPassReceived();
         unsubConceded();
         unsubTerminated();
         unsubGameOver();
         unsubError();
         unsubHostChanged();
         unsubSpectators();
         unsubDisconnect();
         unsubAchievements();
         unsubPlayAgain();
      };
   }, [
      gameId,
      enqueue,
      isActive,
      revertImmediate,
      setSlots,
      clearPassTransitionState,
      addToast,
      navigate,
      playerToken,
      lobbyCode,
      isSpectator,
   ]);

   // ── Watchdog: nudge server if game appears stuck ──────────────────
   useEffect(() => {
      if (!gameId) return;
      const STALL_THRESHOLD_MS = 10_000;
      const CHECK_INTERVAL_MS = 5_000;

      const id = setInterval(() => {
         const s = stateRef.current;
         if (!s || s.game_over) return;
         if (loadingRef.current) return;
         if (concededRef.current || terminatedRef.current) return;
         if (animationHoldRef.current || moonOverlayActiveRef.current) return;

         const elapsed = Date.now() - lastSocketEventRef.current;
         if (elapsed < STALL_THRESHOLD_MS) return;

         const seat = mySeatRef.current;
         const isMyTurn =
            s.phase === "playing" && seat !== null && s.whose_turn === seat;
         if (isMyTurn && (s.legal_plays?.length ?? 0) > 0) return;

         sendMultiRequestState();
         lastSocketEventRef.current = Date.now();
      }, CHECK_INTERVAL_MS);

      return () => clearInterval(id);
   }, [gameId]);

   // ── Flush buffered events when animation hold ends ────────────────
   useEffect(() => {
      if (
         roundBanner ||
         dealingHand ||
         noPassHold ||
         passTransition ||
         roundSummary ||
         roundEndHold ||
         shootTheMoon
      )
         return;

      const nextRoundEnd = pendingRoundEndsRef.current[0];
      if (nextRoundEnd) {
         if (nextRoundEnd.preEvents.length > 0) {
            const preEvents = nextRoundEnd.preEvents.splice(0);
            for (const item of preEvents) {
               enqueue(item);
            }
         }
         if (!isActive()) {
            applyPendingRef.current();
         }
         return;
      }

      const buffered = eventBufferRef.current;
      if (buffered.length > 0) {
         eventBufferRef.current = [];
         for (const item of buffered) {
            enqueue(item);
         }
      }
      if (!isActive()) {
         applyPendingRef.current();
      }
   }, [
      roundBanner,
      dealingHand,
      noPassHold,
      passTransition,
      roundSummary,
      roundEndHold,
      shootTheMoon,
      enqueue,
      isActive,
   ]);

   // ── Round banner + dealing animation ──────────────────────────────
   const handleContinueRoundRef = useRef<() => void>(() => {});

   useEffect(() => {
      if (!roundBanner) return;
      const t = setTimeout(() => {
         // A pass may have completed while the initial banner was visible.
         // Apply that hand before revealing cards from the initial snapshot,
         // unless trick plays are already buffered and must animate first.
         if (
            !passedCardsRef.current &&
            pendingRoundEndsRef.current.length === 0 &&
            eventBufferRef.current.length === 0 &&
            !isActive()
         ) {
            applyPendingRef.current();
         }
         setRoundBanner(null);
         const s = stateRef.current;
         if (s?.pass_direction === "none") {
            setNoPassHold(true);
            setDealingHand(true);
            setTimeout(() => setDealingHand(false), DEAL_HAND_MS);
            setTimeout(() => setNoPassHold(false), NO_PASS_HOLD_MS);
         } else {
            setDealingHand(true);
            setTimeout(() => setDealingHand(false), DEAL_HAND_MS);
         }
      }, ROUND_BANNER_MS);
      return () => clearTimeout(t);
   }, [roundBanner, isActive]);

   // ── Track hearts per player from trick results ──────────────────
   useEffect(() => {
      if (trickResult && trickResult.hearts > 0) {
         setHeartsPerPlayer((prev) => {
            const next = [...prev];
            next[trickResult.winner] += trickResult.hearts;
            return next;
         });
      }
   }, [trickResult]);

   // Reset inactivity nudge timer when a new trick begins
   useEffect(() => {
      if (trickResult) setNudgeResetKey((k) => k + 1);
   }, [trickResult]);

   // ── Track when hearts are visually broken ──────────────────────
   useEffect(() => {
      const hasHeart = displaySlots.some(
         (s) => s && s.card.toLowerCase().endsWith("h")
      );
      if (hasHeart) setHeartsVisuallyBroken(true);
   }, [displaySlots]);

   // ── Sound effects ────────────────────────────────────────────────
   const playSoundRef = useRef(playSound);
   playSoundRef.current = playSound;

   useEffect(() => {
      if (roundBanner) playSoundRef.current("heartDelta");
   }, [roundBanner]);

   const prevHeartsVisuallyBrokenRef = useRef(false);
   useEffect(() => {
      if (heartsVisuallyBroken && !prevHeartsVisuallyBrokenRef.current) {
         playSoundRef.current("heartsBroken");
      }
      prevHeartsVisuallyBrokenRef.current = heartsVisuallyBroken;
   }, [heartsVisuallyBroken]);

   useEffect(() => {
      if (dealingHand) playSoundRef.current("cardFan");
   }, [dealingHand]);

   const prevSlotsRef = useRef(displaySlots);
   useEffect(() => {
      const prev = prevSlotsRef.current;
      const newSlots = displaySlots.filter(
         (s, i) => s != null && prev[i] == null
      );
      prevSlotsRef.current = displaySlots;
      if (newSlots.length === 0) return;
      if (newSlots.some((s) => s!.card.toLowerCase() === "qs")) {
         playSoundRef.current("queenThrown");
      } else {
         playSoundRef.current("cardSlide");
      }
   }, [displaySlots]);

   useEffect(() => {
      if (collectTarget != null) playSoundRef.current("cardSweep");
   }, [collectTarget]);

   useEffect(() => {
      if (trickResult && trickResult.hearts > 0)
         playSoundRef.current("heartDelta");
   }, [trickResult]);

   useEffect(() => {
      if (roundSummary && !shootTheMoon) playSoundRef.current("roundEnd");
   }, [roundSummary, shootTheMoon]);

   const gameOverSoundRef = useRef(false);
   useEffect(() => {
      if (state?.game_over && !gameOverSoundRef.current) {
         gameOverSoundRef.current = true;
         playSoundRef.current("gameEnd");
      }
   }, [state?.game_over]);

   // ── Record stats via HTTP when game ends (fallback for socket auth) ──
   const statsRecordedRef = useRef(false);
   const [statsFinished, setStatsFinished] = useState(false);
   const gameOverDataRef = useRef<{
      myScore: number;
      won: boolean;
      moonShots: number;
      roundCount: number;
      allScores: number[];
      heartsBrokenCount: number;
   } | null>(null);

   // Capture game-over data from the FIRST state that has both game_over
   // and a valid my_seat, so the HTTP call uses correct personalized data
   // even if a spectator-reconnect state later overwrites `state`.
   if (state?.game_over && mySeat !== null && !gameOverDataRef.current) {
      gameOverDataRef.current = {
         myScore: state.players[mySeat]?.score ?? 0,
         won: state.winner_index === mySeat,
         moonShots: state.human_moon_shots ?? 0,
         roundCount: state.round,
         allScores: state.players.map((p) => p.score),
         heartsBrokenCount: state.human_hearts_broken ?? 0,
      };
   }

   useEffect(() => {
      if (
         !state?.game_over ||
         statsRecordedRef.current ||
         !jwtToken ||
         !gameId ||
         mySeat === null ||
         conceded
      )
         return;
      statsRecordedRef.current = true;

      const data = gameOverDataRef.current ?? {
         myScore: state.players[mySeat]?.score ?? 0,
         won: state.winner_index === mySeat,
         moonShots: state.human_moon_shots ?? 0,
         roundCount: state.round,
         allScores: state.players.map((p) => p.score),
         heartsBrokenCount: state.human_hearts_broken ?? 0,
      };

      const doRecord = () =>
         recordGameStats(jwtToken, {
            game_id: gameId,
            final_score: data.myScore,
            won: data.won,
            moon_shots: data.moonShots,
            round_count: data.roundCount,
            all_scores: data.allScores,
            hearts_broken_count: data.heartsBrokenCount,
            difficulty: "multiplayer",
            utc_offset_minutes: new Date().getTimezoneOffset(),
         });

      const handleUnlocks = (res: Awaited<ReturnType<typeof doRecord>>) => {
         if (!res.ok) return;
         const ids = res.data.newly_unlocked;
         for (const unlockId of ids) {
            const info = resolveUnlockId(unlockId);
            if (info) {
               addToast({
                  achievementId: unlockId,
                  name: info.name,
                  icon: <FontAwesomeIcon icon={info.def.icon} />,
                  tier: info.tier,
               });
            }
         }
      };

      unlockAchievement(jwtToken, "better_with_friends").then((res) => {
         if (!res.ok || res.newly_unlocked.length === 0) return;
         for (const id of res.newly_unlocked) {
            const info = resolveUnlockId(id);
            if (info) {
               addToast({
                  achievementId: id,
                  name: info.name,
                  icon: <FontAwesomeIcon icon={info.def.icon} />,
                  tier: info.tier,
               });
            }
         }
      });

      doRecord()
         .then(async (res) => {
            if (!res.ok) {
               await new Promise((r) => setTimeout(r, 2000));
               const r2 = await doRecord();
               handleUnlocks(r2);
               return;
            }
            handleUnlocks(res);
         })
         .finally(() => {
            setStatsFinished(true);
         });
      // eslint-disable-next-line react-hooks/exhaustive-deps
   }, [state?.game_over, jwtToken, gameId, mySeat, conceded, addToast]);

   // Clean up game tokens only after stats recording has settled (or is
   // unnecessary). This avoids triggering a spectator reconnect that
   // could overwrite personalized game-over state.
   useEffect(() => {
      if (!state?.game_over || !gameId) return;
      const needsRecording = !!jwtToken && mySeat !== null && !conceded;
      if (needsRecording && !statsFinished) return;
      if (
         lobbyCode &&
         playerToken &&
         !conceded &&
         !terminated &&
         !leftLobbyRef.current &&
         !isSpectator
      ) {
         localStorage.setItem(LOBBY_TOKEN_KEY(lobbyCode), playerToken);
      }
      localStorage.removeItem(MP_TOKEN_KEY(gameId));
      localStorage.removeItem(MP_SEAT_KEY(gameId));
      localStorage.removeItem(MP_LOBBY_KEY(gameId));
   }, [
      state?.game_over,
      statsFinished,
      gameId,
      jwtToken,
      mySeat,
      conceded,
      terminated,
      lobbyCode,
      playerToken,
      isSpectator,
   ]);

   useEffect(() => {
      if (
         passTransition?.phase === "exiting" ||
         passTransition?.phase === "entering"
      ) {
         playSoundRef.current("cardSweep");
      }
   }, [passTransition?.phase]);

   // ── Inactivity nudge: count only time when the player can act ──
   const INACTIVITY_NUDGE_MS = 15_000;
   const SHAKE_DURATION_MS = 2_000;

   const nudgePhase = state?.phase;
   const nudgeTurn = state?.whose_turn;
   const nudgeGameOver = state?.game_over;
   const canAct =
      !loading &&
      !busy &&
      !roundBanner &&
      !dealingHand &&
      !noPassHold &&
      !passTransition &&
      !roundSummary &&
      !roundEndHold &&
      !shootTheMoon &&
      pendingRoundEndsRef.current.length === 0 &&
      !terminated &&
      (nudgePhase === "passing"
         ? !passSubmitted
         : (state?.legal_plays.length ?? 0) > 0);

   useTurnIndicator(
      canAct &&
         !isSpectator &&
         !conceded &&
         !nudgeGameOver &&
         mySeat !== null &&
         (nudgePhase === "passing"
            ? !passSubmitted
            : nudgePhase === "playing" && nudgeTurn === mySeat),
      state
         ? `${gameId}:${state.round}:${state.phase}:${
              state.phase === "passing"
                 ? "pass"
                 : (state.my_hand ?? state.human_hand).length
           }`
         : ""
   );

   useEffect(() => {
      if (isSpectator || conceded || !canAct) return;
      if (!nudgePhase || nudgeGameOver) return;

      const isMyPlayTurn = nudgePhase === "playing" && nudgeTurn === mySeat;
      const isMyPassTurn = nudgePhase === "passing" && !passSubmitted;

      if (!isMyPlayTurn && !isMyPassTurn) {
         setNudgeShake(false);
         return;
      }

      let shakeTimer: ReturnType<typeof setTimeout> | undefined;
      const nudgeTimer = setTimeout(() => {
         playSoundRef.current("notification");
         setNudgeShake(true);
         shakeTimer = setTimeout(() => setNudgeShake(false), SHAKE_DURATION_MS);
      }, INACTIVITY_NUDGE_MS);

      return () => {
         clearTimeout(nudgeTimer);
         clearTimeout(shakeTimer);
         setNudgeShake(false);
      };
   }, [
      nudgePhase,
      nudgeTurn,
      nudgeGameOver,
      nudgeResetKey,
      mySeat,
      passSubmitted,
      isSpectator,
      conceded,
      canAct,
   ]);

   // ── Round summary continue ───────────────────────────────────────
   handleContinueRoundRef.current = () => {
      setRoundSummary(null);
      setShootTheMoon(null);
      moonOverlayActiveRef.current = false;
      const nextState = roundEndStateRef.current ?? pendingStateRef.current;
      roundEndStateRef.current = null;
      if (
         pendingStateRef.current === nextState ||
         (nextState &&
            pendingStateRef.current &&
            pendingStateRef.current.round < nextState.round)
      ) {
         pendingStateRef.current = null;
      }
      if (nextState) {
         setState(nextState);
         prevScoresRef.current = nextState.players.map(
            (p: { score: number }) => p.score
         );
         setPassSubmitted(nextState.pass_submitted ?? false);
      }
      const nextRound =
         nextState?.round ?? (state?.round ? state.round + 1 : 1);
      setRoundBanner({ round: nextRound });
      visualHoldRef.current = true;
      animationHoldRef.current = true;
      setHeartsPerPlayer([0, 0, 0, 0]);
      setRoundFinished(false);
      setHeartsVisuallyBroken(false);
      setPassSelection(new Set());
      setPassSubmitted(false);
      clearPassTransitionState();
      optimisticPlayRef.current = null;
      resetRef.current();
   };

   // ── Pass handler ──────────────────────────────────────────────────
   const handleConfirmPass = useCallback(() => {
      if (passSelection.size !== 3 || isSpectator || conceded) return;
      const currentState = stateRef.current;
      if (!currentState) return;

      const passDir = currentState.pass_direction;
      const exitDir: "left" | "right" | "up" =
         passDir === "left" ? "left" : passDir === "right" ? "right" : "up";
      const enterDir: "left" | "right" | "above" =
         passDir === "left" ? "right" : passDir === "right" ? "left" : "above";

      const oldHand = [
         ...(currentState.my_hand ?? currentState.human_hand ?? []),
      ];
      const passedSet = new Set(passSelection);
      const cards = Array.from(passSelection);

      if (!sendMultiPass(cards)) {
         setError(
            "Disconnected from game. Please wait to reconnect and try again."
         );
         return;
      }

      clearPassTimers();
      passedCardsRef.current = passedSet;
      prePassHandRef.current = oldHand;
      passExitDirRef.current = exitDir;
      passEnterDirRef.current = enterDir;

      setPassSelection(new Set());
      setPassSubmitted(true);

      passExitStartRef.current = Date.now();
      const exitingTransition = {
         phase: "exiting" as const,
         displayHand: oldHand,
         exitingCodes: passedSet,
         exitDir,
      };
      passTransitionRef.current = exitingTransition;
      setPassTransition(exitingTransition);

      const exitTimer = setTimeout(() => {
         if (passTransitionRef.current?.phase === "exiting") {
            passTransitionRef.current = null;
            setPassTransition(null);
         }
      }, PASS_EXIT_MS);
      passTimersRef.current.push(exitTimer);

      setNudgeResetKey((k) => k + 1);
   }, [passSelection, isSpectator, conceded, clearPassTimers]);

   // ── Card click handler ────────────────────────────────────────────
   const handleCardClick = useCallback(
      (code: string) => {
         if (!state || isSpectator || conceded) return;

         if (state.phase === "passing" && !passSubmitted) {
            setPassSelection((prev) => {
               const next = new Set(prev);
               if (next.has(code)) {
                  next.delete(code);
                  playSoundRef.current("cardPlace");
               } else if (next.size < 3) {
                  next.add(code);
                  playSoundRef.current("cardPlace");
               }
               return next;
            });
            return;
         }
         if (state.phase !== "playing" || state.game_over) return;
         if (passTransition || noPassHold) return;

         // Not our turn → toggle premove
         if (state.whose_turn !== mySeat) {
            setPremoveCard(premoveCardRef.current === code ? null : code);
            playSoundRef.current("cardPlace");
            return;
         }

         // Our turn → clear any premove and play normally
         if (
            busy ||
            isActive() ||
            eventBufferRef.current.length > 0 ||
            pendingRoundEndsRef.current.length > 0
         )
            return;
         setPremoveCard(null);
         if (playInFlightRef.current) return;
         if (!state.legal_plays.includes(code)) return;

         if (!sendMultiPlay(code)) {
            setError(
               "Disconnected from game. Please wait to reconnect and try again."
            );
            return;
         }

         playInFlightRef.current = true;
         optimisticPlayRef.current = {
            prevState: state,
            seat: mySeat!,
            card: code,
         };
         showImmediately({
            player_index: mySeat!,
            card: code,
         });
         lastHumanCardRef.current = code;

         setState((prev) =>
            prev
               ? {
                    ...prev,
                    my_hand: (prev.my_hand ?? prev.human_hand)?.filter(
                       (c: string) => c !== code
                    ),
                    human_hand: (prev.human_hand ?? prev.my_hand)?.filter(
                       (c: string) => c !== code
                    ),
                    legal_plays: [],
                 }
               : prev
         );

         setNudgeResetKey((k) => k + 1);
      },
      [
         state,
         isSpectator,
         conceded,
         passSubmitted,
         passTransition,
         noPassHold,
         busy,
         isActive,
         mySeat,
         showImmediately,
         setPremoveCard,
      ]
   );

   // ── Premove auto-play: fire queued card when it becomes our turn ──
   const stateWhoseTurn = state?.whose_turn;
   const statePhase = state?.phase;
   const stateGameOver = state?.game_over;
   const stateLegalPlays = state?.legal_plays;

   useEffect(() => {
      if (isSpectator || conceded) return;
      if (statePhase !== "playing" || stateGameOver) return;
      if (stateWhoseTurn !== mySeat || mySeat === null) return;
      if (
         passTransition ||
         noPassHold ||
         busy ||
         isActive() ||
         eventBufferRef.current.length > 0 ||
         pendingRoundEndsRef.current.length > 0
      )
         return;

      const code = premoveCardRef.current;
      if (!code || playInFlightRef.current) return;

      setPremoveCard(null);

      if (!stateLegalPlays?.includes(code)) return;

      if (!sendMultiPlay(code)) {
         setError(
            "Disconnected from game. Please wait to reconnect and try again."
         );
         return;
      }

      playInFlightRef.current = true;
      if (stateRef.current) {
         optimisticPlayRef.current = {
            prevState: stateRef.current,
            seat: mySeat,
            card: code,
         };
      }
      showImmediately({ player_index: mySeat, card: code });
      lastHumanCardRef.current = code;

      setState((prev) =>
         prev
            ? {
                 ...prev,
                 my_hand: (prev.my_hand ?? prev.human_hand)?.filter(
                    (c: string) => c !== code
                 ),
                 human_hand: (prev.human_hand ?? prev.my_hand)?.filter(
                    (c: string) => c !== code
                 ),
                 legal_plays: [],
              }
            : prev
      );
   }, [
      stateWhoseTurn,
      statePhase,
      stateGameOver,
      stateLegalPlays,
      mySeat,
      isSpectator,
      conceded,
      passTransition,
      noPassHold,
      busy,
      isActive,
      showImmediately,
      setPremoveCard,
   ]);

   // ── Premove cleanup: clear on phase/round changes ─────────────────
   useEffect(() => {
      if (statePhase !== "playing" || stateGameOver) {
         setPremoveCard(null);
      }
   }, [statePhase, stateGameOver, setPremoveCard]);

   // ── Concede handler ───────────────────────────────────────────────
   const handleConcede = useCallback(() => {
      if (concedeInFlightRef.current) return;
      setConcedeModalOpen(false);
      concedeInFlightRef.current = true;
      sendMultiConcede((ack) => {
         concedeInFlightRef.current = false;
         if (ack?.status === "conceded" || ack?.status === "terminated") {
            setConceded(true);
            if (ack.status === "terminated") {
               setTerminated(true);
            }
            if (gameId) {
               localStorage.removeItem(MP_TOKEN_KEY(gameId));
               localStorage.removeItem(MP_SEAT_KEY(gameId));
            }
         } else {
            setError(
               ack?.message ||
                  "Could not concede. Please wait to reconnect and try again."
            );
         }
      });
   }, [gameId]);

   // ── Early returns ─────────────────────────────────────────────────
   if (!gameId) {
      return (
         <>
            <Helmet>
               <title>Multiplayer | Hearts</title>
            </Helmet>
            <PageLayout
               title="MULTIPLAYER"
               hideTitleBlock
               className={PLAY_PAGE_LAYOUT_CLASS}
            >
               <p>No game specified.</p>
               <ButtonGroup className="pt-4">
                  <Link to="/game/create">
                     <Button name="Create Game" style={{ width: "250px" }} />
                  </Link>
                  <Link to="/" onClick={() => triggerLogoFadeOut()}>
                     <Button name="Home" style={{ width: "250px" }} />
                  </Link>
               </ButtonGroup>
            </PageLayout>
         </>
      );
   }

   if (loading) {
      return (
         <>
            <Helmet>
               <title>Multiplayer | Hearts</title>
            </Helmet>
            <PageLayout
               title="MULTIPLAYER"
               hideTitleBlock
               className={PLAY_PAGE_LAYOUT_CLASS}
            >
               <div className="animate-pulse flex flex-col gap-4 w-full max-w-md">
                  <div className="h-8 bg-mediumpink rounded w-1/3" />
                  <div className="h-24 bg-mediumpink rounded" />
                  <div className="h-32 bg-mediumpink rounded" />
               </div>
            </PageLayout>
         </>
      );
   }

   if (error && !state) {
      return (
         <>
            <Helmet>
               <title>Multiplayer | Hearts</title>
            </Helmet>
            <PageLayout
               title="MULTIPLAYER"
               hideTitleBlock
               className={PLAY_PAGE_LAYOUT_CLASS}
            >
               <p className="text-red-600" role="alert">
                  {error}
               </p>
               <ButtonGroup className="pt-4">
                  <Link to="/game/create">
                     <Button
                        name="Create New Game"
                        style={{ width: "250px" }}
                     />
                  </Link>
                  <Link to="/" onClick={() => triggerLogoFadeOut()}>
                     <Button name="Home" style={{ width: "250px" }} />
                  </Link>
               </ButtonGroup>
            </PageLayout>
         </>
      );
   }

   // ── Derived display values ─────────────────────────────────────────
   const whoseTurn = busy ? currentTurn : state?.whose_turn ?? null;
   const slots = displaySlots;
   const myHand = state?.my_hand ?? state?.human_hand ?? [];
   const legalPlays = state?.legal_plays ?? [];
   const showPassUI =
      state?.phase === "passing" && !passSubmitted && !isSpectator && !conceded;
   const effectiveMySeat = mySeat ?? 0;
   const isHost =
      !conceded &&
      !isSpectator &&
      mySeat !== null &&
      (hostSeatOverride !== null
         ? hostSeatOverride === mySeat
         : state?.is_host ??
           state?.players[mySeat]?.host ??
           (state?.host_seat != null
              ? state.host_seat === mySeat
              : mySeat === 0));

   const showHeartsOnSeats =
      state?.phase === "playing" && !roundSummary && !state?.game_over;
   const seatIsCurrentTurn = (i: number) =>
      !roundSummary &&
      !roundEndHold &&
      state?.phase === "playing" &&
      !state?.game_over &&
      whoseTurn === i;
   const seatScore = (i: number) =>
      roundSummary
         ? roundSummary.players[i]?.score ?? 0
         : (state?.players[i]?.score ?? 0) + moonAdjustmentRef.current[i];

   // ── Phase hint text ───────────────────────────────────────────────
   let phaseHintText = "";
   if (isSpectator || conceded) {
      phaseHintText = isMobile ? "" : "Spectating";
   } else if (state?.game_over && !busy) {
      phaseHintText = "";
   } else if (noPassHold) {
      phaseHintText = "No passing this round";
   } else if (state?.phase === "passing") {
      if (passSubmitted) {
         phaseHintText = "Waiting for other players...";
      } else {
         phaseHintText = `Select 3 cards to pass ${state.pass_direction}`;
      }
   } else if (state?.phase === "playing") {
      const allTrickCardsPlayed = slots.every((slot) => slot?.card);
      if (
         myHand.length === 0 &&
         (roundFinished || allTrickCardsPlayed || roundEndHold)
      ) {
         phaseHintText = "Round over";
      } else if (passTransition || (busy && whoseTurn == null)) {
         phaseHintText = "";
      } else {
         const effectiveTurn = whoseTurn;
         if (effectiveTurn == null) {
            phaseHintText = "";
         } else if (effectiveTurn === mySeat) {
            phaseHintText = "Your turn!";
         } else {
            const turnPlayer = state.players[effectiveTurn]?.name ?? "";
            phaseHintText = `${turnPlayer}'s turn`;
         }
      }
   }

   // ── Seat ordering: rotate so my seat is at bottom ─────────────────
   const rawPlayers = state?.players ?? [];
   const orderedPlayers = reorderSlotsForTableLayout(
      [...rawPlayers],
      effectiveMySeat
   );
   // Trick TABLE_SLOT_ORDER expects [bottom, left, top, right].
   // A simple rotation by mySeat produces that order directly, unlike
   // reorderSlotsForTableLayout which swaps left/top for GameSeat indexing.
   const trickSlots: typeof slots = [
      slots[(0 + effectiveMySeat) % 4],
      slots[(1 + effectiveMySeat) % 4],
      slots[(2 + effectiveMySeat) % 4],
      slots[(3 + effectiveMySeat) % 4],
   ];
   const mappedCollectTarget =
      collectTarget != null ? (collectTarget - effectiveMySeat + 4) % 4 : null;
   const orderedIndices = reorderSlotsForTableLayout(
      [0, 1, 2, 3],
      effectiveMySeat
   );

   // ── Main render ────────────────────────────────────────────────────
   return (
      <>
         <Helmet>
            <title>Multiplayer | Hearts</title>
         </Helmet>
         <PageLayout
            title="MULTIPLAYER"
            hideTitleBlock
            className={PLAY_PAGE_LAYOUT_CLASS}
         >
            {state && (
               <div className={styles.playContent}>
                  {!roundSummary && !isMobile && (
                     <div className={styles.topBar}>
                        <InfoPill
                           round={state.round}
                           passDirection={state.pass_direction}
                           difficulty={state.difficulty}
                           difficultyPrefix={
                              state.difficulty ? "Bots" : undefined
                           }
                        />
                        <SpectatorsBox spectators={spectators} />
                        <InfoButton
                           className={styles.infoBtnInline}
                           onClick={() => setInfoModalOpen(true)}
                        />
                        {!state.game_over && !conceded && !isSpectator && (
                           <ConcedeButton
                              onClick={() => setConcedeModalOpen(true)}
                           />
                        )}
                     </div>
                  )}
                  {!roundSummary && isMobile && (
                     <InfoButton onClick={() => setInfoModalOpen(true)} />
                  )}
                  {error && (
                     <p className="text-red-600 text-sm" role="alert">
                        {error}
                     </p>
                  )}
                  {infoModalOpen && (
                     <InfoModal
                        round={state.round}
                        passDirection={state.pass_direction}
                        difficulty={state.difficulty}
                        difficultyPrefix={state.difficulty ? "Bots" : undefined}
                        players={state.players}
                        mySeatIndex={conceded || isSpectator ? -1 : mySeat ?? 0}
                        onClose={() => setInfoModalOpen(false)}
                        onConcede={() => setConcedeModalOpen(true)}
                        gameOver={state.game_over || conceded || isSpectator}
                     />
                  )}
                  {concedeModalOpen && (
                     <ConcedeModal
                        onClose={() => setConcedeModalOpen(false)}
                        onConcede={handleConcede}
                     />
                  )}

                  <div className={styles.gameTableWrapper}>
                     {isMobile ? (
                        <MobileGameTable
                           seats={[
                              {
                                 name:
                                    orderedPlayers[0]?.name ??
                                    (isSpectator ? "Host" : "You"),
                                 shortName: getShortName(
                                    orderedPlayers[0]?.name ?? "You"
                                 ),
                                 seatIndex: orderedIndices[0],
                                 score: seatScore(orderedIndices[0]),
                                 position: "bottom" as const,
                                 isCurrentTurn: seatIsCurrentTurn(
                                    orderedIndices[0]
                                 ),
                                 showHearts: !!showHeartsOnSeats,
                                 heartCount:
                                    heartsPerPlayer[orderedIndices[0]] ?? 0,
                                 icon: orderedPlayers[0]?.icon,
                              },
                              {
                                 name: orderedPlayers[1]?.name ?? "—",
                                 shortName: getShortName(
                                    orderedPlayers[1]?.name ?? "—"
                                 ),
                                 seatIndex: orderedIndices[1],
                                 score: seatScore(orderedIndices[1]),
                                 position: "top" as const,
                                 isCurrentTurn: seatIsCurrentTurn(
                                    orderedIndices[1]
                                 ),
                                 showHearts: !!showHeartsOnSeats,
                                 heartCount:
                                    heartsPerPlayer[orderedIndices[1]] ?? 0,
                                 icon: orderedPlayers[1]?.icon,
                              },
                              {
                                 name: orderedPlayers[2]?.name ?? "—",
                                 shortName: getShortName(
                                    orderedPlayers[2]?.name ?? "—"
                                 ),
                                 seatIndex: orderedIndices[2],
                                 score: seatScore(orderedIndices[2]),
                                 position: "left" as const,
                                 isCurrentTurn: seatIsCurrentTurn(
                                    orderedIndices[2]
                                 ),
                                 showHearts: !!showHeartsOnSeats,
                                 heartCount:
                                    heartsPerPlayer[orderedIndices[2]] ?? 0,
                                 icon: orderedPlayers[2]?.icon,
                              },
                              {
                                 name: orderedPlayers[3]?.name ?? "—",
                                 shortName: getShortName(
                                    orderedPlayers[3]?.name ?? "—"
                                 ),
                                 seatIndex: orderedIndices[3],
                                 score: seatScore(orderedIndices[3]),
                                 position: "right" as const,
                                 isCurrentTurn: seatIsCurrentTurn(
                                    orderedIndices[3]
                                 ),
                                 showHearts: !!showHeartsOnSeats,
                                 heartCount:
                                    heartsPerPlayer[orderedIndices[3]] ?? 0,
                                 icon: orderedPlayers[3]?.icon,
                              },
                           ]}
                           trickSlots={trickSlots}
                           collectTarget={mappedCollectTarget}
                           playerNames={reorderSlotsForTableLayout(
                              (state?.players ?? []).map((p) => p.name),
                              effectiveMySeat
                           )}
                           centerIcon={
                              !roundSummary &&
                              !passTransition &&
                              state.phase === "playing" ? (
                                 <HeartIcon
                                    size={40}
                                    color={
                                       heartsVisuallyBroken
                                          ? "hsl(0, 65%, 50%)"
                                          : "var(--darkpink)"
                                    }
                                    style={{
                                       transition: "color 0.5s ease",
                                    }}
                                 />
                              ) : undefined
                           }
                        />
                     ) : (
                        <div className={styles.gameTable}>
                           {/* Top (across from me) */}
                           <GameSeat
                              name={orderedPlayers[1]?.name ?? "—"}
                              shortName={getShortName(
                                 orderedPlayers[1]?.name ?? "—"
                              )}
                              seatIndex={orderedIndices[1]}
                              score={seatScore(orderedIndices[1])}
                              isCurrentTurn={seatIsCurrentTurn(
                                 orderedIndices[1]
                              )}
                              position="top"
                              showHearts={!!showHeartsOnSeats}
                              heartCount={
                                 heartsPerPlayer[orderedIndices[1]] ?? 0
                              }
                              icon={orderedPlayers[1]?.icon}
                           />
                           {/* Left */}
                           <GameSeat
                              name={orderedPlayers[2]?.name ?? "—"}
                              shortName={getShortName(
                                 orderedPlayers[2]?.name ?? "—"
                              )}
                              seatIndex={orderedIndices[2]}
                              score={seatScore(orderedIndices[2])}
                              isCurrentTurn={seatIsCurrentTurn(
                                 orderedIndices[2]
                              )}
                              position="left"
                              showHearts={!!showHeartsOnSeats}
                              heartCount={
                                 heartsPerPlayer[orderedIndices[2]] ?? 0
                              }
                              icon={orderedPlayers[2]?.icon}
                           />
                           {/* Center: trick */}
                           <div className={styles.tableCenter}>
                              <Trick
                                 layout="table"
                                 slots={trickSlots}
                                 collectTarget={mappedCollectTarget}
                                 playerNames={reorderSlotsForTableLayout(
                                    (state?.players ?? []).map((p) => p.name),
                                    effectiveMySeat
                                 )}
                                 centerIcon={
                                    !roundSummary &&
                                    !passTransition &&
                                    state.phase === "playing" ? (
                                       <HeartIcon
                                          size={40}
                                          color={
                                             heartsVisuallyBroken
                                                ? "hsl(0, 65%, 50%)"
                                                : "var(--darkpink)"
                                          }
                                          style={{
                                             transition: "color 0.5s ease",
                                          }}
                                       />
                                    ) : undefined
                                 }
                              />
                           </div>
                           {/* Right */}
                           <GameSeat
                              name={orderedPlayers[3]?.name ?? "—"}
                              shortName={getShortName(
                                 orderedPlayers[3]?.name ?? "—"
                              )}
                              seatIndex={orderedIndices[3]}
                              score={seatScore(orderedIndices[3])}
                              isCurrentTurn={seatIsCurrentTurn(
                                 orderedIndices[3]
                              )}
                              position="right"
                              showHearts={!!showHeartsOnSeats}
                              heartCount={
                                 heartsPerPlayer[orderedIndices[3]] ?? 0
                              }
                              icon={orderedPlayers[3]?.icon}
                           />
                           {/* Bottom (me) */}
                           <GameSeat
                              name={
                                 orderedPlayers[0]?.name ??
                                 (isSpectator ? "Host" : "You")
                              }
                              shortName={getShortName(
                                 orderedPlayers[0]?.name ??
                                    (isSpectator ? "Host" : "You")
                              )}
                              seatIndex={orderedIndices[0]}
                              score={seatScore(orderedIndices[0])}
                              isCurrentTurn={seatIsCurrentTurn(
                                 orderedIndices[0]
                              )}
                              position="bottom"
                              showHearts={!!showHeartsOnSeats}
                              heartCount={
                                 heartsPerPlayer[orderedIndices[0]] ?? 0
                              }
                              icon={orderedPlayers[0]?.icon}
                           />
                        </div>
                     )}

                     {/* ── Centered pass button in table ──────────── */}
                     {!roundBanner &&
                        !dealingHand &&
                        showPassUI &&
                        !passTransition && (
                           <div className={styles.passCenter}>
                              <Button
                                 name="Submit Pass"
                                 disabled={passSelection.size !== 3}
                                 onClick={handleConfirmPass}
                                 style={{
                                    height: "52px",
                                    width: "110px",
                                    lineHeight: "1.2",
                                    display: "flex",
                                    flexDirection: "column",
                                    alignItems: "center",
                                    justifyContent: "center",
                                 }}
                              >
                                 <span>pass</span>
                                 <span>{state?.pass_direction ?? ""}</span>
                              </Button>
                           </div>
                        )}

                     {/* Waiting for other players */}
                     {!roundBanner &&
                        !dealingHand &&
                        state?.phase === "passing" &&
                        passSubmitted &&
                        !passTransition &&
                        !isSpectator &&
                        !conceded && (
                           <div className={styles.passCenter}>
                              <p
                                 className="text-sm opacity-70"
                                 style={{
                                    background: "var(--bg)",
                                    padding: "8px 16px",
                                    borderRadius: "8px",
                                 }}
                              >
                                 Waiting for other players...
                              </p>
                           </div>
                        )}

                     {/* Round banner (start-of-round) */}
                     {roundBanner && !roundSummary && (
                        <div className={styles.roundBannerOverlay}>
                           <span className={styles.roundBannerText}>
                              Round {roundBanner.round}
                           </span>
                        </div>
                     )}
                  </div>

                  <div className={styles.phaseHint}>
                     <PhaseHint
                        text={
                           roundSummary || roundBanner || dealingHand
                              ? null
                              : phaseHintText
                        }
                        shake={nudgeShake}
                     />
                  </div>

                  {/* Hand placeholder (preserves layout during round summary / banner) */}
                  {!isSpectator &&
                     !conceded &&
                     (roundSummary || roundBanner) &&
                     !passTransition && (
                        <div className={handStyles.hand} aria-hidden="true">
                           <div className={handStyles.handCardWrap}>
                              <div className={handStyles.handSlotEmpty} />
                           </div>
                        </div>
                     )}

                  {/* Deal-in animation (hand expanding from center) */}
                  {!isSpectator &&
                     !conceded &&
                     dealingHand &&
                     !roundSummary &&
                     myHand.length > 0 && (
                        <div className={handStyles.handStack}>
                           <div className={handStyles.hand} aria-hidden="true">
                              <div className={handStyles.handCardWrap}>
                                 <div className={handStyles.handSlotEmpty} />
                              </div>
                           </div>
                           <div className={handStyles.handDealIn}>
                              <Hand cards={myHand} />
                           </div>
                        </div>
                     )}

                  {/* Hand */}
                  {!isSpectator &&
                     !conceded &&
                     !dealingHand &&
                     !roundBanner &&
                     !roundSummary && (
                        <div className={handStyles.handStack}>
                           <div className={handStyles.hand} aria-hidden="true">
                              <div className={handStyles.handCardWrap}>
                                 <div className={handStyles.handSlotEmpty} />
                              </div>
                           </div>
                           {(myHand.length > 0 || passTransition) && (
                              <Hand
                                 cards={
                                    passTransition
                                       ? passTransition.displayHand
                                       : state?.phase === "passing" &&
                                         passSubmitted &&
                                         passedCardsRef.current
                                       ? myHand.filter(
                                            (c) =>
                                               !passedCardsRef.current?.has(c)
                                         )
                                       : myHand
                                 }
                                 legalCodes={
                                    showPassUI
                                       ? undefined
                                       : state?.phase === "playing" &&
                                         state.whose_turn === mySeat &&
                                         !busy &&
                                         !passTransition &&
                                         !noPassHold
                                       ? new Set(legalPlays)
                                       : new Set<string>()
                                 }
                                 selectedCodes={
                                    showPassUI ? passSelection : undefined
                                 }
                                 selectionMode={showPassUI}
                                 onCardClick={handleCardClick}
                                 exitingCodes={passTransition?.exitingCodes}
                                 exitDirection={passTransition?.exitDir}
                                 enteringCodes={passTransition?.enteringCodes}
                                 enterDirection={passTransition?.enterDir}
                                 premoveCode={premoveCard}
                              />
                           )}
                        </div>
                     )}

                  {/* Spectator hand placeholder */}
                  {(isSpectator || conceded) && (
                     <div className={handStyles.handWrapper}>
                        <p
                           className="text-sm opacity-60"
                           style={{ padding: "20px 0" }}
                        >
                           {idleKicked
                              ? "You were removed for inactivity."
                              : conceded
                              ? "You are spectating after conceding."
                              : "Spectating — enjoy the show!"}
                        </p>
                     </div>
                  )}

                  {/* Game over modal */}
                  {state?.game_over && !terminated && (
                     <GameOverBlock
                        players={state.players}
                        winnerIndex={state.winner_index}
                        mySeatIndex={conceded || isSpectator ? -1 : mySeat ?? 0}
                     >
                        {lobbyCode && !conceded && !isSpectator && (
                           <p
                              className="text-sm opacity-60"
                              style={{ textAlign: "center" }}
                           >
                              {isHost
                                 ? 'To make a new lobby with the same players, click "Play Again"'
                                 : "To play again, stay on this page"}
                           </p>
                        )}
                        <ButtonGroup padding="tight">
                           {lobbyCode && isHost && (
                              <Link
                                 to={`/game/lobby/${lobbyCode}`}
                                 onClick={(event) => {
                                    if (leavingLobby) event.preventDefault();
                                 }}
                              >
                                 <Button
                                    name="Play Again"
                                    disabled={leavingLobby}
                                    style={{ width: "250px" }}
                                 />
                              </Link>
                           )}
                           {lobbyCode &&
                              !isHost &&
                              !conceded &&
                              !isSpectator && (
                                 <span title="Ask host to start new game">
                                    <Button
                                       name="Waiting for Host..."
                                       disabled
                                       style={{ width: "250px" }}
                                    />
                                 </span>
                              )}
                           <Button
                              name="Leave Lobby"
                              disabled={leavingLobby}
                              onClick={handleLeaveLobby}
                              style={{ width: "250px" }}
                           />
                        </ButtonGroup>
                        {leaveError && <p role="alert">{leaveError}</p>}
                     </GameOverBlock>
                  )}
               </div>
            )}
         </PageLayout>

         {/* Round summary overlay */}
         {roundSummary && !shootTheMoon && (
            <RoundSummaryOverlay
               summary={roundSummary}
               mySeatIndex={conceded || isSpectator ? -1 : mySeat ?? 0}
               onContinue={() => handleContinueRoundRef.current()}
            />
         )}

         {/* Shoot the moon overlay */}
         {shootTheMoon && (
            <ShootTheMoonOverlay
               shooterIndex={shootTheMoon.shooterIndex}
               deltas={shootTheMoon.deltas}
               players={shootTheMoon.players}
               round={shootTheMoon.round}
               onContinue={() => {
                  moonOverlayActiveRef.current = false;
                  setShootTheMoon(null);
               }}
            />
         )}

         {/* Game terminated */}
         {terminated && (
            <GameOverBlock
               title="Game Closed"
               subtitle="Not enough players remain. This game wasn't counted as completed."
               players={state?.players ?? []}
               mySeatIndex={conceded || isSpectator ? -1 : mySeat ?? 0}
            >
               <ButtonGroup padding="tight">
                  <Button
                     name="Back to Play"
                     onClick={() => navigate("/play")}
                     style={{ width: "250px" }}
                  />
               </ButtonGroup>
               {leaveError && <p role="alert">{leaveError}</p>}
            </GameOverBlock>
         )}
      </>
   );
}
