import { useTurnIndicator } from "@/context/TurnSoundContext";
import { Helmet } from "react-helmet-async";
import { Link, useSearchParams } from "react-router-dom";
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
   PlayerIcon,
   RoundSummaryOverlay,
   ShootTheMoonOverlay,
   Trick,
} from "@/components/game";
import type { ShootTheMoonData } from "@/components/game/ShootTheMoonOverlay";
import { triggerLogoFadeOut } from "@/components/Navbar";
import { PageLayout, ButtonGroup } from "@/components/ui";
import { usePlayQueue } from "@/hooks/usePlayQueue";
import {
   advanceGame,
   concedeGame,
   getGameState,
   recordGameStats,
   submitPass,
   submitPlay,
} from "@/lib/gameApi";
import { useAuth } from "@/context/AuthContext";
import { useSound } from "@/context/SoundContext";
import { useToast } from "@/context/ToastContext";
import { resolveUnlockId } from "@/lib/achievements";
import { FontAwesomeIcon } from "@fortawesome/react-fontawesome";
import {
   connect as connectGameSocket,
   disconnect as disconnectGameSocket,
   isConnected as isGameSocketConnected,
   onDisconnect as onGameSocketDisconnect,
   onError as onGameSocketError,
   onPlay as onGameSocketPlay,
   onReconnect as onGameSocketReconnect,
   onState as onGameSocketState,
   onTrickComplete as onGameSocketTrickComplete,
   sendAdvance as sendGameSocketAdvance,
   sendPlay as sendGameSocketPlay,
} from "@/lib/gameSocket";
import type { CurrentTrickSlot, GameState, PlayEvent } from "@/types/game";
import type { GameSocketState } from "@/lib/gameSocket";
import {
   PLAY_PAGE_LAYOUT_CLASS,
   GAME_POLL_TIMEOUT_MS,
   ROUND_BANNER_MS,
   DEAL_HAND_MS,
   PASS_EXIT_MS,
   NO_PASS_HOLD_MS,
} from "@/lib/constants";
import { useIsMobile } from "@/hooks/useIsMobile";
import handStyles from "@/components/game/Hand.module.css";
import styles from "@/styles/play.module.css";

import { reorderSlotsForTableLayout, getShortName } from "@/lib/playUtils";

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

function getTurnKey(s: GameState | null): string | null {
   if (!s) return null;
   const trickKey = (s.current_trick ?? [])
      .map((slot) => (slot ? `${slot.player_index}:${slot.card}` : ""))
      .join(",");
   return `${s.round}:${s.phase}:${s.whose_turn}:${s.human_hand.length}:${trickKey}:${s.game_over}`;
}

interface PassTransitionState {
   phase: "exiting" | "gap" | "entering";
   displayHand: string[];
   exitingCodes?: Set<string>;
   exitDir?: "left" | "right" | "up";
   enteringCodes?: Set<string>;
   enterDir?: "left" | "right" | "above";
}

export default function PlayGamePage() {
   const [searchParams] = useSearchParams();
   const gameId = searchParams.get("game_id") ?? "";
   const { token } = useAuth();
   const isMobile = useIsMobile();
   const { play: playSound } = useSound();
   const { addToast } = useToast();

   // ── Stats tracking ──────────────────────────────────────────────────
   const humanMoonShotsRef = useRef(0);
   const statsRecordedRef = useRef(false);
   const midRoundMoonShownRef = useRef(false);
   const moonOverlayActiveRef = useRef(false);
   const moonAdjustmentRef = useRef<number[]>([0, 0, 0, 0]);
   const handleContinueRoundRef = useRef<() => void>(() => {});

   // ── Core UI state ──────────────────────────────────────────────────
   const [loading, setLoading] = useState(true);
   const [notFound, setNotFound] = useState(false);
   const [state, setState] = useState<GameState | null>(null);
   const [error, setError] = useState<string | null>(null);
   const [submitting, setSubmitting] = useState(false); // pass phase only
   const [infoModalOpen, setInfoModalOpen] = useState(false);
   const [concedeModalOpen, setConcedeModalOpen] = useState(false);
   const [conceded, setConceded] = useState(false);
   const [concedeError, setConcedeError] = useState<string | null>(null);
   const [passSelection, setPassSelection] = useState<Set<string>>(new Set());
   const [roundSummary, setRoundSummary] = useState<{
      deltas: number[];
      round: number;
      players: { name: string; score: number; icon?: string }[];
   } | null>(null);
   const [passTransition, setPassTransition] =
      useState<PassTransitionState | null>(null);
   const [shootTheMoon, setShootTheMoon] = useState<ShootTheMoonData | null>(
      null
   );
   const [heartsPerPlayer, setHeartsPerPlayer] = useState<number[]>([
      0, 0, 0, 0,
   ]);
   const [noPassHold, setNoPassHold] = useState(false);
   const [reconnecting, setReconnecting] = useState(false);
   const [advanceEpoch, setAdvanceEpoch] = useState(0);
   const [roundBanner, setRoundBanner] = useState<{
      round: number;
   } | null>(null);
   const [dealingHand, setDealingHand] = useState(false);

   // ── Refs for WS callbacks (stable across renders) ──────────────────
   const pendingStateRef = useRef<GameSocketState | null>(null);
   const lastHumanCardRef = useRef<string | null>(null);
   const playInFlightRef = useRef(false);
   const concedeInFlightRef = useRef(false);
   const advanceSentRef = useRef(false);
   const advanceSentTurnRef = useRef<string | null>(null);
   const awaitingReconnectStateRef = useRef(false);
   const restAdvanceInFlightRef = useRef(false);
   const restPlayInFlightRef = useRef(false);
   const passTransitionRef = useRef<PassTransitionState | null>(null);
   const passTimersRef = useRef<ReturnType<typeof setTimeout>[]>([]);
   const passGenRef = useRef(0);
   const clearPassTimers = useCallback(() => {
      for (const t of passTimersRef.current) clearTimeout(t);
      passTimersRef.current = [];
   }, []);
   const updatePassTransition = useCallback(
      (next: PassTransitionState | null) => {
         passTransitionRef.current = next;
         setPassTransition(next);
      },
      []
   );
   const stateRef = useRef(state);
   stateRef.current = state;
   const prevScoresRef = useRef<number[]>([0, 0, 0, 0]);
   const roundPendingStateRef = useRef<GameSocketState | null>(null);
   const setRoundSummaryRef = useRef(setRoundSummary);
   setRoundSummaryRef.current = setRoundSummary;
   const setShootTheMoonRef = useRef(setShootTheMoon);
   setShootTheMoonRef.current = setShootTheMoon;

   // ── Play queue (animation) ─────────────────────────────────────────
   const applyPendingState = useCallback(() => {
      if (passTransitionRef.current) return;
      const pending = pendingStateRef.current;
      if (!pending) return;

      // If mid-round moon overlay is still active and round or game ended, defer
      if (
         moonOverlayActiveRef.current &&
         (pending.round_just_ended || pending.game_over)
      ) {
         return;
      }

      pendingStateRef.current = null;
      playInFlightRef.current = false;
      lastHumanCardRef.current = null;

      const incomingTurnKey = getTurnKey(pending);
      const isReconnectResync = awaitingReconnectStateRef.current;
      if (
         isReconnectResync ||
         pending.round_just_ended ||
         incomingTurnKey !== advanceSentTurnRef.current
      ) {
         advanceSentRef.current = false;
         advanceSentTurnRef.current = null;
      }
      if (isReconnectResync) {
         awaitingReconnectStateRef.current = false;
         if (!pending.round_just_ended) {
            setAdvanceEpoch((e) => e + 1);
         }
      }

      // Intercept round-end: show round summary instead of transitioning
      if (pending.round_just_ended) {
         const deltas = pending.players.map(
            (p: { score: number }, i: number) =>
               p.score - prevScoresRef.current[i]
         );

         prevScoresRef.current = pending.players.map(
            (p: { score: number }) => p.score
         );
         roundPendingStateRef.current = pending;
         const currentRound = stateRef.current?.round ?? 1;
         const roundPlayers = pending.players.map(
            (p: { name: string; score: number; icon?: string }) => ({
               name: p.name,
               score: p.score,
               icon: p.icon,
            })
         );

         // Detect shoot-the-moon: one player at 0 and all others at +26
         // (skip if already shown mid-round)
         if (midRoundMoonShownRef.current) {
            midRoundMoonShownRef.current = false;
            setShootTheMoonRef.current(null);
         } else {
            const zeroCount = deltas.filter((d: number) => d === 0).length;
            const twentySixCount = deltas.filter(
               (d: number) => d === 26
            ).length;
            if (zeroCount === 1 && twentySixCount === 3) {
               const shooterIdx = deltas.indexOf(0);
               if (shooterIdx === 0) {
                  humanMoonShotsRef.current += 1;
               }
               setShootTheMoonRef.current({
                  shooterIndex: shooterIdx,
                  deltas,
                  round: currentRound,
                  players: roundPlayers,
               });
            } else {
               setShootTheMoonRef.current(null);
            }
         }

         setRoundSummaryRef.current({
            deltas,
            round: currentRound,
            players: roundPlayers,
         });
         return;
      }

      if (pending.game_over) {
         moonAdjustmentRef.current = [0, 0, 0, 0];
      }
      setState({ ...pending });
      prevScoresRef.current = pending.players.map(
         (p: { score: number }) => p.score
      );
      if (pending.phase === "passing") {
         resetRef.current();
      } else if (
         pending.phase === "playing" &&
         Array.isArray(pending.current_trick) &&
         !isActiveRef.current()
      ) {
         const { slots, plays } = buildTrickSlots(pending.current_trick);
         setSlotsRef.current(slots, plays);
      }
   }, []);

   // Ref indirection so the hook's onIdle can always call the latest applyPendingState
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
      setSlots,
      reset,
      isActive,
   } = usePlayQueue({ onIdle });

   // Keep stable refs to play-queue methods so applyPendingState (created
   // before the hook) can call them without a circular dependency.
   const resetRef = useRef(reset);
   resetRef.current = reset;
   const setSlotsRef = useRef(setSlots);
   setSlotsRef.current = setSlots;
   const isActiveRef = useRef(isActive);
   isActiveRef.current = isActive;

   // ── REST fallback: load intermediate_plays into the queue ──────────
   const enqueueRestPlays = useCallback(
      (
         plays: PlayEvent[],
         initialOnTable: number,
         skipFirst: boolean
      ): number => {
         let onTable = initialOnTable;
         for (let i = 0; i < plays.length; i++) {
            if (skipFirst && i === 0) {
               if (onTable === 4) {
                  enqueue({ type: "trick_complete" });
                  onTable = 0;
               }
               continue;
            }
            enqueue({ type: "play", event: plays[i] });
            onTable++;
            if (onTable === 4) {
               enqueue({ type: "trick_complete" });
               onTable = 0;
            }
         }
         return onTable;
      },
      [enqueue]
   );

   useTurnIndicator(
      !!state &&
         !loading &&
         !busy &&
         !reconnecting &&
         !roundBanner &&
         !dealingHand &&
         !noPassHold &&
         !passTransition &&
         !roundSummary &&
         !shootTheMoon &&
         !conceded &&
         !state.game_over &&
         (state.phase === "passing"
            ? !submitting
            : state.whose_turn === 0 && state.legal_plays.length > 0),
      state
         ? `${gameId}:${state.round}:${state.phase}:${
              state.phase === "passing" ? "pass" : state.human_hand.length
           }`
         : ""
   );

   // ── WebSocket: connect / disconnect ────────────────────────────────
   useEffect(() => {
      if (gameId) {
         connectGameSocket(gameId);
         return () => disconnectGameSocket();
      }
   }, [gameId]);

   // ── WebSocket: event subscriptions ─────────────────────────────────
   useEffect(() => {
      const unsubPlay = onGameSocketPlay((ev: PlayEvent) => {
         if (ev.player_index === 0 && ev.card === lastHumanCardRef.current) {
            lastHumanCardRef.current = null;
            return;
         }
         enqueue({ type: "play", event: ev });
      });

      const unsubTrick = onGameSocketTrickComplete(() => {
         enqueue({ type: "trick_complete" });
      });

      const unsubState = onGameSocketState((data: GameSocketState) => {
         if (restAdvanceInFlightRef.current || restPlayInFlightRef.current) {
            return;
         }
         const existing = pendingStateRef.current;
         const merged =
            existing?.round_just_ended &&
            data.round === existing.round &&
            !data.round_just_ended
               ? { ...data, round_just_ended: true }
               : data;
         if (passTransitionRef.current) {
            const isStalePrePass =
               existing != null &&
               existing.round === merged.round &&
               existing.phase === "playing" &&
               merged.phase === "passing";
            if (!isStalePrePass) {
               pendingStateRef.current = merged;
            }
            return;
         }
         pendingStateRef.current = merged;
         if (!isActive()) {
            applyPendingRef.current();
         }
      });

      const unsubError = onGameSocketError((msg: string) => {
         if (
            advanceSentRef.current &&
            (msg === "Already human's turn" ||
               msg === "Game is not in playing phase")
         ) {
            advanceSentRef.current = false;
            advanceSentTurnRef.current = null;
            return;
         }
         setError(msg);
         playInFlightRef.current = false;
         lastHumanCardRef.current = null;
      });

      const unsubDisconnect = onGameSocketDisconnect(() => {
         setReconnecting(true);
         playInFlightRef.current = false;
         lastHumanCardRef.current = null;
         advanceSentRef.current = false;
         advanceSentTurnRef.current = null;
         awaitingReconnectStateRef.current = true;
      });

      const unsubReconnect = onGameSocketReconnect(() => {
         setReconnecting(false);
      });

      return () => {
         unsubPlay();
         unsubTrick();
         unsubState();
         unsubError();
         unsubDisconnect();
         unsubReconnect();
      };
   }, [enqueue, isActive]);

   // ── Initial load ───────────────────────────────────────────────────
   useEffect(() => {
      if (!gameId) {
         setLoading(false);
         return;
      }
      let cancelled = false;
      advanceSentRef.current = false;
      advanceSentTurnRef.current = null;
      awaitingReconnectStateRef.current = false;
      restAdvanceInFlightRef.current = false;
      restPlayInFlightRef.current = false;
      passGenRef.current += 1;
      clearPassTimers();
      updatePassTransition(null);
      setSubmitting(false);
      setLoading(true);
      setNotFound(false);
      setError(null);

      getGameState(gameId)
         .then((result) => {
            if (cancelled) return;
            if (!result.ok) {
               if (result.notFound) setNotFound(true);
               else setError(result.error);
               setLoading(false);
               return;
            }
            const data = result.data;
            awaitingReconnectStateRef.current = false;
            setState(data);
            setLoading(false);
            prevScoresRef.current = data.players.map(
               (p: { score: number }) => p.score
            );
            setRoundBanner({ round: data.round });

            // Restore board if there are cards on the table already
            if (data.phase === "playing" && data.current_trick) {
               const { slots, plays } = buildTrickSlots(data.current_trick);
               setSlots(slots, plays);
            }
            // If it's the AI's turn, the AI turn effect will handle advance.
         })
         .catch((e) => {
            if (cancelled) return;
            setError(e instanceof Error ? e.message : "Failed to load game");
            setLoading(false);
         });

      return () => {
         cancelled = true;
      };
   }, [gameId, setSlots, clearPassTimers, updatePassTransition]);

   // ── Record stats when game ends ───────────────────────────────────
   useEffect(() => {
      if (!state?.game_over || statsRecordedRef.current || !token || !gameId)
         return;
      statsRecordedRef.current = true;
      const humanScore = state.players[0]?.score ?? 0;
      const won = state.winner_index === 0;
      recordGameStats(token, {
         game_id: gameId,
         final_score: humanScore,
         won,
         moon_shots: state.human_moon_shots,
         round_count: state.round,
         all_scores: state.players.map((p) => p.score),
         hearts_broken_count: state.human_hearts_broken,
         utc_offset_minutes: new Date().getTimezoneOffset(),
      }).then((res) => {
         if (!res.ok) return;
         const { newly_unlocked } = res.data;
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
   }, [
      state?.game_over,
      state?.winner_index,
      state?.players,
      state?.human_moon_shots,
      state?.round,
      state?.human_hearts_broken,
      token,
      gameId,
      addToast,
   ]);

   // Cancel pass transition timers on unmount
   useEffect(() => {
      return () => {
         passGenRef.current += 1;
         clearPassTimers();
         passTransitionRef.current = null;
      };
   }, [clearPassTimers]);

   // ── AI turn: advance when it's not the human's turn ────────────────
   const aiTurnPhase = state?.phase ?? null;
   const aiTurnWhoseTurn = state?.whose_turn ?? null;
   const aiTurnGameOver = state?.game_over ?? false;
   const aiTurnKey = getTurnKey(state);
   const hasRoundSummary = roundSummary !== null;
   const hasPassTransition = passTransition !== null;

   useEffect(() => {
      if (
         !gameId ||
         aiTurnPhase !== "playing" ||
         aiTurnGameOver ||
         aiTurnWhoseTurn === null ||
         aiTurnWhoseTurn === 0 ||
         loading ||
         busy ||
         noPassHold ||
         hasPassTransition ||
         hasRoundSummary ||
         conceded ||
         awaitingReconnectStateRef.current ||
         advanceSentRef.current ||
         restAdvanceInFlightRef.current
      ) {
         return;
      }

      advanceSentRef.current = true;
      advanceSentTurnRef.current = aiTurnKey;

      if (isGameSocketConnected()) {
         sendGameSocketAdvance();
      } else {
         restAdvanceInFlightRef.current = true;
         const onTable =
            stateRef.current?.current_trick?.filter(Boolean).length ?? 0;
         advanceGame(gameId)
            .then((result) => {
               restAdvanceInFlightRef.current = false;
               if (!result.ok) {
                  setError(result.error);
                  advanceSentRef.current = false;
                  advanceSentTurnRef.current = null;
                  return;
               }
               const plays = result.data.intermediate_plays ?? [];
               const finalOnTable = enqueueRestPlays(plays, onTable, false);
               pendingStateRef.current = result.data;
               if (result.data.round_just_ended && finalOnTable !== 0) {
                  enqueue({ type: "trick_complete" });
               }
               if (!isActive()) {
                  applyPendingRef.current();
               }
            })
            .catch((e) => {
               restAdvanceInFlightRef.current = false;
               setError(
                  e instanceof Error ? e.message : "Failed to advance game"
               );
               advanceSentRef.current = false;
               advanceSentTurnRef.current = null;
            })
            .finally(() => {
               restAdvanceInFlightRef.current = false;
            });
      }
   }, [
      gameId,
      aiTurnPhase,
      aiTurnGameOver,
      aiTurnWhoseTurn,
      aiTurnKey,
      advanceEpoch,
      loading,
      busy,
      noPassHold,
      hasPassTransition,
      hasRoundSummary,
      conceded,
      enqueue,
      enqueueRestPlays,
      isActive,
   ]);

   // ── Recovery: re-fetch state if stuck after optimistic play or AI turn ─
   // After playing a card, the optimistic update clears legal_plays.
   // On an AI turn, a dropped WS advance leaves whose_turn !== 0.
   // If the server response is lost (WS drop, unhandled error, etc.),
   // the client gets stuck. Detect this and re-fetch via REST.
   useEffect(() => {
      const isStuckHumanPlay =
         state?.whose_turn === 0 && state.legal_plays.length === 0;
      const isStuckAiTurn = state != null && state.whose_turn !== 0;
      if (
         !gameId ||
         !state ||
         state.phase !== "playing" ||
         state.game_over ||
         (!isStuckHumanPlay && !isStuckAiTurn) ||
         busy ||
         loading ||
         noPassHold ||
         passTransition ||
         roundSummary ||
         shootTheMoon ||
         conceded ||
         error
      ) {
         return;
      }
      let cancelled = false;
      const t = setTimeout(() => {
         if (restAdvanceInFlightRef.current || restPlayInFlightRef.current)
            return;
         getGameState(gameId)
            .then((result) => {
               if (cancelled) return;
               if (result.ok) {
                  playInFlightRef.current = false;
                  lastHumanCardRef.current = null;
                  advanceSentRef.current = false;
                  advanceSentTurnRef.current = null;
                  awaitingReconnectStateRef.current = false;
                  if (result.data.game_over) {
                     moonAdjustmentRef.current = [0, 0, 0, 0];
                  }
                  setState({ ...result.data });
                  setAdvanceEpoch((e) => e + 1);
                  prevScoresRef.current = result.data.players.map(
                     (p: { score: number }) => p.score
                  );
                  if (result.data.phase === "passing") {
                     reset();
                  } else if (
                     result.data.phase === "playing" &&
                     result.data.current_trick
                  ) {
                     const { slots, plays } = buildTrickSlots(
                        result.data.current_trick
                     );
                     setSlots(slots, plays);
                  }
               }
            })
            .catch(() => {
               // Transient recovery poll failure; wait for reconnect or reload.
            });
      }, GAME_POLL_TIMEOUT_MS);
      return () => {
         cancelled = true;
         clearTimeout(t);
      };
   }, [
      gameId,
      state,
      busy,
      loading,
      noPassHold,
      passTransition,
      roundSummary,
      shootTheMoon,
      conceded,
      error,
      reset,
      setSlots,
   ]);

   // ── Round banner → deal timer ─────────────────────────────────────
   useEffect(() => {
      if (!roundBanner) return;
      const t = setTimeout(() => {
         setRoundBanner(null);
         setDealingHand(true);
      }, ROUND_BANNER_MS);
      return () => clearTimeout(t);
   }, [roundBanner]);

   useEffect(() => {
      if (!dealingHand) return;
      const t = setTimeout(() => setDealingHand(false), DEAL_HAND_MS);
      return () => clearTimeout(t);
   }, [dealingHand]);

   // ── Hearts-per-player tracking (client-side, per round) ───────────
   const currentRound = state?.round;
   const [heartsVisuallyBroken, setHeartsVisuallyBroken] = useState(false);
   useEffect(() => {
      setHeartsPerPlayer([0, 0, 0, 0]);
      setHeartsVisuallyBroken(false);
      midRoundMoonShownRef.current = false;
      moonOverlayActiveRef.current = false;
      moonAdjustmentRef.current = [0, 0, 0, 0];
   }, [currentRound]);

   useEffect(() => {
      if (state?.game_over) {
         moonAdjustmentRef.current = [0, 0, 0, 0];
      }
   }, [state?.game_over]);

   // Track when a heart first appears on the visible trick table
   useEffect(() => {
      const hasHeart = displaySlots.some(
         (s) => s && s.card.toLowerCase().endsWith("h")
      );
      if (hasHeart) {
         setHeartsVisuallyBroken(true);
      }
   }, [displaySlots]);

   useEffect(() => {
      if (trickResult && trickResult.hearts > 0) {
         setHeartsPerPlayer((prev) => {
            const next = [...prev];
            next[trickResult.winner] += trickResult.hearts;
            return next;
         });
      }
   }, [trickResult]);

   // Detect shoot-the-moon mid-round (a player accumulated all 26 points)
   useEffect(() => {
      if (midRoundMoonShownRef.current) return;
      if (!state || state.phase !== "playing") return;
      const shooterIdx = heartsPerPlayer.findIndex((h) => h === 26);
      if (shooterIdx === -1) return;
      midRoundMoonShownRef.current = true;
      moonOverlayActiveRef.current = true;
      if (shooterIdx === 0) {
         humanMoonShotsRef.current += 1;
      }
      setShootTheMoon({
         shooterIndex: shooterIdx,
         deltas: heartsPerPlayer.map((_, i) => (i === shooterIdx ? 0 : 26)),
         round: currentRound ?? 1,
         players: state.players.map((p) => ({
            name: p.name,
            score: p.score,
            icon: p.icon,
         })),
      });
   }, [heartsPerPlayer, state, currentRound]);

   // ── Sound effects ────────────────────────────────────────────────────
   const playSoundRef = useRef(playSound);
   playSoundRef.current = playSound;

   // 1a. Round banner pop ("Round X")
   useEffect(() => {
      if (roundBanner) playSoundRef.current("heartDelta");
   }, [roundBanner]);

   // 1b. Hand deal-in fan
   useEffect(() => {
      if (dealingHand) playSoundRef.current("cardFan");
   }, [dealingHand]);

   // 1c. Hearts broken (first heart card appears on table this round)
   const prevHeartsVisuallyBrokenRef = useRef(false);
   useEffect(() => {
      if (heartsVisuallyBroken && !prevHeartsVisuallyBrokenRef.current) {
         playSoundRef.current("heartsBroken");
      }
      prevHeartsVisuallyBrokenRef.current = heartsVisuallyBroken;
   }, [heartsVisuallyBroken]);

   // 2. Card played (new card appears on trick table)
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

   // 3. Trick sweep (cards collected toward winner)
   useEffect(() => {
      if (collectTarget != null) playSoundRef.current("cardSweep");
   }, [collectTarget]);

   // 4. Heart badge delta pop
   useEffect(() => {
      if (trickResult && trickResult.hearts > 0)
         playSoundRef.current("heartDelta");
   }, [trickResult]);

   // 5. Round end
   useEffect(() => {
      if (roundSummary) playSoundRef.current("roundEnd");
   }, [roundSummary]);

   // 6. Game over (one-shot)
   const gameOverSoundRef = useRef(false);
   useEffect(() => {
      if (state?.game_over && !gameOverSoundRef.current) {
         gameOverSoundRef.current = true;
         playSoundRef.current("gameEnd");
      }
   }, [state?.game_over]);

   // 7. Pass transition (exiting = cards leaving, entering = cards arriving)
   useEffect(() => {
      if (
         passTransition?.phase === "exiting" ||
         passTransition?.phase === "entering"
      ) {
         playSoundRef.current("cardSweep");
      }
   }, [passTransition?.phase]);

   // ── Handlers ───────────────────────────────────────────────────────
   const handlePassCardToggle = useCallback((code: string) => {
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
   }, []);

   const handleSubmitPass = useCallback(() => {
      if (!gameId || passSelection.size !== 3 || passTransitionRef.current)
         return;
      const currentState = stateRef.current;
      if (!currentState) return;

      const passDir = currentState.pass_direction;
      const exitDir: "left" | "right" | "up" =
         passDir === "left" ? "left" : passDir === "right" ? "right" : "up";
      const enterDir: "left" | "right" | "above" =
         passDir === "left" ? "right" : passDir === "right" ? "left" : "above";

      const oldHand = [...currentState.human_hand];
      const passedSet = new Set(passSelection);
      const cards = Array.from(passSelection) as [string, string, string];

      clearPassTimers();
      const gen = ++passGenRef.current;
      pendingStateRef.current = null;

      setSubmitting(true);
      setPassSelection(new Set());

      // Phase 1: slide passed cards out (keep them selected/raised for continuity)
      updatePassTransition({
         phase: "exiting",
         displayHand: oldHand,
         exitingCodes: passedSet,
         exitDir,
      });

      const apiPromise = submitPass(gameId, { cards });
      const exitTimer = new Promise<void>((r) => {
         const t = setTimeout(r, PASS_EXIT_MS);
         passTimersRef.current.push(t);
      });

      Promise.all([apiPromise, exitTimer])
         .then(([result]) => {
            if (passGenRef.current !== gen) return;
            if (!result.ok) {
               setError(result.error);
               updatePassTransition(null);
               setSubmitting(false);
               return;
            }

            const existingPending = pendingStateRef.current;
            const hasNewerPending =
               existingPending != null &&
               (existingPending.round > result.data.round ||
                  (existingPending.round === result.data.round &&
                     existingPending.phase === "playing") ||
                  existingPending.game_over);
            if (!hasNewerPending) {
               pendingStateRef.current = result.data;
            }

            const newHand: string[] = result.data.human_hand;
            const remainingHand = oldHand.filter((c) => !passedSet.has(c));
            const remainingSet = new Set(remainingHand);
            const received = newHand.filter(
               (c: string) => !remainingSet.has(c)
            );
            const receivedSet = new Set(received);

            // Phase 2: show hand with passed cards removed (brief gap)
            updatePassTransition({
               phase: "gap",
               displayHand: remainingHand,
            });

            const gapTimer = setTimeout(() => {
               if (passGenRef.current !== gen) return;
               // Phase 3: show full new hand with received cards entering
               updatePassTransition({
                  phase: "entering",
                  displayHand: newHand,
                  enteringCodes: receivedSet,
                  enterDir,
               });

               // After enter + settle animation, transition is done
               const enterTimer = setTimeout(() => {
                  if (passGenRef.current !== gen) return;
                  updatePassTransition(null);
                  setSubmitting(false);
                  if (!pendingStateRef.current) {
                     pendingStateRef.current = result.data;
                  }
                  if (!isActiveRef.current()) {
                     applyPendingRef.current();
                  }
               }, 1600);
               passTimersRef.current.push(enterTimer);
            }, 500);
            passTimersRef.current.push(gapTimer);
         })
         .catch((e) => {
            if (passGenRef.current !== gen) return;
            setError(e instanceof Error ? e.message : "Submit failed");
            updatePassTransition(null);
            setSubmitting(false);
         });
   }, [gameId, passSelection, clearPassTimers, updatePassTransition]);

   const handleContinueRound = useCallback(() => {
      moonAdjustmentRef.current = [0, 0, 0, 0];
      const pending = roundPendingStateRef.current;
      roundPendingStateRef.current = null;
      setRoundSummary(null);
      setShootTheMoon(null);
      // Reset hearts tracking in the same batch as setState so the mid-round
      // moon detection effect doesn't fire with stale data from the old round.
      setHeartsPerPlayer([0, 0, 0, 0]);
      setHeartsVisuallyBroken(false);
      if (pending) {
         setState(pending);
         prevScoresRef.current = pending.players.map(
            (p: { score: number }) => p.score
         );
         setRoundBanner({ round: pending.round });
         if (pending.phase === "passing") {
            reset();
         }
         if (pending.pass_direction === "none") {
            reset();
            if (pending.current_trick?.length > 0) {
               const { slots, plays } = buildTrickSlots(pending.current_trick);
               setSlots(slots, plays);
            }
            setNoPassHold(true);
            setTimeout(() => setNoPassHold(false), NO_PASS_HOLD_MS);
         }
      }
   }, [reset, setSlots]);
   handleContinueRoundRef.current = handleContinueRound;

   const handleMidRoundMoonContinue = useCallback(() => {
      if (!shootTheMoon) return;
      const shooterIdx = shootTheMoon.shooterIndex;
      const pending = pendingStateRef.current;
      moonOverlayActiveRef.current = false;
      setShootTheMoon(null);

      // If the round or game ended while the overlay was showing, process it now
      // (shows round summary or game over without re-showing the moon celebration)
      if (pending?.round_just_ended || pending?.game_over) {
         moonAdjustmentRef.current = pending.game_over
            ? [0, 0, 0, 0]
            : [0, 1, 2, 3].map((i) => (i === shooterIdx ? 0 : 26));
         applyPendingState();
         return;
      }

      moonAdjustmentRef.current = [0, 1, 2, 3].map((i) =>
         i === shooterIdx ? 0 : 26
      );
   }, [shootTheMoon, applyPendingState]);

   const handlePlayCard = useCallback(
      (code: string) => {
         if (!gameId || playInFlightRef.current || isActive()) {
            return;
         }
         const currentState = stateRef.current;
         if (
            !currentState ||
            currentState.phase !== "playing" ||
            currentState.game_over ||
            currentState.whose_turn !== 0 ||
            !currentState.legal_plays.includes(code)
         ) {
            return;
         }
         playInFlightRef.current = true;

         const cardsOnTable =
            stateRef.current?.current_trick?.filter(Boolean).length ?? 0;

         showImmediately({ player_index: 0, card: code });
         lastHumanCardRef.current = code;

         // Optimistically update: remove card from hand, disable further clicks.
         // Keep whose_turn at 0 so the AI turn effect doesn't fire a spurious
         // advance -- submit_play always runs AI until it's human's turn again.
         setState((prev) =>
            prev
               ? {
                    ...prev,
                    human_hand: prev.human_hand.filter((c) => c !== code),
                    legal_plays: [],
                 }
               : prev
         );

         if (isGameSocketConnected()) {
            sendGameSocketPlay(code);
         } else {
            restPlayInFlightRef.current = true;
            submitPlay(gameId, { card: code })
               .then((result) => {
                  restPlayInFlightRef.current = false;
                  if (!result.ok) {
                     setError(result.error);
                     playInFlightRef.current = false;
                     return;
                  }
                  const plays = result.data.intermediate_plays ?? [];
                  const finalOnTable = enqueueRestPlays(
                     plays,
                     cardsOnTable + 1,
                     true
                  );
                  pendingStateRef.current = result.data;
                  if (result.data.round_just_ended && finalOnTable !== 0) {
                     enqueue({ type: "trick_complete" });
                  }
                  if (!isActive()) {
                     applyPendingRef.current();
                  }
               })
               .catch((e) => {
                  restPlayInFlightRef.current = false;
                  setError(e instanceof Error ? e.message : "Play failed");
                  playInFlightRef.current = false;
               })
               .finally(() => {
                  restPlayInFlightRef.current = false;
               });
         }
      },
      [gameId, isActive, showImmediately, enqueue, enqueueRestPlays]
   );

   // ── Concede handler ────────────────────────────────────────────────
   const handleConcede = useCallback(async () => {
      if (!gameId || concedeInFlightRef.current) return;
      concedeInFlightRef.current = true;
      setConcedeError(null);
      try {
         const res = await concedeGame(gameId, token);
         setConcedeModalOpen(false);
         if (!res.ok) {
            setConcedeError(res.error || "Failed to concede game");
            return;
         }
         passGenRef.current += 1;
         clearPassTimers();
         updatePassTransition(null);
         setSubmitting(false);
         pendingStateRef.current = null;
         setConceded(true);
         for (const unlockId of res.newly_unlocked) {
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
      } catch (e) {
         setConcedeModalOpen(false);
         setConcedeError(
            e instanceof Error ? e.message : "Failed to concede game"
         );
      } finally {
         concedeInFlightRef.current = false;
      }
   }, [gameId, token, addToast, clearPassTimers, updatePassTransition]);

   // ── Early returns ──────────────────────────────────────────────────
   if (!gameId) {
      return (
         <>
            <Helmet>
               <title>Play Game | Hearts</title>
            </Helmet>
            <PageLayout
               title="PLAY GAME"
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
               <title>Play Game | Hearts</title>
            </Helmet>
            <PageLayout
               title="PLAY GAME"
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

   if (notFound) {
      return (
         <>
            <Helmet>
               <title>Game Not Found | Hearts</title>
            </Helmet>
            <PageLayout
               title="PLAY GAME"
               hideTitleBlock
               className={PLAY_PAGE_LAYOUT_CLASS}
            >
               <p>Game not found.</p>
               <ButtonGroup className="pt-4">
                  <Link to="/game/create">
                     <Button name="Create Game" style={{ width: "200px" }} />
                  </Link>
                  <Link to="/" onClick={() => triggerLogoFadeOut()}>
                     <Button name="Home" style={{ width: "200px" }} />
                  </Link>
               </ButtonGroup>
            </PageLayout>
         </>
      );
   }

   if (error) {
      return (
         <>
            <Helmet>
               <title>Play Game | Hearts</title>
            </Helmet>
            <PageLayout
               title="PLAY GAME"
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
   // During animation, use the queue's currentTurn for the seat highlight;
   // when idle, fall back to the game state's whose_turn.
   const whoseTurn = busy ? currentTurn : state?.whose_turn ?? null;

   const slots = displaySlots;
   const heartsBrokenForDisplay = heartsVisuallyBroken;

   // ── Seat display helpers ────────────────────────────────────────────
   const showHeartsOnSeats =
      state?.phase === "playing" && !roundSummary && !state?.game_over;
   const seatIsCurrentTurn = (i: number) =>
      !roundSummary &&
      state?.phase === "playing" &&
      !state?.game_over &&
      whoseTurn === i;
   const seatScore = (i: number) =>
      roundSummary
         ? roundSummary.players[i]?.score ?? 0
         : (state?.players[i]?.score ?? 0) +
           (state?.game_over ? 0 : moonAdjustmentRef.current[i]);
   // ── Main render ────────────────────────────────────────────────────
   return (
      <>
         <Helmet>
            <title>Play Game | Hearts</title>
         </Helmet>
         <PageLayout
            title="PLAY GAME"
            hideTitleBlock
            className={PLAY_PAGE_LAYOUT_CLASS}
         >
            {reconnecting && (
               <div className={styles.reconnectBanner}>
                  Reconnecting to server&hellip;
               </div>
            )}
            {state && (
               <div className={styles.playContent}>
                  {!roundSummary && !isMobile && (
                     <div className={styles.topBar}>
                        <InfoPill
                           round={state.round}
                           passDirection={state.pass_direction}
                           difficulty={state.difficulty}
                        />
                        {!state.game_over && !conceded && (
                           <ConcedeButton
                              onClick={() => setConcedeModalOpen(true)}
                           />
                        )}
                     </div>
                  )}
                  {!roundSummary && isMobile && (
                     <InfoButton onClick={() => setInfoModalOpen(true)} />
                  )}
                  {concedeError && (
                     <p className="text-red-600 text-sm" role="alert">
                        {concedeError}
                     </p>
                  )}
                  {infoModalOpen && isMobile && (
                     <InfoModal
                        round={state.round}
                        passDirection={state.pass_direction}
                        difficulty={state.difficulty}
                        players={state.players}
                        onClose={() => setInfoModalOpen(false)}
                        onConcede={() => setConcedeModalOpen(true)}
                        gameOver={state.game_over || conceded}
                     />
                  )}
                  {concedeModalOpen && (
                     <ConcedeModal
                        onClose={() => setConcedeModalOpen(false)}
                        onConcede={handleConcede}
                     />
                  )}
                  {conceded && (
                     <div className={styles.concededBackdrop}>
                        <div className={styles.concededModal}>
                           <p className={styles.concededTitle}>Game Conceded</p>
                           <table className={styles.scoreTable}>
                              <thead>
                                 <tr>
                                    <th>Player</th>
                                    <th>Score</th>
                                 </tr>
                              </thead>
                              <tbody>
                                 {[...state.players]
                                    .map((p, i) => ({ ...p, idx: i }))
                                    .sort((a, b) => a.score - b.score)
                                    .map((p) => (
                                       <tr
                                          key={p.idx}
                                          className={
                                             p.idx === 0
                                                ? styles.scoreTableWinner
                                                : ""
                                          }
                                       >
                                          <td>
                                             <PlayerIcon
                                                name={p.name}
                                                icon={p.icon}
                                                size={13}
                                             />{" "}
                                             {p.name}
                                          </td>
                                          <td>{p.score}</td>
                                       </tr>
                                    ))}
                              </tbody>
                           </table>
                           <Link to="/game/create">
                              <Button
                                 name="Create New Game"
                                 style={{ width: "250px", marginTop: "8px" }}
                              />
                           </Link>
                           <Link to="/" onClick={() => triggerLogoFadeOut()}>
                              <Button name="Home" style={{ width: "250px" }} />
                           </Link>
                        </div>
                     </div>
                  )}

                  <div className={styles.gameTableWrapper}>
                     {isMobile ? (
                        <MobileGameTable
                           seats={[
                              {
                                 name: state.players[0]?.name ?? "You",
                                 shortName: getShortName(
                                    state.players[0]?.name ?? "You"
                                 ),
                                 seatIndex: 0,
                                 score: seatScore(0),
                                 position: "bottom" as const,
                                 isCurrentTurn: seatIsCurrentTurn(0),
                                 showHearts: !!showHeartsOnSeats,
                                 heartCount: heartsPerPlayer[0],
                                 icon: state.players[0]?.icon,
                              },
                              {
                                 name: state.players[1]?.name ?? "—",
                                 shortName: getShortName(
                                    state.players[1]?.name ?? "—"
                                 ),
                                 seatIndex: 1,
                                 score: seatScore(1),
                                 position: "left" as const,
                                 isCurrentTurn: seatIsCurrentTurn(1),
                                 showHearts: !!showHeartsOnSeats,
                                 heartCount: heartsPerPlayer[1],
                                 icon: state.players[1]?.icon,
                              },
                              {
                                 name: state.players[2]?.name ?? "—",
                                 shortName: getShortName(
                                    state.players[2]?.name ?? "—"
                                 ),
                                 seatIndex: 2,
                                 score: seatScore(2),
                                 position: "top" as const,
                                 isCurrentTurn: seatIsCurrentTurn(2),
                                 showHearts: !!showHeartsOnSeats,
                                 heartCount: heartsPerPlayer[2],
                                 icon: state.players[2]?.icon,
                              },
                              {
                                 name: state.players[3]?.name ?? "—",
                                 shortName: getShortName(
                                    state.players[3]?.name ?? "—"
                                 ),
                                 seatIndex: 3,
                                 score: seatScore(3),
                                 position: "right" as const,
                                 isCurrentTurn: seatIsCurrentTurn(3),
                                 showHearts: !!showHeartsOnSeats,
                                 heartCount: heartsPerPlayer[3],
                                 icon: state.players[3]?.icon,
                              },
                           ]}
                           trickSlots={slots}
                           collectTarget={collectTarget}
                           playerNames={reorderSlotsForTableLayout(
                              state.players.map((p) => p.name)
                           )}
                           centerIcon={
                              !roundSummary && state.phase === "playing" ? (
                                 <HeartIcon
                                    size={40}
                                    color={
                                       heartsBrokenForDisplay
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
                           {/* Top (player 2) */}
                           <GameSeat
                              name={state.players[2]?.name ?? "—"}
                              shortName={getShortName(
                                 state.players[2]?.name ?? "—"
                              )}
                              seatIndex={2}
                              score={seatScore(2)}
                              position="top"
                              isCurrentTurn={seatIsCurrentTurn(2)}
                              showHearts={!!showHeartsOnSeats}
                              heartCount={heartsPerPlayer[2]}
                              icon={state.players[2]?.icon}
                           />
                           {/* Left (player 1) */}
                           <GameSeat
                              name={state.players[1]?.name ?? "—"}
                              shortName={getShortName(
                                 state.players[1]?.name ?? "—"
                              )}
                              seatIndex={1}
                              score={seatScore(1)}
                              position="left"
                              isCurrentTurn={seatIsCurrentTurn(1)}
                              showHearts={!!showHeartsOnSeats}
                              heartCount={heartsPerPlayer[1]}
                              icon={state.players[1]?.icon}
                           />
                           {/* Center: trick + hearts icon */}
                           <div className={styles.tableCenter}>
                              <Trick
                                 layout="table"
                                 slots={slots}
                                 collectTarget={collectTarget}
                                 playerNames={reorderSlotsForTableLayout(
                                    state.players.map((p) => p.name)
                                 )}
                                 centerIcon={
                                    !roundSummary &&
                                    state.phase === "playing" ? (
                                       <HeartIcon
                                          size={40}
                                          color={
                                             heartsBrokenForDisplay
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
                           {/* Right (player 3) */}
                           <GameSeat
                              name={state.players[3]?.name ?? "—"}
                              shortName={getShortName(
                                 state.players[3]?.name ?? "—"
                              )}
                              seatIndex={3}
                              score={seatScore(3)}
                              position="right"
                              isCurrentTurn={seatIsCurrentTurn(3)}
                              showHearts={!!showHeartsOnSeats}
                              heartCount={heartsPerPlayer[3]}
                              icon={state.players[3]?.icon}
                           />
                           {/* Bottom (player 0 = human) */}
                           <GameSeat
                              name={state.players[0]?.name ?? "You"}
                              shortName={getShortName(
                                 state.players[0]?.name ?? "You"
                              )}
                              seatIndex={0}
                              score={seatScore(0)}
                              position="bottom"
                              isCurrentTurn={seatIsCurrentTurn(0)}
                              showHearts={!!showHeartsOnSeats}
                              heartCount={heartsPerPlayer[0]}
                              icon={state.players[0]?.icon}
                           />
                        </div>
                     )}

                     {/* ── Centered pass button in table ──────────── */}
                     {!roundSummary &&
                        !roundBanner &&
                        !dealingHand &&
                        state.phase === "passing" &&
                        !passTransition && (
                           <div className={styles.passCenter}>
                              <Button
                                 name="Submit Pass"
                                 disabled={
                                    passSelection.size !== 3 || submitting
                                 }
                                 onClick={handleSubmitPass}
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
                                 <span>submit</span>
                                 <span>pass</span>
                              </Button>
                           </div>
                        )}

                     {/* ── Shoot the Moon overlay ────────────────────── */}
                     {shootTheMoon && (
                        <ShootTheMoonOverlay
                           {...shootTheMoon}
                           onContinue={
                              roundSummary
                                 ? handleContinueRound
                                 : handleMidRoundMoonContinue
                           }
                        />
                     )}

                     {/* ── Round summary overlay ───────────────────── */}
                     {roundSummary && !shootTheMoon && (
                        <RoundSummaryOverlay
                           summary={roundSummary}
                           onContinue={handleContinueRound}
                        />
                     )}

                     {/* ── Round banner (start-of-round) ────────────── */}
                     {roundBanner && !roundSummary && (
                        <div className={styles.roundBannerOverlay}>
                           <span className={styles.roundBannerText}>
                              Round {roundBanner.round}
                           </span>
                        </div>
                     )}
                  </div>
                  {/* end gameTableWrapper */}

                  {/* ── Phase hint (always in DOM to prevent layout shift) ── */}
                  <PhaseHint
                     text={
                        roundSummary ||
                        roundBanner ||
                        dealingHand ||
                        passTransition ||
                        state.game_over
                           ? null
                           : noPassHold
                           ? isMobile
                              ? null
                              : "No passing this round"
                           : state.phase === "playing"
                           ? isMobile
                              ? null
                              : busy
                              ? "Playing…"
                              : state.whose_turn === 0
                              ? "Your turn"
                              : "Waiting for others…"
                           : state.phase === "passing" && !passTransition
                           ? `Select 3 cards to pass ${state.pass_direction}.`
                           : null
                     }
                  />

                  {/* ── Hand placeholder (preserves layout during round summary / banner) ── */}
                  {(roundSummary || roundBanner) && !passTransition && (
                     <div className={handStyles.hand} aria-hidden="true">
                        <div key={0} className={handStyles.handCardWrap}>
                           <div className={handStyles.handSlotEmpty} />
                        </div>
                     </div>
                  )}

                  {/* ── Pass transition (animated hand) ─────────── */}
                  {passTransition && (
                     <Hand
                        cards={passTransition.displayHand}
                        selectedCodes={
                           passTransition.phase === "exiting"
                              ? passTransition.exitingCodes
                              : undefined
                        }
                        selectionMode={passTransition.phase === "exiting"}
                        exitingCodes={
                           passTransition.phase === "exiting"
                              ? passTransition.exitingCodes
                              : undefined
                        }
                        exitDirection={passTransition.exitDir}
                        enteringCodes={
                           passTransition.phase === "entering"
                              ? passTransition.enteringCodes
                              : undefined
                        }
                        enterDirection={passTransition.enterDir}
                     />
                  )}

                  {/* ── Deal-in animation (hand expanding from center) ── */}
                  {dealingHand && !roundSummary && (
                     <div className={handStyles.handStack}>
                        <div className={handStyles.hand} aria-hidden="true">
                           <div className={handStyles.handCardWrap}>
                              <div className={handStyles.handSlotEmpty} />
                           </div>
                        </div>
                        <div className={handStyles.handDealIn}>
                           <Hand cards={state.human_hand} />
                        </div>
                     </div>
                  )}

                  {/* ── Passing phase UI ────────────────────────── */}
                  {!roundSummary &&
                     !roundBanner &&
                     !dealingHand &&
                     state.phase === "passing" &&
                     !passTransition && (
                        <Hand
                           cards={state.human_hand}
                           selectedCodes={passSelection}
                           onCardClick={
                              submitting ? undefined : handlePassCardToggle
                           }
                           selectionMode
                        />
                     )}

                  {/* ── Player hand (playing phase) ─────────────── */}
                  {!roundSummary &&
                     !roundBanner &&
                     !dealingHand &&
                     !passTransition &&
                     state.phase === "playing" && (
                        <div className={handStyles.handStack}>
                           <div className={handStyles.hand} aria-hidden="true">
                              <div className={handStyles.handCardWrap}>
                                 <div className={handStyles.handSlotEmpty} />
                              </div>
                           </div>
                           {state.human_hand.length > 0 && (
                              <Hand
                                 cards={state.human_hand}
                                 legalCodes={new Set(state.legal_plays)}
                                 onCardClick={
                                    !busy &&
                                    state.whose_turn === 0 &&
                                    state.legal_plays.length > 0 &&
                                    !state.game_over
                                       ? handlePlayCard
                                       : undefined
                                 }
                              />
                           )}
                        </div>
                     )}

                  {/* ── Game over modal ──────────────────────────── */}
                  {state.game_over && !roundSummary && !shootTheMoon && (
                     <GameOverBlock
                        players={state.players}
                        winnerIndex={state.winner_index}
                     />
                  )}
               </div>
            )}
         </PageLayout>
      </>
   );
}
