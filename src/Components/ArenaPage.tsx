import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
} from "react";
import type { Session } from "@supabase/supabase-js";
import {
  acknowledgeCompetitiveLobbyAudioReady,
  acknowledgeCompetitiveAudioReady,
  activateDuelRoom,
  createDuelRoom,
  endArenaRoom,
  fetchArenaRoom,
  fetchCompetitiveAudioReadinessState,
  fetchArenaInvite,
  fetchCompetitiveClockOffset,
  fetchPartyClockOffset,
  fetchOpenDuelRooms,
  forfeitDuelRoom,
  getFriendlyArenaError,
  heartbeatArenaRoomPresence,
  isArenaRoomRecoverableForUser,
  isGuestArenaPlayer,
  joinArenaRoomByInvite,
  joinDuelRoom,
  leaveArenaRoom,
  normalizeArenaInviteCode,
  prepareTrustedArenaQuestionSet,
  requestArenaRematch,
  reportCompetitiveAudioFailure,
  reconcileArenaRoomPresence,
  resetArenaRoomForRematch,
  type ArenaInvite,
  setPartyAudioState,
  startPreparedPartyQuestion,
  setArenaHostAlbumSelection,
  setArenaLobbyReady,
  skipPartyQuestion,
  submitCompetitiveArenaAnswer,
  submitPartyAnswer,
  syncCompetitiveArenaTimeline,
  syncPartyRoomTimeline,
  startPreparedCompetitiveArenaRoom,
  type ArenaRoom,
  type ArenaRoomMode,
  type ArenaRoomPlayer,
  type CompetitiveAudioReadinessState,
} from "../lib/arenaRooms";
import type { UserProfile } from "../lib/profiles";
import { supabase } from "../lib/supabaseClient";
import {
  ArenaAudioController,
  type ArenaAudioDiagnosticSnapshot,
  type ArenaAudioPhase,
} from "../lib/arenaAudioController";
import {
  getSpotifyAlbumTracks,
  prefetchSpotifyAlbumTracks,
  searchSpotifyAlbums,
  type SpotifyAlbum,
} from "../lib/spotifyApi";
import { sounds } from "../lib/sounds";
import { fetchCloudBadgeStats } from "../lib/cloudBadgeStats";
import { getArenaBadges, type ArenaBadge } from "../lib/badges";
import { isAnonymousUser } from "../lib/authIdentity";
import {
  isArenaDebugEnabled,
  logArenaDiagnostic,
  logArenaReadyDiagnostic,
} from "../lib/arenaDiagnostics";
import { acknowledgeArenaReadyWithRetry } from "../lib/arenaReadyAcknowledgement";
import {
  canReportCompetitiveAudioFailure,
  getCompetitiveRoundKey,
} from "../lib/arenaRoundLifecycle";
import { isOlderArenaRoomSnapshot } from "../lib/arenaRoomSnapshots";
import {
  createArenaRoomRefreshQueue,
  hasLiveArenaMembership,
  isLiveArenaRoom,
  type ArenaRoomRefreshSource,
} from "../lib/arenaRoomRefresh";
import { changeWaitingArenaAlbum } from "../lib/arenaRooms";
import { ArenaSoundCueLedger } from "../lib/arenaSoundCues";
import {
  canPreparePartyHostAudio,
  canStartPartyHostPlayback,
  getPartyAudioRoundKey,
  type PartyAudioRoundIdentity,
} from "../lib/partyAudioLifecycle";
import ArenaActiveRoomCard from "./ArenaActiveRoomCard";
import BadgeEarnedPopup from "./BadgeEarnedPopup";
import GuestBadge from "./GuestBadge";
import {
  getArenaAlbumError,
  getArenaHostStartEligibility,
  getArenaLobbyStartEligibility,
  getArenaStartMembers,
  MIN_ARENA_TRACKS as MIN_QUESTIONS,
  prepareArenaLobbyStart,
} from "../lib/arenaLobbyStart";
import { useAccessibleDialog } from "../hooks/useAccessibleDialog";
import RoomInviteQr from "./RoomInviteQr";
import { arenaInvitationUrl, getArenaInvitationCode } from "../lib/arenaInvite";
import PartyStage from "./PartyStage";
import MultiplayerAccessDialog from "./MultiplayerAccessDialog";
import ShareScore from "./ShareScore";
import { analyticsArenaMode, captureAnalytics } from "../lib/analytics";

const arenaModes = [
  {
    title: "Play With Friends",
    label: "2-10 players",
    description: "Go head to head or invite up to nine friends to the same album quiz.",
    accent: "group",
    roomMode: "group_lobby",
    enabled: true,
  },
  {
    title: "Party Mode",
    label: "Host",
    description:
      "In person game where one host plays music and everyone answers on their phones.",
    accent: "party",
    roomMode: "party_mode",
    enabled: true,
  },
  {
    title: "Championship",
    label: "Final",
    description: "Multi album tournament with one final winner.",
    accent: "championship",
    roomMode: null,
    enabled: false,
  },
] as const;

type DuelPhase =
  | "idle"
  | "syncing"
  | "countdown"
  | "preparing"
  | "partyWaitingAudio"
  | "audioBlocked"
  | "audioSkipped"
  | "answering"
  | "partyAnswerLocked"
  | "partyHostWatching"
  | "correctHold"
  | "reveal";

type DuelResult = {
  isCorrect: boolean;
  points: number;
  correctAnswer: string;
  correctOptionId?: string;
  wasAudioSkipped?: boolean;
  outcome?: "winner" | "wrong" | "opponent" | "timeout" | "skipped";
};

const ALBUMS_PER_PAGE = 8;
const MAX_VISIBLE_ALBUMS = 48;
const QUESTION_TIME_SECONDS = 10;
const START_COUNTDOWN_SECONDS = 3;
const REVEAL_NEXT_QUESTION_DELAY_MS = 2500;
const REVEAL_COUNTDOWN_SECONDS = Math.ceil(REVEAL_NEXT_QUESTION_DELAY_MS / 1000);
const CLIP_LENGTH_SECONDS = 5;
const DUEL_ROOM_REFRESH_MS = 1000;
const QUIET_ROOM_REFRESH_MS = 4000;
const DUEL_OPEN_ROOM_REFRESH_MS = 12000;
const ARENA_PRESENCE_HEARTBEAT_MS = 8000;
const AUDIO_BLOCKED_SKIP_DELAY_MS = 3500;
const ALBUM_SEARCH_DEBOUNCE_MS = 450;
const LEGACY_ARENA_ROOM_STORAGE_KEYS = [
  "tracktest.activeArenaRoomId",
  "tracktestArenaRoomId",
  "tracktest_arena_room_id",
];

function getArenaQuestionTotal(room: ArenaRoom) {
  return room.mode === "party_mode"
    ? room.quizQuestions.length
    : room.competitiveTargetQuestionCount || room.quizQuestions.length;
}

function getCompetitiveAudioFailureMessage(reason?: string | null) {
  const normalizedReason = (reason || "").toUpperCase();

  if (normalizedReason.includes("PLAYER_DISCONNECTED")) {
    return "A player disconnected before the round was ready. Question skipped for everyone.";
  }

  if (
    normalizedReason.includes("READINESS_SYNC") ||
    normalizedReason.includes("READINESS") ||
    normalizedReason.includes("ACK") ||
    normalizedReason.includes("DEADLINE")
  ) {
    return "Audio loaded, but room readiness could not be synchronized. Question skipped for everyone.";
  }

  if (
    normalizedReason.includes("SERVER_STATE") ||
    normalizedReason.includes("ROUND_KEY") ||
    normalizedReason.includes("MATCH_GENERATION")
  ) {
    return "The shared round changed before readiness completed. Question skipped for everyone.";
  }

  return "Audio unavailable on a player device. Question skipped for everyone.";
}

const ARENA_MODE_SETTINGS: Record<
  ArenaRoomMode,
  {
    title: string;
    roomTitle: string;
    activeTitle: string;
    resultsTitle: string;
    maxPlayers: number;
    minPlayersToStart: number;
  }
> = {
  duel: {
    title: "Duel",
    roomTitle: "Duel Room",
    activeTitle: "Duel Active",
    resultsTitle: "Duel Results",
    maxPlayers: 2,
    minPlayersToStart: 2,
  },
  group_lobby: {
    title: "Group Lobby",
    roomTitle: "Group Lobby",
    activeTitle: "Group Lobby Active",
    resultsTitle: "Group Results",
    maxPlayers: 10,
    minPlayersToStart: 3,
  },
  party_mode: {
    title: "Party Mode",
    roomTitle: "Party Room",
    activeTitle: "Party Mode Live",
    resultsTitle: "Party Results",
    maxPlayers: 30,
    minPlayersToStart: 2,
  },
};
const RING_RADIUS = 54;
const FRIENDS_ROOM_SETTINGS = {
  ...ARENA_MODE_SETTINGS.group_lobby,
  title: "Play With Friends",
  roomTitle: "Friends Room",
  minPlayersToStart: 2,
};
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

function clearStoredArenaRoomReferences() {
  for (const key of LEGACY_ARENA_ROOM_STORAGE_KEYS) {
    try {
      window.localStorage.removeItem(key);
    } catch {
      // Storage can be unavailable in privacy-restricted browser contexts.
    }

    try {
      window.sessionStorage.removeItem(key);
    } catch {
      // The database membership remains the source of truth.
    }
  }
}

type ArenaPageProps = {
  session: Session | null;
  profile: UserProfile | null;
  onHome: () => void;
  onLogin: () => void;
  onGuest: () => void;
  isGuestNamePromptOpen: boolean;
  inviteCode?: string | null;
  onInviteRequested: (code: string) => void;
  recoveredRoom?: ArenaRoom | null;
  onArenaRoomChange?: (room: ArenaRoom | null) => void;
  onInviteHandled?: () => void;
  onProgressionUpdated?: () => void;
  navigationNotice?: string;
};

type ArenaTheme = ArenaRoomMode | "championship";

function ArenaPage({
  session,
  profile,
  onHome,
  onLogin,
  onGuest,
  isGuestNamePromptOpen,
  inviteCode,
  onInviteRequested,
  recoveredRoom,
  onArenaRoomChange,
  onInviteHandled,
  onProgressionUpdated,
  navigationNotice,
}: ArenaPageProps) {
  const [isAccessPromptOpen, setIsAccessPromptOpen] = useState(true);
  const [selectedArenaTheme, setSelectedArenaTheme] =
    useState<ArenaTheme | null>(null);
  const [activeArenaMode, setActiveArenaMode] = useState<ArenaRoomMode | null>(
    null
  );
  const [searchTerm, setSearchTerm] = useState("");
  const [roomCodeInput, setRoomCodeInput] = useState("");
  const [selectedAlbum, setSelectedAlbum] = useState<SpotifyAlbum | null>(null);
  const [albums, setAlbums] = useState<SpotifyAlbum[]>([]);
  const [visibleAlbumCount, setVisibleAlbumCount] = useState(ALBUMS_PER_PAGE);
  const [rooms, setRooms] = useState<ArenaRoom[]>([]);
  const [activeRoom, setActiveRoom] = useState<ArenaRoom | null>(null);
  useEffect(() => {
    const userId = session?.user.id;
    const member = activeRoom?.players.find(player => player.userId === userId);
    if (!activeRoom || !userId || !member) return;
    const key = `${userId}:${activeRoom.id}:${activeRoom.roundNumber}`;
    const context = {mode: analyticsArenaMode(activeRoom), album_id: activeRoom.albumId};
    if (activeRoom.status === "active" && !member.leftAt) {
      captureAnalytics("game_started", context, key, true);
    } else if (activeRoom.status === "finished") {
      const outcome = member.resultStatus === "forfeit" ? "forfeit" : member.finishedAt || activeRoom.hostUserId === userId
        ? "completed" : null;
      if (outcome) captureAnalytics("game_finished", {...context, outcome}, key, true);
    }
  }, [activeRoom, session?.user.id]);
  const [message, setMessage] = useState("");
  const [isPrivateRoom, setIsPrivateRoom] = useState(false);
  const [pendingPublicRoom, setPendingPublicRoom] = useState<ArenaRoom | null>(
    null
  );
  const [pendingInvite, setPendingInvite] = useState<ArenaInvite | null>(null);
  const [isInviteLoading, setIsInviteLoading] = useState(false);
  const [inviteError, setInviteError] = useState("");
  const [isJoiningInvite, setIsJoiningInvite] = useState(false);
  const [isChoosingRematchAlbum, setIsChoosingRematchAlbum] = useState(false);
  const [isClosingActiveRoom, setIsClosingActiveRoom] = useState(false);
  const [isLeavingRoom, setIsLeavingRoom] = useState(false);
  const [isSearching, setIsSearching] = useState(false);
  const [isLoadingRooms, setIsLoadingRooms] = useState(false);
  const [isCreatingRoom, setIsCreatingRoom] = useState(false);
  const [isPreparingDuel, setIsPreparingDuel] = useState(false);
  const [isUpdatingLobbyReady, setIsUpdatingLobbyReady] = useState(false);
  const [startError, setStartError] = useState("");
  const [albumPlaybackError, setAlbumPlaybackError] = useState(false);
  const [isConfirmingEndLobby, setIsConfirmingEndLobby] = useState(false);
  const [stageRoomId, setStageRoomId] = useState<string | null>(null);
  const startRequestInFlightRef = useRef(false);
  const canShowRoomDialogs = Boolean(session?.user) && !isGuestNamePromptOpen;
  const isArenaDialogOpen = canShowRoomDialogs && Boolean(
    activeRoom ||
      activeArenaMode ||
      pendingInvite ||
      pendingPublicRoom ||
      inviteError ||
      isInviteLoading
  );
  const canDismissArenaDialog = Boolean(
    !activeRoom && !pendingInvite && !inviteError
  );
  const isConfirmationDialogOpen = canShowRoomDialogs && Boolean(
    albumPlaybackError || (isConfirmingEndLobby && activeRoom)
  );
  const canOpenStage = canShowRoomDialogs && activeRoom?.mode === "party_mode" &&
    activeRoom.hostUserId === session?.user.id && activeRoom.status !== "cancelled";
  const isStageOpen = canOpenStage && stageRoomId === activeRoom?.id && !isConfirmationDialogOpen;
  const arenaDialogRef = useAccessibleDialog<HTMLDivElement>({
    open: isArenaDialogOpen && !isConfirmationDialogOpen && !isStageOpen,
    closeOnEscape: canDismissArenaDialog,
    focusDialog: true,
    onClose: () => {
      if (!canDismissArenaDialog) return;
      setActiveArenaMode(null);
      setSelectedArenaTheme(null);
      setPendingPublicRoom(null);
      setSelectedAlbum(null);
      setAlbums([]);
      setMessage("");
    },
  });
  const albumErrorDialogRef = useAccessibleDialog<HTMLDivElement>({
    open: canShowRoomDialogs && albumPlaybackError,
    closeOnEscape: false,
  });
  const endLobbyDialogRef = useAccessibleDialog<HTMLDivElement>({
    open: canShowRoomDialogs && isConfirmingEndLobby && Boolean(activeRoom),
    closeOnEscape: false,
  });

  const [duelScore, setDuelScore] = useState(0);
  const [duelCorrectAnswers, setDuelCorrectAnswers] = useState(0);
  const [duelAnswerTimes, setDuelAnswerTimes] = useState<number[]>([]);
  const [duelStreak, setDuelStreak] = useState(0);
  const [duelTimeRemaining, setDuelTimeRemaining] = useState(QUESTION_TIME_SECONDS);
  const [duelStartCountdown, setDuelStartCountdown] = useState(
    START_COUNTDOWN_SECONDS
  );
  const [duelSyncCountdown, setDuelSyncCountdown] = useState(0);
  const [duelRevealCountdown, setDuelRevealCountdown] = useState(
    REVEAL_COUNTDOWN_SECONDS
  );
  const [duelSelectedAnswer, setDuelSelectedAnswer] = useState("");
  const [duelPhase, setDuelPhase] = useState<DuelPhase>("idle");
  const [duelAudioFallbackMessage, setDuelAudioFallbackMessage] = useState("");
  const [duelAudioRetryUsed, setDuelAudioRetryUsed] = useState(false);
  const [isDuelClipPlaying, setIsDuelClipPlaying] = useState(false);
  const [isDuelFinished, setIsDuelFinished] = useState(false);
  const [duelRevealMessage, setDuelRevealMessage] = useState("");
  const [duelLastResult, setDuelLastResult] = useState<DuelResult | null>(null);
  const [duelFlash, setDuelFlash] = useState<
    "good" | "bad" | "opponent" | "timeout" | null
  >(null);
  const [isDuelMuted, setIsDuelMuted] = useState(sounds.isMuted());
  const [competitiveClockOffsetMs, setCompetitiveClockOffsetMs] = useState(0);
  const [partyClockOffsetMs, setPartyClockOffsetMs] = useState(0);
  const [isArenaAudioUnlocked, setIsArenaAudioUnlocked] = useState(false);
  const [lobbyAudioMessage, setLobbyAudioMessage] = useState("");
  const [isAudioDebugExpanded, setIsAudioDebugExpanded] = useState(false);
  const [audioDebugSnapshot, setAudioDebugSnapshot] =
    useState<ArenaAudioDiagnosticSnapshot | null>(null);
  const [competitiveReadinessDebug, setCompetitiveReadinessDebug] =
    useState<CompetitiveAudioReadinessState | null>(null);
  const [earnedMultiplayerBadges, setEarnedMultiplayerBadges] = useState<
    ArenaBadge[]
  >([]);

  const duelAudioRef = useRef<HTMLAudioElement | null>(null);
  const duelAudioFallbackTimerRef = useRef<number | null>(null);
  const duelClipCompletedRef = useRef(false);
  const duelPhaseRef = useRef<DuelPhase>("idle");
  const duelSelectedAnswerRef = useRef("");
  const activeRoundKeyRef = useRef<string>("");
  const progressionSyncedRoundRef = useRef<string>("");
  const audioMetricsLoggedRoundRef = useRef<string>("");
  const competitiveQuestionKeyRef = useRef<string>("");
  const competitiveAudioStartKeyRef = useRef<string>("");
  const competitiveAudioReadyKeyRef = useRef<string>("");
  const competitiveClockOffsetRef = useRef(0);
  const competitiveAudioFailureKeyRef = useRef<string>("");
  const competitiveLobbyReadyKeyRef = useRef<string>("");
  const competitiveLobbyStartKeyRef = useRef<string>("");
  const competitiveRevealSoundKeyRef = useRef<string>("");
  const competitiveCountdownSoundKeyRef = useRef<string>("");
  const soundCuesRef = useRef(new ArenaSoundCueLedger());
  const partyQuestionKeyRef = useRef<string>("");
  const partyAudioPrepareKeyRef = useRef<string>("");
  const partyAudioStartKeyRef = useRef<string>("");
  const preparePartyHostQuestionRef = useRef<
    (
      isManualRetry: boolean,
      expectedIdentity: PartyAudioRoundIdentity
    ) => Promise<void>
  >(async () => undefined);
  const leavingRoomIdRef = useRef<string | null>(null);
  const ignoredRoomIdsRef = useRef(new Set<string>());
  const activeRoomIdRef = useRef<string | null>(null);
  const activeRoomSnapshotRef = useRef<ArenaRoom | null>(null);
  const activeRoomRefreshRequestRef = useRef(0);
  const roomRefreshQueueRef = useRef<{
    roomId: string;
    userId: string;
    queue: ReturnType<typeof createArenaRoomRefreshQueue>;
  } | null>(null);
  const roomSocketConnectedRef = useRef(false);
  const activeQuestionRunKeyRef = useRef("");
  const arenaAudioControllerRef = useRef<ArenaAudioController | null>(null);
  const albumSearchRequestRef = useRef<AbortController | null>(null);
  const albumSearchSequenceRef = useRef(0);
  const gamePanelRef = useRef<HTMLElement | null>(null);
  const gameEntryScrollKeyRef = useRef("");
  const multiplayerBadgeBaselineRef = useRef<{
    key: string;
    unlockedIds: Set<string>;
  } | null>(null);
  const multiplayerBadgeResultKeyRef = useRef("");

  if (!arenaAudioControllerRef.current) {
    arenaAudioControllerRef.current = new ArenaAudioController();
  }

  const arenaAudioController = arenaAudioControllerRef.current;
  const dismissEarnedMultiplayerBadge = useCallback(() => {
    setEarnedMultiplayerBadges((badges) => badges.slice(1));
  }, []);

  arenaAudioController.setCallbacks({
    onPlaybackChange: setIsDuelClipPlaying,
    onPlaybackStopped: (roundKey, reason) => {
      if (
        roundKey === activeQuestionRunKeyRef.current &&
        ["shared-clip-ended", "clip-time-reached", "media-ended"].includes(reason)
      ) {
        duelClipCompletedRef.current = true;
      }
    },
    onPlaybackFailure: ({
      roundKey,
      reason,
      message: audioMessage,
      errorName,
      errorMessage,
    }) => {
      console.error("Arena audio playback failed:", {
        roundKey,
        reason,
        message: audioMessage,
        errorName,
        errorMessage,
      });
      const room = activeRoomSnapshotRef.current;
      if (
        room?.mode !== "party_mode" &&
        room?.status === "active" &&
        room.competitiveRoundPhase === "preparing_audio"
      ) {
        void failCompetitiveQuestionAudio(
          `MEDIA_FAILURE:${reason}: ${audioMessage}`,
          roundKey
        );
      } else if (room?.mode !== "party_mode" && room?.status === "active") {
        logArenaDiagnostic("STALE_AUDIO_FAILURE_IGNORED", {
          roomId: room.id,
          matchGeneration: room.roundNumber,
          roundId: room.competitiveRoundId,
          roundIndex: room.competitiveQuestionIndex,
          serverPhase: room.competitiveRoundPhase,
          clientPhase: duelPhaseRef.current,
          roundKey,
          reason,
          audioMessage,
          errorName,
          errorMessage,
        });
        setDuelAudioFallbackMessage(
          "Audio stopped on this device. The shared round continues."
        );
      } else {
        enterDuelAudioFallback(audioMessage, roundKey);
      }
    },
    onDiagnostic: setAudioDebugSnapshot,
  });

  const isPartyMode = activeRoom?.mode === "party_mode";
  const isCompetitiveMode = Boolean(
    activeRoom && ["duel", "group_lobby"].includes(activeRoom.mode)
  );
  const isPartyHost = Boolean(
    isPartyMode && activeRoom?.hostUserId === session?.user.id
  );
  const gameQuestionIndex = isPartyMode
    ? activeRoom?.partyQuestionIndex || 0
    : activeRoom?.competitiveQuestionIndex || 0;
  const currentDuelQuestion = activeRoom?.quizQuestions[gameQuestionIndex];
  const arenaQuestionTotal = activeRoom
    ? getArenaQuestionTotal(activeRoom)
    : 0;
  const activeQuestionRunKey = activeRoom
    ? activeRoom.mode === "party_mode"
      ? getPartyAudioRoundKey({
          roomId: activeRoom.id,
          matchGeneration: activeRoom.roundNumber,
          questionIndex: gameQuestionIndex,
        })
      : activeRoom.competitiveRoundId
        ? getCompetitiveRoundKey({
            roomId: activeRoom.id,
            matchGeneration: activeRoom.roundNumber,
            roundId: activeRoom.competitiveRoundId,
            questionIndex: gameQuestionIndex,
          })
        : `${activeRoom.id}:${activeRoom.roundNumber}:pending:${gameQuestionIndex}`
    : "";
  activeRoomIdRef.current = activeRoom?.id || null;
  activeRoomSnapshotRef.current = activeRoom;
  activeQuestionRunKeyRef.current = activeQuestionRunKey;
  competitiveClockOffsetRef.current = competitiveClockOffsetMs;
  duelPhaseRef.current = duelPhase;
  duelSelectedAnswerRef.current = duelSelectedAnswer;
  const selectedMode =
    activeArenaMode || pendingInvite?.mode || pendingPublicRoom?.mode || activeRoom?.mode || null;
  const modeSettings =
    activeArenaMode && activeArenaMode !== "party_mode"
      ? FRIENDS_ROOM_SETTINGS
      : selectedMode && selectedMode in ARENA_MODE_SETTINGS
      ? ARENA_MODE_SETTINGS[selectedMode as ArenaRoomMode]
      : ARENA_MODE_SETTINGS.duel;
  const cappedAlbums = albums.slice(0, MAX_VISIBLE_ALBUMS);
  const visibleAlbums = cappedAlbums.slice(0, visibleAlbumCount);
  const hasMoreAlbums = visibleAlbums.length < cappedAlbums.length;
  const duelTimerProgress = Math.max(0, duelTimeRemaining / QUESTION_TIME_SECONDS);
  const duelRingOffset = RING_CIRCUMFERENCE * (1 - duelTimerProgress);
  const currentArenaPlayer = activeRoom?.players.find(
    (player) => player.userId === session?.user.id
  );
  const currentCompetitiveReadinessDebug =
    competitiveReadinessDebug?.roundKey === activeQuestionRunKey
      ? competitiveReadinessDebug
      : null;
  const duelAnsweredCount = isPartyMode
    ? Math.max(
        currentArenaPlayer?.currentQuestionIndex || 0,
        duelAnswerTimes.length
      )
    : currentArenaPlayer?.roundsPlayed || 0;
  const duelLiveAccuracy =
    duelAnsweredCount > 0
      ? Math.round((duelCorrectAnswers / duelAnsweredCount) * 100)
      : 0;
  const shouldShowDuelDanger =
    duelPhase === "answering" && duelTimeRemaining <= 3 && !duelSelectedAnswer;
  const visibleRecoveryRoom =
    [activeRoom, recoveredRoom].find(
      (room): room is ArenaRoom =>
        Boolean(
          room &&
            !ignoredRoomIdsRef.current.has(room.id) &&
            isArenaRoomRecoverableForUser(room, session?.user.id)
        )
    ) || null;
  const shouldShowAlbumDock = Boolean(
    selectedAlbum && (!activeRoom || isChoosingRematchAlbum)
  );
  const visibleMessage =
    message || (navigationNotice ? navigationNotice.split("|")[0] : "");

  const burstPieces = useMemo(
    () =>
      Array.from({ length: 12 }, (_, index) => ({
        id: index,
        rotation: `${index * 30}deg`,
        color: ["#7c5cff", "#2ee66b", "#ff4fa0", "#f2f0ea"][index % 4],
      })),
    [gameQuestionIndex]
  );

  useEffect(() => {
    if (!activeArenaMode) {
      return;
    }

    void loadOpenRooms(false);
  }, [activeArenaMode, session?.user?.id, inviteCode]);

  useEffect(() => {
    const query = searchTerm.trim();
    if (
      !activeArenaMode ||
      (activeRoom && !isChoosingRematchAlbum) ||
      query.length < 2
    ) {
      return;
    }

    const debounceId = window.setTimeout(() => {
      void runArenaAlbumSearch(query);
    }, ALBUM_SEARCH_DEBOUNCE_MS);

    return () => window.clearTimeout(debounceId);
  }, [activeArenaMode, activeRoom?.id, isChoosingRematchAlbum, searchTerm]);

  useEffect(
    () => () => {
      albumSearchRequestRef.current?.abort();
    },
    []
  );

  useEffect(() => {
    function handleEscape(event: KeyboardEvent) {
      if (event.key !== "Escape" || activeRoom || pendingInvite || inviteError) {
        return;
      }

      setActiveArenaMode(null);
      setSelectedArenaTheme(null);
      setPendingPublicRoom(null);
      setSelectedAlbum(null);
      setAlbums([]);
      setMessage("");
    }

    window.addEventListener("keydown", handleEscape);

    return () => window.removeEventListener("keydown", handleEscape);
  }, [activeRoom, inviteError, pendingInvite]);

  useEffect(() => {
    let isActive = true;

    async function loadInvite() {
      if (!inviteCode || !session?.user.id) {
        setPendingInvite(null);
        setInviteError("");
        return;
      }

      setIsInviteLoading(true);
      setInviteError("");
      setPendingPublicRoom(null);
      updateActiveRoom(null);

      const { invite, error } = await fetchArenaInvite(inviteCode);

      if (!isActive) {
        return;
      }

      if (invite) {
        setPendingInvite(invite);
        setActiveArenaMode(invite.mode);
        setSelectedArenaTheme(invite.mode);
      } else {
        setPendingInvite(null);
        setInviteError(error || "Invite not found.");
        setActiveArenaMode("duel");
        setSelectedArenaTheme("duel");
      }

      setIsInviteLoading(false);
    }

    void loadInvite();

    return () => {
      isActive = false;
    };
  }, [inviteCode, session?.user.id]);

  useEffect(() => {
    if (
      !recoveredRoom ||
      activeRoom ||
      activeArenaMode ||
      pendingInvite ||
      inviteCode ||
      ignoredRoomIdsRef.current.has(recoveredRoom.id) ||
      !isArenaRoomRecoverableForUser(recoveredRoom, session?.user.id)
    ) {
      return;
    }

    updateActiveRoom(recoveredRoom);
    resetDuelLocalState();
  }, [activeArenaMode, activeRoom, inviteCode, pendingInvite, recoveredRoom, session?.user.id]);

  useEffect(() => {
    if (!activeArenaMode || activeRoom) {
      return;
    }

    const refreshId = window.setInterval(() => {
      void loadOpenRooms(false);
    }, DUEL_OPEN_ROOM_REFRESH_MS);

    return () => window.clearInterval(refreshId);
  }, [activeRoom, activeArenaMode]);

  const watchedRoomId = activeRoom?.id;
  const watchedUserId = session?.user.id;
  const watchRoomChanges = isLiveArenaRoom(activeRoom?.status);

  useEffect(() => {
    if (!watchedRoomId || !watchedUserId) {
      activeRoundKeyRef.current = "";
      return;
    }

    let lastPollAt = 0;
    const refreshId = window.setInterval(() => {
      const status = activeRoomSnapshotRef.current?.status;
      if (!navigator.onLine || (document.hidden && status !== "active" && status !== "starting")) return;
      const interval = status === "finished" || (status === "waiting" && roomSocketConnectedRef.current)
        ? QUIET_ROOM_REFRESH_MS : DUEL_ROOM_REFRESH_MS;
      const now = Date.now();
      if (now - lastPollAt < interval) return;
      lastPollAt = now;
      void refreshActiveRoom(false, "poll");
    }, DUEL_ROOM_REFRESH_MS);

    const handleOnline = () => void refreshActiveRoom(false, "online");
    const handleVisible = () => {
      if (!document.hidden && navigator.onLine) void refreshActiveRoom(false, "visible");
    };
    window.addEventListener("online", handleOnline);
    document.addEventListener("visibilitychange", handleVisible);

    return () => {
      window.clearInterval(refreshId);
      window.removeEventListener("online", handleOnline);
      document.removeEventListener("visibilitychange", handleVisible);
      const queue = roomRefreshQueueRef.current;
      if (queue?.roomId === watchedRoomId && queue.userId === watchedUserId) {
        queue.queue.close();
        roomRefreshQueueRef.current = null;
      }
    };
  }, [watchedRoomId, watchedUserId]);

  useEffect(() => {
    const client = supabase;
    if (!client || !watchedRoomId || !watchedUserId || !watchRoomChanges) return;

    let disposed = false;
    const handleChange = () => {
      const status = activeRoomSnapshotRef.current?.status;
      if (!disposed && (!document.hidden || status === "starting" || status === "active")) {
        void refreshActiveRoom(false, "realtime");
      }
    };
    const channel = client
      .channel(`arena-game-${watchedRoomId}-${crypto.randomUUID()}`)
      .on(
        "postgres_changes",
        {
          event: "UPDATE",
          schema: "public",
          table: "arena_rooms",
          filter: `id=eq.${watchedRoomId}`,
        },
        handleChange
      )
      .on(
        "postgres_changes",
        {
          event: "*",
          schema: "public",
          table: "arena_room_players",
          filter: `room_id=eq.${watchedRoomId}`,
        },
        handleChange
      )
      .subscribe((status) => {
        if (disposed) return;
        roomSocketConnectedRef.current = status === "SUBSCRIBED";
        // The SDK retries this channel. A fresh read covers changes missed while disconnected.
        handleChange();
      });

    return () => {
      disposed = true;
      roomSocketConnectedRef.current = false;
      void client.removeChannel(channel);
    };
  }, [watchedRoomId, watchedUserId, watchRoomChanges]);

  useEffect(() => {
    if (
      !activeRoom ||
      !session?.user.id ||
      !["waiting", "starting", "active"].includes(activeRoom.status)
    ) {
      return;
    }

    const roomId = activeRoom.id;
    let cancelled = false;

    const pulsePresence = async () => {
      if (cancelled || !navigator.onLine) return;

      await heartbeatArenaRoomPresence(roomId);
      const roomSnapshot = activeRoomSnapshotRef.current;
      if (!roomSnapshot || roomSnapshot.id !== roomId) {
        return;
      }

      const reconciliation = await reconcileArenaRoomPresence(roomId);
      if (cancelled || reconciliation.error) return;

      if (
        reconciliation.result?.changed === true ||
        reconciliation.result?.hostClosed === true
      ) {
        const refreshed = await fetchArenaRoom(roomId);
        if (!cancelled && refreshed.room) {
          updateActiveRoom(refreshed.room);
        }
      }
    };

    void pulsePresence();
    const heartbeatId = window.setInterval(
      () => void pulsePresence(),
      ARENA_PRESENCE_HEARTBEAT_MS
    );
    const handleVisible = () => {
      if (document.visibilityState === "visible") void pulsePresence();
    };
    window.addEventListener("focus", pulsePresence);
    document.addEventListener("visibilitychange", handleVisible);

    return () => {
      cancelled = true;
      window.clearInterval(heartbeatId);
      window.removeEventListener("focus", pulsePresence);
      document.removeEventListener("visibilitychange", handleVisible);
    };
  }, [activeRoom?.id, activeRoom?.status, session?.user.id]);

  useEffect(() => {
    if (!activeRoom) {
      activeRoundKeyRef.current = "";
      return;
    }

    const roundKey = `${activeRoom.id}:${activeRoom.roundNumber}:${activeRoom.status}:${activeRoom.startedAt || ""}`;

    if (!activeRoundKeyRef.current) {
      activeRoundKeyRef.current = roundKey;
      return;
    }

    if (activeRoundKeyRef.current === roundKey) {
      return;
    }

    const previousRoomParts = activeRoundKeyRef.current.split(":");
    const previousRoomId = previousRoomParts[0];
    const previousMatchGeneration = Number(previousRoomParts[1]);
    activeRoundKeyRef.current = roundKey;

    if (previousRoomId !== activeRoom.id) {
      resetDuelLocalState();
      return;
    }

    if (activeRoom.status === "waiting") {
      if (previousMatchGeneration !== activeRoom.roundNumber) {
        arenaAudioController.resetMatch("remote-rematch-generation");
      }
      resetDuelLocalState();
      return;
    }

    if (
      activeRoom.mode !== "party_mode" &&
      activeRoom.status === "active" &&
      activeRoom.quizQuestions.length > 0
    ) {
      const startsAtMs = activeRoom.startedAt ? Date.parse(activeRoom.startedAt) : 0;
      resetDuelLocalState(startsAtMs && Date.now() < startsAtMs ? "syncing" : "idle");
    }
  }, [
    activeRoom?.id,
    activeRoom?.roundNumber,
    activeRoom?.status,
    activeRoom?.startedAt,
    activeRoom?.quizQuestions.length,
  ]);

  useEffect(() => {
    if (
      !activeRoom ||
      activeRoom.status !== "active" ||
      activeRoom.quizQuestions.length === 0 ||
      !window.matchMedia("(max-width: 760px)").matches
    ) {
      return;
    }

    const entryKey = `${activeRoom.id}:${activeRoom.roundNumber}`;
    if (gameEntryScrollKeyRef.current === entryKey) return;
    gameEntryScrollKeyRef.current = entryKey;

    const frameId = window.requestAnimationFrame(() => {
      gamePanelRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
      gamePanelRef.current?.focus({ preventScroll: true });
    });

    return () => window.cancelAnimationFrame(frameId);
  }, [
    activeRoom?.id,
    activeRoom?.roundNumber,
    activeRoom?.status,
    activeRoom?.quizQuestions.length,
  ]);

  useEffect(() => {
    if (
      !activeRoom ||
      activeRoom.mode !== "party_mode" ||
      activeRoom.status !== "active"
    ) {
      return;
    }

    let isActive = true;

    const syncClock = async () => {
      const { offsetMs } = await fetchPartyClockOffset(activeRoom.id);
      if (isActive) {
        setPartyClockOffsetMs(offsetMs);
      }
    };

    void syncClock();
    const clockSyncId = window.setInterval(syncClock, 30000);

    return () => {
      isActive = false;
      window.clearInterval(clockSyncId);
    };
  }, [activeRoom?.id, activeRoom?.roundNumber, activeRoom?.status]);

  useEffect(() => {
    if (!activeRoom || !isCompetitiveMode || activeRoom.status !== "active") {
      return;
    }

    let isActive = true;

    const syncClock = async () => {
      const { offsetMs } = await fetchCompetitiveClockOffset(activeRoom.id);
      if (isActive) {
        setCompetitiveClockOffsetMs(offsetMs);
      }
    };

    void syncClock();
    const clockSyncId = window.setInterval(syncClock, 30000);

    return () => {
      isActive = false;
      window.clearInterval(clockSyncId);
    };
  }, [activeRoom?.id, activeRoom?.roundNumber, activeRoom?.status, isCompetitiveMode]);

  useEffect(() => {
    const audio = duelAudioRef.current;
    if (!audio) return;

    arenaAudioController.attach(audio);

    return () => {
      arenaAudioController.dispose();
    };
  }, [arenaAudioController]);

  useEffect(() => {
    if (!activeRoom) return;
    arenaAudioController.noteDiagnostic("SERVER_PHASE_SEEN", {
      roomStatus: activeRoom.status,
      serverPhase: isPartyMode
        ? activeRoom.partyQuestionPhase
        : activeRoom.competitiveRoundPhase,
      readyCount: activeRoom.competitiveReadyCount,
      requiredReadyCount: activeRoom.competitiveRequiredReadyCount,
    });
  }, [
    activeRoom?.id,
    activeRoom?.status,
    activeRoom?.roundNumber,
    activeRoom?.competitiveRoundId,
    activeRoom?.competitiveRoundPhase,
    activeRoom?.partyQuestionPhase,
    activeRoom?.competitiveReadyCount,
    activeRoom?.competitiveRequiredReadyCount,
    arenaAudioController,
    isPartyMode,
  ]);

  useEffect(() => {
    const roundKey = activeQuestionRunKey;
    const previewUrl = currentDuelQuestion?.correctTrack.previewUrl || "";
    const ownsRoundAudio = Boolean(
      activeRoom &&
        (activeRoom.status === "active" ||
          (isCompetitiveMode && activeRoom.status === "starting")) &&
        roundKey &&
        previewUrl &&
        (!isPartyMode || isPartyHost)
    );

    if (!ownsRoundAudio || !activeRoom || !currentDuelQuestion) {
      arenaAudioController.stopAll("no-active-audio-round");
      return;
    }

    const prefetchIndexes = isPartyMode
      ? [gameQuestionIndex + 1, gameQuestionIndex + 2]
      : [gameQuestionIndex + 1, gameQuestionIndex + 2];
    const prefetchTargets = Array.from(new Set(prefetchIndexes))
      .filter((index) => index > gameQuestionIndex)
      .map((index) => ({
        roundIndex: index,
        previewUrl:
          activeRoom.quizQuestions[index]?.correctTrack.previewUrl || "",
        clipStartSeconds:
          activeRoom.quizQuestions[index]?.clipStartSeconds || 0,
      }))
      .filter((target) => Boolean(target.previewUrl));
    if (!isPartyMode) {
      const reserve = activeRoom.competitiveReserveQuestions[0];
      if (reserve?.correctTrack.previewUrl) {
        prefetchTargets.push({
          roundIndex: arenaQuestionTotal,
          previewUrl: reserve.correctTrack.previewUrl,
          clipStartSeconds: reserve.clipStartSeconds,
        });
      }
    }
    const phase: ArenaAudioPhase = isPartyMode
      ? activeRoom.partyQuestionPhase === "awaiting_audio"
        ? "party_waiting_audio"
        : activeRoom.partyQuestionPhase === "answering"
          ? "party_host_watching"
          : activeRoom.partyQuestionPhase
      : activeRoom.competitiveRoundPhase;
    const serverTimestamp = isPartyMode
      ? activeRoom.partyClipStartsAt
      : activeRoom.competitiveAnswerStartsAt;

    arenaAudioController.prepareRound(
      {
        roomId: activeRoom.id,
        matchGeneration: activeRoom.roundNumber,
        userId: session?.user.id,
        authType: session?.user.is_anonymous ? "anonymous" : "permanent",
        playerRole:
          activeRoom.hostUserId === session?.user.id ? "host" : "player",
        mode: activeRoom.mode,
        roundKey,
        roundId:
          activeRoom.competitiveRoundId ||
          `party:${activeRoom.roundNumber}:${gameQuestionIndex}`,
        roundIndex: gameQuestionIndex,
        phase,
        previewUrl,
        clipStartSeconds: currentDuelQuestion.clipStartSeconds,
        serverTimestamp,
      },
      prefetchTargets
    );
  }, [
    activeQuestionRunKey,
    activeRoom,
    arenaQuestionTotal,
    arenaAudioController,
    currentDuelQuestion,
    gameQuestionIndex,
    isPartyHost,
    isPartyMode,
    session?.user.is_anonymous,
    session?.user.id,
    isCompetitiveMode,
  ]);

  useEffect(() => {
    if (
      !activeRoom ||
      !isCompetitiveMode ||
      activeRoom.status !== "starting" ||
      !activeRoom.competitiveRoundId ||
      !currentDuelQuestion ||
      currentArenaPlayer?.isReady
    ) {
      return;
    }

    const readinessKey = `${activeRoom.id}:${activeRoom.roundNumber}:${activeRoom.competitiveRoundId}:lobby`;
    if (competitiveLobbyReadyKeyRef.current === readinessKey) return;

    if (!arenaAudioController.isMediaUnlocked()) {
      setIsArenaAudioUnlocked(false);
      setLobbyAudioMessage("Tap to enable game audio before the match starts.");
      return;
    }

    competitiveLobbyReadyKeyRef.current = readinessKey;
    void confirmCompetitiveLobbyAudio(false).finally(() => {
      if (competitiveLobbyReadyKeyRef.current === readinessKey) {
        competitiveLobbyReadyKeyRef.current = "";
      }
    });
  }, [
    activeQuestionRunKey,
    activeRoom?.id,
    activeRoom?.roundNumber,
    activeRoom?.status,
    activeRoom?.competitiveRoundId,
    currentArenaPlayer?.isReady,
    currentDuelQuestion,
    isArenaAudioUnlocked,
    isCompetitiveMode,
  ]);

  useEffect(() => {
    if (
      !activeRoom ||
      !isCompetitiveMode ||
      activeRoom.status !== "starting" ||
      activeRoom.hostUserId !== session?.user.id
    ) {
      return;
    }

    const presentPlayers = getArenaStartMembers(activeRoom);
    if (
      presentPlayers.length === 0 ||
      presentPlayers.some((player) => !player.isReady)
    ) {
      return;
    }

    const startKey = `${activeRoom.id}:${activeRoom.roundNumber}:${activeRoom.competitiveRoundId}`;
    if (competitiveLobbyStartKeyRef.current === startKey) return;
    competitiveLobbyStartKeyRef.current = startKey;

    const startPreparedRoom = async () => {
      setLobbyAudioMessage("Audio ready on every device. Starting match...");
      const result = await startPreparedCompetitiveArenaRoom(activeRoom.id);
      if (result.room && result.started) {
        updateActiveRoom(result.room);
        resetDuelLocalState("syncing");
      } else {
        if (result.room) updateActiveRoom(result.room);
        setLobbyAudioMessage(result.error || "Waiting for every active player to be ready...");
        competitiveLobbyStartKeyRef.current = "";
      }
    };

    void startPreparedRoom();
  }, [
    activeRoom,
    isCompetitiveMode,
    session?.user.id,
  ]);

  useEffect(() => {
    const roomSnapshot = activeRoomSnapshotRef.current;
    if (
      !roomSnapshot ||
      !isPartyHost ||
      roomSnapshot.status !== "active" ||
      roomSnapshot.partyQuestionPhase !== "preparing_audio" ||
      roomSnapshot.partyClipStartsAt ||
      !currentDuelQuestion
    ) {
      return;
    }

    const identity: PartyAudioRoundIdentity = {
      roomId: roomSnapshot.id,
      matchGeneration: roomSnapshot.roundNumber,
      questionIndex: roomSnapshot.partyQuestionIndex,
    };
    const preparationKey = getPartyAudioRoundKey(identity);

    if (partyAudioPrepareKeyRef.current === preparationKey) {
      return;
    }

    void preparePartyHostQuestionRef.current(false, identity);
  }, [
    activeRoom?.id,
    activeRoom?.roundNumber,
    activeRoom?.status,
    activeRoom?.partyQuestionIndex,
    activeRoom?.partyQuestionPhase,
    activeRoom?.partyClipStartsAt,
    activeRoom?.partyAudioReadyDeadlineAt,
    currentDuelQuestion,
    isPartyHost,
    isArenaAudioUnlocked,
  ]);

  useEffect(() => {
    if (
      !isArenaDebugEnabled() ||
      !activeRoom ||
      !isCompetitiveMode ||
      activeRoom.status !== "active" ||
      !activeRoom.competitiveRoundId ||
      !["preparing_audio", "countdown"].includes(
        activeRoom.competitiveRoundPhase
      )
    ) {
      return;
    }

    let cancelled = false;
    const roomId = activeRoom.id;
    const loadReadiness = async () => {
      const { state } = await fetchCompetitiveAudioReadinessState(roomId);
      if (!cancelled && activeRoomIdRef.current === roomId && state) {
        setCompetitiveReadinessDebug(state);
      }
    };

    void loadReadiness();
    const intervalId = window.setInterval(loadReadiness, 500);
    return () => {
      cancelled = true;
      window.clearInterval(intervalId);
    };
  }, [
    activeRoom?.id,
    activeRoom?.status,
    activeRoom?.roundNumber,
    activeRoom?.competitiveRoundId,
    activeRoom?.competitiveQuestionIndex,
    activeRoom?.competitiveRoundPhase,
    isCompetitiveMode,
  ]);

  useEffect(() => {
    if (
      !activeRoom ||
      !isCompetitiveMode ||
      activeRoom.status !== "active" ||
      activeRoom.competitiveRoundPhase !== "preparing_audio" ||
      !activeRoom.competitiveRoundId ||
      !currentDuelQuestion
    ) {
      return;
    }

    const roomId = activeRoom.id;
    const matchGeneration = activeRoom.roundNumber;
    const roundId = activeRoom.competitiveRoundId;
    const questionIndex = activeRoom.competitiveQuestionIndex;
    const roundKey = activeQuestionRunKey;
    const previewUrl = currentDuelQuestion.correctTrack.previewUrl || "";
    const readinessKey = `${roundKey}:${previewUrl}`;
    const readinessDeadlineAt = activeRoom.competitiveAudioReadyDeadlineAt;
    const readinessDeadline = Date.parse(readinessDeadlineAt || "");

    if (competitiveAudioReadyKeyRef.current === readinessKey) {
      return;
    }

    competitiveAudioReadyKeyRef.current = readinessKey;
    let cancelled = false;
    const isCurrentRound = () => {
      const room = activeRoomSnapshotRef.current;
      return Boolean(
        !cancelled &&
          room?.id === roomId &&
          room.roundNumber === matchGeneration &&
          room.competitiveRoundId === roundId &&
          room.competitiveQuestionIndex === questionIndex &&
          room.status === "active" &&
          activeQuestionRunKeyRef.current === roundKey
      );
    };

    const prepareAndAcknowledge = async () => {
      logArenaReadyDiagnostic("MEDIA_READY_CHECK_START", {
        roomId,
        matchGeneration,
        roundId,
        roundNumber: questionIndex + 1,
        roundKey,
        questionIndex,
        userId: session?.user.id || null,
        previewUrl,
        serverPhase: "preparing_audio",
        clientPhase: duelPhaseRef.current,
        readinessDeadlineAt,
        clockOffsetMs: competitiveClockOffsetRef.current,
        stickyMediaReady: arenaAudioController.isRoundMediaReady(
          roundKey,
          previewUrl
        ),
      });
      const readyResult = await arenaAudioController.waitUntilRoundReady(
        roundKey,
        CLIP_LENGTH_SECONDS,
        {
          // Convert the server deadline into this browser's clock and leave a
          // small window for the readiness RPC itself.
          deadlineMs: Number.isFinite(readinessDeadline)
            ? readinessDeadline - competitiveClockOffsetRef.current - 450
            : undefined,
          maxAttempts: 3,
        }
      );

      logArenaReadyDiagnostic("MEDIA_READY_CHECK_RESULT", {
        roomId,
        matchGeneration,
        roundId,
        roundNumber: questionIndex + 1,
        roundKey,
        questionIndex,
        userId: session?.user.id || null,
        previewUrl,
        serverPhase:
          activeRoomSnapshotRef.current?.competitiveRoundPhase || null,
        clientPhase: duelPhaseRef.current,
        status: readyResult.status,
        attempts: "attempts" in readyResult ? readyResult.attempts : null,
        prefetched: "prefetched" in readyResult ? readyResult.prefetched : null,
        reason: "reason" in readyResult ? readyResult.reason : null,
        message: "message" in readyResult ? readyResult.message : null,
        stickyMediaReady: arenaAudioController.isRoundMediaReady(
          roundKey,
          previewUrl
        ),
      });

      if (!isCurrentRound() || readyResult.status === "stale") return;

      if (readyResult.status === "failed") {
        await failCompetitiveQuestionAudio(
          `MEDIA_FAILURE:${readyResult.reason}: ${readyResult.message}`,
          roundKey
        );
        return;
      }

      const acknowledgement = await acknowledgeArenaReadyWithRetry({
        isCurrent: isCurrentRound,
        onAttempt: ({ attemptNumber, delayMs }) => {
          arenaAudioController.noteDiagnostic("READY_ACK_ATTEMPTED", {
            gate: "competitive-round",
            attemptNumber,
            delayMs,
          });
        },
        acknowledge: (attemptNumber) =>
          acknowledgeCompetitiveAudioReady({
            roomId,
            matchGeneration,
            roundId,
            questionIndex,
            previewUrl,
            roundKey,
            attemptNumber,
          }),
      });

      if (acknowledgement.result?.accepted === true) {
        arenaAudioController.noteDiagnostic("READY_ACK_SUCCESS", {
          gate: "competitive-round",
          attempts: acknowledgement.attempts,
          alreadyReady: acknowledgement.result.alreadyReady || false,
          readyCount: acknowledgement.result.readyCount,
          requiredCount: acknowledgement.result.requiredCount,
        });
        const refreshed = await fetchArenaRoom(roomId);
        if (isCurrentRound() && refreshed.room) updateActiveRoom(refreshed.room);
        return;
      }

      if (acknowledgement.errorCode === "STALE_ROUND") return;

      const syncFailure =
        acknowledgement.result?.reason ||
        acknowledgement.error ||
        "The server did not accept this device's readiness acknowledgement.";
      arenaAudioController.noteDiagnostic("READY_ACK_FAILURE", {
        gate: "competitive-round",
        attempts: acknowledgement.attempts,
        message: syncFailure,
        reason: acknowledgement.result?.reason || null,
      });
      logArenaReadyDiagnostic("READINESS_SYNC_FAILURE", {
        roomId,
        matchGeneration,
        roundId,
        roundNumber: questionIndex + 1,
        roundKey,
        questionIndex,
        userId: session?.user.id || null,
        previewUrl,
        serverPhase:
          activeRoomSnapshotRef.current?.competitiveRoundPhase || null,
        clientPhase: duelPhaseRef.current,
        attempts: acknowledgement.attempts,
        errorCode: acknowledgement.errorCode || null,
        error: acknowledgement.error,
        reason: acknowledgement.result?.reason || null,
        readyCount: acknowledgement.result?.readyCount ?? null,
        requiredCount: acknowledgement.result?.requiredCount ?? null,
      });
      if (isCurrentRound()) {
        setMessage(`Audio loaded, but room readiness did not sync: ${syncFailure}`);
      }
    };

    void prepareAndAcknowledge();
    return () => {
      cancelled = true;
    };
  }, [
    activeQuestionRunKey,
    activeRoom?.id,
    activeRoom?.roundNumber,
    activeRoom?.competitiveQuestionIndex,
    activeRoom?.competitiveRoundId,
    activeRoom?.competitiveRoundPhase,
    activeRoom?.status,
    arenaAudioController,
    currentDuelQuestion?.correctTrack.previewUrl,
    isCompetitiveMode,
    session?.user.id,
  ]);

  useEffect(() => {
    if (duelPhase !== "countdown" || !activeQuestionRunKey) return;

    const soundKey = `${activeQuestionRunKey}:${duelStartCountdown}`;
    if (competitiveCountdownSoundKeyRef.current === soundKey || !soundCuesRef.current.take(soundKey)) return;

    competitiveCountdownSoundKeyRef.current = soundKey;
    if (duelStartCountdown > 0) sounds.tick();
  }, [activeQuestionRunKey, duelPhase, duelStartCountdown]);

  // Follow authoritative phase changes, never a new client-side game clock.
  // A mounted old result is intentionally silent; only observed games celebrate.
  useEffect(() => {
    if (!activeRoom || !session?.user.id) return;
    const matchKey = `${activeRoom.id}:${activeRoom.roundNumber}`;
    soundCuesRef.current.observeMatch(matchKey, activeRoom.status);
    if (activeRoom.status === "active") {
      const goKey = `${activeQuestionRunKey}:go`;
      if (duelPhase === "answering" && activeQuestionRunKey && soundCuesRef.current.take(goKey)) {
        sounds.go();
      }
    }
    if (activeRoom.status !== "finished") return;
    const players = sortDuelResults(activeRoom.players.filter(player =>
      !["cancelled", "left"].includes(player.resultStatus) &&
      (activeRoom.mode !== "party_mode" || player.userId !== activeRoom.hostUserId)));
    if (!players.length || players.some(player => !player.finishedAt)) return;
    if (!soundCuesRef.current.takeResult(matchKey)) return;
    if (getWinnerLabel(players) === "Draw") sounds.draw();
    else if (players[0].userId === session.user.id) sounds.victory();
    else if (players.some(player => player.userId === session.user.id)) sounds.defeat();
    else sounds.complete();
  });

  useEffect(() => {
    if (
      duelPhase === "answering" &&
      duelTimeRemaining > 0 &&
      duelTimeRemaining <= 3 &&
      !duelSelectedAnswer
    ) {
      sounds.tick();
    }
  }, [duelPhase, duelSelectedAnswer, duelTimeRemaining]);

  useEffect(() => {
    if (
      !activeRoom ||
      !isCompetitiveMode ||
      activeRoom.status !== "active" ||
      activeRoom.quizQuestions.length === 0
    ) {
      return;
    }

    const questionKey = `${activeRoom.id}:${activeRoom.roundNumber}:${
      activeRoom.competitiveRoundId || activeRoom.competitiveQuestionIndex
    }`;
    const player = activeRoom.players.find(
      (roomPlayer) => roomPlayer.userId === session?.user.id
    );
    const playerAnsweredThisRound = Boolean(
      player &&
        player.competitiveAnsweredQuestionIndex ===
          activeRoom.competitiveQuestionIndex
    );

    if (competitiveQuestionKeyRef.current !== questionKey) {
      competitiveQuestionKeyRef.current = questionKey;
      competitiveAudioStartKeyRef.current = "";
      duelClipCompletedRef.current = false;
      duelSelectedAnswerRef.current = "";
      setDuelSelectedAnswer("");
      setDuelRevealMessage("");
      setDuelLastResult(null);
      setDuelFlash(null);
      setDuelAudioFallbackMessage("");
      setDuelAudioRetryUsed(false);
      setIsDuelFinished(false);
    }

    if (player) {
      // The player row is the durable scoreboard snapshot after reconnects.
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setDuelScore(player.roundPoints);
      setDuelCorrectAnswers(player.roundsWon);
      setDuelStreak(player.currentStreak);

      if (playerAnsweredThisRound) {
        // The submitted option is intentionally not persisted in the public
        // player snapshot. The answered index is enough to restore the lock.
        duelPhaseRef.current = "partyAnswerLocked";
        setDuelPhase("partyAnswerLocked");
      }
    }

    const updateCompetitiveClock = () => {
      const now = Date.now() + competitiveClockOffsetMs;
      const answerStartsAt = Date.parse(
        activeRoom.competitiveAnswerStartsAt || ""
      );
      const answerEndsAt = Date.parse(activeRoom.competitiveAnswerEndsAt || "");
      const revealEndsAt = Date.parse(activeRoom.competitiveRevealEndsAt || "");
      const phase = activeRoom.competitiveRoundPhase;

      if (phase === "preparing_audio") {
        arenaAudioController.updateRoundPhase(
          activeQuestionRunKeyRef.current,
          "preparing_audio",
          activeRoom.competitiveAudioReadyDeadlineAt
        );
        duelPhaseRef.current = "preparing";
        setDuelPhase("preparing");
        setDuelAudioFallbackMessage(
          `Preparing audio ${activeRoom.competitiveReadyCount}/${activeRoom.competitiveRequiredReadyCount || activeRoom.players.length}`
        );
        return;
      }

      if (phase === "countdown") {
        arenaAudioController.updateRoundPhase(
          activeQuestionRunKeyRef.current,
          "countdown",
          activeRoom.competitiveAnswerStartsAt
        );
        setDuelStartCountdown(
          Number.isFinite(answerStartsAt)
            ? Math.max(0, Math.ceil((answerStartsAt - now) / 1000))
            : START_COUNTDOWN_SECONDS
        );
        duelPhaseRef.current = "countdown";
        setDuelPhase("countdown");
        return;
      }

      if (phase === "answering") {
        arenaAudioController.updateRoundPhase(
          activeQuestionRunKeyRef.current,
          "answering",
          activeRoom.competitiveAnswerStartsAt
        );
        setDuelTimeRemaining(
          Number.isFinite(answerEndsAt)
            ? Math.max(0, Math.ceil((answerEndsAt - now) / 1000))
            : QUESTION_TIME_SECONDS
        );

        if (playerAnsweredThisRound) {
          duelPhaseRef.current = "partyAnswerLocked";
          setDuelPhase("partyAnswerLocked");
        } else if (duelPhaseRef.current !== "audioBlocked") {
          duelPhaseRef.current = "answering";
          setDuelPhase("answering");
        }
        return;
      }

      if (phase === "reveal") {
        if (duelPhaseRef.current !== "reveal") {
          arenaAudioController.noteRoundWinner(
            activeQuestionRunKeyRef.current
          );
          stopDuelClip(false, activeQuestionRunKeyRef.current, "round-reveal");
        }
        arenaAudioController.updateRoundPhase(
          activeQuestionRunKeyRef.current,
          "reveal",
          activeRoom.competitiveRevealEndsAt
        );

        const winner = activeRoom.players.find(
          (roomPlayer) =>
            roomPlayer.userId === activeRoom.competitiveRoundWinnerUserId
        );
        const didCurrentPlayerWin = Boolean(
          winner && winner.userId === session?.user.id
        );
        const didCurrentPlayerAnswerWrong = Boolean(playerAnsweredThisRound);
        const outcome: DuelResult["outcome"] = activeRoom.competitiveAudioFailed
          ? "skipped"
          : didCurrentPlayerWin
            ? "winner"
            : winner
              ? "opponent"
              : didCurrentPlayerAnswerWrong
                ? "wrong"
                : "timeout";
        const revealSoundKey = `${questionKey}:reveal`;

        setDuelRevealCountdown(
          Number.isFinite(revealEndsAt)
            ? Math.max(0, Math.ceil((revealEndsAt - now) / 1000))
            : REVEAL_COUNTDOWN_SECONDS
        );
        setDuelLastResult({
          isCorrect: didCurrentPlayerWin,
          points: didCurrentPlayerWin ? 1 : 0,
          correctAnswer: activeRoom.competitiveRevealedAnswer || "",
          correctOptionId: activeRoom.competitiveRevealedOptionId || undefined,
          wasAudioSkipped: activeRoom.competitiveAudioFailed,
          outcome,
        });
        setDuelRevealMessage(
          activeRoom.competitiveAudioFailed
            ? getCompetitiveAudioFailureMessage(
                activeRoom.competitiveAudioFailureReason
              )
            : didCurrentPlayerWin
              ? `YOU GOT IT FIRST · ${formatResponseTime(
                  activeRoom.competitiveWinningResponseTime
                )}`
              : winner
                ? `BEATEN TO IT · ${winner.displayName} got it in ${formatResponseTime(
                    activeRoom.competitiveWinningResponseTime
                  )}`
                : didCurrentPlayerAnswerWrong
                  ? "ROUND MISSED · No correct answer this round."
                  : "TIME · No correct answer this round."
        );

        if (competitiveRevealSoundKeyRef.current !== revealSoundKey) {
          competitiveRevealSoundKeyRef.current = revealSoundKey;
          if (didCurrentPlayerWin) {
            sounds.correct();
            setDuelFlash("good");
          } else if (winner) {
            sounds.beaten();
            setDuelFlash("opponent");
          } else if (!activeRoom.competitiveAudioFailed) {
            sounds.timeout();
            setDuelFlash("timeout");
          }
        }

        duelPhaseRef.current = "reveal";
        setDuelPhase("reveal");
        return;
      }

      if (phase === "finished") {
        arenaAudioController.updateRoundPhase(
          activeQuestionRunKeyRef.current,
          "finished",
          activeRoom.finishedAt
        );
        stopDuelClip(false, activeQuestionRunKeyRef.current, "game-finished");
        setIsDuelFinished(true);
        duelPhaseRef.current = "idle";
        setDuelPhase("idle");
      }
    };

    updateCompetitiveClock();
    const clockId = window.setInterval(updateCompetitiveClock, 200);

    return () => window.clearInterval(clockId);
  }, [
    activeRoom?.id,
    activeRoom?.roundNumber,
    activeRoom?.status,
    activeRoom?.competitiveQuestionIndex,
    activeRoom?.competitiveRoundId,
    activeRoom?.competitiveRoundPhase,
    activeRoom?.competitiveAnswerStartsAt,
    activeRoom?.competitiveAnswerEndsAt,
    activeRoom?.competitiveRevealEndsAt,
    activeRoom?.competitiveRoundWinnerUserId,
    activeRoom?.competitiveWinningResponseTime,
    activeRoom?.competitiveAudioReadyDeadlineAt,
    activeRoom?.competitiveRequiredReadyCount,
    activeRoom?.competitiveReadyCount,
    activeRoom?.competitiveAudioFailed,
    activeRoom?.quizQuestions.length,
    competitiveClockOffsetMs,
    currentArenaPlayer?.roundPoints,
    currentArenaPlayer?.roundsWon,
    currentArenaPlayer?.currentStreak,
    currentArenaPlayer?.competitiveAnsweredQuestionIndex,
    currentArenaPlayer?.competitiveSelectedAnswer,
    currentArenaPlayer?.competitiveAnswerWasCorrect,
    activeRoom?.competitiveRevealedAnswer,
    activeRoom?.competitiveRevealedOptionId,
    isCompetitiveMode,
    session?.user.id,
  ]);

  useEffect(() => {
    if (!activeRoom || !isCompetitiveMode || activeRoom.status !== "active") {
      return;
    }

    const boundary =
      activeRoom.competitiveRoundPhase === "preparing_audio"
        ? activeRoom.competitiveAudioReadyDeadlineAt
        : activeRoom.competitiveRoundPhase === "countdown"
        ? activeRoom.competitiveAnswerStartsAt
        : activeRoom.competitiveRoundPhase === "answering"
          ? activeRoom.competitiveAnswerEndsAt
          : activeRoom.competitiveRoundPhase === "reveal"
            ? activeRoom.competitiveRevealEndsAt
            : null;

    if (!boundary) {
      return;
    }

    let isCancelled = false;
    let syncId: number | null = null;
    const phaseAtSchedule = activeRoom.competitiveRoundPhase;
    const questionAtSchedule = activeRoom.competitiveQuestionIndex;

    const syncAtBoundary = async () => {
      if (!navigator.onLine) {
        syncId = window.setTimeout(syncAtBoundary, 1000);
        return;
      }

      const { room, error } = await syncCompetitiveArenaTimeline(activeRoom.id);

      if (isCancelled) {
        return;
      }

      if (room) {
        updateActiveRoom(room);

        if (
          room.status === "active" &&
          room.competitiveRoundPhase === phaseAtSchedule &&
          room.competitiveQuestionIndex === questionAtSchedule
        ) {
          syncId = window.setTimeout(syncAtBoundary, 400);
        }
      } else if (error) {
        setMessage(error);
        syncId = window.setTimeout(syncAtBoundary, 1000);
      }
    };

    const delay = Math.max(
      0,
      Date.parse(boundary) - (Date.now() + competitiveClockOffsetMs)
    ) + 80;
    syncId = window.setTimeout(syncAtBoundary, delay);

    return () => {
      isCancelled = true;
      if (syncId !== null) {
        window.clearTimeout(syncId);
      }
    };
  }, [
    activeRoom?.id,
    activeRoom?.competitiveQuestionIndex,
    activeRoom?.competitiveRoundPhase,
    activeRoom?.competitiveAnswerStartsAt,
    activeRoom?.competitiveAnswerEndsAt,
    activeRoom?.competitiveRevealEndsAt,
    activeRoom?.competitiveAudioReadyDeadlineAt,
    activeRoom?.status,
    competitiveClockOffsetMs,
    isCompetitiveMode,
  ]);

  useEffect(() => {
    if (
      !activeRoom ||
      !isCompetitiveMode ||
      activeRoom.status !== "active" ||
      !["countdown", "answering"].includes(
        activeRoom.competitiveRoundPhase
      ) ||
      !activeRoom.competitiveAnswerStartsAt
    ) {
      return;
    }

    const audioKey = `${activeRoom.id}:${activeRoom.roundNumber}:${
      activeRoom.competitiveRoundId || activeRoom.competitiveQuestionIndex
    }`;

    if (competitiveAudioStartKeyRef.current === audioKey) {
      return;
    }

    const delay = Math.max(
      0,
      Date.parse(activeRoom.competitiveAnswerStartsAt) -
        (Date.now() + competitiveClockOffsetMs)
    );
    const audioStartId = window.setTimeout(() => {
      competitiveAudioStartKeyRef.current = audioKey;
      void startDuelAnswerRound(false);
    }, delay);

    return () => window.clearTimeout(audioStartId);
  }, [
    activeRoom?.id,
    activeRoom?.roundNumber,
    activeRoom?.status,
    activeRoom?.competitiveQuestionIndex,
    activeRoom?.competitiveRoundId,
    activeRoom?.competitiveRoundPhase,
    activeRoom?.competitiveAnswerStartsAt,
    competitiveClockOffsetMs,
    isCompetitiveMode,
  ]);

  useEffect(() => {
    if (
      !activeRoom ||
      activeRoom.mode !== "party_mode" ||
      activeRoom.status !== "active" ||
      activeRoom.quizQuestions.length === 0
    ) {
      return;
    }

    const questionKey = `${activeRoom.id}:${activeRoom.roundNumber}:${activeRoom.partyQuestionIndex}`;

    if (partyQuestionKeyRef.current !== questionKey) {
      partyQuestionKeyRef.current = questionKey;
      partyAudioPrepareKeyRef.current = "";
      partyAudioStartKeyRef.current = "";
      duelClipCompletedRef.current = false;
      duelSelectedAnswerRef.current = "";
      setDuelSelectedAnswer("");
      setDuelRevealMessage("");
      setDuelLastResult(null);
      setDuelFlash(null);
      setDuelAudioFallbackMessage("");
      setDuelAudioRetryUsed(false);
      setIsDuelFinished(false);
    }

    const player = activeRoom.players.find(
      (roomPlayer) => roomPlayer.userId === session?.user.id
    );

    if (player && !isPartyHost) {
      // Mirror the latest server-owned player snapshot after reconnect/realtime updates.
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setDuelScore(player.currentScore);
      setDuelCorrectAnswers(player.currentCorrectAnswers);
      setDuelStreak(player.currentStreak);
    }

    const updatePartyClock = () => {
      const now = Date.now() + partyClockOffsetMs;
      const answerStartsAt = Date.parse(activeRoom.partyAnswerStartsAt || "");
      const answerEndsAt = Date.parse(activeRoom.partyAnswerEndsAt || "");
      const revealEndsAt = Date.parse(activeRoom.partyRevealEndsAt || "");
      const phase = activeRoom.partyQuestionPhase;

      if (phase === "preparing_audio") {
        if (isPartyHost) {
          arenaAudioController.updateRoundPhase(
            activeQuestionRunKeyRef.current,
            "preparing_audio",
            activeRoom.partyAudioReadyDeadlineAt
          );
          duelPhaseRef.current =
            duelPhaseRef.current === "audioBlocked" ? "audioBlocked" : "preparing";
          setDuelPhase(duelPhaseRef.current);
          setDuelAudioFallbackMessage((currentMessage) =>
            currentMessage || "Preparing the host preview before the shared countdown."
          );
        } else {
          duelPhaseRef.current = "preparing";
          setDuelPhase("preparing");
        }
        return;
      }

      if (phase === "countdown") {
        if (isPartyHost) {
          arenaAudioController.updateRoundPhase(
            activeQuestionRunKeyRef.current,
            "countdown",
            activeRoom.partyClipStartsAt
          );
        }
        setDuelStartCountdown(
          Number.isFinite(answerStartsAt)
            ? Math.max(0, Math.ceil((answerStartsAt - now) / 1000))
            : START_COUNTDOWN_SECONDS
        );
        if (
          isPartyHost &&
          duelPhaseRef.current === "audioBlocked" &&
          Number.isFinite(answerStartsAt) &&
          now >= answerStartsAt
        ) {
          return;
        }
        duelPhaseRef.current = "countdown";
        setDuelPhase("countdown");
        return;
      }

      if (phase === "awaiting_audio") {
        if (isPartyHost) {
          arenaAudioController.updateRoundPhase(
            activeQuestionRunKeyRef.current,
            "party_waiting_audio",
            activeRoom.partyClipStartsAt
          );
        }
        setDuelTimeRemaining(
          Number.isFinite(answerEndsAt)
            ? Math.max(0, Math.ceil((answerEndsAt - now) / 1000))
            : QUESTION_TIME_SECONDS
        );

        if (!(isPartyHost && duelPhaseRef.current === "audioBlocked")) {
          duelPhaseRef.current = "partyWaitingAudio";
          setDuelPhase("partyWaitingAudio");
        }
        return;
      }

      if (phase === "answering") {
        if (isPartyHost) {
          arenaAudioController.updateRoundPhase(
            activeQuestionRunKeyRef.current,
            "party_host_watching",
            activeRoom.partyAnswerStartsAt
          );
        }
        setDuelTimeRemaining(
          Number.isFinite(answerEndsAt)
            ? Math.max(0, Math.ceil((answerEndsAt - now) / 1000))
            : QUESTION_TIME_SECONDS
        );

        const nextPhase = isPartyHost
          ? "partyHostWatching"
          : duelSelectedAnswerRef.current ||
              (player &&
                player.currentQuestionIndex > activeRoom.partyQuestionIndex)
            ? "partyAnswerLocked"
            : "answering";
        duelPhaseRef.current = nextPhase;
        setDuelPhase(nextPhase);
        return;
      }

      if (phase === "reveal") {
        if (duelPhaseRef.current !== "reveal") {
          stopDuelClip(false, activeQuestionRunKeyRef.current, "party-reveal");
        }
        if (isPartyHost) {
          arenaAudioController.updateRoundPhase(
            activeQuestionRunKeyRef.current,
            "reveal",
            activeRoom.partyRevealEndsAt
          );
        }
        setDuelRevealCountdown(
          Number.isFinite(revealEndsAt)
            ? Math.max(0, Math.ceil((revealEndsAt - now) / 1000))
            : REVEAL_COUNTDOWN_SECONDS
        );
        duelPhaseRef.current = "reveal";
        setDuelPhase("reveal");
        return;
      }

      if (phase === "finished") {
        if (isPartyHost) {
          arenaAudioController.updateRoundPhase(
            activeQuestionRunKeyRef.current,
            "finished",
            activeRoom.finishedAt
          );
          stopDuelClip(false, activeQuestionRunKeyRef.current, "party-finished");
        }
        duelPhaseRef.current = "idle";
        setDuelPhase("idle");
      }
    };

    updatePartyClock();
    const clockId = window.setInterval(updatePartyClock, 200);

    return () => window.clearInterval(clockId);
  }, [
    activeRoom?.id,
    activeRoom?.roundNumber,
    activeRoom?.status,
    activeRoom?.partyQuestionIndex,
    activeRoom?.partyQuestionPhase,
    activeRoom?.partyAudioReadyDeadlineAt,
    activeRoom?.partyClipStartsAt,
    activeRoom?.partyAnswerStartsAt,
    activeRoom?.partyAnswerEndsAt,
    activeRoom?.partyRevealEndsAt,
    activeRoom?.quizQuestions.length,
    currentArenaPlayer?.currentScore,
    currentArenaPlayer?.currentCorrectAnswers,
    currentArenaPlayer?.currentStreak,
    isPartyHost,
    partyClockOffsetMs,
    session?.user.id,
  ]);

  useEffect(() => {
    if (
      !activeRoom ||
      activeRoom.mode !== "party_mode" ||
      activeRoom.status !== "active"
    ) {
      return;
    }

    const boundary =
      activeRoom.partyQuestionPhase === "preparing_audio"
        ? activeRoom.partyAudioReadyDeadlineAt
        : activeRoom.partyQuestionPhase === "countdown"
        ? activeRoom.partyAnswerStartsAt
        : activeRoom.partyQuestionPhase === "awaiting_audio"
          ? activeRoom.partyAudioReadyDeadlineAt || activeRoom.partyAnswerEndsAt
          : activeRoom.partyQuestionPhase === "answering"
          ? activeRoom.partyAnswerEndsAt
          : activeRoom.partyQuestionPhase === "reveal"
            ? activeRoom.partyRevealEndsAt
            : null;

    if (!boundary) {
      return;
    }

    let isCancelled = false;
    let syncId: number | null = null;
    const phaseAtSchedule = activeRoom.partyQuestionPhase;
    const questionAtSchedule = activeRoom.partyQuestionIndex;

    const syncAtBoundary = async () => {
      const { room, error } = await syncPartyRoomTimeline(activeRoom.id);

      if (isCancelled) {
        return;
      }

      if (room) {
        updateActiveRoom(room);

        if (
          room.status === "active" &&
          room.partyQuestionPhase === phaseAtSchedule &&
          room.partyQuestionIndex === questionAtSchedule
        ) {
          syncId = window.setTimeout(syncAtBoundary, 400);
        }
      } else if (error) {
        setMessage(error);
        syncId = window.setTimeout(syncAtBoundary, 1000);
      }
    };

    const delay = Math.max(
      0,
      Date.parse(boundary) - (Date.now() + partyClockOffsetMs)
    ) + 80;
    syncId = window.setTimeout(syncAtBoundary, delay);

    return () => {
      isCancelled = true;
      if (syncId !== null) {
        window.clearTimeout(syncId);
      }
    };
  }, [
    activeRoom?.id,
    activeRoom?.partyQuestionIndex,
    activeRoom?.partyQuestionPhase,
    activeRoom?.partyAudioReadyDeadlineAt,
    activeRoom?.partyAnswerStartsAt,
    activeRoom?.partyAnswerEndsAt,
    activeRoom?.partyRevealEndsAt,
    activeRoom?.status,
    partyClockOffsetMs,
  ]);

  useEffect(() => {
    if (
      !activeRoom ||
      !isPartyHost ||
      activeRoom.status !== "active" ||
      !["countdown", "awaiting_audio", "answering"].includes(
        activeRoom.partyQuestionPhase
      ) ||
      !["pending", "playing"].includes(activeRoom.partyAudioStatus) ||
      !activeRoom.partyClipStartsAt
    ) {
      return;
    }

    const audioKey = `${activeRoom.id}:${activeRoom.roundNumber}:${activeRoom.partyQuestionIndex}`;
    const expectedIdentity: PartyAudioRoundIdentity = {
      roomId: activeRoom.id,
      matchGeneration: activeRoom.roundNumber,
      questionIndex: activeRoom.partyQuestionIndex,
    };

    if (
      !canStartPartyHostPlayback(
        {
          ...expectedIdentity,
          mode: activeRoom.mode,
          status: activeRoom.status,
          phase: activeRoom.partyQuestionPhase,
          clipStartsAt: activeRoom.partyClipStartsAt,
        },
        expectedIdentity
      )
    ) {
      return;
    }

    if (partyAudioStartKeyRef.current === audioKey) {
      return;
    }

    const delay = Math.max(
      0,
      Date.parse(activeRoom.partyClipStartsAt) -
        (Date.now() + partyClockOffsetMs)
    );
    const audioStartId = window.setTimeout(() => {
      partyAudioStartKeyRef.current = audioKey;
      void startDuelAnswerRound(false);
    }, delay);

    return () => window.clearTimeout(audioStartId);
  }, [
    activeRoom?.id,
    activeRoom?.roundNumber,
    activeRoom?.status,
    activeRoom?.partyQuestionIndex,
    activeRoom?.partyQuestionPhase,
    activeRoom?.partyAudioStatus,
    activeRoom?.partyClipStartsAt,
    isPartyHost,
    partyClockOffsetMs,
  ]);

  useEffect(() => {
    if (!duelFlash) {
      return;
    }

    const flashId = window.setTimeout(() => setDuelFlash(null), 650);

    return () => window.clearTimeout(flashId);
  }, [duelFlash]);

  useEffect(() => {
    function handleVisibilityChange() {
      if (document.visibilityState !== "visible" || !currentDuelQuestion) {
        return;
      }

      if (isPartyMode && activeRoom) {
        void syncPartyRoomTimeline(activeRoom.id).then(({ room }) => {
          if (room) {
            updateActiveRoom(room);
          }
        });
        return;
      }

      if (isCompetitiveMode && activeRoom) {
        void syncCompetitiveArenaTimeline(activeRoom.id).then(({ room }) => {
          if (room) {
            updateActiveRoom(room);
          }
        });

        const audio = duelAudioRef.current;
        if (
          activeRoom.competitiveRoundPhase === "answering" &&
          !duelSelectedAnswerRef.current &&
          audio?.paused &&
          !duelClipCompletedRef.current
        ) {
          enterDuelAudioFallback("Audio paused while this tab was inactive.");
        }
        return;
      }

    }

    document.addEventListener("visibilitychange", handleVisibilityChange);

    return () =>
      document.removeEventListener("visibilitychange", handleVisibilityChange);
  }, [
    activeRoom,
    currentDuelQuestion,
    duelPhase,
    isCompetitiveMode,
    isPartyHost,
    isPartyMode,
  ]);

  useEffect(() => {
    if (!activeRoom || activeRoom.status !== "finished" || !onProgressionUpdated) {
      return;
    }

    const progressionKey = `${activeRoom.id}:${activeRoom.roundNumber}`;

    if (progressionSyncedRoundRef.current === progressionKey) {
      return;
    }

    progressionSyncedRoundRef.current = progressionKey;
    const refreshId = window.setTimeout(onProgressionUpdated, 300);

    return () => window.clearTimeout(refreshId);
  }, [activeRoom?.id, activeRoom?.roundNumber, activeRoom?.status, onProgressionUpdated]);

  useEffect(() => {
    if (
      !activeRoom ||
      activeRoom.status === "finished" ||
      !session?.user ||
      isAnonymousUser(session.user)
    ) {
      return;
    }

    const matchKey = `${activeRoom.id}:${activeRoom.roundNumber}`;
    if (multiplayerBadgeBaselineRef.current?.key === matchKey) return;
    let isActive = true;

    void fetchCloudBadgeStats(session.user).then(({ data }) => {
      if (!isActive || !data) return;
      multiplayerBadgeBaselineRef.current = {
        key: matchKey,
        unlockedIds: new Set(
          getArenaBadges(data)
            .filter((badge) => badge.unlocked)
            .map((badge) => badge.id)
        ),
      };
    });

    return () => {
      isActive = false;
    };
  }, [activeRoom?.id, activeRoom?.roundNumber, activeRoom?.status, session?.user]);

  useEffect(() => {
    if (
      !activeRoom ||
      activeRoom.status !== "finished" ||
      !session?.user ||
      isAnonymousUser(session.user)
    ) {
      return;
    }

    const matchKey = `${activeRoom.id}:${activeRoom.roundNumber}`;
    const baseline = multiplayerBadgeBaselineRef.current;
    if (
      multiplayerBadgeResultKeyRef.current === matchKey ||
      baseline?.key !== matchKey
    ) {
      return;
    }

    multiplayerBadgeResultKeyRef.current = matchKey;
    let isActive = true;
    const timerId = window.setTimeout(() => {
      void fetchCloudBadgeStats(session.user).then(({ data }) => {
        if (!isActive || !data) return;
        const newlyUnlocked = getArenaBadges(data).filter(
          (badge) => badge.unlocked && !baseline.unlockedIds.has(badge.id)
        );
        if (newlyUnlocked.length > 0) {
          setEarnedMultiplayerBadges(newlyUnlocked);
        }
      });
    }, 650);

    return () => {
      isActive = false;
      window.clearTimeout(timerId);
    };
  }, [activeRoom?.id, activeRoom?.roundNumber, activeRoom?.status, session?.user]);

  useEffect(() => {
    if (!import.meta.env.DEV || !activeRoom || activeRoom.status !== "finished") {
      return;
    }
    const metricsKey = `${activeRoom.id}:${activeRoom.roundNumber}`;
    if (audioMetricsLoggedRoundRef.current === metricsKey) return;
    audioMetricsLoggedRoundRef.current = metricsKey;
    console.info("[STANZER_AUDIO_RELIABILITY]", {
      roomId: activeRoom.id,
      matchGeneration: activeRoom.roundNumber,
      ...arenaAudioController.getReliabilityMetrics(),
    });
  }, [activeRoom?.id, activeRoom?.roundNumber, activeRoom?.status, arenaAudioController]);

  function getStreakRewardLabel(currentStreak: number) {
    if (currentStreak >= 10) {
      return "Legendary Streak";
    }

    if (currentStreak >= 5) {
      return "On Fire";
    }

    if (currentStreak >= 3) {
      return "Hot Streak";
    }

    return "";
  }

  function clearDuelAudioFallbackTimer() {
    if (duelAudioFallbackTimerRef.current !== null) {
      window.clearTimeout(duelAudioFallbackTimerRef.current);
      duelAudioFallbackTimerRef.current = null;
    }
  }

  function stopDuelClip(
    resetToStart = true,
    expectedRoundKey = activeQuestionRunKeyRef.current,
    reason = "arena-stop"
  ) {
    clearDuelAudioFallbackTimer();
    arenaAudioController.stopRound(expectedRoundKey, {
      resetToClipStart: resetToStart,
      reason,
    });
  }

  async function playDuelClip({
    roundKey,
    timelineStartsAtMs,
    clockOffsetMs,
  }: {
    roundKey: string;
    previewUrl: string;
    clipStartSeconds: number;
    timelineStartsAtMs: number;
    clockOffsetMs: number;
  }) {
    duelClipCompletedRef.current = false;
    return arenaAudioController.startRound({
      roundKey,
      timelineStartsAtMs,
      clockOffsetMs,
      clipLengthSeconds: CLIP_LENGTH_SECONDS,
    });
  }

  async function failCompetitiveQuestionAudio(
    reason: string,
    expectedRoundKey = activeQuestionRunKeyRef.current
  ) {
    const room = activeRoomSnapshotRef.current;
    const question = room?.quizQuestions[room.competitiveQuestionIndex];
    const roundIdentity = room?.competitiveRoundId
      ? {
          roomId: room.id,
          matchGeneration: room.roundNumber,
          roundId: room.competitiveRoundId,
          questionIndex: room.competitiveQuestionIndex,
        }
      : null;

    if (
      !room ||
      room.mode === "party_mode" ||
      !roundIdentity ||
      activeQuestionRunKeyRef.current !== expectedRoundKey ||
      !canReportCompetitiveAudioFailure(
        {
          ...roundIdentity,
          mode: room.mode,
          status: room.status,
          phase: room.competitiveRoundPhase,
        },
        roundIdentity
      ) ||
      competitiveAudioFailureKeyRef.current === expectedRoundKey
    ) {
      logArenaDiagnostic("AUDIO_FAILURE_REPORT_IGNORED", {
        roomId: room?.id,
        matchGeneration: room?.roundNumber,
        roundId: room?.competitiveRoundId,
        roundIndex: room?.competitiveQuestionIndex,
        serverPhase: room?.competitiveRoundPhase,
        clientPhase: duelPhaseRef.current,
        expectedRoundKey,
        currentRoundKey: activeQuestionRunKeyRef.current,
        reason,
      });
      return;
    }

    competitiveAudioFailureKeyRef.current = expectedRoundKey;

    const { result, error } = await reportCompetitiveAudioFailure({
      roomId: room.id,
      roundId: roundIdentity.roundId,
      questionIndex: room.competitiveQuestionIndex,
      previewUrl: question?.correctTrack.previewUrl || "",
      reason,
    });

    if (error) {
      competitiveAudioFailureKeyRef.current = "";
      setMessage(`Could not synchronize the audio skip: ${error}`);
      return;
    }

    if (
      activeQuestionRunKeyRef.current === expectedRoundKey &&
      result?.accepted === true &&
      result.pendingUntilDeadline === true
    ) {
      stopDuelClip(false, expectedRoundKey, "competitive-audio-retry-pending");
      setDuelAudioFallbackMessage(
        "Audio could not start. Retry once while the room checks recovery."
      );
      duelPhaseRef.current = "audioBlocked";
      setDuelPhase("audioBlocked");
    } else if (
      activeQuestionRunKeyRef.current === expectedRoundKey &&
      result?.accepted === true
    ) {
      stopDuelClip(false, expectedRoundKey, "competitive-audio-failed");
      if (result.replacementStaged === true) {
        arenaAudioController.noteReserveReplacement();
        duelPhaseRef.current = "syncing";
        setDuelPhase("syncing");
        setDuelAudioFallbackMessage("");
        setMessage("Replacing an unavailable preview...");
      } else {
        arenaAudioController.noteVisibleSkip();
        duelPhaseRef.current = "audioSkipped";
        setDuelPhase("audioSkipped");
        setDuelAudioFallbackMessage(getCompetitiveAudioFailureMessage(reason));
      }
    } else {
      competitiveAudioFailureKeyRef.current = "";
      if (result?.noReserve === true) {
        const noReserveMessage =
          "This preview could not be prepared and no reserve track is available. Choose another album or retry audio.";
        setDuelAudioFallbackMessage(noReserveMessage);
        setLobbyAudioMessage(noReserveMessage);
      }
      logArenaDiagnostic("AUDIO_FAILURE_REJECTED_BY_SERVER", {
        roomId: room.id,
        matchGeneration: room.roundNumber,
        roundId: roundIdentity.roundId,
        roundIndex: roundIdentity.questionIndex,
        result,
      });
    }

    const refreshed = await fetchArenaRoom(room.id);
    if (refreshed.room) updateActiveRoom(refreshed.room);
  }

  function skipDuelQuestionForAudio(
    expectedRoundKey = activeQuestionRunKeyRef.current
  ) {
    if (activeQuestionRunKeyRef.current !== expectedRoundKey) {
      return;
    }

    clearDuelAudioFallbackTimer();

    if (
      duelSelectedAnswerRef.current ||
      ["reveal", "correctHold", "audioSkipped"].includes(duelPhaseRef.current)
    ) {
      return;
    }

    if (isPartyHost) {
      const roomSnapshot = activeRoomSnapshotRef.current;
      if (!roomSnapshot || roomSnapshot.mode !== "party_mode") return;
      void skipPartyQuestion(
        roomSnapshot.id,
        roomSnapshot.roundNumber,
        roomSnapshot.partyQuestionIndex
      ).then(({ room, error }) => {
        if (room) {
          updateActiveRoom(room);
        }
        setDuelAudioFallbackMessage(
          error || "Host audio unavailable. Question skipped for everyone."
        );
      });
      return;
    }

    if (isCompetitiveMode) {
      if (activeRoomSnapshotRef.current?.competitiveRoundPhase === "preparing_audio") {
        void failCompetitiveQuestionAudio(
          "MEDIA_FAILURE: Local playback remained unavailable after retry.",
          expectedRoundKey
        );
      } else {
        void recordDuelAnswer("", true, "audioUnavailable");
      }
      return;
    }

    void recordDuelAnswer("", true, "audioUnavailable");
  }

  function enterDuelAudioFallback(
    message: string,
    expectedRoundKey = activeQuestionRunKeyRef.current
  ) {
    if (
      activeQuestionRunKeyRef.current !== expectedRoundKey ||
      !currentDuelQuestion ||
      duelSelectedAnswerRef.current ||
      ["reveal", "correctHold", "audioSkipped"].includes(duelPhaseRef.current)
    ) {
      return;
    }

    stopDuelClip(false, expectedRoundKey);
    duelPhaseRef.current = "audioBlocked";
    setDuelPhase("audioBlocked");
    setDuelAudioFallbackMessage(message);
    clearDuelAudioFallbackTimer();
    duelAudioFallbackTimerRef.current = window.setTimeout(() => {
      skipDuelQuestionForAudio(expectedRoundKey);
    }, AUDIO_BLOCKED_SKIP_DELAY_MS);
  }

  async function preparePartyHostQuestion(
    isManualRetry: boolean,
    expectedIdentity: PartyAudioRoundIdentity
  ) {
    const expectedRoundKey = getPartyAudioRoundKey(expectedIdentity);
    const initialRoom = activeRoomSnapshotRef.current;

    if (
      !initialRoom ||
      initialRoom.hostUserId !== session?.user.id ||
      !canPreparePartyHostAudio(
        {
          ...expectedIdentity,
          mode: initialRoom.mode,
          status: initialRoom.status,
          phase: initialRoom.partyQuestionPhase,
          clipStartsAt: initialRoom.partyClipStartsAt,
        },
        expectedIdentity
      )
    ) {
      return;
    }

    if (
      !isManualRetry &&
      partyAudioPrepareKeyRef.current === expectedRoundKey
    ) {
      return;
    }

    partyAudioPrepareKeyRef.current = expectedRoundKey;
    clearDuelAudioFallbackTimer();
    setDuelAudioFallbackMessage("Preparing the host preview before countdown...");
    duelPhaseRef.current = "preparing";
    setDuelPhase("preparing");

    if (isManualRetry) {
      sounds.prime();
      const unlocked = await arenaAudioController.unlockFromUserGesture();
      setIsArenaAudioUnlocked(unlocked);
      if (!unlocked) {
        partyAudioPrepareKeyRef.current = "";
        duelPhaseRef.current = "audioBlocked";
        setDuelPhase("audioBlocked");
        setDuelAudioFallbackMessage(
          "Host audio is blocked. Allow sound for this site, then retry once."
        );
        return;
      }
    } else if (!arenaAudioController.isMediaUnlocked()) {
      partyAudioPrepareKeyRef.current = "";
      setIsArenaAudioUnlocked(false);
      duelPhaseRef.current = "audioBlocked";
      setDuelPhase("audioBlocked");
      setDuelAudioFallbackMessage(
        "Host audio needs a tap before the shared countdown can begin."
      );
      return;
    }

    const question = initialRoom.quizQuestions[expectedIdentity.questionIndex];
    const previewUrl = question?.correctTrack.previewUrl || "";

    if (!question || !previewUrl) {
      arenaAudioController.noteVisibleSkip();
      const { room, error } = await skipPartyQuestion(
        expectedIdentity.roomId,
        expectedIdentity.matchGeneration,
        expectedIdentity.questionIndex
      );
      if (room) updateActiveRoom(room);
      setDuelAudioFallbackMessage(
        error || "This preview is unavailable. Question skipped for everyone."
      );
      return;
    }

    arenaAudioController.prepareRound(
      {
        roomId: initialRoom.id,
        matchGeneration: initialRoom.roundNumber,
        userId: session?.user.id,
        authType: session?.user.is_anonymous ? "anonymous" : "permanent",
        playerRole: "host",
        mode: "party_mode",
        roundKey: expectedRoundKey,
        roundId: `party:${initialRoom.roundNumber}:${expectedIdentity.questionIndex}`,
        roundIndex: expectedIdentity.questionIndex,
        phase: "preparing_audio",
        previewUrl,
        clipStartSeconds: question.clipStartSeconds,
        serverTimestamp: initialRoom.partyAudioReadyDeadlineAt,
      },
      initialRoom.quizQuestions
        .slice(expectedIdentity.questionIndex + 1, expectedIdentity.questionIndex + 3)
        .map((nextQuestion, offset) => ({
          roundIndex: expectedIdentity.questionIndex + offset + 1,
          previewUrl: nextQuestion.correctTrack.previewUrl || "",
          clipStartSeconds: nextQuestion.clipStartSeconds,
        }))
        .filter((target) => Boolean(target.previewUrl))
    );

    const serverDeadline = Date.parse(
      initialRoom.partyAudioReadyDeadlineAt || ""
    );
    const localDeadline = Number.isFinite(serverDeadline)
      ? serverDeadline - partyClockOffsetMs - 150
      : Date.now() + 7000;
    const readiness = await arenaAudioController.waitUntilRoundReady(
      expectedRoundKey,
      CLIP_LENGTH_SECONDS,
      { deadlineMs: localDeadline, maxAttempts: 2 }
    );
    const latestRoom = activeRoomSnapshotRef.current;
    const latestSnapshot = latestRoom
      ? {
          roomId: latestRoom.id,
          matchGeneration: latestRoom.roundNumber,
          questionIndex: latestRoom.partyQuestionIndex,
          mode: latestRoom.mode,
          status: latestRoom.status,
          phase: latestRoom.partyQuestionPhase,
          clipStartsAt: latestRoom.partyClipStartsAt,
        }
      : null;

    if (
      readiness.status === "stale" ||
      !latestSnapshot ||
      !canPreparePartyHostAudio(latestSnapshot, expectedIdentity) ||
      activeQuestionRunKeyRef.current !== expectedRoundKey
    ) {
      logArenaDiagnostic("STALE_PARTY_AUDIO_PREPARATION_IGNORED", {
        roomId: expectedIdentity.roomId,
        matchGeneration: expectedIdentity.matchGeneration,
        roundIndex: expectedIdentity.questionIndex,
        readiness: readiness.status,
      });
      return;
    }

    if (readiness.status !== "ready") {
      arenaAudioController.noteVisibleSkip();
      const { room, error } = await skipPartyQuestion(
        expectedIdentity.roomId,
        expectedIdentity.matchGeneration,
        expectedIdentity.questionIndex
      );
      if (room) updateActiveRoom(room);
      setDuelAudioFallbackMessage(
        error ||
          `Host preview could not be prepared (${readiness.reason}). Question skipped for everyone.`
      );
      return;
    }

    const { room, error } = await startPreparedPartyQuestion({
      roomId: expectedIdentity.roomId,
      roundNumber: expectedIdentity.matchGeneration,
      questionIndex: expectedIdentity.questionIndex,
      previewUrl,
    });

    if (error) {
      partyAudioPrepareKeyRef.current = "";
      duelPhaseRef.current = "audioBlocked";
      setDuelPhase("audioBlocked");
      setDuelAudioFallbackMessage(
        `Audio is ready, but the shared countdown could not start. ${error}`
      );
      return;
    }

    if (room) {
      updateActiveRoom(room);
      setDuelAudioFallbackMessage("");
      setMessage("Host audio ready. Shared countdown started.");
    }
  }

  preparePartyHostQuestionRef.current = preparePartyHostQuestion;

  async function publishPartyAudioState(
    status: "pending" | "playing",
    expectedIdentity?: PartyAudioRoundIdentity
  ) {
    const roomSnapshot = activeRoomSnapshotRef.current;
    if (!roomSnapshot || roomSnapshot.hostUserId !== session?.user.id) {
      return { error: "Only the Party host can control room audio." };
    }

    if (
      expectedIdentity &&
      (roomSnapshot.id !== expectedIdentity.roomId ||
        roomSnapshot.roundNumber !== expectedIdentity.matchGeneration ||
        roomSnapshot.partyQuestionIndex !== expectedIdentity.questionIndex)
    ) {
      return { error: "This Party audio request belongs to an older question." };
    }

    return setPartyAudioState({
      roomId: roomSnapshot.id,
      roundNumber: roomSnapshot.roundNumber,
      questionIndex: roomSnapshot.partyQuestionIndex,
      status,
    });
  }

  async function startDuelAnswerRound(isManualStart: boolean) {
    if (
      !currentDuelQuestion ||
      (duelPhase === "answering" && !isCompetitiveMode) ||
      duelPhase === "correctHold" ||
      duelPhase === "reveal"
    ) {
      return;
    }

    const questionRunKey = activeQuestionRunKeyRef.current;
    const isCurrentQuestionRun = () =>
      Boolean(questionRunKey) &&
      activeQuestionRunKeyRef.current === questionRunKey;

    if (isManualStart) {
      clearDuelAudioFallbackTimer();
      setDuelAudioRetryUsed(true);
    }

    setDuelAudioFallbackMessage("");

    if (isPartyMode) {
      const roomSnapshot = activeRoomSnapshotRef.current;
      if (!isPartyHost || !roomSnapshot) {
        return;
      }

      const expectedIdentity: PartyAudioRoundIdentity = {
        roomId: roomSnapshot.id,
        matchGeneration: roomSnapshot.roundNumber,
        questionIndex: roomSnapshot.partyQuestionIndex,
      };
      if (
        !canStartPartyHostPlayback(
          {
            ...expectedIdentity,
            mode: roomSnapshot.mode,
            status: roomSnapshot.status,
            phase: roomSnapshot.partyQuestionPhase,
            clipStartsAt: roomSnapshot.partyClipStartsAt,
          },
          expectedIdentity
        ) ||
        questionRunKey !== getPartyAudioRoundKey(expectedIdentity)
      ) {
        logArenaDiagnostic("STALE_PARTY_AUDIO_START_IGNORED", {
          roomId: roomSnapshot.id,
          matchGeneration: roomSnapshot.roundNumber,
          roundIndex: roomSnapshot.partyQuestionIndex,
          serverPhase: roomSnapshot.partyQuestionPhase,
          roundKey: questionRunKey,
        });
        return;
      }

      if (!currentDuelQuestion.correctTrack.previewUrl) {
        setDuelAudioRetryUsed(true);
        enterDuelAudioFallback(
          "Audio unavailable on the host device. Question will be skipped."
        );
        return;
      }

      const clipStartsAt = Date.parse(roomSnapshot.partyClipStartsAt || "");
      const timelineOffset = Number.isFinite(clipStartsAt)
        ? Math.max(
            0,
            (Date.now() + partyClockOffsetMs - clipStartsAt) / 1000
          )
        : 0;

      if (timelineOffset >= CLIP_LENGTH_SECONDS) {
        clearDuelAudioFallbackTimer();
        duelPhaseRef.current = "partyHostWatching";
        setDuelPhase("partyHostWatching");
        return;
      }

      const playbackRequestedAt = performance.now();
      const playResult = await playDuelClip({
        roundKey: questionRunKey,
        previewUrl: currentDuelQuestion.correctTrack.previewUrl,
        clipStartSeconds: currentDuelQuestion.clipStartSeconds,
        timelineStartsAtMs: clipStartsAt,
        clockOffsetMs: partyClockOffsetMs,
      });

      if (!isCurrentQuestionRun()) {
        return;
      }

      if (playResult.status !== "stale" && (activeRoom.partyQuestionIndex === 0 || playResult.status !== "playing")) {
        captureAnalytics("audio_playback", {mode: "party",
          outcome: playResult.status === "playing" ? "playing" : playResult.status === "failed" && playResult.autoplayBlocked ? "blocked" : "failed",
          startup_ms: performance.now() - playbackRequestedAt});
      }
      if (playResult.status !== "playing") {
        if (playResult.status === "stale") {
          return;
        }

        if (isManualStart) {
          setDuelAudioFallbackMessage(
            "Audio unavailable on the host device. Question skipped."
          );
          skipDuelQuestionForAudio();
        } else {
          enterDuelAudioFallback(
            playResult.status === "failed" && playResult.autoplayBlocked
              ? "Your browser blocked the audio. Tap to enable sound and try again."
              : "Host audio needs one tap. The shared game clock is still running."
          );
        }
        return;
      }

      const { error } = await publishPartyAudioState(
        "playing",
        expectedIdentity
      );

      if (!isCurrentQuestionRun()) {
        return;
      }

      if (error) {
        enterDuelAudioFallback(
          "Host audio started, but the room could not sync. Retry once."
        );
        return;
      }

      clearDuelAudioFallbackTimer();
      duelPhaseRef.current = "partyHostWatching";
      setDuelPhase("partyHostWatching");
      const refreshedRoom = await fetchArenaRoom(roomSnapshot.id);

      if (refreshedRoom.room && isCurrentQuestionRun()) {
        updateActiveRoom(refreshedRoom.room);
      }
      return;
    }

    if (isCompetitiveMode && activeRoom) {
      const player = activeRoom.players.find(
        (roomPlayer) => roomPlayer.userId === session?.user.id
      );

      if (
        player?.competitiveAnsweredQuestionIndex ===
        activeRoom.competitiveQuestionIndex
      ) {
        duelPhaseRef.current = "partyAnswerLocked";
        setDuelPhase("partyAnswerLocked");
        return;
      }

      const serverNow = Date.now() + competitiveClockOffsetMs;
      const answerStartsAt = Date.parse(
        activeRoom.competitiveAnswerStartsAt || ""
      );
      const answerEndsAt = Date.parse(activeRoom.competitiveAnswerEndsAt || "");

      if (
        !Number.isFinite(answerStartsAt) ||
        !Number.isFinite(answerEndsAt) ||
        serverNow >= answerEndsAt
      ) {
        void syncCompetitiveArenaTimeline(activeRoom.id).then(({ room }) => {
          if (room) {
            updateActiveRoom(room);
          }
        });
        return;
      }

      setDuelTimeRemaining(
        Math.max(0, Math.ceil((answerEndsAt - serverNow) / 1000))
      );

      const timelineOffset = Math.max(0, (serverNow - answerStartsAt) / 1000);

      if (timelineOffset >= CLIP_LENGTH_SECONDS) {
        duelClipCompletedRef.current = true;
        duelPhaseRef.current = "answering";
        setDuelPhase("answering");
        setDuelAudioFallbackMessage(
          "The shared clip has ended. The round timer is still live."
        );
        return;
      }

      if (!currentDuelQuestion.correctTrack.previewUrl) {
        setDuelAudioRetryUsed(true);
        enterDuelAudioFallback(
          "Audio unavailable on this device. Your answer will be skipped."
        );
        return;
      }

      const playbackRequestedAt = performance.now();
      const playResult = await playDuelClip({
        roundKey: questionRunKey,
        previewUrl: currentDuelQuestion.correctTrack.previewUrl,
        clipStartSeconds: currentDuelQuestion.clipStartSeconds,
        timelineStartsAtMs: answerStartsAt,
        clockOffsetMs: competitiveClockOffsetMs,
      });

      if (!isCurrentQuestionRun()) {
        return;
      }

      if (playResult.status !== "stale" && (activeRoom.competitiveQuestionIndex === 0 || playResult.status !== "playing")) {
        captureAnalytics("audio_playback", {mode: analyticsArenaMode(activeRoom),
          outcome: playResult.status === "playing" ? "playing" : playResult.status === "failed" && playResult.autoplayBlocked ? "blocked" : "failed",
          startup_ms: performance.now() - playbackRequestedAt});
      }
      if (playResult.status !== "playing") {
        if (playResult.status === "stale") {
          return;
        }

        logArenaDiagnostic("PLAYBACK_FAILED_AFTER_ACTIVATION", {
          roomId: activeRoom.id,
          matchGeneration: activeRoom.roundNumber,
          roundId: activeRoom.competitiveRoundId,
          roundIndex: activeRoom.competitiveQuestionIndex,
          serverPhase: activeRoom.competitiveRoundPhase,
          clientPhase: duelPhaseRef.current,
          roundKey: questionRunKey,
          reason: playResult.message,
        });
        duelPhaseRef.current = "audioBlocked";
        setDuelPhase("audioBlocked");
        setDuelAudioFallbackMessage(
          playResult.status === "failed" && playResult.autoplayBlocked
            ? "Your browser blocked the audio. Tap to enable sound and try again."
            : "Audio unavailable on this device. The shared round continues."
        );
        clearDuelAudioFallbackTimer();
        duelAudioFallbackTimerRef.current = window.setTimeout(() => {
          skipDuelQuestionForAudio(questionRunKey);
        }, AUDIO_BLOCKED_SKIP_DELAY_MS);
        return;
      }

      clearDuelAudioFallbackTimer();
      duelPhaseRef.current = "answering";
      setDuelPhase("answering");
      return;
    }
  }

  function resetDuelLocalState(nextPhase: DuelPhase = "idle") {
    setStartError("");
    clearDuelAudioFallbackTimer();
    arenaAudioController.stopAll("reset-local-state");
    competitiveQuestionKeyRef.current = "";
    competitiveAudioStartKeyRef.current = "";
    competitiveAudioReadyKeyRef.current = "";
    competitiveAudioFailureKeyRef.current = "";
    competitiveLobbyReadyKeyRef.current = "";
    competitiveLobbyStartKeyRef.current = "";
    competitiveCountdownSoundKeyRef.current = "";
    partyQuestionKeyRef.current = "";
    partyAudioPrepareKeyRef.current = "";
    partyAudioStartKeyRef.current = "";
    duelClipCompletedRef.current = false;
    setDuelScore(0);
    setDuelCorrectAnswers(0);
    setDuelAnswerTimes([]);
    setDuelStreak(0);
    setDuelTimeRemaining(QUESTION_TIME_SECONDS);
    setDuelStartCountdown(START_COUNTDOWN_SECONDS);
    setDuelSyncCountdown(0);
    setDuelRevealCountdown(REVEAL_COUNTDOWN_SECONDS);
    setDuelSelectedAnswer("");
    setDuelAudioFallbackMessage("");
    setLobbyAudioMessage("");
    setDuelAudioRetryUsed(false);
    setIsDuelClipPlaying(false);
    setIsDuelFinished(false);
    setDuelRevealMessage("");
    setDuelLastResult(null);
    setDuelFlash(null);
    duelSelectedAnswerRef.current = "";
    duelPhaseRef.current = nextPhase;
    setDuelPhase(nextPhase);
  }

  async function recordPartyAnswer(answer: string) {
    if (
      !activeRoom ||
      !session?.user ||
      !currentDuelQuestion ||
      !isPartyMode ||
      isPartyHost ||
      duelPhaseRef.current !== "answering" ||
      duelSelectedAnswerRef.current
    ) {
      return;
    }

    duelSelectedAnswerRef.current = answer;
    setDuelSelectedAnswer(answer);
    duelPhaseRef.current = "partyAnswerLocked";
    setDuelPhase("partyAnswerLocked");

    const { result, error } = await submitPartyAnswer(activeRoom.id, answer);

    if (error || !result?.accepted) {
      setMessage(
        error ||
          (result?.duplicate
            ? "Answer already locked."
            : "This question is no longer accepting answers.")
      );
      const refreshedRoom = await fetchArenaRoom(activeRoom.id);
      if (refreshedRoom.room) {
        updateActiveRoom(refreshedRoom.room);
      }
      return;
    }

    const isCorrect = Boolean(result.isCorrect);
    const points = result.points || 0;
    const correctAnswer = activeRoom.partyRevealedAnswer || "";
    const correctOptionId = activeRoom.partyRevealedOptionId || undefined;
    const answerTime = result.answerTimeSeconds || 0;
    const nextStreak = isCorrect ? duelStreak + 1 : 0;

    setDuelScore((currentScore) => currentScore + points);
    setDuelCorrectAnswers((currentTotal) => currentTotal + (isCorrect ? 1 : 0));
    setDuelAnswerTimes((currentTimes) => [...currentTimes, answerTime]);
    setDuelStreak(nextStreak);
    setDuelLastResult({ isCorrect, points, correctAnswer, correctOptionId });
    setDuelFlash(isCorrect ? "good" : "bad");
    setDuelRevealMessage(
      isCorrect
        ? getStreakRewardLabel(nextStreak) || "Answer locked"
        : "Answer locked. Waiting for the reveal."
    );

    if (isCorrect) {
      if (nextStreak >= 3) {
        sounds.streak();
      } else {
        sounds.correct();
      }
    } else {
      sounds.wrong();
    }

    const refreshedRoom = await fetchArenaRoom(activeRoom.id);
    if (refreshedRoom.room) {
      updateActiveRoom(refreshedRoom.room);
    }
  }

  async function recordDuelAnswer(
    answer: string,
    timedOut = false,
    reason: "answer" | "timeout" | "audioUnavailable" = timedOut
      ? "timeout"
      : "answer"
  ) {
    if (
      !activeRoom ||
      !session?.user ||
      !currentDuelQuestion ||
      isPartyMode ||
      !isCompetitiveMode ||
      !activeRoom.competitiveRoundId
    ) {
      return;
    }

    if (
      !["answering", "audioBlocked"].includes(
        duelPhaseRef.current
      ) ||
      duelSelectedAnswerRef.current
    ) {
      return;
    }

    const submissionRoundKey = activeQuestionRunKeyRef.current;
    const submissionRoundId = activeRoom.competitiveRoundId;
    const submissionQuestionIndex = activeRoom.competitiveQuestionIndex;
    const submissionRoundNumber = activeRoom.roundNumber;
    const isCurrentSubmissionRound = () =>
      Boolean(submissionRoundKey) &&
      activeQuestionRunKeyRef.current === submissionRoundKey;
    const selectedAnswer =
      answer || (reason === "audioUnavailable" ? "Audio unavailable" : "Timed out");
    duelSelectedAnswerRef.current = selectedAnswer;
    setDuelSelectedAnswer(selectedAnswer);
    duelPhaseRef.current = "partyAnswerLocked";
    setDuelPhase("partyAnswerLocked");
    setDuelRevealMessage(
      reason === "audioUnavailable"
        ? "Audio unavailable on this device. Answer skipped."
        : "Answer submitted. Waiting for the round result."
    );

    const { result, error } = await submitCompetitiveArenaAnswer({
      roomId: activeRoom.id,
      roundId: submissionRoundId,
      questionIndex: submissionQuestionIndex,
      answer: reason === "audioUnavailable" || timedOut ? null : answer,
    });
    const refreshed = await fetchArenaRoom(activeRoom.id);

    if (refreshed.room) {
      updateActiveRoom(refreshed.room);
    }

    const refreshedStillMatchesSubmission = Boolean(
      !refreshed.room ||
        (refreshed.room.roundNumber === submissionRoundNumber &&
          refreshed.room.competitiveRoundId === submissionRoundId &&
          refreshed.room.competitiveQuestionIndex === submissionQuestionIndex)
    );

    // A slow answer request may return after the server has already opened the
    // next round. Never let that old response change or stop the new round.
    if (!isCurrentSubmissionRound() || !refreshedStillMatchesSubmission) {
      return;
    }

    if (error || !result?.accepted) {
      const refreshedPlayer = refreshed.room?.players.find(
        (player) => player.userId === session.user.id
      );
      const wasPersisted = Boolean(
        refreshedPlayer &&
          refreshedPlayer.competitiveAnsweredQuestionIndex ===
            submissionQuestionIndex
      );

      if (!wasPersisted && !result?.roundLocked && !result?.staleRound) {
        duelSelectedAnswerRef.current = "";
        setDuelSelectedAnswer("");
        duelPhaseRef.current = "answering";
        setDuelPhase("answering");
      }

      setMessage(
        error ||
          (result?.duplicate
            ? "Your answer is already locked."
            : "The round closed before this answer arrived.")
      );
      return;
    }

    const isCorrect = Boolean(result.isCorrect);
    setDuelLastResult({
      isCorrect,
      points: result.roundWon ? 1 : 0,
      correctAnswer: refreshed.room?.competitiveRevealedAnswer || "",
      correctOptionId: refreshed.room?.competitiveRevealedOptionId || undefined,
      wasAudioSkipped: reason === "audioUnavailable",
      outcome: reason === "audioUnavailable"
        ? "skipped"
        : isCorrect && result.roundWon
          ? "winner"
          : reason === "timeout"
            ? "timeout"
            : "wrong",
    });

    if (reason === "audioUnavailable") {
      stopDuelClip(false, submissionRoundKey);
      setDuelAudioFallbackMessage(
        "Audio unavailable on this device. Answer skipped."
      );
      return;
    }

    if (isCorrect && result.roundWon) {
      stopDuelClip(false, submissionRoundKey);
      setDuelRevealMessage("Correct answer accepted. Locking the round...");
      return;
    }

    setDuelFlash("bad");
    setDuelRevealMessage(
      "Wrong answer locked. Waiting for another player or the timer."
    );
    sounds.wrong();
  }

  async function loadOpenRooms(showErrors = true) {
    if (!activeArenaMode) {
      return;
    }

    setIsLoadingRooms(true);
    const { rooms: nextRooms, error } = await fetchOpenDuelRooms(activeArenaMode);

    setRooms(nextRooms);
    if (showErrors) {
      setMessage(error || "");
    }
    setIsLoadingRooms(false);
  }

  async function runArenaAlbumSearch(rawQuery: string) {
    const query = rawQuery.trim();
    if (query.length < 2) {
      return;
    }

    albumSearchRequestRef.current?.abort();
    const controller = new AbortController();
    const sequence = ++albumSearchSequenceRef.current;
    albumSearchRequestRef.current = controller;
    setIsSearching(true);
    setMessage("");
    setVisibleAlbumCount(ALBUMS_PER_PAGE);

    try {
      const results = await searchSpotifyAlbums(query, {
        signal: controller.signal,
      });
      if (sequence === albumSearchSequenceRef.current) setAlbums(results);
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") return;
      console.error(error);
      setMessage("Could not search albums. Try another album or artist.");
    } finally {
      if (sequence === albumSearchSequenceRef.current) setIsSearching(false);
    }
  }

  function handleSearch(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void runArenaAlbumSearch(searchTerm);
  }

  function handleSelectArenaAlbum(album: SpotifyAlbum) {
    setSelectedAlbum(album);
    prefetchSpotifyAlbumTracks(album.id);
  }

  function handleViewMoreAlbums() {
    setVisibleAlbumCount((currentCount) =>
      Math.min(currentCount + ALBUMS_PER_PAGE, MAX_VISIBLE_ALBUMS, albums.length)
    );
  }

  function updateActiveRoom(room: ArenaRoom | null) {
    if (room && ignoredRoomIdsRef.current.has(room.id)) {
      return;
    }

    const currentRoom = activeRoomSnapshotRef.current;
    if (room && currentRoom && isOlderArenaRoomSnapshot(room, currentRoom)) {
      return;
    }

    if (room && currentRoom?.id === room.id && session?.user.id) {
      const previousPlayers = getPresentPlayers(currentRoom);
      const nextPlayerIds = new Set(
        getPresentPlayers(room).map((player) => player.userId)
      );
      const departedPlayer = previousPlayers.find(
        (player) =>
          player.userId !== session.user.id && !nextPlayerIds.has(player.userId)
      );

      if (departedPlayer) {
        const nextHost = room.players.find(
          (player) => player.userId === room.hostUserId
        );
        const hostChanged = currentRoom.hostUserId !== room.hostUserId;
        const minimumPlayers = ARENA_MODE_SETTINGS[room.mode].minPlayersToStart;
        const needsPlayers = getPresentPlayers(room).length < minimumPlayers;
        const hostNote = hostChanged && nextHost
          ? ` — ${nextHost.displayName} is now host`
          : "";
        const playerNote = needsPlayers && room.hostUserId === session.user.id
          ? ` Waiting for ${minimumPlayers} players to start.`
          : "";
        setMessage(`${departedPlayer.displayName} left the lobby${hostNote}.${playerNote}`);
      }
    }

    // Any direct room update invalidates slower polling responses that were
    // started from an older room snapshot.
    activeRoomRefreshRequestRef.current += 1;
    activeRoomIdRef.current = room?.id || null;
    activeRoomSnapshotRef.current = room;
    setActiveRoom(room);
    onArenaRoomChange?.(room);

    if (room) {
      setActiveArenaMode(room.mode);
      setSelectedArenaTheme(room.mode);
    }
  }

  function allowRoomActivation(room: ArenaRoom) {
    ignoredRoomIdsRef.current.delete(room.id);
    updateActiveRoom(room);
  }

  function clearActiveRoomClientState(roomId: string, nextMessage: string) {
    ignoredRoomIdsRef.current.add(roomId);
    clearStoredArenaRoomReferences();
    updateActiveRoom(null);
    setActiveArenaMode(null);
    setSelectedArenaTheme(null);
    setPendingInvite(null);
    setPendingPublicRoom(null);
    setInviteError("");
    setRoomCodeInput("");
    setSelectedAlbum(null);
    setAlbums([]);
    setVisibleAlbumCount(ALBUMS_PER_PAGE);
    setSearchTerm("");
    setIsChoosingRematchAlbum(false);
    setIsPrivateRoom(false);
    resetDuelLocalState();
    setMessage(nextMessage);
    onInviteHandled?.();
  }

  function getInviteUnavailableMessage(invite: ArenaInvite | null) {
    if (!invite) {
      return inviteError || "";
    }

    const isExpired = invite.expiresAt
      ? Date.parse(invite.expiresAt) <= Date.now()
      : false;

    if (inviteError) {
      return inviteError;
    }

    if (isExpired) {
      return "This invite has expired.";
    }

    if (invite.status === "cancelled") {
      return "This room was closed by the host.";
    }

    if (invite.status === "finished") {
      return "The game has already finished.";
    }

    if (invite.status !== "waiting") {
      return "This room is no longer accepting players.";
    }

    return "";
  }

  async function loadInviteForAcceptance(code: string) {
    const normalizedCode = normalizeArenaInviteCode(code);

    if (!normalizedCode) {
      setInviteError("Enter a private room code.");
      setPendingInvite(null);
      return;
    }

    setIsInviteLoading(true);
    setInviteError("");
    setPendingPublicRoom(null);
    setPendingInvite(null);

    const { invite, error } = await fetchArenaInvite(normalizedCode);

    if (invite) {
      setPendingInvite(invite);
      setActiveArenaMode(invite.mode);
      setSelectedArenaTheme(invite.mode);
      setRoomCodeInput(normalizedCode);

      if (recoveredRoom?.id === invite.roomId) {
        setMessage("You are already in this room. Reconnecting...");
      } else {
        setMessage("");
      }
    } else {
      setInviteError(getFriendlyArenaError(error) || "Invalid private room code.");
      setMessage("");
    }

    setIsInviteLoading(false);
  }

  function handleJoinWithCode(event: FormEvent<HTMLFormElement>) {
    sounds.prime();
    event.preventDefault();
    if (!session?.user) {
      const code = normalizeArenaInviteCode(roomCodeInput);
      if (code) onInviteRequested(code);
      setIsAccessPromptOpen(true);
      return;
    }
    void loadInviteForAcceptance(roomCodeInput);
  }

  async function handleCreateRoom() {
    if (!session?.user) {
      setIsAccessPromptOpen(true);
      return;
    }

    if (!selectedAlbum || isCreatingRoom || !activeArenaMode) {
      return;
    }

    setIsCreatingRoom(true);
    setMessage("");

    try {
      const tracks = await getSpotifyAlbumTracks(selectedAlbum.id);
      const albumError = getArenaAlbumError(
        tracks.filter((track) => Boolean(track.previewUrl)).length
      );
      if (albumError) {
        logArenaDiagnostic("LOBBY_ALBUM_UNPLAYABLE", {
          albumId: selectedAlbum.id,
          albumName: selectedAlbum.title,
          playableTrackCount: tracks.filter((track) => Boolean(track.previewUrl)).length,
          minimumTracks: MIN_QUESTIONS,
        });
        setAlbumPlaybackError(true);
        setMessage(albumError);
        return;
      }
      const { room, error } = await createDuelRoom({
        album: selectedAlbum,
        user: session.user,
        profile,
        mode: activeArenaMode,
        maxPlayers: modeSettings.maxPlayers,
        isPrivate: isPrivateRoom,
        unifiedFriends: activeArenaMode !== "party_mode",
      });

      if (room && !error) {
        captureAnalytics("room_created", {mode: analyticsArenaMode(room), album_id: room.albumId}, room.id, true);
        allowRoomActivation(room);
        resetDuelLocalState();
        setSelectedAlbum(null);
        await loadOpenRooms(false);
      }

      setMessage(
        error ||
          (room
            ? `${isPrivateRoom ? "Private" : "Public"} ${modeSettings.title} room created.`
            : "Failed to create room.")
      );
    } catch (error) {
      logArenaDiagnostic("LOBBY_CREATE_FAILED", { message: error instanceof Error ? error.message : String(error) });
      setMessage("Could not check this album or create the room. Try again.");
    } finally {
      setIsCreatingRoom(false);
    }
  }

  function handleOpenRoomRequest(room: ArenaRoom) {
    if (!session?.user) {
      setIsAccessPromptOpen(true);
      return;
    }

    void handleJoinRoom(room);
    setPendingInvite(null);
    setMessage("");
  }

  async function handleJoinRoom(room: ArenaRoom) {
    if (!session?.user) {
      setIsAccessPromptOpen(true);
      return;
    }

    // play() is invoked synchronously from the Join gesture so desktop browsers
    // authorize the persistent Arena media element before asynchronous room work.
    sounds.prime();
    void arenaAudioController
      .unlockFromUserGesture()
      .then(setIsArenaAudioUnlocked);

    const isAlreadyInRoom = room.publicLobby?.viewerIsMember || room.players.some(
      (player) => player.userId === session.user.id
    );

    if (isAlreadyInRoom) {
      const { room: freshRoom, error } = await fetchArenaRoom(room.id);

      const nextRoom = freshRoom || room;
      allowRoomActivation(nextRoom);
      setMessage(error || "Entered room.");
      return;
    }

    if ((room.publicLobby?.playerCount ?? getPresentPlayers(room).length) >= room.maxPlayers) {
      setMessage("Room full.");
      return;
    }

    setMessage("");
    const { room: joinedRoom, error } = await joinDuelRoom({
      room,
      user: session.user,
      profile,
    });

    if (joinedRoom) {
      captureAnalytics("room_joined", {mode: analyticsArenaMode(joinedRoom), album_id: joinedRoom.albumId}, `${session.user.id}:${joinedRoom.id}`, true);
      allowRoomActivation(joinedRoom);
      setPendingPublicRoom(null);
      resetDuelLocalState();
      await loadOpenRooms(false);
    }

    setMessage(error || (joinedRoom ? "Joined room." : "Failed to join room."));
  }

  async function handleAcceptInvite() {
    if (!pendingInvite) {
      return;
    }

    sounds.prime();
    void arenaAudioController
      .unlockFromUserGesture()
      .then(setIsArenaAudioUnlocked);

    if (!session?.user) {
      setIsAccessPromptOpen(true);
      return;
    }

    const unavailableMessage = getInviteUnavailableMessage(pendingInvite);

    if (unavailableMessage) {
      setInviteError(unavailableMessage);
      return;
    }

    setIsJoiningInvite(true);
    setInviteError("");

    const { room, error } = await joinArenaRoomByInvite({
      inviteCode: pendingInvite.inviteCode,
      user: session.user,
      profile,
    });

    if (room) {
      captureAnalytics("room_joined", {mode: analyticsArenaMode(room), album_id: room.albumId}, `${session.user.id}:${room.id}`, true);
      allowRoomActivation(room);
      setPendingInvite(null);
      resetDuelLocalState();
      onInviteHandled?.();
      await loadOpenRooms(false);
    }

    setMessage(
      getFriendlyArenaError(error) ||
        (room ? "Joined private room." : "Could not join invite.")
    );
    setIsJoiningInvite(false);
  }

  async function handleCopyInvite(room: ArenaRoom) {
    const code = getArenaInvitationCode(room);
    if (!code) {
      return;
    }

    const inviteUrl = arenaInvitationUrl(code, window.location.origin);

    try {
      await navigator.clipboard.writeText(inviteUrl);
      setMessage("StanZer invite link copied.");
    } catch (error) {
      console.error(error);
      setMessage(inviteUrl);
    }
  }

  async function handleShareInvite(room: ArenaRoom) {
    const code = getArenaInvitationCode(room);
    if (!code || !navigator.share) {
      return;
    }

    const inviteUrl = arenaInvitationUrl(code, window.location.origin);
    const hostHandle = isAnonymousUser(session?.user)
      ? getHostName(room)
      : profile?.username
      ? `@${profile.username}`
      : getHostName(room);
    const roomLabel =
      room.mode === "group_lobby"
        ? "Group Lobby"
        : room.mode === "party_mode"
          ? "Party Mode"
          : "Duel";
    const shareText =
      room.mode === "duel"
        ? `${hostHandle} challenged you to a StanZer Duel on ${room.albumName}.`
        : `${hostHandle} invited you to a StanZer ${roomLabel} on ${room.albumName}.`;

    try {
      await navigator.share({
        title: `StanZer ${roomLabel}`,
        text: shareText,
        url: inviteUrl,
      });
    } catch (error) {
      console.error(error);
    }
  }

  async function refreshActiveRoom(
    showMessage = true,
    source: ArenaRoomRefreshSource = "manual"
  ) {
    const roomId = activeRoom?.id;
    const userId = session?.user.id;
    if (!roomId || !userId || activeRoomIdRef.current !== roomId) return;

    let watched = roomRefreshQueueRef.current;
    if (!watched || watched.roomId !== roomId || watched.userId !== userId) {
      watched?.queue.close();
      const queue: ReturnType<typeof createArenaRoomRefreshQueue> = createArenaRoomRefreshQueue(({ source, showMessage }) =>
        readActiveRoom(roomId, userId, () => roomRefreshQueueRef.current?.queue === queue, source, showMessage)
      );
      watched = { roomId, userId, queue };
      roomRefreshQueueRef.current = watched;
    }
    await watched.queue.request({ source, showMessage });
  }

  async function readActiveRoom(
    roomId: string,
    userId: string,
    isWatching: () => boolean,
    source: ArenaRoomRefreshSource,
    showMessage: boolean,
  ) {
    if (!isWatching() || activeRoomIdRef.current !== roomId || ignoredRoomIdsRef.current.has(roomId)) {
      return;
    }

    const requestId = ++activeRoomRefreshRequestRef.current;
    const { room, error, unavailable } = await fetchArenaRoom(roomId);

    if (
      !isWatching() ||
      requestId !== activeRoomRefreshRequestRef.current ||
      activeRoomIdRef.current !== roomId ||
      ignoredRoomIdsRef.current.has(roomId)
    ) {
      return;
    }

    if (unavailable || (room && !error && isLiveArenaRoom(room.status) && !hasLiveArenaMembership(room.players, userId))) {
      clearActiveRoomClientState(roomId, "You are no longer in this room.");
      return;
    }

    if (room && !error) {
      const roomBeforeUpdate = activeRoomSnapshotRef.current;
      if (
        source === "poll" &&
        roomBeforeUpdate?.id === room.id &&
        (roomBeforeUpdate.status !== room.status ||
          roomBeforeUpdate.roundNumber !== room.roundNumber ||
          roomBeforeUpdate.competitiveRoundId !== room.competitiveRoundId ||
          roomBeforeUpdate.competitiveRoundPhase !==
            room.competitiveRoundPhase ||
          roomBeforeUpdate.competitiveQuestionIndex !==
            room.competitiveQuestionIndex)
      ) {
        arenaAudioController.noteDiagnostic("REALTIME_MISSED", {
          previousStatus: roomBeforeUpdate.status,
          nextStatus: room.status,
          previousPhase: roomBeforeUpdate.competitiveRoundPhase,
          nextPhase: room.competitiveRoundPhase,
          previousQuestionIndex:
            roomBeforeUpdate.competitiveQuestionIndex,
          nextQuestionIndex: room.competitiveQuestionIndex,
        });
      }
      updateActiveRoom(room);
    }

    if (showMessage) {
      setMessage(error || "Room refreshed.");
    }
  }

  async function handleCloseArenaRoom(room: ArenaRoom) {
    if (
      room.hostUserId !== session?.user.id ||
      isClosingActiveRoom ||
      leavingRoomIdRef.current === room.id
    ) {
      return;
    }

    leavingRoomIdRef.current = room.id;
    ignoredRoomIdsRef.current.add(room.id);
    setIsClosingActiveRoom(true);
    const { error } = await endArenaRoom(room.id);

    if (error) {
      ignoredRoomIdsRef.current.delete(room.id);
      setMessage(error);
    } else {
      clearActiveRoomClientState(room.id, "Arena room closed.");
    }
    leavingRoomIdRef.current = null;
    setIsClosingActiveRoom(false);
    await loadOpenRooms(false);
  }

  async function handleLeaveDuelRoom() {
    if (
      !activeRoom ||
      !session?.user ||
      leavingRoomIdRef.current === activeRoom.id
    ) {
      return;
    }

    const roomId = activeRoom.id;
    leavingRoomIdRef.current = roomId;
    ignoredRoomIdsRef.current.add(roomId);
    setIsLeavingRoom(true);

    const { error } = await leaveArenaRoom(roomId);

    if (error) {
      ignoredRoomIdsRef.current.delete(roomId);
      setMessage(error);
    } else {
      clearActiveRoomClientState(roomId, "You left the Arena room.");
    }

    leavingRoomIdRef.current = null;
    setIsLeavingRoom(false);
    await loadOpenRooms(false);
  }

  async function handleForfeitDuelRoom() {
    if (
      !activeRoom ||
      !session?.user ||
      leavingRoomIdRef.current === activeRoom.id
    ) {
      return;
    }

    if (!window.confirm("Forfeit this game? Your current match will end.")) {
      return;
    }

    leavingRoomIdRef.current = activeRoom.id;
    setIsLeavingRoom(true);
    const result = await forfeitDuelRoom(activeRoom.id);

    setMessage(result.error || "You forfeited the game.");
    if (!result.error) {
      setIsDuelFinished(true);
      setDuelPhase("idle");
      await refreshActiveRoom(false);
      await loadOpenRooms(false);
    }

    leavingRoomIdRef.current = null;
    setIsLeavingRoom(false);
  }

  function getPresentPlayers(room: ArenaRoom) {
    return room.players.filter(
      (player) =>
        !player.leftAt &&
        !["cancelled", "left"].includes(player.resultStatus)
    );
  }

  function getLobbyPlayerState(player: ArenaRoomPlayer) {
    if (
      player.leftAt ||
      ["cancelled", "left", "forfeit"].includes(player.resultStatus) ||
      player.presenceStatus === "left"
    ) {
      return "LEFT" as const;
    }

    if (player.presenceStatus === "reconnecting") {
      return "RECONNECTING" as const;
    }

    return player.lobbyReady ? ("READY" as const) : ("NOT READY" as const);
  }

  async function handleToggleLobbyReady() {
    const room = activeRoomSnapshotRef.current;
    const player = room?.players.find(
      (candidate) => candidate.userId === session?.user.id && !candidate.leftAt
    );

    if (
      !room ||
      !player ||
      room.status !== "waiting" ||
      room.mode === "party_mode" ||
      isUpdatingLobbyReady
    ) {
      return;
    }

    setIsUpdatingLobbyReady(true);
    setStartError("");
    setMessage("");

    try {
      if (!player.lobbyReady) {
        sounds.prime();
        const audioUnlocked = await arenaAudioController.unlockFromUserGesture();
        setIsArenaAudioUnlocked(audioUnlocked);
        if (!audioUnlocked) {
          setMessage(
            "Game audio is blocked. Check this browser's sound permission, then tap Ready Up again."
          );
          return;
        }
      }

      const result = await setArenaLobbyReady(room.id, !player.lobbyReady);
      if (result.error) {
        setMessage(result.error);
        return;
      }

      const refreshed = await fetchArenaRoom(room.id);
      if (refreshed.room) updateActiveRoom(refreshed.room);
      setMessage(player.lobbyReady ? "Ready cancelled." : "You are ready.");
    } catch (error) {
      logArenaDiagnostic("LOBBY_READY_FAILED", {
        roomId: room.id,
        message: error instanceof Error ? error.message : String(error),
      });
      setMessage("Could not update readiness. Refresh the room and try again.");
    } finally {
      setIsUpdatingLobbyReady(false);
    }
  }

  function getPartyCompetitors(room: ArenaRoom) {
    return getPresentPlayers(room).filter(
      (player) =>
        player.userId !== room.hostUserId && player.resultStatus !== "forfeit"
    );
  }

  function getPartyAnsweredCount(room: ArenaRoom) {
    return getPartyCompetitors(room).filter(
      (player) => player.currentQuestionIndex > room.partyQuestionIndex
    ).length;
  }

  async function confirmCompetitiveLobbyAudio(fromUserGesture: boolean) {
    const room = activeRoomSnapshotRef.current;
    const question = room?.quizQuestions[0];
    const roundKey = activeQuestionRunKeyRef.current;

    if (
      !room ||
      room.status !== "starting" ||
      room.mode === "party_mode" ||
      !room.competitiveRoundId ||
      !question?.correctTrack.previewUrl ||
      !roundKey
    ) {
      return false;
    }

    setLobbyAudioMessage("Checking this device's audio...");

    if (fromUserGesture) {
      sounds.prime();
      const primed = await arenaAudioController.unlockFromUserGesture();
      setIsArenaAudioUnlocked(primed);
      if (!primed) {
        setLobbyAudioMessage(
          "Audio is still blocked. Check browser sound permissions, then tap again."
        );
        return false;
      }
    } else if (!arenaAudioController.isMediaUnlocked()) {
      setLobbyAudioMessage("Tap to enable game audio before the match starts.");
      return false;
    }

    const readyResult = await arenaAudioController.waitUntilRoundReady(
      roundKey,
      CLIP_LENGTH_SECONDS,
      { deadlineMs: Date.now() + 3800, maxAttempts: 2 }
    );

    if (readyResult.status !== "ready") {
      const failure =
        readyResult.status === "failed"
          ? `${readyResult.reason}: ${readyResult.message}`
          : "The staged audio changed before it became ready.";
      if (readyResult.status === "failed") {
        setLobbyAudioMessage("That preview is unavailable. Preparing a replacement...");
        await failCompetitiveQuestionAudio(`MEDIA_FAILURE:${failure}`, roundKey);
      } else {
        setLobbyAudioMessage(`${failure} Tap to retry audio.`);
      }
      return false;
    }

    arenaAudioController.noteDiagnostic("READY_ACK_ATTEMPTED", {
      gate: "competitive-lobby",
    });
    const acknowledgement = await acknowledgeCompetitiveLobbyAudioReady({
      roomId: room.id,
      roundId: room.competitiveRoundId,
      previewUrl: question.correctTrack.previewUrl,
    });

    if (acknowledgement.error || acknowledgement.result?.accepted !== true) {
      arenaAudioController.noteDiagnostic("READY_ACK_FAILURE", {
        gate: "competitive-lobby",
        message: acknowledgement.error || "Readiness was not accepted for this round.",
      });
      setLobbyAudioMessage(`Could not confirm audio readiness: ${acknowledgement.error || "Refresh the room and retry the audio check."}`);
      return false;
    }

    arenaAudioController.noteDiagnostic("READY_ACK_SUCCESS", {
      gate: "competitive-lobby",
    });
    setIsArenaAudioUnlocked(true);
    setLobbyAudioMessage("Audio ready. Waiting for the other players...");
    const refreshed = await fetchArenaRoom(room.id);
    if (refreshed.room) updateActiveRoom(refreshed.room);
    return true;
  }

  async function startArenaRoom(roomToStart: ArenaRoom) {
    if (startRequestInFlightRef.current) return;
    if (!session?.user) {
      setStartError("Sign in and refresh the room before starting.");
      return;
    }

    startRequestInFlightRef.current = true;
    setStartError("");
    setIsPreparingDuel(true);
    setMessage("");
    try {
      sounds.prime();
      const mediaUnlock = arenaAudioController.unlockFromUserGesture();
      const result = await prepareArenaLobbyStart(roomToStart.id, session.user, {
        fetchRoom: fetchArenaRoom,
        prepareTrustedQuestions: (room) => prepareTrustedArenaQuestionSet(room.id),
        beforeActivate: async () => {
          const audioUnlocked = await mediaUnlock;
          setIsArenaAudioUnlocked(audioUnlocked);
          if (roomToStart.mode === "party_mode" && !audioUnlocked) {
            throw new Error(
              "Host audio is blocked. Allow sound for this site, then press Start Game again."
            );
          }
        },
        activateRoom: (id, questions, mode, context, _targetCount, friends) =>
          activateDuelRoom(id, questions, mode, context, friends),
        log: logArenaDiagnostic,
      });
      if (
        activeRoomIdRef.current !== roomToStart.id ||
        activeRoomSnapshotRef.current?.roundNumber !== roomToStart.roundNumber
      ) {
        return;
      }
      if (result.error || !result.room) {
        if (/playable tracks|at least 5/i.test(result.error || "")) {
          setAlbumPlaybackError(true);
        }
        setStartError(
          result.error || "Could not start match. Refresh the room and try again."
        );
        return;
      }
      updateActiveRoom(result.room);
      resetDuelLocalState("syncing");
      setMessage(
        result.room.mode === "party_mode"
          ? "Preparing the first host preview before the shared countdown..."
          : "First track staged. Checking audio on every device..."
      );
    } catch (error) {
      logArenaDiagnostic("LOBBY_START_FAILED", { roomId: roomToStart.id, message: String(error) });
      setStartError(
        error instanceof Error && error.message
          ? error.message
          : "Could not start match. Refresh the room and try again."
      );
    } finally {
      startRequestInFlightRef.current = false;
      setIsPreparingDuel(false);
    }
  }

  async function handleStartDuel() {
    if (!activeRoom || !session?.user) {
      setStartError("Could not start match. Refresh the room and try again.");
      return;
    }

    let roomToStart = activeRoom;
    const hostPlayer = roomToStart.players.find(
      (player) =>
        player.userId === session.user.id &&
        !player.leftAt &&
        !player.finishedAt
    );

    if (roomToStart.mode !== "party_mode" && !hostPlayer?.lobbyReady) {
      setIsPreparingDuel(true);
      setStartError("");
      setMessage("Preparing host audio...");

      try {
        sounds.prime();
        const audioUnlocked = await arenaAudioController.unlockFromUserGesture();
        setIsArenaAudioUnlocked(audioUnlocked);
        if (!audioUnlocked) {
          setStartError(
            "Game audio is blocked. Check this browser's sound permission, then press Start Game again."
          );
          return;
        }

        const readyResult = await setArenaLobbyReady(roomToStart.id, true);
        if (readyResult.error) {
          setStartError(readyResult.error);
          return;
        }

        const refreshed = await fetchArenaRoom(roomToStart.id);
        if (refreshed.error || !refreshed.room) {
          setStartError(
            refreshed.error || "Could not refresh the lobby before starting."
          );
          return;
        }

        roomToStart = refreshed.room;
        updateActiveRoom(roomToStart);
      } finally {
        setIsPreparingDuel(false);
      }
    }

    await startArenaRoom(roomToStart);
  }

  async function handleHostRematch(album?: SpotifyAlbum | null) {
    if (!activeRoom || activeRoom.hostUserId !== session?.user.id) {
      return;
    }

    sounds.prime();

    setIsPreparingDuel(true);
    setMessage(album ? "Preparing new album rematch..." : "Preparing rematch...");

    if (album) {
      try {
        const tracks = await getSpotifyAlbumTracks(album.id);
        const playableTrackCount = tracks.filter((track) =>
          Boolean(track.previewUrl)
        ).length;
        const albumError = getArenaAlbumError(playableTrackCount);
        if (albumError) {
          logArenaDiagnostic("REMATCH_ALBUM_UNPLAYABLE", {
            roomId: activeRoom.id,
            albumId: album.id,
            albumName: album.title,
            playableTrackCount,
            minimumTracks: MIN_QUESTIONS,
          });
          setAlbumPlaybackError(true);
          setMessage(albumError);
          setIsPreparingDuel(false);
          return;
        }
      } catch (error) {
        logArenaDiagnostic("REMATCH_ALBUM_CHECK_FAILED", {
          roomId: activeRoom.id,
          albumId: album.id,
          message: error instanceof Error ? error.message : String(error),
        });
        setMessage("Could not check this album. Try again.");
        setIsPreparingDuel(false);
        return;
      }
    }

    const { room, error } = activeRoom.status === "waiting" && album
      ? await changeWaitingArenaAlbum(activeRoom.id, album)
      : await resetArenaRoomForRematch({
      roomId: activeRoom.id,
      album,
    });

    if (!room) {
      setMessage(error || "Could not prepare rematch.");
      setIsPreparingDuel(false);
      return;
    }

    if (activeRoom.status !== "waiting") captureAnalytics("rematch", {mode: analyticsArenaMode(room), album_id: room.albumId}, `${room.id}:${room.roundNumber}`, true);
    arenaAudioController.resetMatch("host-rematch-generation");
    updateActiveRoom(room);
    setSelectedAlbum(null);
    setIsChoosingRematchAlbum(false);
    resetDuelLocalState();
    setMessage("Lobby ready. Everyone must ready up again.");
    setIsPreparingDuel(false);
  }

  async function handleBeginRematchAlbumSelection() {
    if (!activeRoom || activeRoom.hostUserId !== session?.user.id) return;

    setSelectedAlbum(null);
    setAlbums([]);
    setVisibleAlbumCount(ALBUMS_PER_PAGE);
    setSearchTerm("");
    setIsChoosingRematchAlbum(true);
    if (activeRoom.status === "waiting") return;
    const result = await setArenaHostAlbumSelection(activeRoom.id, true);
    if (result.error) setMessage(result.error);
    await refreshActiveRoom(false);
  }

  async function handleCancelRematchAlbumSelection() {
    const roomId = activeRoom?.id;
    setIsChoosingRematchAlbum(false);
    setSelectedAlbum(null);
    setAlbums([]);
    setSearchTerm("");
    if (!roomId) return;
    if (activeRoom?.status === "waiting") return;

    const result = await setArenaHostAlbumSelection(roomId, false);
    if (result.error) setMessage(result.error);
    await refreshActiveRoom(false);
  }

  async function handleRequestRematch() {
    if (!activeRoom) {
      return;
    }

    const { error } = await requestArenaRematch(activeRoom.id);
    setMessage(error || "Rematch requested. Host controls the next start.");
    await refreshActiveRoom(false);
  }

  async function handleEndArenaRoom() {
    if (!activeRoom || leavingRoomIdRef.current === activeRoom.id) {
      return;
    }

    const roomId = activeRoom.id;
    leavingRoomIdRef.current = roomId;
    ignoredRoomIdsRef.current.add(roomId);
    setIsLeavingRoom(true);
    const { error } = await endArenaRoom(roomId);

    if (error) {
      ignoredRoomIdsRef.current.delete(roomId);
      setMessage(error);
    } else {
      clearActiveRoomClientState(roomId, "Arena room ended.");
    }

    leavingRoomIdRef.current = null;
    setIsLeavingRoom(false);
    await loadOpenRooms(false);
  }

  function handleToggleDuelMute() {
    const nextMuted = sounds.toggleMuted();
    setIsDuelMuted(nextMuted);
    if (!nextMuted) sounds.prime();
  }

  function getHostPlayer(room: ArenaRoom) {
    return getPresentPlayers(room).find(
      (player) => player.userId === room.hostUserId
    );
  }

  function getHostName(room: ArenaRoom) {
    const hostPlayer = getHostPlayer(room);

    return hostPlayer?.displayName || hostPlayer?.username || room.publicLobby?.hostDisplayName || "Arena host";
  }

  function getPlayerAccuracy(player: ArenaRoomPlayer) {
    if (player.totalQuestions === 0) {
      return 0;
    }

    return Math.round((player.correctAnswers / player.totalQuestions) * 100);
  }

  function formatResponseTime(value: number | null | undefined) {
    return typeof value === "number" && Number.isFinite(value)
      ? `${value.toFixed(1)}s`
      : "--";
  }

  function getCompetitivePlayerScore(player: ArenaRoomPlayer) {
    return player.roundsPlayed > 0 ? player.roundPoints : player.finalScore;
  }

  function getWinnerLabel(players: ArenaRoomPlayer[]) {
    if (players.length < 2) {
      return "Waiting for result";
    }

    const [firstPlayer] = players;

    if (firstPlayer.resultStatus === "win_by_forfeit") {
      return `${firstPlayer.displayName} wins by forfeit`;
    }

    const isCompetitiveResult = Boolean(
      activeRoom && activeRoom.mode !== "party_mode"
    );
    const tiedForFirst = players.filter((player) => {
      if (isCompetitiveResult) {
        return (
          getCompetitivePlayerScore(player) ===
            getCompetitivePlayerScore(firstPlayer) &&
          player.averageWinningResponseTime ===
            firstPlayer.averageWinningResponseTime
        );
      }

      return (
        player.finalScore === firstPlayer.finalScore &&
        getPlayerAccuracy(player) === getPlayerAccuracy(firstPlayer) &&
        player.averageAnswerTime === firstPlayer.averageAnswerTime
      );
    });

    if (tiedForFirst.length > 1) {
      return "Draw";
    }

    return `${firstPlayer.displayName} wins`;
  }

  function sortDuelResults(players: ArenaRoomPlayer[]) {
    return [...players].sort((a, b) => {
      const accuracyA = a.totalQuestions > 0 ? a.correctAnswers / a.totalQuestions : 0;
      const accuracyB = b.totalQuestions > 0 ? b.correctAnswers / b.totalQuestions : 0;
      const resultRank: Record<string, number> = {
        win_by_forfeit: 3,
        completed: 2,
        active: 1,
        left: 0,
        cancelled: 0,
        forfeit: -1,
      };

      if (activeRoom?.mode !== "party_mode") {
        return (
          (resultRank[b.resultStatus] || 0) -
            (resultRank[a.resultStatus] || 0) ||
          getCompetitivePlayerScore(b) - getCompetitivePlayerScore(a) ||
          a.averageWinningResponseTime - b.averageWinningResponseTime
        );
      }

      return (
        (resultRank[b.resultStatus] || 0) - (resultRank[a.resultStatus] || 0) ||
        b.finalScore - a.finalScore ||
        accuracyB - accuracyA ||
        a.averageAnswerTime - b.averageAnswerTime
      );
    });
  }

  function getLiveRankedPlayers(room: ArenaRoom) {
    return room.players
      .filter(
        (player) =>
          player.resultStatus !== "cancelled" &&
          player.resultStatus !== "left" &&
          (room.mode !== "party_mode" ||
            (!player.leftAt &&
              player.resultStatus !== "forfeit" &&
              player.userId !== room.hostUserId))
      )
      .sort(
        (a, b) =>
          b.currentScore - a.currentScore ||
          b.currentCorrectAnswers - a.currentCorrectAnswers ||
          b.currentQuestionIndex - a.currentQuestionIndex
      );
  }

  function renderGroupLiveLeaderboard(room: ArenaRoom) {
    const rankedPlayers = getLiveRankedPlayers(room);

    return (
      <div className="group-live-board">
        <div className="profile-panel-heading">
          <div>
            <p className="eyebrow">
              {room.mode === "party_mode"
                ? "Live Party Leaderboard"
                : "Live Group Leaderboard"}
            </p>
            <h2>Current Standings</h2>
          </div>
          <span>{rankedPlayers.length}/{room.maxPlayers}</span>
        </div>

        <div className="group-live-list">
          {rankedPlayers.map((player, index) => (
            <div
              className={`group-live-row ${
                player.userId === session?.user.id ? "current" : ""
              }`}
              key={player.id}
            >
              <span className="rank-number">{index + 1}</span>
              <strong className="guest-name-line">
                <span>{player.displayName || player.username || "Arena Player"}</span>
                {isGuestArenaPlayer(player) && <GuestBadge compact />}
                {player.userId === session?.user.id && (
                  <b className="group-you-tag">YOU</b>
                )}
              </strong>
              <span>
                {player.currentScore.toLocaleString()} {room.mode === "party_mode" ? "pts" : "rounds"}
              </span>
              <small>
                {room.mode === "party_mode"
                  ? `${player.currentCorrectAnswers}/${getArenaQuestionTotal(room)} correct`
                  : `Avg win ${formatResponseTime(player.averageWinningResponseTime)}`}
              </small>
              <small>
                Progress {player.currentQuestionIndex}/{getArenaQuestionTotal(room)}
              </small>
              <small>Streak {player.currentStreak}</small>
            </div>
          ))}
        </div>
      </div>
    );
  }

  function renderArenaAcceptScreen() {
    if (!pendingInvite && !pendingPublicRoom) {
      return (
        <section className="arena-accept-screen">
          <div className="duel-results-card arena-accept-card">
            <p className="eyebrow">Private Room</p>
            <h2>{isInviteLoading ? "Checking room code..." : "Room not found"}</h2>
            <p className="arena-note">
              {isInviteLoading
                ? "Looking for that private Arena room."
                : inviteError || "Invalid private room code."}
            </p>
            <div className="duel-room-actions arena-accept-actions">
              <button
                type="button"
                className="secondary-button"
                onClick={() => {
                  setInviteError("");
                  setPendingInvite(null);
                  onInviteHandled?.();
                }}
              >
                Back to Multiplayer
              </button>
            </div>
          </div>
        </section>
      );
    }

    const inviteMode = pendingInvite?.mode || pendingPublicRoom?.mode || "duel";
    const acceptModeSettings = ARENA_MODE_SETTINGS[inviteMode];
    const isGroupInvite = inviteMode === "group_lobby";
    const status = pendingInvite?.status || pendingPublicRoom?.status || "waiting";
    const targetRoomId = pendingInvite?.roomId || pendingPublicRoom?.id || "";
    const albumName =
      pendingInvite?.albumName || pendingPublicRoom?.albumName || "Arena album";
    const artistName =
      pendingInvite?.artistName || pendingPublicRoom?.artistName || "Unknown artist";
    const artworkUrl = pendingInvite?.artworkUrl || pendingPublicRoom?.artworkUrl;
    const playerCount =
      pendingInvite?.playerCount ??
      (pendingPublicRoom ? pendingPublicRoom.publicLobby?.playerCount ?? getPresentPlayers(pendingPublicRoom).length : 0);
    const maxPlayers =
      pendingInvite?.maxPlayers || pendingPublicRoom?.maxPlayers || acceptModeSettings.maxPlayers;
    const isPrivate = pendingInvite?.isPrivate ?? pendingPublicRoom?.isPrivate ?? false;
    const hostName = pendingInvite
      ? pendingInvite.hostUsername
        ? `@${pendingInvite.hostUsername}`
        : pendingInvite.hostDisplayName
      : pendingPublicRoom
        ? getHostName(pendingPublicRoom)
        : "Arena host";
    const inviteHostPlayer = pendingPublicRoom
      ? getHostPlayer(pendingPublicRoom)
      : null;
    const hostIsGuest = Boolean(
      pendingInvite?.hostIsGuest || pendingPublicRoom?.publicLobby?.hostIsGuest ||
        (inviteHostPlayer && isGuestArenaPlayer(inviteHostPlayer))
    );
    const isRecoverableInviteStatus = ["waiting", "starting", "active"].includes(
      status
    );
    const isAlreadyInside =
      Boolean(targetRoomId) &&
      (pendingInvite?.viewerIsMember || pendingPublicRoom?.publicLobby?.viewerIsMember ||
        activeRoom?.id === targetRoomId ||
        (recoveredRoom?.id === targetRoomId &&
          isArenaRoomRecoverableForUser(recoveredRoom, session?.user.id)));
    const isHostInvite =
      Boolean(session?.user.id) &&
      (pendingInvite?.hostUserId === session?.user.id ||
        pendingPublicRoom?.hostUserId === session?.user.id);
    const canResumeRoom =
      isRecoverableInviteStatus && (isAlreadyInside || isHostInvite);
    const roomUnavailableMessage = pendingInvite
      ? getInviteUnavailableMessage(pendingInvite)
      : status === "cancelled"
        ? "This room was closed by the host."
        : status === "finished"
          ? "The game has already finished."
          : status !== "waiting"
            ? "This room is no longer accepting players."
            : "";
    const isFullForNewUser = playerCount >= maxPlayers && !canResumeRoom;
    const unavailableMessage =
      roomUnavailableMessage ||
      (isFullForNewUser
        ? isPrivate
          ? "This private room is full."
          : "This room is full."
        : "");
    const isUnavailable = Boolean(unavailableMessage) && !canResumeRoom;

    return (
      <section className="arena-accept-screen">
        <div className="duel-results-card arena-accept-card">
          <p className="eyebrow">
            {inviteMode === "party_mode"
              ? "Party Mode Invite"
              : isGroupInvite
                ? "Group Lobby Invite"
                : "Duel Request"}
          </p>
          <h2>
            <span className="arena-invite-host-name">
              {hostName}
              {hostIsGuest && <GuestBadge compact />}
            </span>{" "}
            {inviteMode === "party_mode"
              ? `invited you to a Party Mode room on ${albumName}`
              : isGroupInvite
              ? `invited you to join ${albumName}`
                : `wants to Duel on ${albumName}`}
          </h2>
          {artworkUrl && <img src={artworkUrl} alt="" aria-hidden />}
          <p>{artistName}</p>
          <div className="arena-accept-meta">
            <span>{isPrivate ? "Private" : "Public"}</span>
            <span>{playerCount}/{maxPlayers} players</span>
            <span>{status}</span>
          </div>

          {isInviteLoading && <p className="arena-note">Loading invite...</p>}
          {unavailableMessage && <p className="arena-note">{unavailableMessage}</p>}
          {canResumeRoom && (
            <p className="arena-note">
              You are already in this room. Reconnecting...
            </p>
          )}

          <div className="duel-room-actions arena-accept-actions">
            <button
              type="button"
              disabled={isUnavailable || isInviteLoading || isJoiningInvite}
              onClick={() => {
                if (!session) {
                  setIsAccessPromptOpen(true);
                  return;
                }

                if (canResumeRoom) {
                  const roomId = targetRoomId;

                  if (roomId) {
                    fetchArenaRoom(roomId).then(({ room }) => {
                      if (room) {
                        allowRoomActivation(room);
                        setPendingInvite(null);
                        setPendingPublicRoom(null);
                        onInviteHandled?.();
                      }
                    });
                  }
                  return;
                }

                if (pendingInvite) {
                  void handleAcceptInvite();
                  return;
                }

                if (pendingPublicRoom) {
                  void handleJoinRoom(pendingPublicRoom);
                }
              }}
            >
              {!session
                ? "Choose How to Play"
                : canResumeRoom
                  ? "Resume Room"
                  : isJoiningInvite
                  ? "Joining..."
                  : isGroupInvite
                    ? "Accept Group Lobby"
                    : inviteMode === "party_mode"
                      ? "Accept Party Mode"
                      : "Accept Duel"}
            </button>
            <button
              type="button"
              className="secondary-button"
              onClick={() => {
                setPendingInvite(null);
                setPendingPublicRoom(null);
                setInviteError("");
                onInviteHandled?.();
              }}
            >
              Decline
            </button>
          </div>
        </div>
      </section>
    );
  }

  function renderRoomInvitePanel(room: ArenaRoom) {
    const code = getArenaInvitationCode(room);
    if (!code || room.status !== "waiting") {
      return null;
    }

    const inviteUrl = arenaInvitationUrl(code, window.location.origin);
    const party = room.mode === "party_mode";

    return (
      <div className={party ? "arena-invite-panel party-waiting-invite" : "arena-invite-panel"}>
        <div>
          {party && <h3 className="party-invite-heading">Scan to Join</h3>}
          <p className="eyebrow">{party ? "Room code" : room.isPrivate ? "Private Invite" : "Public Room Code"}</p>
          {party ? <strong className="party-invite-code" data-long-code={code.length > 8}>{code}</strong> : <h3>{code}</h3>}
          {!room.unifiedFriends && !party && <p>{inviteUrl}</p>}
        </div>
        {party && <RoomInviteQr url={inviteUrl} mode="party" inline />}
        <div className="arena-invite-actions">
          <button
            type="button"
            className="secondary-button"
            onClick={() => void handleCopyInvite(room)}
          >
            {party ? "Copy Invite Link" : "Copy Link"}
          </button>
          {"share" in navigator && (
            <button
              type="button"
              className="secondary-button"
              onClick={() => void handleShareInvite(room)}
            >
              Share
            </button>
          )}
          {(room.unifiedFriends || room.mode === "party_mode") && (
            <RoomInviteQr key={inviteUrl} url={inviteUrl} mode={room.mode === "party_mode" ? "party" : "friends"} />
          )}
        </div>
      </div>
    );
  }

  function renderSelectedAlbumStartBar() {
    if (!selectedAlbum) {
      return null;
    }

    if (isChoosingRematchAlbum && activeRoom) {
      return (
        <div className="start-bar arena-start-bar arena-rematch-start-bar">
          {selectedAlbum.imageUrl && (
            <img src={selectedAlbum.imageUrl} alt="" aria-hidden />
          )}

          <div className="start-bar-info">
            <strong>{selectedAlbum.title}</strong>
            <span>{selectedAlbum.artist}</span>
          </div>

          <button
            type="button"
            className="secondary-button start-bar-clear"
            onClick={() => setSelectedAlbum(null)}
          >
            Change
          </button>

          <button
            type="button"
            disabled={isPreparingDuel}
            onClick={() => void handleHostRematch(selectedAlbum)}
          >
            {isPreparingDuel ? "Preparing..." : "Use Album for Rematch"}
          </button>
        </div>
      );
    }

    if (activeRoom) {
      return null;
    }

    return (
      <div className="start-bar arena-start-bar">
        {selectedAlbum.imageUrl && (
          <img src={selectedAlbum.imageUrl} alt="" aria-hidden />
        )}

        <div className="start-bar-info">
          <strong>{selectedAlbum.title}</strong>
          <span>{selectedAlbum.artist}</span>
        </div>

        <button
          type="button"
          className="secondary-button start-bar-clear"
          onClick={() => setSelectedAlbum(null)}
        >
          Change
        </button>

        <div className="arena-privacy-toggle" role="group" aria-label="Room privacy">
          <button
            type="button"
            className={!isPrivateRoom ? "active" : ""}
            onClick={() => setIsPrivateRoom(false)}
          >
            Public
          </button>
          <button
            type="button"
            className={isPrivateRoom ? "active" : ""}
            onClick={() => setIsPrivateRoom(true)}
          >
            Private
          </button>
        </div>

        <button
          type="button"
          disabled={isCreatingRoom || !session}
          onClick={handleCreateRoom}
        >
          {isCreatingRoom
            ? "Creating..."
            : selectedMode === "party_mode"
              ? "Create Party Room"
              : "Create Friends Room"}
        </button>
      </div>
    );
  }

  function renderRematchAlbumPicker() {
    if (!isChoosingRematchAlbum) {
      return null;
    }

    return (
      <div className="rematch-album-picker">
        <div className="profile-panel-heading">
          <div>
            <p className="eyebrow">Choose Another Album</p>
            <h2>Keep the room, change the battlefield</h2>
          </div>
        </div>

        <form className="search-box" onSubmit={handleSearch}>
          <input
            type="search"
            placeholder="Album or artist..."
            value={searchTerm}
            aria-label="Search for a rematch album"
            onChange={(event) => setSearchTerm(event.target.value)}
          />
          <button type="submit" disabled={isSearching}>
            {isSearching ? "Searching..." : "Search"}
          </button>
        </form>

        {isSearching && albums.length === 0 && (
          <div className="duel-album-grid" aria-label="Loading albums">
            {Array.from({ length: 4 }, (_, index) => (
              <div className="duel-album-card duel-album-skeleton" key={index} aria-hidden>
                <span className="skeleton-cover" />
                <span className="skeleton-line skeleton-line-title" />
              </div>
            ))}
          </div>
        )}

        {albums.length > 0 && (
          <>
            <p className="album-result-count duel-result-count">
              Showing {visibleAlbums.length} of {cappedAlbums.length} results
            </p>

            <div className="duel-album-grid">
              {visibleAlbums.map((album) => (
                <button
                  type="button"
                  className={`duel-album-card ${
                    selectedAlbum?.id === album.id ? "selected" : ""
                  }`}
                  onClick={() => handleSelectArenaAlbum(album)}
                  key={album.id}
                >
                  {album.imageUrl && (
                    <img
                      src={album.imageUrl}
                      alt={`${album.title} cover`}
                      loading="lazy"
                      decoding="async"
                    />
                  )}
                  <span>
                    <strong>{album.title}</strong>
                    <small>{album.artist}</small>
                  </span>
                </button>
              ))}
            </div>

            {hasMoreAlbums && (
              <button
                type="button"
                className="view-more-albums duel-view-more-albums"
                onClick={handleViewMoreAlbums}
              >
                View more albums
              </button>
            )}
          </>
        )}

        <div className="duel-room-actions">
          <button
            type="button"
            className="secondary-button"
            onClick={() => void handleCancelRematchAlbumSelection()}
          >
            Cancel
          </button>
        </div>
      </div>
    );
  }

  function renderDuelGameState() {
    if (duelPhase === "syncing") {
      return (
        <>
          <p className="game-state-label">Synced start</p>
          <p className="start-countdown">{duelSyncCountdown || "..."}</p>
          <p className="game-state-detail">
            Players start from the same room clock.
          </p>
        </>
      );
    }

    if (duelPhase === "preparing") {
      return (
        <>
          <p className="game-state-label">
            {isPartyMode
              ? isPartyHost
                ? "Preparing host audio"
                : "Host is preparing audio"
              : "Preparing audio"}
          </p>
          <p className="start-countdown" aria-hidden="true">...</p>
          <p className="game-state-detail">
            {isPartyMode
              ? "The shared countdown starts only after the host preview is ready."
              : duelAudioFallbackMessage || "Checking every player device."}
          </p>
        </>
      );
    }

    if (duelPhase === "countdown") {
      return (
        <>
          <p className="game-state-label">Get ready</p>
          <p className="start-countdown">
            {duelStartCountdown === 0 ? "GO" : duelStartCountdown}
          </p>
          <p className="game-state-detail">Clip starts on go.</p>
        </>
      );
    }

    if (duelPhase === "partyWaitingAudio") {
      return (
        <>
          <p className="game-state-label">
            {isPartyHost ? "Starting host audio" : "Listen to the host"}
          </p>
          <div
            className={`timer-ring ${
              duelTimeRemaining <= 3 ? "timer-ring-low" : ""
            }`}
            aria-label={`${duelTimeRemaining} seconds remaining`}
          >
            <svg viewBox="0 0 128 128" aria-hidden="true">
              <circle className="timer-ring-bg" cx="64" cy="64" r={RING_RADIUS} />
              <circle
                className="timer-ring-fg"
                cx="64"
                cy="64"
                r={RING_RADIUS}
                strokeDasharray={RING_CIRCUMFERENCE}
                strokeDashoffset={duelRingOffset}
              />
            </svg>
            <span>{duelTimeRemaining}</span>
          </div>
          <p className="game-state-detail">
            {isPartyHost
              ? "Players remain on the shared clock while audio starts."
              : "The clip plays only from the Party host device."}
          </p>
        </>
      );
    }

    if (duelPhase === "partyHostWatching" && activeRoom) {
      const competitors = getPartyCompetitors(activeRoom);
      const answeredCount = getPartyAnsweredCount(activeRoom);

      return (
        <>
          <p className="game-state-label">Players are answering</p>
          <div
            className={`timer-ring ${
              duelTimeRemaining <= 3 ? "timer-ring-low" : ""
            }`}
            aria-label={`${duelTimeRemaining} seconds remaining`}
          >
            <svg viewBox="0 0 128 128" aria-hidden="true">
              <circle className="timer-ring-bg" cx="64" cy="64" r={RING_RADIUS} />
              <circle
                className="timer-ring-fg"
                cx="64"
                cy="64"
                r={RING_RADIUS}
                strokeDasharray={RING_CIRCUMFERENCE}
                strokeDashoffset={duelRingOffset}
              />
            </svg>
            <span>{duelTimeRemaining}</span>
          </div>
          <p className="game-state-detail">
            {answeredCount} of {competitors.length} players answered
          </p>
        </>
      );
    }

    if (duelPhase === "audioBlocked") {
      return (
        <>
          <p className="game-state-label">Audio needs a tap</p>
          <p className="game-state-detail">
            {duelAudioFallbackMessage || "Click to play audio and continue."}
          </p>
          <p className="game-state-detail">
            {isPartyMode && activeRoom?.partyQuestionPhase === "preparing_audio"
              ? "The shared countdown is paused until host audio is ready."
              : `Question continues in ${duelTimeRemaining}s on the shared timeline.`}
          </p>
        </>
      );
    }

    if (duelPhase === "audioSkipped") {
      return (
        <>
          <p className="game-state-label">Question skipped</p>
          <p className="game-state-detail">
            {isPartyMode
              ? "Host audio unavailable. Question skipped for everyone."
              : "Audio unavailable on this device. Question skipped."}
          </p>
          <p className="game-state-detail">
            Next reveal in {duelTimeRemaining}s.
          </p>
        </>
      );
    }

    if (duelPhase === "partyAnswerLocked") {
      if (isCompetitiveMode) {
        return (
          <>
            <p className="game-state-label">
              {duelLastResult?.isCorrect ? "Answer received" : "Answer locked"}
            </p>
            <div
              className={`timer-ring ${
                duelTimeRemaining <= 3 ? "timer-ring-low" : ""
              }`}
              aria-label={`${duelTimeRemaining} seconds remaining`}
            >
              <svg viewBox="0 0 128 128" aria-hidden="true">
                <circle className="timer-ring-bg" cx="64" cy="64" r={RING_RADIUS} />
                <circle
                  className="timer-ring-fg"
                  cx="64"
                  cy="64"
                  r={RING_RADIUS}
                  strokeDasharray={RING_CIRCUMFERENCE}
                  strokeDashoffset={duelRingOffset}
                />
              </svg>
              <span>{duelTimeRemaining}</span>
            </div>
            <p className="game-state-detail">
              {duelRevealMessage ||
                "One answer only. Waiting for a winner or the round clock."}
            </p>
          </>
        );
      }

      return (
        <>
          <p className="game-state-label">
            {duelLastResult?.isCorrect ? "Correct" : "Answer locked"}
          </p>
          {duelLastResult?.isCorrect ? (
            <p className="points-pop">+{duelLastResult.points}</p>
          ) : (
            <p className="reveal-answer">
              Correct answer:{" "}
              <strong>
                {duelLastResult?.correctAnswer || activeRoom?.competitiveRevealedAnswer || activeRoom?.partyRevealedAnswer}
              </strong>
            </p>
          )}
          {duelRevealMessage && (
            <p
              className={`hype-message ${
                duelLastResult?.isCorrect ? "hype-good" : "hype-bad"
              }`}
            >
              {duelRevealMessage}
            </p>
          )}
          <p className="game-state-detail">
            Next reveal in {duelTimeRemaining}s
          </p>
        </>
      );
    }

    if (duelPhase === "answering") {
      return (
        <>
          <p className="game-state-label">Answer now</p>
          <div
            className={`timer-ring ${
              duelTimeRemaining <= 3 ? "timer-ring-low" : ""
            }`}
            aria-label={`${duelTimeRemaining} seconds remaining`}
          >
            <svg viewBox="0 0 128 128" aria-hidden="true">
              <circle className="timer-ring-bg" cx="64" cy="64" r={RING_RADIUS} />
              <circle
                className="timer-ring-fg"
                cx="64"
                cy="64"
                r={RING_RADIUS}
                strokeDasharray={RING_CIRCUMFERENCE}
                strokeDashoffset={duelRingOffset}
              />
            </svg>
            <span>{duelTimeRemaining}</span>
          </div>
          <p className="game-state-detail">
            {isPartyMode && !isPartyHost
              ? "Listen to the host device. Faster correct answers score more."
              : isCompetitiveMode
                ? "First correct answer wins this round."
              : isDuelClipPlaying
                ? "Clip is playing. Faster correct answers score more."
                : "Faster correct answers score more."}
          </p>
        </>
      );
    }

    if (duelPhase === "correctHold") {
      return (
        <>
          <p className="game-state-label">Correct</p>
          <p className="points-pop">+{duelLastResult?.points || 0}</p>
          {duelRevealMessage && (
            <p className="hype-message hype-good">{duelRevealMessage}</p>
          )}
          <p className="game-state-detail">Let it play...</p>
        </>
      );
    }

    if (duelPhase === "reveal") {
      return (
        <>
          <p className="game-state-label">
            {duelLastResult?.wasAudioSkipped ||
            (isPartyMode && activeRoom?.partyAudioStatus === "skipped")
              ? "Audio skipped"
              : isCompetitiveMode
                ? duelLastResult?.outcome === "winner"
                  ? "You got it first"
                  : duelLastResult?.outcome === "opponent"
                    ? "Beaten to it"
                  : duelLastResult?.outcome === "timeout"
                      ? "Time"
                      : duelLastResult?.outcome === "wrong"
                        ? "Round missed"
                      : "Round over"
              : "Reveal"}
          </p>
          {duelLastResult?.isCorrect ? (
            <>
              <div className="correct-burst" aria-hidden="true">
                {burstPieces.map((piece) => (
                  <span
                    key={piece.id}
                    style={{
                      backgroundColor: piece.color,
                      transform: `rotate(${piece.rotation}) translateY(-38px)`,
                    }}
                  />
                ))}
              </div>
              <p className="points-pop">+{duelLastResult.points}</p>
            </>
          ) : (
            <p className="reveal-answer">
              Correct answer:{" "}
              <strong>
                {duelLastResult?.correctAnswer || activeRoom?.competitiveRevealedAnswer || activeRoom?.partyRevealedAnswer}
              </strong>
            </p>
          )}
          {duelRevealMessage && (
            <p
              className={`hype-message ${
                duelLastResult?.wasAudioSkipped
                  ? ""
                  : duelLastResult?.isCorrect
                    ? "hype-good"
                    : duelLastResult?.outcome === "opponent"
                      ? "hype-opponent"
                    : "hype-bad"
              }`}
            >
              {duelRevealMessage}
            </p>
          )}
          <p className="game-state-detail">
            Next {isCompetitiveMode ? "round" : "question"} in{" "}
            {duelRevealCountdown}s
          </p>
        </>
      );
    }

    return (
      <>
        <p className="game-state-label">Preparing question</p>
        <p className="game-state-detail">
          {duelAudioFallbackMessage || "Waiting for the shared room clock..."}
        </p>
      </>
    );
  }

  function openPartyStage(room: ArenaRoom) {
    captureAnalytics("party_stage_opened", { mode: "party" });
    setStageRoomId(room.id);
  }

  function renderPartyStage(room: ArenaRoom) {
    const phase = room.status === "waiting" ? "waiting" : room.status === "finished" ? "finished" :
      room.status === "active" && room.partyQuestionPhase === "reveal" ? "reveal" :
        room.status === "active" && room.partyQuestionPhase === "answering" ? "answering" :
        room.partyQuestionPhase === "countdown" ? "countdown" : "preparing";
    const finalPlayers = phase === "finished" ? sortDuelResults(room.players.filter(player =>
      player.userId !== room.hostUserId &&
      (!player.leftAt || ["completed", "forfeit", "win_by_forfeit"].includes(player.resultStatus)) &&
      !["left", "cancelled"].includes(player.resultStatus))) : [];
    const players = phase === "waiting" ? getArenaLobbyStartEligibility(room).members :
      phase === "finished" ? finalPlayers : phase === "reveal" ? getLiveRankedPlayers(room) : [];
    const code = phase === "waiting" ? getArenaInvitationCode(room) : null;
    return <PartyStage key={room.id} phase={phase} album={room.albumName} artist={room.artistName}
      code={code || undefined}
      invite={code ? arenaInvitationUrl(code, window.location.origin) : undefined}
      question={gameQuestionIndex + 1} total={arenaQuestionTotal}
      seconds={phase === "countdown" ? duelStartCountdown : phase === "reveal" ? duelRevealCountdown : duelTimeRemaining}
      answered={getPartyAnsweredCount(room)} competitors={getPartyCompetitors(room).length}
      playing={phase === "answering" && room.partyAudioStatus === "playing"}
      answer={phase === "reveal" ? room.partyRevealedAnswer || undefined : undefined}
      winner={phase === "finished" ? getWinnerLabel(finalPlayers) : undefined}
      players={players.map(player => ({
        id: player.id, name: player.displayName || "Arena Player",
        detail: phase === "waiting" ? player.userId === room.hostUserId ? "Host" :
          getLobbyPlayerState(player) === "RECONNECTING" ? "Reconnecting" :
            player.lobbyReady ? "Ready" : "Connected" :
          `${(phase === "finished" ? player.finalScore : player.currentScore).toLocaleString()} pts`,
      }))}
      muted={isDuelMuted} onMute={handleToggleDuelMute}
      onStart={() => void handleStartDuel()}
      startDisabled={!getArenaHostStartEligibility(room).canStart || isPreparingDuel || isChoosingRematchAlbum}
      audioNeedsAttention={duelPhase === "audioBlocked"}
      onClose={() => setStageRoomId(null)} />;
  }

  function renderDuelLobby() {
    if (
      !activeRoom &&
      (isInviteLoading || pendingInvite || pendingPublicRoom || inviteError)
    ) {
      return renderArenaAcceptScreen();
    }

    if (activeRoom) {
      const activeModeSettings = activeRoom.unifiedFriends && activeRoom.status === "waiting"
        ? FRIENDS_ROOM_SETTINGS
        : ARENA_MODE_SETTINGS[activeRoom.mode];
      const isActiveGroupLobby = activeRoom.mode === "group_lobby";
      const isActivePartyMode = activeRoom.mode === "party_mode";
      const usesLiveLeaderboard = activeRoom.mode !== "duel";
      const presentPlayers = getPresentPlayers(activeRoom);
      const partyCompetitors = isActivePartyMode
        ? getPartyCompetitors(activeRoom)
        : [];
      const partyAnsweredCount = isActivePartyMode
        ? getPartyAnsweredCount(activeRoom)
        : 0;
      const hostPlayer = presentPlayers.find(
        (player) => player.userId === activeRoom.hostUserId
      );
      const guestPlayer = presentPlayers.find(
        (player) => player.userId !== activeRoom.hostUserId
      );
      const currentPlayer = activeRoom.players.find(
        (player) => player.userId === session?.user.id
      );
      const opponentPlayer = presentPlayers.find(
        (player) => player.userId !== session?.user.id
      );
      const resultPlayers = activeRoom.players.filter(
        (player) =>
          (!player.leftAt || ["completed", "forfeit", "win_by_forfeit"].includes(player.resultStatus)) &&
          player.resultStatus !== "cancelled" &&
          player.resultStatus !== "left" &&
          (!isActivePartyMode || player.userId !== activeRoom.hostUserId)
      );
      const bothPlayersFinished =
        activeRoom.status === "finished" ||
        (resultPlayers.length >= activeModeSettings.minPlayersToStart &&
          resultPlayers.every((player) => player.finishedAt));
      const question = activeRoom.quizQuestions[gameQuestionIndex];
      const isHost = activeRoom.hostUserId === session?.user.id;
      const lobbyEligibility = getArenaLobbyStartEligibility(activeRoom);
      const lobbyMembers = lobbyEligibility.members;
      const lobbyDisplayPlayers = lobbyMembers;
      const hasReconnectingLobbyPlayer =
        activeRoom.mode !== "party_mode" &&
        lobbyMembers.some(
          (player) => getLobbyPlayerState(player) === "RECONNECTING"
        );
      const hostStartEligibility = getArenaHostStartEligibility(activeRoom);
      const canHostStartLobby =
        hostStartEligibility.canStart && !hasReconnectingLobbyPlayer;

      if (activeRoom.status === "cancelled") {
        const cancellationMessage =
          activeRoom.closeReason === "host_disconnected"
            ? "Host disconnected. This lobby has been closed."
            : activeRoom.closeReason === "host_ended"
              ? "The host has left. This lobby has ended."
              : "This room was cancelled.";
        return (
          <section className="duel-room-screen">
            <div className="duel-results-card">
              <p className="eyebrow">{activeModeSettings.title} Closed</p>
              <h2>{cancellationMessage}</h2>
              <p className="arena-note">Create or join another waiting room.</p>
            </div>
            <button
              type="button"
              className="secondary-button danger-button"
              disabled={isLeavingRoom}
              onClick={() => void handleLeaveDuelRoom()}
            >
              {isLeavingRoom ? "Leaving..." : "Leave Lobby"}
            </button>
          </section>
        );
      }

      if (bothPlayersFinished) {
        const sortedPlayers = sortDuelResults(resultPlayers);
        const currentResult = sortedPlayers.find(
          (player) => player.userId === session?.user.id
        );
        const winnerLabel = getWinnerLabel(sortedPlayers);
        const isDraw = winnerLabel === "Draw";
        const didCurrentPlayerWin = Boolean(
          currentResult && !isDraw && sortedPlayers[0]?.id === currentResult.id
        );
        const currentPlayerWasShutOut = Boolean(
          currentResult &&
            !isActivePartyMode &&
            !didCurrentPlayerWin &&
            currentResult.roundsWon === 0 &&
            sortedPlayers[0]?.roundsWon > 0
        );
        const currentPlayerCleanSheet = Boolean(
          currentResult &&
            !isActivePartyMode &&
            didCurrentPlayerWin &&
            currentResult.roundsWon > 0 &&
            sortedPlayers
              .filter((player) => player.id !== currentResult.id)
              .every((player) => player.roundsWon === 0)
        );
        const outcomeTitle = !currentResult
          ? "Match Complete"
          : isDraw
            ? "Draw"
            : currentPlayerCleanSheet
              ? "Clean Sheet"
              : currentPlayerWasShutOut
                ? "Shut Out"
                : didCurrentPlayerWin
                  ? "Victory"
                  : "Defeat";
        const outcomeClass = currentPlayerCleanSheet
          ? "clean-sheet"
          : isDraw
            ? "draw"
            : didCurrentPlayerWin
              ? "victory"
              : "defeat";
        const earnedMatchBadges = currentResult
          ? [
              currentPlayerCleanSheet ? "Clean Sheet" : null,
              didCurrentPlayerWin &&
              currentResult.fastestWinningResponseTime != null &&
              currentResult.fastestWinningResponseTime < 1
                ? "Lightning"
                : null,
              didCurrentPlayerWin &&
              currentResult.fastestWinningResponseTime != null &&
              currentResult.fastestWinningResponseTime < 2
                ? "Quick Draw"
                : null,
              didCurrentPlayerWin &&
              sortedPlayers.length > 1 &&
              currentResult.roundsWon - sortedPlayers[1].roundsWon === 1
                ? "Photo Finish"
                : null,
            ].filter((badge): badge is string => Boolean(badge))
          : [];

        return (
          <section className="duel-room-screen">
              <button
                type="button"
                className="secondary-button"
                onClick={() => {
                  updateActiveRoom(null);
                  resetDuelLocalState();
                }}
              >
              Back to Lobby
              </button>
            <div className={`duel-results-card competitive-result ${outcomeClass}`}>
              <p className="eyebrow">{activeModeSettings.resultsTitle}</p>
              <div className="competitive-outcome-banner" aria-live="polite">
                <span>{currentPlayerCleanSheet ? "Perfect defense" : "Final result"}</span>
                <h2>{outcomeTitle}</h2>
                <p>{winnerLabel}</p>
              </div>
              <div
                className={`duel-player-grid ${
                  usesLiveLeaderboard ? "group-results-grid" : ""
                }`}
              >
                {sortedPlayers.map((player, index) => (
                  <div
                    className={`duel-player-card ${
                      index === 0 ? "duel-winner-card" : ""
                    }`}
                    key={player.id}
                  >
                    <span>{player.userId === activeRoom.hostUserId ? "Host" : "Player"}</span>
                    <div className="guest-name-line">
                      <strong>{player.displayName}</strong>
                      {isGuestArenaPlayer(player) && <GuestBadge compact />}
                    </div>
                    {player.resultStatus === "forfeit" && <p>Forfeited</p>}
                    {player.resultStatus === "win_by_forfeit" && <p>Win by forfeit</p>}
                    {isActivePartyMode ? (
                      <>
                        <p>
                          {player.finalScore.toLocaleString()} pts -{" "}
                          {getPlayerAccuracy(player)}%
                        </p>
                        <small>
                          Correct: {player.correctAnswers}/{player.totalQuestions}
                        </small>
                        <small>
                          Avg time: {player.averageAnswerTime.toFixed(1)}s
                        </small>
                      </>
                    ) : (
                      <>
                        <p>{getCompetitivePlayerScore(player)} round points</p>
                        <small>
                          Rounds won: {player.roundsWon}/{player.roundsPlayed}
                        </small>
                        <small>
                          Avg winning response: {formatResponseTime(
                            player.averageWinningResponseTime
                          )}
                        </small>
                      </>
                    )}
                  </div>
                ))}
              </div>
              {currentResult && (
                <div className="competitive-match-summary">
                  <div>
                    <span>Rounds Won</span>
                    <strong>{currentResult.roundsWon}</strong>
                  </div>
                  <div>
                    <span>Avg Winning Response</span>
                    <strong>
                      {formatResponseTime(currentResult.averageWinningResponseTime)}
                    </strong>
                  </div>
                  <div>
                    <span>Fastest Response</span>
                    <strong>
                      {formatResponseTime(currentResult.fastestWinningResponseTime)}
                    </strong>
                  </div>
                </div>
              )}
              {currentResult && currentResult.resultStatus !== "forfeit" && (
                <ShareScore result={{
                  mode: isActivePartyMode ? "Party Mode" : activeRoom.unifiedFriends ? "Play With Friends" : activeRoom.mode === "duel" ? "Duel" : "Group Lobby",
                  album: activeRoom.albumName, artist: activeRoom.artistName,
                  albumId: activeRoom.albumId,
                  score: isActivePartyMode ? currentResult.finalScore : getCompetitivePlayerScore(currentResult),
                  unit: isActivePartyMode ? "points" : "round points",
                  playerName: isGuestArenaPlayer(currentResult) ? undefined : currentResult.displayName,
                }} />
              )}
              {earnedMatchBadges.length > 0 && (
                <div className="match-badges-earned">
                  <span>Achievements from this match</span>
                  <div>
                    {earnedMatchBadges.map((badge) => (
                      <strong key={badge}>{badge}</strong>
                    ))}
                  </div>
                  <small>
                    Registered-player progression syncs from the authoritative result.
                  </small>
                </div>
              )}
              {activeRoom.rematchRequestedBy && (
                <p className="arena-note">
                  A player requested a rematch. Host controls the next start.
                </p>
              )}
              {!isHost && activeRoom.hostIsChoosingAlbum && (
                <p className="arena-note arena-host-choosing" aria-live="polite">
                  Host is choosing an album...
                </p>
              )}
              <div className="duel-room-actions rematch-actions">
                {isHost ? (
                  <>
                    <button
                      type="button"
                      disabled={isPreparingDuel}
                      onClick={() => void handleHostRematch()}
                    >
                      {isPreparingDuel ? "Preparing..." : "Open Rematch Lobby"}
                    </button>
                    <button
                      type="button"
                      className="secondary-button"
                      onClick={() => void handleBeginRematchAlbumSelection()}
                    >
                      Choose Another Album
                    </button>
                    <button
                      type="button"
                      className="secondary-button danger-button"
                      onClick={() => setIsConfirmingEndLobby(true)}
                    >
                      {isActivePartyMode
                        ? "End Party"
                        : isActiveGroupLobby
                          ? "End Lobby"
                          : "End Duel"}
                    </button>
                  </>
                ) : (
                  <>
                    <button
                      type="button"
                      onClick={() => void handleRequestRematch()}
                    >
                      Request Rematch
                    </button>
                    <button
                      type="button"
                      className="secondary-button danger-button"
                      disabled={isLeavingRoom}
                      onClick={() => void handleLeaveDuelRoom()}
                    >
                      {isLeavingRoom ? "Leaving..." : "Leave Lobby"}
                    </button>
                  </>
                )}
              </div>
            </div>
            {isHost && renderRematchAlbumPicker()}
          </section>
        );
      }

      if (activeRoom.status === "active" && question) {
        if (
          currentPlayer?.finishedAt ||
          isDuelFinished ||
          (isActivePartyMode &&
            isHost &&
            activeRoom.partyQuestionPhase === "finished")
        ) {
          return (
            <section className="duel-room-screen">
              <div className="duel-room-actions">
                <button
                  type="button"
                  className="secondary-button"
                  onClick={() => void refreshActiveRoom()}
                >
                  Refresh Results
                </button>
                <button
                  type="button"
                  className="secondary-button danger-button"
                  disabled={isLeavingRoom}
                  onClick={() => void handleLeaveDuelRoom()}
                >
                  {isLeavingRoom ? "Leaving..." : "Leave Lobby"}
                </button>
              </div>
              <div className="duel-results-card">
                <p className="eyebrow">{activeModeSettings.title} Submitted</p>
                <h2>
                  {isActivePartyMode && isHost
                    ? "Players are submitting final scores."
                    : usesLiveLeaderboard
                    ? "Waiting for other players to finish."
                    : "Waiting for opponent to finish."}
                </h2>
                {!isActivePartyMode || !isHost ? (
                  <p className="arena-note">
                    Your score: {duelScore.toLocaleString()}{" "}
                    {isActivePartyMode ? "points" : "round points"}.
                  </p>
                ) : (
                  <p className="arena-note">
                    The Party host is not included in competitive standings.
                  </p>
                )}
              </div>
            </section>
          );
        }

        return (
          <section
            ref={gamePanelRef}
            className="duel-room-screen duel-game-screen quiz-live"
            tabIndex={-1}
          >
            {duelFlash && (
              <div className={`quiz-flash quiz-flash-${duelFlash}`} aria-hidden="true" />
            )}
            {shouldShowDuelDanger && <div className="danger-vignette" aria-hidden="true" />}

            <div className="duel-room-hero">
              {activeRoom.artworkUrl && (
                <img src={activeRoom.artworkUrl} alt="" aria-hidden />
              )}
              <div>
                <p className="eyebrow">{activeModeSettings.activeTitle}</p>
                <h2>{activeRoom.albumName}</h2>
                <p>
                  {isActivePartyMode ? "Question" : "Round"}{" "}
                  {gameQuestionIndex + 1} of{" "}
                  {arenaQuestionTotal}
                </p>
                <span>
                  {duelPhase === "syncing"
                    ? "Synced start"
                    : `Live ${activeModeSettings.title}`}
                </span>
              </div>
            </div>

            <div className="duel-room-actions gameplay-actions" role="group" aria-label="Game controls">
              <button
                type="button"
                className="secondary-button danger-button"
                disabled={isLeavingRoom}
                onClick={() => {
                  if (isActivePartyMode && isHost) {
                    setIsConfirmingEndLobby(true);
                  } else {
                    void handleForfeitDuelRoom();
                  }
                }}
              >
                {isLeavingRoom
                  ? isActivePartyMode && isHost
                    ? "Ending..."
                    : "Forfeiting..."
                  : isActivePartyMode && isHost
                    ? "End Party"
                    : "Forfeit Game"}
              </button>
            </div>

            {usesLiveLeaderboard ? (
              renderGroupLiveLeaderboard(activeRoom)
            ) : (
              <div className="duel-head-to-head">
                <div className="duel-h2h-card current">
                  <span>You <b className="group-you-tag">YOU</b></span>
                  <div className="guest-name-line">
                    <strong>{currentPlayer?.displayName || "Arena Player"}</strong>
                    {currentPlayer && isGuestArenaPlayer(currentPlayer) && (
                      <GuestBadge compact />
                    )}
                  </div>
                  <p>{duelScore.toLocaleString()} round points</p>
                  <small>
                    {duelCorrectAnswers}/{arenaQuestionTotal} rounds won
                  </small>
                  <small>Streak {duelStreak}</small>
                </div>
                <div className="duel-h2h-vs">VS</div>
                <div className="duel-h2h-card">
                  <span>Opponent</span>
                  <div className="guest-name-line">
                    <strong>{opponentPlayer?.displayName || "Waiting"}</strong>
                    {opponentPlayer && isGuestArenaPlayer(opponentPlayer) && (
                      <GuestBadge compact />
                    )}
                  </div>
                  <p>
                    {(opponentPlayer?.currentScore || 0).toLocaleString()} round points
                  </p>
                  <small>
                    {opponentPlayer?.currentCorrectAnswers || 0}/
                    {arenaQuestionTotal} rounds won
                  </small>
                  <small>
                    Avg win {formatResponseTime(
                      opponentPlayer?.averageWinningResponseTime
                    )}
                  </small>
                </div>
              </div>
            )}

            <div className={`quiz-status duel-game-status ${
              isActivePartyMode && isHost ? "party-host-status" : ""
            }`}>
              {isActivePartyMode && isHost ? (
                <>
                  <span>
                    Answers: {partyAnsweredCount} / {partyCompetitors.length}
                  </span>
                  <span>Audio: {activeRoom.partyAudioStatus}</span>
                  <span>
                    Phase: {activeRoom.partyQuestionPhase.replace("_", " ")}
                  </span>
                </>
              ) : (
                <>
                  <span>
                    {isActivePartyMode ? "Score" : "Round points"}:{" "}
                    {duelScore.toLocaleString()}
                  </span>
                  <span>
                    {isActivePartyMode ? "Correct" : "Rounds won"}:{" "}
                    {duelCorrectAnswers} / {arenaQuestionTotal}
                  </span>
                  <span>Accuracy: {duelLiveAccuracy}%</span>
                  <span className={duelStreak >= 3 ? "streak-reward" : "streak-chip"}>
                    {getStreakRewardLabel(duelStreak) || `Streak: ${duelStreak}`}
                  </span>
                </>
              )}
              <button
                type="button"
                className="mute-toggle"
                onClick={handleToggleDuelMute}
                aria-pressed={isDuelMuted}
              >
                {isDuelMuted ? "Sound off" : "Sound on"}
              </button>
            </div>

            <div className="game-state" role={duelPhase === "audioBlocked" ? "status" : undefined}>
              {renderDuelGameState()}
            </div>

            <p className="quiz-clue">
              {isActivePartyMode && isHost ? (
                <>
                  Players are answering from <strong>{activeRoom.albumName}</strong>.
                </>
              ) : (
                <>
                  Pick the correct track from <strong>{activeRoom.albumName}</strong>.
                </>
              )}
            </p>

            <div className="audio-preview-wrapper">
              {isActivePartyMode && !isHost ? (
                <p className="party-host-audio-note">
                  Audio plays from the host device only.
                </p>
              ) : !question.correctTrack.previewUrl ? (
                <p className="preview-unavailable">
                  Audio preview unavailable for this question.
                </p>
              ) : null}

              {duelPhase === "audioBlocked" &&
                (!isActivePartyMode || isHost) &&
                question.correctTrack.previewUrl &&
                !duelAudioRetryUsed && (
                <button
                  type="button"
                  className="clip-button"
                  onClick={() => {
                    // Invoke the existing unlock directly in the click gesture.
                    const roundKey = activeQuestionRunKeyRef.current;
                    sounds.prime();
                    void arenaAudioController.unlockFromUserGesture().then((unlocked) => {
                      if (activeQuestionRunKeyRef.current !== roundKey) return;
                      setIsArenaAudioUnlocked(unlocked);
                      if (!unlocked) {
                        setDuelAudioFallbackMessage(
                          "Sound could not be enabled. Check site sound permissions and try again."
                        );
                        return;
                      }
                      if (isActivePartyMode && activeRoom.partyQuestionPhase === "preparing_audio") {
                        void preparePartyHostQuestion(true, {
                          roomId: activeRoom.id,
                          matchGeneration: activeRoom.roundNumber,
                          questionIndex: activeRoom.partyQuestionIndex,
                        });
                        return;
                      }
                      void startDuelAnswerRound(true);
                    });
                  }}
                >
                  {isActivePartyMode &&
                  activeRoom.partyQuestionPhase === "preparing_audio"
                    ? "Enable host audio"
                    : "Enable sound and retry"}
                </button>
              )}
            </div>

            {isActivePartyMode && isHost ? (
              <div className="party-host-answer-state" aria-live="polite">
                <strong>Players are answering</strong>
                <span>
                  {partyAnsweredCount} of {partyCompetitors.length} players answered
                </span>
              </div>
            ) : (
              <div className="song-options">
                {question.options.map((option) => (
                  <button
                    type="button"
                    className={`song-button ${
                      duelSelectedAnswer === option.id ? "selected-song" : ""
                    } ${
                      (isActivePartyMode
                        ? Boolean(activeRoom.partyRevealedOptionId) || Boolean(duelSelectedAnswer)
                        : duelPhase === "reveal") &&
                      (option.id === (isActivePartyMode
                        ? activeRoom.partyRevealedOptionId
                        : activeRoom.competitiveRevealedOptionId) ||
                        (option.id === duelSelectedAnswer && duelLastResult?.isCorrect))
                        ? "correct-song"
                        : ""
                    } ${
                      duelSelectedAnswer === option.id &&
                      (duelLastResult?.isCorrect === false ||
                        Boolean(isActivePartyMode
                          ? activeRoom.partyRevealedOptionId
                          : duelPhase === "reveal") &&
                          option.id !== (isActivePartyMode
                            ? activeRoom.partyRevealedOptionId
                            : activeRoom.competitiveRevealedOptionId))
                        ? "wrong-song"
                        : ""
                    }`}
                    key={`${option.id}-${option.name}`}
                    disabled={duelPhase !== "answering" || Boolean(duelSelectedAnswer)}
                    onClick={() =>
                      isActivePartyMode
                        ? void recordPartyAnswer(option.id)
                        : void recordDuelAnswer(option.id)
                    }
                  >
                    {option.name}
                  </button>
                ))}
              </div>
            )}

            <p className="score score-live">
              {isActivePartyMode ? "Score" : "Round points"}: {duelScore.toLocaleString()}
            </p>
          </section>
        );
      }

      if (isActivePartyMode && activeRoom.status === "waiting") {
        return (
          <section className="duel-room-screen party-lobby" aria-label="Party Mode waiting room">
            <header className="party-lobby-album">
              {activeRoom.artworkUrl && <img src={activeRoom.artworkUrl} alt="" width={68} height={68} />}
              <div className="party-lobby-album-text">
                <p className="eyebrow">{activeModeSettings.roomTitle}</p>
                <h2>{activeRoom.albumName}</h2>
                <p>{activeRoom.artistName}</p>
              </div>
              {isHost && <button type="button" className="secondary-button"
                disabled={isPreparingDuel || isChoosingRematchAlbum}
                onClick={() => void handleBeginRematchAlbumSelection()}>Change Album</button>}
            </header>
            {isHost && renderRematchAlbumPicker()}
            <div className={`party-waiting-layout${getArenaInvitationCode(activeRoom) ? "" : " party-waiting-no-invite"}`}>
              {renderRoomInvitePanel(activeRoom)}
              <section className="party-lobby-roster" aria-label="Lobby players">
                <h3>Players <span>{lobbyMembers.length}/{activeRoom.maxPlayers}</span></h3>
                <ul>
                  {lobbyDisplayPlayers.map(player => {
                    const state = getLobbyPlayerState(player);
                    const host = player.userId === activeRoom.hostUserId;
                    return <li key={player.id}>
                      <div className="guest-name-line">
                        <strong>{player.displayName || "Arena Player"}</strong>
                        {isGuestArenaPlayer(player) && <GuestBadge compact />}
                      </div>
                      <div className="party-lobby-player-status">
                        {host && <span>Host</span>}
                        <span data-ready={state === "READY"}>{state === "RECONNECTING" ? "Reconnecting" :
                          state === "READY" ? "Ready" : "Connected"}</span>
                      </div>
                    </li>;
                  })}
                </ul>
                {lobbyMembers.length < activeRoom.maxPlayers && <p className="party-lobby-waiting">Waiting for players</p>}
              </section>
            </div>
            <footer className="party-lobby-actions">
              <div>
                {isHost ? <>
                  <button type="button" className="duel-start-button"
                    disabled={!canHostStartLobby || isPreparingDuel || isChoosingRematchAlbum}
                    onClick={() => void handleStartDuel()}>{isPreparingDuel ? "Starting match..." : "Start Game"}</button>
                  <button type="button" className="secondary-button" onClick={() => openPartyStage(activeRoom)}>Open Stage Mode</button>
                </> : <span>Waiting for the host to start.</span>}
              </div>
              <div>
                <button type="button" className="secondary-button" onClick={() => void refreshActiveRoom()}>Refresh Room</button>
                <button type="button" className="secondary-button danger-button"
                  disabled={isLeavingRoom || (isHost && isClosingActiveRoom)}
                  onClick={() => isHost ? setIsConfirmingEndLobby(true) : void handleLeaveDuelRoom()}>
                  {isHost ? isLeavingRoom || isClosingActiveRoom ? "Ending..." : "End Lobby" :
                    isLeavingRoom ? "Leaving..." : "Leave Lobby"}
                </button>
              </div>
            </footer>
            {isHost && !canHostStartLobby && hostStartEligibility.reason && <p className="party-lobby-waiting" role="status">{hostStartEligibility.reason}</p>}
            {startError && <p className="arena-message" role="alert">{startError}</p>}
          </section>
        );
      }

      return (
        <section className={`duel-room-screen${activeRoom.unifiedFriends ? " friends-waiting-room" : ""}`}>
          <div className="duel-room-actions">
            <button
              type="button"
              className="secondary-button"
              onClick={() => void refreshActiveRoom()}
            >
              Refresh Room
            </button>
            {isHost && (
              <button
                type="button"
                className="secondary-button danger-button"
                disabled={isLeavingRoom || isClosingActiveRoom}
                onClick={() => setIsConfirmingEndLobby(true)}
              >
                {isLeavingRoom || isClosingActiveRoom
                  ? "Ending..."
                  : "End Lobby"}
              </button>
            )}
            {!isHost && (
              <button
                type="button"
                className="secondary-button danger-button"
                disabled={isLeavingRoom}
                onClick={() => void handleLeaveDuelRoom()}
              >
                {isLeavingRoom ? "Leaving..." : "Leave Lobby"}
              </button>
            )}
          </div>

          <div className="duel-room-hero">
            {activeRoom.artworkUrl && (
              <img src={activeRoom.artworkUrl} alt="" aria-hidden />
            )}
            <div>
              <p className="eyebrow">{activeModeSettings.roomTitle}</p>
              <h2>{activeRoom.albumName}</h2>
              <p>{activeRoom.artistName}</p>
              <span>
                {activeRoom.status === "starting"
                  ? "Preparing audio"
                  : activeRoom.status === "active"
                    ? "Active"
                    : "Waiting for players"}
              </span>
              {activeRoom.unifiedFriends && activeRoom.status === "waiting" && (
                <p className="friends-room-capacity">{lobbyMembers.length}/{activeRoom.maxPlayers} players</p>
              )}
            </div>
          </div>

          {renderRoomInvitePanel(activeRoom)}

          {isHost && activeRoom.status === "waiting" && (
            <div className="duel-room-actions">
              <button type="button" className="secondary-button"
                disabled={isPreparingDuel || isChoosingRematchAlbum}
                onClick={() => void handleBeginRematchAlbumSelection()}>
                Change Album
              </button>
            </div>
          )}
          {isHost && activeRoom.status === "waiting" && renderRematchAlbumPicker()}

          {usesLiveLeaderboard ? (
            <div className="duel-player-grid group-player-grid">
              {(activeRoom.status === "waiting" ? lobbyDisplayPlayers : presentPlayers).map(
                (player) => {
                  const lobbyState = getLobbyPlayerState(player);
                  return (
                    <div
                      className={`duel-player-card ${
                        activeRoom.status === "starting" && player.isReady
                          ? "audio-ready"
                          : activeRoom.status === "waiting"
                            ? `lobby-${lobbyState.toLowerCase().replace(" ", "-")}`
                            : ""
                      }`}
                      key={player.id}
                    >
                      <span>
                        {player.userId === activeRoom.hostUserId ? "Host" : "Player"}
                      </span>
                      <div className="guest-name-line">
                        <strong>{player.displayName || "Arena Player"}</strong>
                        {isGuestArenaPlayer(player) && <GuestBadge compact />}
                      </div>
                      {player.username && !isGuestArenaPlayer(player) && (
                        <p>@{player.username}</p>
                      )}
                      {activeRoom.status === "waiting" && activeRoom.mode !== "party_mode" && (
                        <small className="lobby-player-status">
                          {player.userId === activeRoom.hostUserId ? "HOST" : lobbyState}
                        </small>
                      )}
                      {activeRoom.status === "starting" && (
                        <small>{player.isReady ? "Audio ready" : "Preparing audio..."}</small>
                      )}
                    </div>
                  );
                }
              )}
              {activeRoom.status === "waiting" && lobbyMembers.length < activeRoom.maxPlayers && (
                <div className="duel-player-card">
                  <span>Open Spot</span>
                  <strong>Waiting for players</strong>
                  <p>{lobbyMembers.length}/{activeRoom.maxPlayers}</p>
                </div>
              )}
            </div>
          ) : (
            <div className="duel-player-grid">
              <div className={`duel-player-card ${
                activeRoom.status === "starting" && hostPlayer?.isReady
                  ? "audio-ready"
                  : activeRoom.status === "waiting" && hostPlayer
                    ? `lobby-${getLobbyPlayerState(hostPlayer).toLowerCase().replace(" ", "-")}`
                    : ""
              }`}>
                <span>Host</span>
                <div className="guest-name-line">
                  <strong>{hostPlayer?.displayName || "Arena host"}</strong>
                  {hostPlayer && isGuestArenaPlayer(hostPlayer) && (
                    <GuestBadge compact />
                  )}
                </div>
                {hostPlayer?.username && !isGuestArenaPlayer(hostPlayer) && (
                  <p>@{hostPlayer.username}</p>
                )}
                {activeRoom.status === "waiting" && hostPlayer && (
                  <small className="lobby-player-status">
                    HOST
                  </small>
                )}
                {activeRoom.status === "starting" && (
                  <small>{hostPlayer?.isReady ? "Audio ready" : "Preparing audio..."}</small>
                )}
              </div>
              <div className={`duel-player-card ${
                activeRoom.status === "starting" && guestPlayer?.isReady
                  ? "audio-ready"
                  : activeRoom.status === "waiting" && guestPlayer
                    ? `lobby-${getLobbyPlayerState(guestPlayer).toLowerCase().replace(" ", "-")}`
                    : ""
              }`}>
                <span>Joined Player</span>
                <div className="guest-name-line">
                  <strong>
                    {guestPlayer?.displayName || "Waiting for rival"}
                  </strong>
                  {guestPlayer && isGuestArenaPlayer(guestPlayer) && (
                      <GuestBadge compact />
                    )}
                </div>
                {guestPlayer?.username && !isGuestArenaPlayer(guestPlayer) && (
                  <p>@{guestPlayer.username}</p>
                )}
                {activeRoom.status === "waiting" && guestPlayer && (
                  <small className="lobby-player-status">
                    {getLobbyPlayerState(guestPlayer)}
                  </small>
                )}
                {activeRoom.status === "starting" && guestPlayer && (
                  <small>{guestPlayer.isReady ? "Audio ready" : "Preparing audio..."}</small>
                )}
              </div>
            </div>
          )}

          {activeRoom.status === "starting" ? (
            <div className="arena-audio-check" aria-live="polite">
              <div>
                <p className="eyebrow">Audio Check</p>
                <strong>
                  {presentPlayers.filter((player) => player.isReady).length}/
                  {presentPlayers.length} players ready
                </strong>
                <p>
                  {lobbyAudioMessage ||
                    "Loading the first track before the shared countdown."}
                </p>
              </div>
              {!currentArenaPlayer?.isReady && (
                <button
                  type="button"
                  className="duel-start-button"
                  onClick={() => void confirmCompetitiveLobbyAudio(true)}
                >
                  {isArenaAudioUnlocked ? "Retry audio check" : "Enable game audio"}
                </button>
              )}
            </div>
          ) : (
            <div className="arena-ready-controls">
              {activeRoom.mode !== "party_mode" && currentPlayer && !isHost && (
                <button
                  type="button"
                  className={`duel-ready-button ${
                    currentPlayer.lobbyReady ? "is-ready" : ""
                  }`}
                  disabled={isUpdatingLobbyReady}
                  onClick={() => void handleToggleLobbyReady()}
                >
                  {isUpdatingLobbyReady
                    ? "Updating..."
                    : currentPlayer.lobbyReady
                      ? "Ready - Cancel"
                      : "Ready"}
                </button>
              )}

              {isHost ? (
                <button
                  type="button"
                  className="duel-start-button"
                  disabled={!canHostStartLobby || isPreparingDuel || isChoosingRematchAlbum}
                  onClick={() => void handleStartDuel()}
                >
                  {isPreparingDuel
                    ? "Starting match..."
                    : "Start Game"}
                </button>
              ) : (
                <p className="arena-note">
                  {activeRoom.mode !== "party_mode" && !currentPlayer?.lobbyReady
                    ? "Ready up, then wait for the host to start."
                    : "Waiting for the host to start."}
                </p>
              )}

              {hasReconnectingLobbyPlayer && (
                <p className="arena-note" role="status">
                  A player is reconnecting. Start unlocks when everyone is back.
                </p>
              )}
              {activeRoom.unifiedFriends && isHost && !canHostStartLobby && !hasReconnectingLobbyPlayer && (
                <p className="arena-note" role="status">{hostStartEligibility.reason}</p>
              )}
            </div>
          )}
          {startError && (
            <p className="arena-message" role="alert">
              {startError}
            </p>
          )}
          <p className="arena-note">
            {activeRoom.mode === "party_mode"
              ? `The host starts once ${activeModeSettings.minPlayersToStart} or more players are in.`
              : "Every player readies up before the host starts."} A shared
            question set and future start clock keep every device aligned.
          </p>
        </section>
      );
    }

    return (
      <section className="duel-lobby">
        <div className="duel-builder">
          <div className="profile-panel-heading">
            <div>
              <p className="eyebrow">Create {modeSettings.title}</p>
              <h2>Pick an album</h2>
            </div>
            <span>
              {modeSettings.minPlayersToStart}-{modeSettings.maxPlayers} players
            </span>
          </div>

          {session?.user.is_anonymous && (
            <p className="arena-guest-banner">
              Guest session. Create an account to save stats, badges, and wins.
            </p>
          )}

          <form className="search-box" onSubmit={handleSearch}>
            <input
              type="search"
              placeholder="Album or artist..."
              value={searchTerm}
              aria-label={`Search for a ${modeSettings.title} album`}
              onChange={(event) => setSearchTerm(event.target.value)}
            />
            <button type="submit" disabled={isSearching}>
              {isSearching ? "Searching..." : "Search"}
            </button>
          </form>

          {isSearching && albums.length === 0 && (
            <div className="duel-album-grid" aria-label="Loading albums">
              {Array.from({ length: 4 }, (_, index) => (
                <div className="duel-album-card duel-album-skeleton" key={index} aria-hidden>
                  <span className="skeleton-cover" />
                  <span className="skeleton-line skeleton-line-title" />
                </div>
              ))}
            </div>
          )}

          {albums.length > 0 && (
            <>
              <p className="album-result-count duel-result-count">
                Showing {visibleAlbums.length} of {cappedAlbums.length} results
              </p>

              <div className="duel-album-grid">
                {visibleAlbums.map((album) => (
                  <button
                    type="button"
                    className={`duel-album-card ${
                      selectedAlbum?.id === album.id ? "selected" : ""
                    }`}
                    onClick={() => handleSelectArenaAlbum(album)}
                    key={album.id}
                  >
                    {album.imageUrl && (
                      <img
                        src={album.imageUrl}
                        alt={`${album.title} cover`}
                        loading="lazy"
                        decoding="async"
                      />
                    )}
                    <span>
                      <strong>{album.title}</strong>
                      <small>{album.artist}</small>
                    </span>
                  </button>
                ))}
              </div>

              {hasMoreAlbums && (
                <button
                  type="button"
                  className="view-more-albums duel-view-more-albums"
                  onClick={handleViewMoreAlbums}
                >
                  View more albums
                </button>
              )}
            </>
          )}

        </div>

        <div className="duel-open-rooms">
          <div className="profile-panel-heading">
            <div>
              <p className="eyebrow">Open {modeSettings.title} Rooms</p>
              <h2>Waiting Rooms</h2>
            </div>
            <button
              type="button"
              className="secondary-button"
              onClick={() => void loadOpenRooms()}
            >
              Refresh Rooms
            </button>
          </div>

          {isLoadingRooms ? (
            <p className="empty-stats">Loading open rooms...</p>
          ) : rooms.length > 0 ? (
            <div className="duel-room-list">
              {rooms.map((room) => {
                const isAlreadyInRoom = Boolean(
                  session?.user &&
                    (room.publicLobby?.viewerIsMember || room.players.some(
                      (player) => player.userId === session.user.id && !player.leftAt
                    ))
                );
                const playerCount = room.publicLobby?.playerCount ?? getPresentPlayers(room).length;
                const isFull = playerCount >= room.maxPlayers;
                const actionLabel = !session
                  ? "Login to Join"
                  : isAlreadyInRoom
                    ? "Enter Room"
                    : isFull
                      ? "Room Full"
                      : "Join Room";

                return (
                  <article className="duel-room-card" key={room.id}>
                    {room.artworkUrl && (
                      <img
                        src={room.artworkUrl}
                        alt=""
                        aria-hidden
                        loading="lazy"
                        decoding="async"
                      />
                    )}
                    <div>
                      <strong>{room.albumName}</strong>
                      <span>{room.artistName}</span>
                      <small className="arena-room-host-line">
                        Host: {getHostName(room)}
                        {(room.publicLobby?.hostIsGuest || (getHostPlayer(room) &&
                          isGuestArenaPlayer(getHostPlayer(room)!))) && (
                            <GuestBadge compact />
                          )}
                      </small>
                    </div>
                    <span className="duel-room-status">{room.status}</span>
                    <span className="duel-room-count">
                      {playerCount}/{room.maxPlayers}
                    </span>
                    <button
                      type="button"
                      onClick={() => handleOpenRoomRequest(room)}
                      disabled={!session || (isFull && !isAlreadyInRoom)}
                    >
                      {actionLabel}
                    </button>
                  </article>
                );
              })}
            </div>
          ) : (
            <p className="empty-stats">
              No open {modeSettings.title} rooms yet. Create the first one.
            </p>
          )}
        </div>
      </section>
    );
  }

  return (
    <section
      className={`arena-page ${shouldShowAlbumDock ? "arena-page-has-dock" : ""} ${
        selectedArenaTheme ? `arena-theme-${selectedArenaTheme}` : ""
      }`}
    >
      <BadgeEarnedPopup
        badge={earnedMultiplayerBadges[0] || null}
        onDone={dismissEarnedMultiplayerBadge}
      />
      <audio
        ref={duelAudioRef}
        className="hidden-audio-preview"
        preload="auto"
        aria-hidden="true"
      />
      {isArenaDebugEnabled() && activeRoom && (
        <aside
          className={`arena-audio-debug ${isAudioDebugExpanded ? "is-expanded" : ""}`}
          aria-label="Arena audio diagnostics"
        >
          <button
            type="button"
            className="arena-audio-debug-toggle"
            aria-expanded={isAudioDebugExpanded}
            onClick={() => setIsAudioDebugExpanded((isExpanded) => !isExpanded)}
          >
            <span>Audio debug</span>
            <span aria-hidden="true">{isAudioDebugExpanded ? "Close" : "Open"}</span>
          </button>
          {isAudioDebugExpanded && (
            <div className="arena-audio-debug-details">
              <span>Unlocked: {isArenaAudioUnlocked ? "yes" : "no"}</span>
              <span>Round: {gameQuestionIndex + 1}</span>
              <span>Server: {isPartyMode ? activeRoom.partyQuestionPhase : activeRoom.competitiveRoundPhase}</span>
              <span>Event: {audioDebugSnapshot?.event || "waiting"}</span>
              <span>Source: {audioDebugSnapshot?.sourceReceived ? "received" : "missing"}</span>
              <span>Metadata: {(audioDebugSnapshot?.readyState || 0) >= 1 ? "yes" : "no"}</span>
              <span>Can play: {(audioDebugSnapshot?.readyState || 0) >= 3 ? "yes" : "no"}</span>
              <span>Network: {audioDebugSnapshot?.networkState ?? "-"}</span>
              <span>Host: {audioDebugSnapshot?.previewHost || "-"}</span>
              <span>Error: {audioDebugSnapshot?.errorMessage || "none"}</span>
              {isCompetitiveMode && (
                <div className="arena-readiness-debug">
                  <strong>
                    Audio readiness {currentCompetitiveReadinessDebug?.readyCount ?? activeRoom.competitiveReadyCount}/
                    {currentCompetitiveReadinessDebug?.requiredCount ?? activeRoom.competitiveRequiredReadyCount}
                  </strong>
                  {currentCompetitiveReadinessDebug?.players.map((player) => {
                    const isCurrentPlayer = player.userId === session?.user.id;
                    const localMediaReady = isCurrentPlayer
                      ? arenaAudioController.isRoundMediaReady(
                          activeQuestionRunKey,
                          currentDuelQuestion?.correctTrack.previewUrl || ""
                        )
                      : player.serverAckReady;

                    return (
                      <div
                        key={player.membershipId}
                        className="arena-readiness-player"
                      >
                        <b>{player.displayName}</b>
                        <small>
                          {player.userId.slice(0, 8)} · {player.membershipId.slice(0, 8)}
                        </small>
                        <span>
                          {localMediaReady
                            ? "MEDIA READY"
                            : isCurrentPlayer
                              ? "MEDIA PENDING"
                              : "MEDIA STATUS UNKNOWN"}
                        </span>
                        <span>
                          {player.serverAckReady
                            ? "SERVER ACK READY"
                            : "WAITING FOR SERVER ACK"}
                        </span>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </aside>
      )}
      <div className="arena-hero">
        <p className="eyebrow">StanZer</p>
        <h1>Multiplayer</h1>
        <p>
          Play an album quiz with friends or host an in-person Party.
        </p>
        {!session && (
          <button type="button" className="secondary-button" onClick={() => setIsAccessPromptOpen(true)}>
            Choose How to Play
          </button>
        )}
      </div>

      <div className="arena-status">
        <span>{activeArenaMode ? `${modeSettings.title} live` : "Live multiplayer"}</span>
        <div>
          <h2>
            {activeArenaMode
              ? `${modeSettings.title} rooms are playable`
              : "Choose your Arena"}
          </h2>
          <p>
            {activeArenaMode
              ? "Create or join a waiting room, start together, and play the same synced album quiz."
              : "Create a Friends or Party room, or join one with a room code."}
          </p>
        </div>
      </div>

      {visibleRecoveryRoom && (
        <section className="arena-recovery-strip">
          <ArenaActiveRoomCard
            room={visibleRecoveryRoom}
            currentUserId={session?.user.id}
            onResume={() => {
              allowRoomActivation(visibleRecoveryRoom);
              setActiveArenaMode(visibleRecoveryRoom.mode);
              setSelectedArenaTheme(visibleRecoveryRoom.mode);
              setMessage("Resumed active Arena room.");
            }}
            onClose={() => void handleCloseArenaRoom(visibleRecoveryRoom)}
            isClosing={isClosingActiveRoom}
          />
        </section>
      )}

      <form className="arena-code-entry" onSubmit={handleJoinWithCode}>
        <div>
          <p className="eyebrow">Have an invite?</p>
          <h2>Join with Code</h2>
        </div>
        <input
          type="text"
          placeholder="Room code"
          value={roomCodeInput}
          aria-label="Enter room code"
          onChange={(event) =>
            setRoomCodeInput(normalizeArenaInviteCode(event.target.value))
          }
        />
        <button type="submit" disabled={isInviteLoading}>
          {isInviteLoading ? "Checking..." : "Join Room"}
        </button>
      </form>

      <div className="arena-create-heading">
        <p className="eyebrow">Create a room</p>
        <h2>Choose a game mode</h2>
        <p>Pick a format, choose an album, and invite your players.</p>
      </div>

      <div className="arena-mode-grid">
        {arenaModes.map((mode) => {
          const roomMode = mode.roomMode;
          const theme: ArenaTheme = roomMode || "championship";

          return (
            <button
              type="button"
              className={`arena-mode-card arena-mode-${mode.accent} ${
                selectedArenaTheme === theme ? "active" : ""
              }`}
              key={mode.title}
              onClick={() => {
                if (roomMode && !session?.user) {
                  setIsAccessPromptOpen(true);
                  return;
                }
                setSelectedArenaTheme(theme);

                if (roomMode) {
                  setActiveArenaMode(roomMode);
                  setPendingInvite(null);
                  setPendingPublicRoom(null);
                  setSelectedAlbum(null);
                  setAlbums([]);
                  setMessage("");
                  if (!activeRoom) {
                    resetDuelLocalState();
                  }
                  return;
                }

                setActiveArenaMode(null);
                setPendingInvite(null);
                setPendingPublicRoom(null);
                setSelectedAlbum(null);
                setAlbums([]);
                setMessage(`${mode.title} is coming soon.`);
              }}
              aria-disabled={!mode.enabled}
            >
              <span className="arena-mode-label">{mode.label}</span>
              <h2>{mode.title}</h2>
              <p>{mode.description}</p>
              <strong>{mode.enabled ? "Open Lobby" : "Coming soon"}</strong>
            </button>
          );
        })}
      </div>

      {visibleMessage && !activeRoom && !activeArenaMode && (
        <p className="arena-message" role="status">
          {visibleMessage}
        </p>
      )}
      {isArenaDialogOpen && (
        <div
          ref={arenaDialogRef}
          className={`arena-mode-overlay ${
            activeRoom?.status === "active" ? "arena-game-overlay" : ""
          } ${shouldShowAlbumDock ? "arena-overlay-has-dock" : ""}${
            activeRoom?.mode === "party_mode" && activeRoom.status === "waiting" ? " party-waiting-overlay" : ""
          }`}
          role="dialog"
          aria-modal="true"
          aria-label={activeRoom?.unifiedFriends && activeRoom.status === "waiting"
            ? FRIENDS_ROOM_SETTINGS.roomTitle
            : activeRoom ? ARENA_MODE_SETTINGS[activeRoom.mode].roomTitle : "Multiplayer room setup"}
          onMouseDown={(event) => {
            if (
              event.target === event.currentTarget &&
              !activeRoom &&
              !pendingInvite &&
              !inviteError
            ) {
              setActiveArenaMode(null);
              setSelectedArenaTheme(null);
              setPendingPublicRoom(null);
              setSelectedAlbum(null);
              setAlbums([]);
              setMessage("");
            }
          }}
        >
          <div
            className={`arena-mode-modal ${
              activeRoom?.status === "active" ? "arena-game-modal" : ""
            }`}
          >
            {!activeRoom && !pendingInvite && !inviteError && (
              <button
                type="button"
                className="arena-modal-close"
                onClick={() => {
                  setActiveArenaMode(null);
                  setSelectedArenaTheme(null);
                  setPendingPublicRoom(null);
                  setSelectedAlbum(null);
                  setAlbums([]);
                  setMessage("");
                }}
              >
                Back to Multiplayer
              </button>
            )}
            {visibleMessage && (
              <p className="arena-message" role="status">{visibleMessage}</p>
            )}
            {canOpenStage && activeRoom && activeRoom.status !== "waiting" && (
              <button type="button" className="secondary-button"
                onClick={() => openPartyStage(activeRoom)}>Open Stage Mode</button>
            )}
            {renderDuelLobby()}
          </div>
        </div>
      )}

      {canShowRoomDialogs && shouldShowAlbumDock && renderSelectedAlbumStartBar()}
      {isStageOpen && activeRoom && renderPartyStage(activeRoom)}

      {!session && isAccessPromptOpen && !isGuestNamePromptOpen && (
        <MultiplayerAccessDialog
          onClose={() => setIsAccessPromptOpen(false)}
          onSignIn={onLogin}
          onGuest={onGuest}
        />
      )}

      {canShowRoomDialogs && albumPlaybackError && (
        <div
          ref={albumErrorDialogRef}
          className="arena-confirm-overlay"
          role="dialog"
          aria-modal="true"
          aria-labelledby="album-unavailable-title"
        >
          <div className="arena-confirm-dialog">
            <p className="eyebrow">Album unavailable</p>
            <h2 id="album-unavailable-title">This album can't be played</h2>
            <p>
              StanZer needs at least {MIN_QUESTIONS} playable previews for a
              fair shared match. Choose another album and try again.
            </p>
            <button
              type="button"
              autoFocus
              onClick={() => {
                setAlbumPlaybackError(false);
                setSelectedAlbum(null);
              }}
            >
              Choose Another Album
            </button>
          </div>
        </div>
      )}

      {canShowRoomDialogs && isConfirmingEndLobby && activeRoom && (
        <div
          ref={endLobbyDialogRef}
          className="arena-confirm-overlay"
          role="dialog"
          aria-modal="true"
          aria-labelledby="end-lobby-title"
        >
          <div className="arena-confirm-dialog">
            <p className="eyebrow">Host control</p>
            <h2 id="end-lobby-title">End this lobby for everyone?</h2>
            <p>
              The room will close and every player will return to Multiplayer.
              This cannot be undone.
            </p>
            <div className="duel-room-actions">
              <button
                type="button"
                className="secondary-button"
                autoFocus
                onClick={() => setIsConfirmingEndLobby(false)}
              >
                Keep Lobby Open
              </button>
              <button
                type="button"
                className="danger-button"
                disabled={isLeavingRoom || isClosingActiveRoom}
                onClick={() => {
                  setIsConfirmingEndLobby(false);
                  void handleEndArenaRoom();
                }}
              >
                End Lobby
              </button>
            </div>
          </div>
        </div>
      )}

      <button type="button" onClick={onHome}>
        Back Home
      </button>
    </section>
  );
}

export default ArenaPage;
