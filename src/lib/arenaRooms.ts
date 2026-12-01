import type { User } from "@supabase/supabase-js";
import { supabase } from "./supabaseClient";
import { calculateServerClockOffset } from "./arenaClock";
import { getArenaInvitationCode, publicPartyInviteId } from "./arenaInvite";
import type { UserProfile } from "./profiles";
import type { SpotifyAlbum } from "./spotifyApi";
import {
  createGuestRoomHandle,
  getGuestId,
  getGuestIdFromRoomHandle,
  getSafeGuestDisplayName,
  isAnonymousUser,
  isInternalGuestId,
  resolveUniqueGuestName,
} from "./authIdentity";
import {
  getArenaClientId,
  logArenaDiagnostic,
  logArenaReadyDiagnostic,
} from "./arenaDiagnostics";
import type {
  ArenaReadyAckResponse,
  ArenaReadyAckResult,
} from "./arenaReadyAcknowledgement";

export type ArenaRoomMode = "duel" | "group_lobby" | "party_mode";
export type PartyAudioStatus = "idle" | "pending" | "playing" | "skipped";
export type PartyQuestionPhase =
  | "idle"
  | "preparing_audio"
  | "countdown"
  | "awaiting_audio"
  | "answering"
  | "reveal"
  | "finished";
export type CompetitiveRoundPhase =
  | "idle"
  | "preparing_audio"
  | "countdown"
  | "answering"
  | "reveal"
  | "finished";

export type DuelQuizTrack = {
  id: string;
  name: string;
  previewUrl: string | null;
};

export type DuelQuizQuestion = {
  questionId?: string;
  questionSetId?: string;
  correctTrack: DuelQuizTrack;
  options: DuelQuizTrack[];
  clipStartSeconds: number;
};

const arenaAudioSourceCache = new Map<string, string>();

export type ArenaRoomPlayer = {
  id: string;
  roomId: string;
  userId: string;
  displayName: string;
  username: string | null;
  joinedAt: string;
  finalScore: number;
  correctAnswers: number;
  totalQuestions: number;
  averageAnswerTime: number;
  currentScore: number;
  currentCorrectAnswers: number;
  currentQuestionIndex: number;
  currentStreak: number;
  roundPoints: number;
  roundsWon: number;
  roundsPlayed: number;
  averageWinningResponseTime: number;
  fastestWinningResponseTime: number | null;
  competitiveAnsweredQuestionIndex: number;
  competitiveSelectedAnswer: string | null;
  competitiveAnswerWasCorrect: boolean | null;
  lobbyReady: boolean;
  isReady: boolean;
  presenceStatus: "connected" | "reconnecting" | "left";
  presenceUpdatedAt: string;
  finishedAt: string | null;
  leftAt: string | null;
  forfeitedAt: string | null;
  resultStatus: string;
};

type ArenaDisplayPlayer = Pick<
  ArenaRoomPlayer,
  "userId" | "displayName" | "leftAt" | "resultStatus"
>;

export type ArenaRoom = {
  id: string;
  hostUserId: string;
  mode: ArenaRoomMode;
  unifiedFriends?: boolean;
  status: string;
  albumId: string;
  albumName: string;
  artistName: string;
  artworkUrl: string;
  maxPlayers: number;
  isPrivate: boolean;
  inviteCode: string | null;
  roundNumber: number;
  rematchRequestedBy: string | null;
  rematchRequestedAt: string | null;
  hostIsChoosingAlbum: boolean;
  closeReason: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  expiresAt: string | null;
  competitiveQuestionIndex: number;
  competitiveRoundId: string | null;
  competitiveRoundPhase: CompetitiveRoundPhase;
  competitiveAnswerStartsAt: string | null;
  competitiveAnswerEndsAt: string | null;
  competitiveRevealEndsAt: string | null;
  competitiveRoundWinnerUserId: string | null;
  competitiveRevealedAnswer: string | null;
  competitiveRevealedOptionId: string | null;
  competitiveWinningAnswerAt: string | null;
  competitiveWinningResponseTime: number | null;
  competitiveAudioPrepareStartedAt: string | null;
  competitiveAudioReadyDeadlineAt: string | null;
  competitiveRequiredReadyCount: number;
  competitiveReadyCount: number;
  competitiveAudioFailed: boolean;
  competitiveAudioFailureReason: string | null;
  competitiveTargetQuestionCount: number;
  competitiveReserveQuestions: DuelQuizQuestion[];
  competitiveReserveReplacements: number;
  partyAudioQuestionIndex: number | null;
  partyAudioStatus: PartyAudioStatus;
  partyAudioReadyDeadlineAt: string | null;
  partyQuestionIndex: number;
  partyQuestionPhase: PartyQuestionPhase;
  partyClipStartsAt: string | null;
  partyAnswerStartsAt: string | null;
  partyAnswerEndsAt: string | null;
  partyRevealEndsAt: string | null;
  partyRevealedAnswer: string | null;
  partyRevealedOptionId: string | null;
  quizQuestions: DuelQuizQuestion[];
  players: ArenaRoomPlayer[];
  publicLobby?: { playerCount: number; hostDisplayName: string; hostIsGuest: boolean; viewerIsMember: boolean };
};

type ArenaPublicSummary = {
  room_id: string; mode: ArenaRoomMode; status: string; album_id: string | null;
  album_name: string | null; artist_name: string | null; artwork_url: string | null;
  max_players: number; expires_at: string; player_count: number; host_display_name: string;
  host_is_guest: boolean; viewer_is_member: boolean;
};

export type ArenaInvite = {
  roomId: string;
  mode: ArenaRoomMode;
  status: string;
  albumId: string;
  albumName: string;
  artistName: string;
  artworkUrl: string;
  maxPlayers: number;
  isPrivate: boolean;
  inviteCode: string;
  hostUserId: string;
  hostDisplayName: string;
  hostUsername: string | null;
  hostIsGuest: boolean;
  playerCount: number;
  expiresAt: string | null;
  viewerIsMember?: boolean;
};

type ArenaRoomRow = {
  unified_friends?: boolean;
  id: string;
  host_user_id: string;
  mode: string;
  status: string;
  album_id: string | null;
  album_name: string | null;
  artist_name: string | null;
  artwork_url: string | null;
  max_players: number;
  is_private?: boolean | null;
  invite_code?: string | null;
  round_number?: number | null;
  rematch_requested_by?: string | null;
  rematch_requested_at?: string | null;
  host_is_choosing_album?: boolean | null;
  close_reason?: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
  expires_at?: string | null;
  competitive_question_index?: number | null;
  competitive_round_id?: string | null;
  competitive_round_phase?: string | null;
  competitive_answer_starts_at?: string | null;
  competitive_answer_ends_at?: string | null;
  competitive_reveal_ends_at?: string | null;
  competitive_round_winner_user_id?: string | null;
  competitive_revealed_answer?: string | null;
  competitive_revealed_option_id?: string | null;
  competitive_winning_answer_at?: string | null;
  competitive_winning_response_ms?: number | null;
  competitive_audio_prepare_started_at?: string | null;
  competitive_audio_ready_deadline_at?: string | null;
  competitive_required_ready_count?: number | null;
  competitive_ready_count?: number | null;
  competitive_audio_failed?: boolean | null;
  competitive_audio_failure_reason?: string | null;
  competitive_target_question_count?: number | null;
  competitive_reserve_questions?: unknown;
  competitive_reserve_replacements?: number | null;
  party_audio_question_index?: number | null;
  party_audio_status?: string | null;
  party_audio_ready_deadline_at?: string | null;
  party_question_index?: number | null;
  party_question_phase?: string | null;
  party_clip_starts_at?: string | null;
  party_answer_starts_at?: string | null;
  party_answer_ends_at?: string | null;
  party_reveal_ends_at?: string | null;
  party_revealed_answer?: string | null;
  party_revealed_option_id?: string | null;
  quiz_questions?: unknown;
};

type ArenaRoomPlayerRow = {
  id: string;
  room_id: string;
  user_id: string;
  display_name: string | null;
  username: string | null;
  joined_at: string;
  final_score: number;
  correct_answers: number;
  total_questions: number;
  average_answer_time: number;
  current_score?: number;
  current_correct_answers?: number;
  current_question_index?: number;
  current_streak?: number;
  round_points?: number;
  rounds_won?: number;
  rounds_played?: number;
  average_winning_response_ms?: number;
  fastest_winning_response_ms?: number | null;
  competitive_answered_question_index?: number;
  competitive_selected_answer?: string | null;
  competitive_answer_was_correct?: boolean | null;
  lobby_ready?: boolean;
  is_ready?: boolean;
  presence_status?: string | null;
  presence_updated_at?: string | null;
  finished_at?: string | null;
  left_at?: string | null;
  forfeited_at?: string | null;
  result_status?: string | null;
};

const ACTIVE_ARENA_STATUSES = [
  "waiting",
  "starting",
  "active",
  "finished",
];
const ARENA_ROOM_MODES: ArenaRoomMode[] = ["duel", "group_lobby", "party_mode"];
const INACTIVE_MEMBERSHIP_STATUSES = new Set(["cancelled", "left"]);

export function isArenaRoomRecoverableForUser(
  room: ArenaRoom | null,
  userId: string | null | undefined
) {
  if (!room || !userId) {
    return false;
  }

  const currentPlayer = room.players.find(
    (player) => player.userId === userId
  );
  const hasCurrentMembership = Boolean(
    currentPlayer &&
      !currentPlayer.leftAt &&
      !INACTIVE_MEMBERSHIP_STATUSES.has(currentPlayer.resultStatus)
  );

  if (!hasCurrentMembership) {
    return false;
  }

  if (["waiting", "starting", "active"].includes(room.status)) {
    return true;
  }

  return room.status === "finished" && Boolean(room.rematchRequestedBy);
}

function isArenaRoomMode(value: string | null | undefined): value is ArenaRoomMode {
  return value === "duel" || value === "group_lobby" || value === "party_mode";
}

export function normalizeArenaInviteCode(value: string) {
  return value.trim().toUpperCase();
}

export function getFriendlyArenaError(error: string | null | undefined) {
  if (!error) {
    return "";
  }

  const normalizedError = error.toLowerCase();

  if (normalizedError.includes("invite not found")) {
    return "Invalid room code.";
  }

  if (
    normalizedError.includes("expired") ||
    normalizedError.includes("invite has expired")
  ) {
    return "This invite has expired.";
  }

  if (
    normalizedError.includes("no longer waiting") ||
    normalizedError.includes("not waiting")
  ) {
    return "This room is no longer accepting players.";
  }

  if (normalizedError.includes("already full")) {
    return "This room is full.";
  }

  if (
    normalizedError.includes("already in another active") ||
    normalizedError.includes("already has an active")
  ) {
    return "Resume your active room before creating another.";
  }

  if (normalizedError.includes("closed") || normalizedError.includes("cancelled")) {
    return "This room was closed by the host.";
  }

  if (normalizedError.includes("finished")) {
    return "The game has already finished.";
  }

  if (
    normalizedError.includes("ready up") ||
    normalizedError.includes("every current player must ready")
  ) {
    return "Every current player must ready up before the match can start.";
  }

  if (normalizedError.includes("own room")) {
    return "You cannot join your own room as a second player.";
  }

  if (normalizedError.includes("duplicate key")) {
    return "You are already in this room. Reconnecting...";
  }

  return error;
}

export function isGuestArenaPlayer(
  player: Pick<ArenaRoomPlayer, "displayName" | "username">
) {
  return Boolean(
    getGuestIdFromRoomHandle(player.username) ||
      (isInternalGuestId(player.username) &&
        isInternalGuestId(player.displayName))
  );
}

function getStoredArenaGuestId(
  username: string | null | undefined,
  displayName: string | null | undefined
) {
  return (
    getGuestIdFromRoomHandle(username) ||
    (isInternalGuestId(username) && isInternalGuestId(displayName)
      ? username.toLowerCase()
      : null)
  );
}

function getPlayerDisplay(
  profile: UserProfile | null,
  user: User,
  roomPlayers: readonly ArenaDisplayPlayer[] = [],
  currentUserId?: string
) {
  const username = profile?.username || null;
  const preferredDisplayName =
    profile?.displayName || profile?.username || "Arena Player";
  const guestId = isAnonymousUser(user)
    ? getGuestId(user) || (isInternalGuestId(username) ? username : null)
    : null;

  if (guestId) {
    const safeName = getSafeGuestDisplayName(preferredDisplayName);
    const takenNames = roomPlayers
      .filter(
        (player) =>
          player.userId !== currentUserId &&
          !player.leftAt &&
          !INACTIVE_MEMBERSHIP_STATUSES.has(player.resultStatus)
      )
      .map((player) => player.displayName);

    return {
      displayName: resolveUniqueGuestName(safeName, takenNames),
      username: createGuestRoomHandle(guestId),
    };
  }

  return {
    displayName: preferredDisplayName,
    username,
  };
}

const STALE_ROOM_CLEANUP_INTERVAL_MS = 60_000;
let staleRoomCleanupPromise: Promise<{ error: string | null }> | null = null;
let lastStaleRoomCleanupAt = 0;

export async function cancelStaleArenaRooms(force = false) {
  if (!supabase) {
    return { error: "Supabase is not configured yet." };
  }

  if (typeof navigator !== "undefined" && !navigator.onLine) {
    return { error: null };
  }

  const now = Date.now();
  if (!force && now - lastStaleRoomCleanupAt < STALE_ROOM_CLEANUP_INTERVAL_MS) {
    return staleRoomCleanupPromise || { error: null };
  }

  if (staleRoomCleanupPromise) {
    return staleRoomCleanupPromise;
  }

  lastStaleRoomCleanupAt = now;
  staleRoomCleanupPromise = Promise.all([
    supabase.rpc("cleanup_stale_arena_presence"),
    supabase.rpc("cancel_stale_arena_rooms"),
  ])
    .then(([presenceCleanup, roomCleanup]) => ({
      error:
        (presenceCleanup.error?.code === "PGRST202"
          ? null
          : presenceCleanup.error?.message) ||
        roomCleanup.error?.message ||
        null,
    }))
    .finally(() => {
      staleRoomCleanupPromise = null;
    });

  return staleRoomCleanupPromise;
}

export async function fetchOpenDuelRooms(mode: ArenaRoomMode = "duel") {
  if (!supabase) {
    return { rooms: [], error: "Supabase is not configured yet." };
  }

  await cancelStaleArenaRooms();

  const { data: roomsData, error: roomsError } = await supabase
    .from("arena_rooms")
    .select("*")
    .in("mode", mode === "party_mode" ? ["party_mode"] : ["duel", "group_lobby"])
    .eq("status", "waiting")
    .eq("is_private", false)
    .order("created_at", { ascending: false })
    .limit(100);

  if (roomsError) {
    return { rooms: [], error: roomsError.message };
  }

  const rooms = ((roomsData || []) as ArenaRoomRow[]).map(mapRoomRow);
  const roomIds = rooms.map((room) => room.id);

  if (roomIds.length === 0) {
    return { rooms, error: null };
  }

  const { data, error } = await supabase.rpc("get_public_arena_room_summaries", { target_room_ids: roomIds });
  if (error) return { rooms: [], error: error.message };
  const summaries = new Map(((data ?? []) as ArenaPublicSummary[]).map(row => [row.room_id, row]));
  return {
    rooms: rooms.flatMap(room => {
      const row = summaries.get(room.id);
      return row?.status === "waiting" ? [{...room, publicLobby: {
        playerCount: row.player_count, hostDisplayName: row.host_display_name,
        hostIsGuest: row.host_is_guest, viewerIsMember: row.viewer_is_member,
      }}] : [];
    }),
    error: null,
  };
}

export async function fetchCurrentDuelRoom(user: User) {
  if (!supabase) {
    return { room: null, error: "Supabase is not configured yet." };
  }

  await cancelStaleArenaRooms();

  const { data: playerRows, error: playerError } = await supabase
    .from("arena_room_players")
    .select("room_id, result_status")
    .eq("user_id", user.id)
    .is("left_at", null)
    .order("joined_at", { ascending: false });

  if (playerError) {
    return { room: null, error: playerError.message };
  }

  const roomIds = Array.from(
    new Set(
      ((playerRows || []) as Array<{ room_id: string; result_status: string | null }>)
        .filter(
          (row) =>
            !INACTIVE_MEMBERSHIP_STATUSES.has(row.result_status || "active")
        )
        .map((row) => row.room_id)
    )
  );

  if (roomIds.length === 0) {
    return { room: null, error: null };
  }

  const { data: roomsData, error: roomsError } = await supabase
    .from("arena_rooms")
    .select("*")
    .in("id", roomIds)
    .in("mode", ARENA_ROOM_MODES)
    .in("status", ACTIVE_ARENA_STATUSES)
    .order("created_at", { ascending: false })
    .limit(5);

  if (roomsError) {
    return { room: null, error: roomsError.message };
  }

  for (const roomRow of (roomsData || []) as ArenaRoomRow[]) {
    if (roomRow.status === "finished" && !roomRow.rematch_requested_by) {
      continue;
    }

    const result = await fetchArenaRoom(roomRow.id);

    if (isArenaRoomRecoverableForUser(result.room, user.id)) {
      return result;
    }
  }

  return { room: null, error: null };
}

export async function createDuelRoom({
  album,
  user,
  profile,
  mode = "duel",
  maxPlayers = 2,
  isPrivate = false,
  unifiedFriends = false,
}: {
  album: SpotifyAlbum;
  user: User;
  profile: UserProfile | null;
  mode?: ArenaRoomMode;
  maxPlayers?: number;
  isPrivate?: boolean;
  unifiedFriends?: boolean;
}) {
  if (!supabase) {
    return { room: null, error: "Supabase is not configured yet." };
  }

  const currentRoom = await fetchCurrentDuelRoom(user);

  if (currentRoom.room) {
    return {
      room: currentRoom.room,
      error: "You already have an active Arena room.",
    };
  }

  const { displayName, username } = getPlayerDisplay(profile, user);
  const { data: roomId, error: roomError } = await supabase.rpc(
    unifiedFriends ? "create_friends_room" : "create_arena_room",
    {
      ...(unifiedFriends ? {} : { room_mode: mode, requested_max_players: maxPlayers }),
      selected_album_id: album.id,
      selected_album_name: album.title,
      selected_artist_name: album.artist,
      selected_artwork_url: album.imageUrl,
      room_is_private: isPrivate,
      player_display_name: displayName,
      player_username: username,
    }
  );

  if (roomError || !roomId) {
    const activeRoom = await fetchCurrentDuelRoom(user);

    if (activeRoom.room) {
      return {
        room: activeRoom.room,
        error: "You already have an active Arena room.",
      };
    }

    return {
      room: null,
      error: getFriendlyArenaError(roomError?.message) || "Could not create room.",
    };
  }

  return fetchArenaRoom(String(roomId));
}

export async function joinDuelRoom({
  room,
  user,
  profile,
}: {
  room: ArenaRoom;
  user: User;
  profile: UserProfile | null;
}) {
  if (!supabase) {
    return { room: null, error: "Supabase is not configured yet." };
  }

  const currentRoom = await fetchCurrentDuelRoom(user);

  if (currentRoom.room) {
    if (currentRoom.room.id === room.id) {
      return { room: currentRoom.room, error: null };
    }

    return {
      room: currentRoom.room,
      error: "You are already in another active Arena room.",
    };
  }

  const { room: freshRoom, error: roomError } = await fetchArenaRoom(room.id);
  const targetRoom = freshRoom || room;

  if (roomError && !freshRoom) {
    return { room: null, error: roomError };
  }

  if (targetRoom.status !== "waiting") {
    return { room: targetRoom, error: "This Arena room is no longer waiting." };
  }

  const existingPlayer = targetRoom.players.find(
    (player) => player.userId === user.id && !player.leftAt
  );

  if (existingPlayer) {
    return { room: targetRoom, error: null };
  }

  const presentPlayers = targetRoom.players.filter((player) => !player.leftAt);

  if (presentPlayers.length >= targetRoom.maxPlayers) {
    return { room: targetRoom, error: "This Arena room is already full." };
  }

  const { displayName, username } = getPlayerDisplay(
    profile,
    user,
    targetRoom.players,
    user.id
  );
  const { data: joinedRoomId, error } = await supabase.rpc(
    "join_public_arena_room",
    {
      target_room_id: targetRoom.id,
      player_display_name: displayName,
      player_username: username,
    }
  );

  if (error || !joinedRoomId) {
    return {
      room: null,
      error: getFriendlyArenaError(error?.message) || "Could not join this room.",
    };
  }

  return fetchArenaRoom(String(joinedRoomId));
}

export async function fetchArenaInvite(inviteCode: string) {
  if (!supabase) {
    return { invite: null, error: "Supabase is not configured yet." };
  }

  const publicRoomId = publicPartyInviteId(inviteCode);
  if (publicRoomId) {
    const { data, error } = await supabase.rpc("get_public_arena_room_summaries", { target_room_ids: [publicRoomId] });
    if (error) return { invite: null, error: getFriendlyArenaError(error.message) };
    const room = (data as ArenaPublicSummary[] | null)?.[0];
    if (!room || room.mode !== "party_mode") {
      return { invite: null, error: "This public Party room is unavailable." };
    }
    const invite: ArenaInvite = {
      roomId: room.room_id, mode: room.mode, status: room.status, albumId: room.album_id || "",
      albumName: room.album_name || "Unknown album", artistName: room.artist_name || "Unknown artist",
      artworkUrl: room.artwork_url || "", maxPlayers: room.max_players, isPrivate: false, inviteCode: publicRoomId,
      hostUserId: "", hostDisplayName: room.host_display_name, hostUsername: null,
      hostIsGuest: room.host_is_guest, playerCount: room.player_count, expiresAt: room.expires_at,
      viewerIsMember: room.viewer_is_member,
    };
    return { invite, error: null };
  }

  const { data, error } = await supabase.rpc("get_arena_invite", {
    target_invite_code: normalizeArenaInviteCode(inviteCode),
  });

  if (error) {
    return { invite: null, error: getFriendlyArenaError(error.message) };
  }

  const row = (Array.isArray(data) ? data[0] : null) as
    | {
        room_id: string;
        mode: string;
        status: string;
        album_id: string | null;
        album_name: string | null;
        artist_name: string | null;
        artwork_url: string | null;
        max_players: number;
        is_private: boolean;
        invite_code: string | null;
        host_user_id: string;
        host_display_name: string | null;
        host_username: string | null;
        player_count: number;
        expires_at: string | null;
      }
    | null;

  if (!row || !isArenaRoomMode(row.mode)) {
    return { invite: null, error: "Invalid private room code." };
  }

  return {
    invite: {
      roomId: row.room_id,
      mode: row.mode,
      status: row.status,
      albumId: row.album_id || "",
      albumName: row.album_name || "Unknown album",
      artistName: row.artist_name || "Unknown artist",
      artworkUrl: row.artwork_url || "",
      maxPlayers: row.max_players,
      isPrivate: Boolean(row.is_private),
      inviteCode: row.invite_code || normalizeArenaInviteCode(inviteCode),
      hostUserId: row.host_user_id,
      hostDisplayName:
        getStoredArenaGuestId(row.host_username, row.host_display_name)
          ? getSafeGuestDisplayName(row.host_display_name)
          : row.host_display_name || row.host_username || "Arena Host",
      hostUsername: getStoredArenaGuestId(
        row.host_username,
        row.host_display_name
      )
        ? null
        : row.host_username,
      hostIsGuest: Boolean(
        getStoredArenaGuestId(row.host_username, row.host_display_name)
      ),
      playerCount: row.player_count || 0,
      expiresAt: row.expires_at || null,
    },
    error: null,
  };
}

export async function joinArenaRoomByInvite({
  inviteCode,
  user,
  profile,
}: {
  inviteCode: string;
  user: User;
  profile: UserProfile | null;
}) {
  if (!supabase) {
    return { room: null, error: "Supabase is not configured yet." };
  }

  const currentRoom = await fetchCurrentDuelRoom(user);

  if (currentRoom.room) {
    if (
      getArenaInvitationCode(currentRoom.room)?.toLowerCase() ===
        normalizeArenaInviteCode(inviteCode).toLowerCase()
    ) {
      return { room: currentRoom.room, error: null };
    }

    return {
      room: currentRoom.room,
      error: "You are already in another active Arena room.",
    };
  }

  const inviteResult = await fetchArenaInvite(inviteCode);
  if (publicPartyInviteId(inviteCode) && !inviteResult.invite) {
    return { room: null, error: inviteResult.error || "This public Party room is unavailable." };
  }
  const { displayName, username } = getPlayerDisplay(
    profile,
    user,
    inviteResult.invite
      ? [
          {
            userId: inviteResult.invite.hostUserId,
            displayName: inviteResult.invite.hostDisplayName,
            leftAt: null,
            resultStatus: "active",
          },
        ]
      : [],
    user.id
  );
  const publicInvite = inviteResult.invite && !inviteResult.invite.isPrivate ? inviteResult.invite : null;
  const { data, error } = await supabase.rpc(publicInvite ? "join_public_arena_room" : "join_arena_room_by_invite", {
    ...(publicInvite
      ? { target_room_id: publicInvite.roomId }
      : { target_invite_code: normalizeArenaInviteCode(inviteCode) }),
    player_display_name: displayName,
    player_username: username,
  });

  if (error || !data) {
    return {
      room: null,
      error:
        getFriendlyArenaError(error?.message) ||
        "Could not join this Arena invite.",
    };
  }

  const joinedRoom = await fetchArenaRoom(String(data));

  if (!joinedRoom.room || !getGuestIdFromRoomHandle(username)) {
    return joinedRoom;
  }

  const currentPlayer = joinedRoom.room.players.find(
    (player) => player.userId === user.id && !player.leftAt
  );
  const uniqueDisplay = getPlayerDisplay(
    profile,
    user,
    joinedRoom.room.players,
    user.id
  );

  if (!currentPlayer || currentPlayer.displayName === uniqueDisplay.displayName) {
    return joinedRoom;
  }

  const { error: displayNameError } = await supabase.rpc(
    "set_arena_guest_display_name",
    {
      target_room_id: joinedRoom.room.id,
      player_display_name: uniqueDisplay.displayName,
    }
  );

  return displayNameError
    ? joinedRoom
    : fetchArenaRoom(joinedRoom.room.id);
}

export async function fetchArenaRoom(roomId: string) {
  if (!supabase) {
    return { room: null, error: "Supabase is not configured yet." };
  }

  const query = supabase
    .from("arena_rooms")
    .select("*")
    .eq("id", roomId);
  const { data: roomData, error: roomError } = await query.maybeSingle();

  if (roomError) {
    return { room: null, error: roomError.message };
  }
  if (!roomData) {
    return { room: null, error: "Room not found.", unavailable: true as const };
  }

  const room = mapRoomRow(roomData as ArenaRoomRow);
  const { data: playersData, error: playersError } = await supabase
    .from("arena_room_players")
    .select("*")
    .eq("room_id", room.id)
    .order("joined_at", { ascending: true });

  if (playersError) {
    return { room, error: playersError.message };
  }

  const hydratedRoom: ArenaRoom = {
    ...room,
    players: ensureUniqueGuestLobbyNames(
      dedupeActivePlayers(
        ((playersData || []) as ArenaRoomPlayerRow[]).map(mapPlayerRow)
      )
    ),
  };
  const { data: sessionResult } = await supabase.auth.getSession();
  const userId = sessionResult.session?.user.id;
  const isPartyHost = hydratedRoom.mode === "party_mode" &&
    hydratedRoom.hostUserId === userId;
  const questionIndex = hydratedRoom.mode === "party_mode"
    ? hydratedRoom.partyQuestionIndex
    : hydratedRoom.status === "starting"
      ? 0
      : hydratedRoom.competitiveQuestionIndex;
  const canLoadAudio = hydratedRoom.status === "starting" ||
    hydratedRoom.status === "active";
  const canReadAudio = hydratedRoom.mode === "party_mode"
    ? isPartyHost
    : hydratedRoom.players.some((player) => player.userId === userId && !player.leftAt);
  const currentQuestion = hydratedRoom.quizQuestions[questionIndex];

  if (canLoadAudio && canReadAudio && currentQuestion?.questionId) {
    const cacheKey = `${userId}:${hydratedRoom.id}:${hydratedRoom.roundNumber}:${currentQuestion.questionId}`;
    let previewUrl = arenaAudioSourceCache.get(cacheKey);
    if (!previewUrl) {
      const { data: audioSource } = await supabase.rpc("get_arena_question_audio", {
        target_room_id: hydratedRoom.id,
        target_question_index: questionIndex,
        target_question_id: currentQuestion.questionId,
      });
      const fetchedPreviewUrl = audioSource?.previewUrl;
      if (typeof fetchedPreviewUrl === "string") {
        previewUrl = fetchedPreviewUrl;
        arenaAudioSourceCache.set(cacheKey, previewUrl);
        if (arenaAudioSourceCache.size > 96) {
          const oldestKey = arenaAudioSourceCache.keys().next().value;
          if (oldestKey) arenaAudioSourceCache.delete(oldestKey);
        }
      }
    }
    if (previewUrl) {
      hydratedRoom.quizQuestions[questionIndex] = {
        ...currentQuestion,
        correctTrack: { ...currentQuestion.correctTrack, previewUrl },
      };
      if (hydratedRoom.competitiveReserveQuestions.length > 0) {
        hydratedRoom.competitiveReserveQuestions = hydratedRoom.competitiveReserveQuestions.map(
          (reserveQuestion) => reserveQuestion.questionId === currentQuestion.questionId
            ? { ...reserveQuestion, correctTrack: { ...reserveQuestion.correctTrack, previewUrl } }
            : reserveQuestion
        );
      }
    }
  }

  return { room: hydratedRoom, error: null };
}

export async function prepareTrustedArenaQuestionSet(roomId: string) {
  if (!supabase) return { questionSet: null, error: "Supabase is not configured yet." };
  const { data: sessionResult, error: sessionError } = await supabase.auth.getSession();
  const accessToken = sessionResult.session?.access_token;
  if (sessionError || !accessToken) {
    return { questionSet: null, error: "Sign in again before starting this room." };
  }

  try {
    const response = await fetch("/api/prepare-arena-questions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${accessToken}`,
      },
      body: JSON.stringify({ roomId }),
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      return {
        questionSet: null,
        error: typeof payload.error === "string"
          ? payload.error
          : "Could not prepare trusted album questions.",
      };
    }
    const questionSetId = payload.questionSetId;
    const targetQuestionCount = Number(payload.targetQuestionCount);
    if (typeof questionSetId !== "string"
      || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(questionSetId)
      || !Number.isInteger(targetQuestionCount)
      || targetQuestionCount < 5 || targetQuestionCount > 12) {
      return { questionSet: null, error: "The trusted question set response was invalid." };
    }
    return {
      questionSet: {
        questionSetId,
        targetQuestionCount,
        questions: [{ questionSetId }],
      },
      error: null,
    };
  } catch (error) {
    return {
      questionSet: null,
      error: error instanceof Error ? error.message : "Could not reach the question service.",
    };
  }
}

export type FriendsMatchStart = { playerIds: string[]; albumId: string };

export async function activateDuelRoom(
  roomId: string,
  questions: Array<Pick<DuelQuizQuestion, "questionSetId">>,
  mode: ArenaRoomMode = "duel",
  diagnosticContext: Record<string, unknown> = {},
  friends?: FriendsMatchStart
) {
  if (!supabase) {
    return { room: null, error: "Supabase is not configured yet." };
  }

  const questionSetId = questions[0]?.questionSetId;
  if (!questionSetId) {
    return { room: null, error: "The trusted question set expired. Start again to prepare a new set." };
  }
  const rpc = friends ? "activate_friends_question_set" : "activate_arena_question_set";
  const { data, error } = await supabase.rpc(rpc, {
    target_room_id: roomId,
    target_question_set_id: questionSetId,
    ...(friends ? { expected_player_ids: friends.playerIds, expected_album_id: friends.albumId } : {}),
  });
  logArenaDiagnostic("LOBBY_START_RPC", {
    ...diagnosticContext, roomId, mode, rpc, response: data,
    error: error ? { code: error.code, message: error.message } : null,
  });

  if (error) {
    return { room: null, error: getFriendlyArenaError(error.message) };
  }

  return fetchArenaRoom(roomId);
}

export async function acknowledgeCompetitiveLobbyAudioReady({
  roomId,
  roundId,
  previewUrl,
}: {
  roomId: string;
  roundId: string;
  previewUrl: string;
}) {
  if (!supabase) {
    return { result: null, error: "Supabase is not configured yet." };
  }

  const { data, error } = await supabase.rpc(
    "acknowledge_competitive_lobby_audio_ready",
    {
      target_room_id: roomId,
      target_round_id: roundId,
      target_preview_url: previewUrl,
    }
  );

  if (error) {
    logArenaDiagnostic("RPC_ERROR", {
      rpc: "acknowledge_competitive_lobby_audio_ready",
      roomId,
      roundId,
      code: error.code,
      message: error.message,
    });
  }

  return {
    result: error ? null : (data as Record<string, unknown>),
    error: getFriendlyArenaError(error?.message) || null,
  };
}

export async function startPreparedCompetitiveArenaRoom(roomId: string) {
  if (!supabase) {
    return { room: null, started: false, error: "Supabase is not configured yet." };
  }

  const { data, error } = await supabase.rpc(
    "start_prepared_competitive_arena_room",
    { target_room_id: roomId }
  );
  logArenaDiagnostic("LOBBY_START_RPC", {
    roomId, rpc: "start_prepared_competitive_arena_room", response: data,
    error: error ? { code: error.code, message: error.message } : null,
  });

  if (error) {
    logArenaDiagnostic("RPC_ERROR", {
      rpc: "start_prepared_competitive_arena_room",
      roomId,
      code: error.code,
      message: error.message,
    });
    return { room: null, started: false, error: getFriendlyArenaError(error.message) };
  }

  return { ...await fetchArenaRoom(roomId), started: data?.started === true };
}

export async function fetchCompetitiveClockOffset(roomId: string) {
  if (!supabase) {
    return { offsetMs: 0, error: "Supabase is not configured yet." };
  }

  const requestStartedAt = Date.now();
  const { data, error } = await supabase.rpc("get_competitive_server_time", {
    target_room_id: roomId,
  });
  const requestFinishedAt = Date.now();

  const offsetMs = calculateServerClockOffset(data, requestStartedAt, requestFinishedAt);
  if (error || offsetMs === null) {
    return {
      offsetMs: 0,
      error:
        getFriendlyArenaError(error?.message) ||
        "Could not sync the competitive room clock.",
    };
  }

  return {
    offsetMs,
    error: null,
  };
}

export type CompetitiveAnswerResult = {
  accepted: boolean;
  duplicate?: boolean;
  staleRound?: boolean;
  roundLocked?: boolean;
  isCorrect?: boolean;
  roundWon?: boolean;
  winnerUserId?: string | null;
  responseTimeMs?: number | null;
};

export type CompetitiveAudioReadinessPlayer = {
  membershipId: string;
  userId: string;
  displayName: string;
  username: string | null;
  serverAckReady: boolean;
  readinessStatus: string | null;
  acknowledgedAt: string | null;
  clientId: string | null;
  ackAttempt: number | null;
  acknowledgementCount: number;
};

export type CompetitiveAudioReadinessState = {
  available: boolean;
  reason?: string | null;
  roomId?: string;
  matchGeneration?: number;
  roundNumber?: number;
  roundId?: string | null;
  roundKey?: string;
  questionIndex?: number;
  serverPhase?: string;
  readyCount?: number;
  requiredCount?: number;
  players: CompetitiveAudioReadinessPlayer[];
};

export async function submitCompetitiveArenaAnswer({
  roomId,
  roundId,
  questionIndex,
  answer,
}: {
  roomId: string;
  roundId: string;
  questionIndex: number;
  answer: string | null;
}) {
  if (!supabase) {
    return {
      result: null,
      error: "Supabase is not configured yet.",
    };
  }

  const { data, error } = await supabase.rpc(
    "submit_competitive_arena_answer",
    {
      target_room_id: roomId,
      target_round_id: roundId,
      target_question_index: questionIndex,
      target_answer: answer,
    }
  );

  return {
    result: error ? null : (data as CompetitiveAnswerResult),
    error: getFriendlyArenaError(error?.message) || null,
  };
}

export async function syncCompetitiveArenaTimeline(roomId: string) {
  if (!supabase) {
    return { room: null, error: "Supabase is not configured yet." };
  }

  const payload = { target_room_id: roomId };
  let { error } = await supabase.rpc(
    "sync_competitive_arena_timeline_v2",
    payload
  );

  // The fallback keeps the frontend deployable before the companion SQL
  // migration is applied. PostgREST uses PGRST202 for an unknown RPC.
  if (error?.code === "PGRST202") {
    ({ error } = await supabase.rpc(
      "sync_competitive_arena_timeline",
      payload
    ));
  }

  if (error) {
    logArenaDiagnostic("RPC_ERROR", {
      rpc: "sync_competitive_arena_timeline",
      payload,
      code: error.code,
      message: error.message,
      details: error.details,
      hint: error.hint,
    });
    return { room: null, error: getFriendlyArenaError(error.message) };
  }

  return fetchArenaRoom(roomId);
}

export async function acknowledgeCompetitiveAudioReady({
  roomId,
  matchGeneration,
  roundId,
  questionIndex,
  previewUrl,
  roundKey,
  attemptNumber,
}: {
  roomId: string;
  matchGeneration: number;
  roundId: string;
  questionIndex: number;
  previewUrl: string;
  roundKey: string;
  attemptNumber: number;
}): Promise<ArenaReadyAckResponse> {
  if (!supabase) {
    return { result: null, error: "Supabase is not configured yet." };
  }

  const clientId = getArenaClientId();
  const startedAt = performance.now();
  const diagnosticContext = {
    roomId,
    matchGeneration,
    roundId,
    roundKey,
    questionIndex,
    previewUrl,
    clientId,
    attemptNumber,
  };
  logArenaReadyDiagnostic("ACK_RPC_START", diagnosticContext);

  let rpc = "acknowledge_competitive_audio_ready_v2";
  let { data, error } = await supabase.rpc(rpc, {
    target_room_id: roomId,
    target_match_generation: matchGeneration,
    target_round_id: roundId,
    target_question_index: questionIndex,
    target_preview_url: previewUrl,
    target_client_id: clientId,
    target_ack_attempt: attemptNumber,
  });

  // Keep the frontend deployable before the companion migration is applied.
  // The legacy RPC remains safe, but lacks the richer reconciliation fields.
  if (error?.code === "PGRST202") {
    rpc = "acknowledge_competitive_audio_ready";
    ({ data, error } = await supabase.rpc(rpc, {
      target_room_id: roomId,
      target_round_id: roundId,
      target_question_index: questionIndex,
      target_preview_url: previewUrl,
    }));
  }

  const result = error ? null : (data as ArenaReadyAckResult);
  logArenaReadyDiagnostic("ACK_RPC_RESULT", {
    ...diagnosticContext,
    rpc,
    latencyMs: performance.now() - startedAt,
    accepted: result?.accepted ?? false,
    alreadyReady: result?.alreadyReady ?? false,
    acknowledgementExisted: result?.acknowledgementExisted ?? false,
    reason: result?.reason ?? null,
    readyCountBefore: result?.readyCountBefore ?? null,
    readyCount: result?.readyCount ?? null,
    requiredCount: result?.requiredCount ?? null,
    serverPhase: result?.serverPhase ?? null,
    serverRoundKey: result?.roundKey ?? null,
    membershipId: result?.membershipId ?? null,
    error: error
      ? {
          code: error.code,
          message: error.message,
          details: error.details,
          hint: error.hint,
        }
      : null,
  });

  if (error) {
    logArenaDiagnostic("RPC_ERROR", {
      rpc,
      payload: diagnosticContext,
      code: error.code,
      message: error.message,
      details: error.details,
      hint: error.hint,
    });
  }

  return {
    result,
    error: getFriendlyArenaError(error?.message) || null,
    errorCode: error?.code || null,
  };
}

export async function fetchCompetitiveAudioReadinessState(
  roomId: string
): Promise<{
  state: CompetitiveAudioReadinessState | null;
  error: string | null;
}> {
  if (!supabase) {
    return { state: null, error: "Supabase is not configured yet." };
  }

  const { data, error } = await supabase.rpc(
    "get_competitive_audio_readiness_state",
    { target_room_id: roomId }
  );

  if (error) {
    return {
      state: null,
      error: getFriendlyArenaError(error.message),
    };
  }

  const state = data as CompetitiveAudioReadinessState;
  return {
    state: {
      ...state,
      players: Array.isArray(state?.players) ? state.players : [],
    },
    error: null,
  };
}

export async function reportCompetitiveAudioFailure({
  roomId,
  roundId,
  questionIndex,
  previewUrl,
  reason,
}: {
  roomId: string;
  roundId: string;
  questionIndex: number;
  previewUrl: string;
  reason: string;
}) {
  if (!supabase) {
    return { result: null, error: "Supabase is not configured yet." };
  }

  const { data, error } = await supabase.rpc(
    "report_competitive_audio_failure",
    {
      target_room_id: roomId,
      target_round_id: roundId,
      target_question_index: questionIndex,
      target_preview_url: previewUrl,
      failure_reason: reason.slice(0, 240),
    }
  );

  if (error) {
    logArenaDiagnostic("RPC_ERROR", {
      rpc: "report_competitive_audio_failure",
      payload: {
        roomId,
        roundId,
        questionIndex,
        previewUrl,
        reason: reason.slice(0, 240),
      },
      code: error.code,
      message: error.message,
      details: error.details,
      hint: error.hint,
    });
  }

  return {
    result: error ? null : (data as Record<string, unknown>),
    error: getFriendlyArenaError(error?.message) || null,
  };
}

export async function setPartyAudioState({
  roomId,
  roundNumber,
  questionIndex,
  status,
}: {
  roomId: string;
  roundNumber: number;
  questionIndex: number;
  status: "pending" | "playing";
}) {
  if (!supabase) {
    return { error: "Supabase is not configured yet." };
  }

  const { data, error } = await supabase.rpc("set_party_audio_state", {
    target_room_id: roomId,
    target_round_number: roundNumber,
    target_question_index: questionIndex,
    target_status: status,
  });

  return {
    error:
      getFriendlyArenaError(error?.message) ||
      (data === false ? "This Party question is no longer accepting audio." : null),
  };
}

export async function startPreparedPartyQuestion({
  roomId,
  roundNumber,
  questionIndex,
  previewUrl,
}: {
  roomId: string;
  roundNumber: number;
  questionIndex: number;
  previewUrl: string;
}) {
  if (!supabase) {
    return { room: null, error: "Supabase is not configured yet." };
  }

  const { data, error } = await supabase.rpc("start_prepared_party_question", {
    target_room_id: roomId,
    target_round_number: roundNumber,
    target_question_index: questionIndex,
    target_preview_url: previewUrl,
  });

  if (error || data !== true) {
    return {
      room: null,
      error:
        getFriendlyArenaError(error?.message) ||
        "Party audio preparation expired. Refreshing the room state.",
    };
  }

  return fetchArenaRoom(roomId);
}

export async function syncPartyRoomTimeline(roomId: string) {
  if (!supabase) {
    return { room: null, error: "Supabase is not configured yet." };
  }

  const { error } = await supabase.rpc("sync_party_room_timeline", {
    target_room_id: roomId,
  });

  if (error) {
    return { room: null, error: getFriendlyArenaError(error.message) };
  }

  return fetchArenaRoom(roomId);
}

export async function fetchPartyClockOffset(roomId: string) {
  if (!supabase) {
    return { offsetMs: 0, error: "Supabase is not configured yet." };
  }

  const requestStartedAt = Date.now();
  const { data, error } = await supabase.rpc("get_party_server_time", {
    target_room_id: roomId,
  });
  const requestFinishedAt = Date.now();

  if (error || !data) {
    return {
      offsetMs: 0,
      error: getFriendlyArenaError(error?.message) || "Could not sync Party clock.",
    };
  }

  const serverTime = Date.parse(String(data));
  const requestMidpoint = requestStartedAt + (requestFinishedAt - requestStartedAt) / 2;

  return {
    offsetMs: Number.isFinite(serverTime) ? serverTime - requestMidpoint : 0,
    error: null,
  };
}

export type PartyAnswerResult = {
  accepted: boolean;
  duplicate?: boolean;
  isCorrect?: boolean;
  points?: number;
  answerTimeSeconds?: number;
};

export async function submitPartyAnswer(roomId: string, answer: string) {
  if (!supabase) {
    return {
      result: null,
      error: "Supabase is not configured yet.",
    };
  }

  const { data, error } = await supabase.rpc("submit_party_answer", {
    target_room_id: roomId,
    target_answer: answer,
  });

  return {
    result: error ? null : (data as PartyAnswerResult),
    error: getFriendlyArenaError(error?.message) || null,
  };
}

export async function skipPartyQuestion(
  roomId: string,
  roundNumber?: number,
  questionIndex?: number
) {
  if (!supabase) {
    return { room: null, error: "Supabase is not configured yet." };
  }

  let { error } =
    typeof roundNumber === "number" && typeof questionIndex === "number"
      ? await supabase.rpc("skip_party_question_v2", {
          target_room_id: roomId,
          target_round_number: roundNumber,
          target_question_index: questionIndex,
        })
      : await supabase.rpc("skip_party_question", {
          target_room_id: roomId,
        });

  // During a rolling deployment the client may reach the old database briefly.
  // Preserve the existing host-only skip rather than freezing the Party room.
  if (error?.code === "PGRST202") {
    ({ error } = await supabase.rpc("skip_party_question", {
      target_room_id: roomId,
    }));
  }

  if (error) {
    return { room: null, error: getFriendlyArenaError(error.message) };
  }

  return fetchArenaRoom(roomId);
}

export async function finishDuelRoom(roomId: string) {
  if (!supabase) {
    return { error: "Supabase is not configured yet." };
  }

  const { error } = await supabase.rpc("finish_arena_room_if_complete", {
    target_room_id: roomId,
  });

  return { error: getFriendlyArenaError(error?.message) || null };
}

export async function setArenaLobbyReady(
  roomId: string,
  ready: boolean
) {
  if (!supabase) {
    return { result: null, error: "Supabase is not configured yet." };
  }

  const { data, error } = await supabase.rpc("set_arena_lobby_ready", {
    target_room_id: roomId,
    target_ready: ready,
  });

  return {
    result: error ? null : (data as Record<string, unknown>),
    error: getFriendlyArenaError(error?.message) || null,
  };
}

export async function heartbeatArenaRoomPresence(roomId: string) {
  if (!supabase) {
    return { error: "Supabase is not configured yet." };
  }

  const { error } = await supabase.rpc("heartbeat_arena_room_presence", {
    target_room_id: roomId,
  });

  return {
    error:
      error?.code === "PGRST202"
        ? null
        : getFriendlyArenaError(error?.message) || null,
  };
}

export async function reconcileArenaRoomPresence(roomId: string) {
  if (!supabase) {
    return { result: null, error: "Supabase is not configured yet." };
  }

  const { data, error } = await supabase.rpc(
    "reconcile_arena_room_presence",
    { target_room_id: roomId }
  );

  return {
    result: error ? null : (data as Record<string, unknown>),
    error:
      error?.code === "PGRST202"
        ? null
        : getFriendlyArenaError(error?.message) || null,
  };
}

export async function setArenaHostAlbumSelection(
  roomId: string,
  isChoosing: boolean
) {
  if (!supabase) {
    return { error: "Supabase is not configured yet." };
  }

  const { error } = await supabase.rpc("set_arena_host_album_selection", {
    target_room_id: roomId,
    target_is_choosing: isChoosing,
  });

  return { error: getFriendlyArenaError(error?.message) || null };
}

export async function cancelDuelRoom(roomId: string) {
  if (!supabase) {
    return { error: "Supabase is not configured yet." };
  }

  const { error } = await supabase.rpc("close_arena_room", {
    target_room_id: roomId,
  });

  return { error: getFriendlyArenaError(error?.message) || null };
}

export async function leaveWaitingDuelRoom(roomId: string) {
  if (!supabase) {
    return { error: "Supabase is not configured yet." };
  }

  const { error } = await supabase.rpc("leave_waiting_arena_room", {
    target_room_id: roomId,
  });

  return { error: getFriendlyArenaError(error?.message) || null };
}

export async function leaveArenaRoom(roomId: string) {
  if (!supabase) {
    return { error: "Supabase is not configured yet." };
  }

  const { error } = await supabase.rpc("leave_arena_room", {
    target_room_id: roomId,
  });

  return { error: getFriendlyArenaError(error?.message) || null };
}

export async function forfeitDuelRoom(roomId: string) {
  if (!supabase) {
    return { error: "Supabase is not configured yet." };
  }

  const { error } = await supabase.rpc("forfeit_arena_room", {
    target_room_id: roomId,
  });

  return { error: getFriendlyArenaError(error?.message) || null };
}

export async function requestArenaRematch(roomId: string) {
  if (!supabase) {
    return { error: "Supabase is not configured yet." };
  }

  const { error } = await supabase.rpc("request_arena_rematch", {
    target_room_id: roomId,
  });

  return { error: error?.message || null };
}

export async function resetArenaRoomForRematch({
  roomId,
  album,
}: {
  roomId: string;
  album?: SpotifyAlbum | null;
}) {
  if (!supabase) {
    return { room: null, error: "Supabase is not configured yet." };
  }

  const { error } = await supabase.rpc("reset_arena_room_for_rematch", {
    target_room_id: roomId,
    new_album_id: album?.id || null,
    new_album_name: album?.title || null,
    new_artist_name: album?.artist || null,
    new_artwork_url: album?.imageUrl || null,
  });

  if (error) {
    return { room: null, error: getFriendlyArenaError(error.message) };
  }

  return fetchArenaRoom(roomId);
}

export async function changeWaitingArenaAlbum(roomId: string, album: SpotifyAlbum) {
  if (!supabase) return {room: null, error: "Supabase is not configured yet."};
  const {error} = await supabase.rpc("change_waiting_arena_album", {
    target_room_id: roomId,
    new_album_id: album.id,
    new_album_name: album.title,
    new_artist_name: album.artist,
    new_artwork_url: album.imageUrl,
  });
  if (error) return {room: null, error: getFriendlyArenaError(error.message)};
  return fetchArenaRoom(roomId);
}

export async function endArenaRoom(roomId: string) {
  if (!supabase) {
    return { error: "Supabase is not configured yet." };
  }

  const { error } = await supabase.rpc("end_arena_room", {
    target_room_id: roomId,
  });

  return { error: getFriendlyArenaError(error?.message) || null };
}

function ensureUniqueGuestLobbyNames(players: ArenaRoomPlayer[]) {
  const takenNames = new Set(
    players
      .filter((player) => !isGuestArenaPlayer(player))
      .map((player) => player.displayName.trim().toLowerCase())
      .filter(Boolean)
  );

  const guestDisplayNames = new Map<string, string>();

  [...players]
    .filter(isGuestArenaPlayer)
    .sort((left, right) => {
      const joinedAtComparison = left.joinedAt.localeCompare(right.joinedAt);
      return joinedAtComparison || left.userId.localeCompare(right.userId);
    })
    .forEach((player) => {
      const guestId = getStoredArenaGuestId(player.username, player.displayName);
      if (!guestId) {
        return;
      }

      const displayName = resolveUniqueGuestName(player.displayName, takenNames);
      takenNames.add(displayName.toLowerCase());
      guestDisplayNames.set(player.id, displayName);
    });

  return players.map((player) => {
    const displayName = guestDisplayNames.get(player.id);

    return !displayName || displayName === player.displayName
      ? player
      : { ...player, displayName };
  });
}

function dedupeActivePlayers(players: ArenaRoomPlayer[]) {
  const seenPresentUsers = new Set<string>();

  return players.filter((player) => {
    if (player.leftAt) {
      return true;
    }

    if (seenPresentUsers.has(player.userId)) {
      return false;
    }

    seenPresentUsers.add(player.userId);
    return true;
  });
}

function mapRoomRow(row: ArenaRoomRow): ArenaRoom {
  return {
    id: row.id,
    hostUserId: row.host_user_id,
    mode: isArenaRoomMode(row.mode) ? row.mode : "duel",
    unifiedFriends: row.unified_friends === true,
    status: row.status,
    albumId: row.album_id || "",
    albumName: row.album_name || "Unknown album",
    artistName: row.artist_name || "Unknown artist",
    artworkUrl: row.artwork_url || "",
    maxPlayers: row.max_players,
    isPrivate: Boolean(row.is_private),
    inviteCode: row.invite_code || null,
    roundNumber: row.round_number || 1,
    rematchRequestedBy: row.rematch_requested_by || null,
    rematchRequestedAt: row.rematch_requested_at || null,
    hostIsChoosingAlbum: Boolean(row.host_is_choosing_album),
    closeReason: row.close_reason || null,
    createdAt: row.created_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    expiresAt: row.expires_at || null,
    competitiveQuestionIndex:
      typeof row.competitive_question_index === "number"
        ? row.competitive_question_index
        : 0,
    competitiveRoundId: row.competitive_round_id || null,
    competitiveRoundPhase: normalizeCompetitiveRoundPhase(
      row.competitive_round_phase
    ),
    competitiveAnswerStartsAt: row.competitive_answer_starts_at || null,
    competitiveAnswerEndsAt: row.competitive_answer_ends_at || null,
    competitiveRevealEndsAt: row.competitive_reveal_ends_at || null,
    competitiveRoundWinnerUserId:
      row.competitive_round_winner_user_id || null,
    competitiveRevealedAnswer: row.competitive_revealed_answer || null,
    competitiveRevealedOptionId: row.competitive_revealed_option_id || null,
    competitiveWinningAnswerAt: row.competitive_winning_answer_at || null,
    competitiveWinningResponseTime:
      typeof row.competitive_winning_response_ms === "number"
        ? row.competitive_winning_response_ms / 1000
        : null,
    competitiveAudioPrepareStartedAt:
      row.competitive_audio_prepare_started_at || null,
    competitiveAudioReadyDeadlineAt:
      row.competitive_audio_ready_deadline_at || null,
    competitiveRequiredReadyCount:
      row.competitive_required_ready_count || 0,
    competitiveReadyCount: row.competitive_ready_count || 0,
    competitiveAudioFailed: Boolean(row.competitive_audio_failed),
    competitiveAudioFailureReason:
      row.competitive_audio_failure_reason || null,
    competitiveTargetQuestionCount:
      row.competitive_target_question_count ||
      normalizeDuelQuestions(row.quiz_questions).length,
    competitiveReserveQuestions: normalizeDuelQuestions(
      row.competitive_reserve_questions
    ),
    competitiveReserveReplacements:
      row.competitive_reserve_replacements || 0,
    partyAudioQuestionIndex:
      typeof row.party_audio_question_index === "number"
        ? row.party_audio_question_index
        : null,
    partyAudioStatus: normalizePartyAudioStatus(row.party_audio_status),
    partyAudioReadyDeadlineAt: row.party_audio_ready_deadline_at || null,
    partyQuestionIndex:
      typeof row.party_question_index === "number"
        ? row.party_question_index
        : 0,
    partyQuestionPhase: normalizePartyQuestionPhase(row.party_question_phase),
    partyClipStartsAt: row.party_clip_starts_at || null,
    partyAnswerStartsAt: row.party_answer_starts_at || null,
    partyAnswerEndsAt: row.party_answer_ends_at || null,
    partyRevealEndsAt: row.party_reveal_ends_at || null,
    partyRevealedAnswer: row.party_revealed_answer || null,
    partyRevealedOptionId: row.party_revealed_option_id || null,
    quizQuestions: normalizeDuelQuestions(row.quiz_questions),
    players: [],
  };
}

function normalizeCompetitiveRoundPhase(
  value: string | null | undefined
): CompetitiveRoundPhase {
  if (
    value === "preparing_audio" ||
    value === "countdown" ||
    value === "answering" ||
    value === "reveal" ||
    value === "finished"
  ) {
    return value;
  }

  return "idle";
}

function normalizePartyAudioStatus(
  value: string | null | undefined
): PartyAudioStatus {
  if (
    value === "pending" ||
    value === "playing" ||
    value === "skipped"
  ) {
    return value;
  }

  return "idle";
}

function normalizePartyQuestionPhase(
  value: string | null | undefined
): PartyQuestionPhase {
  if (
    value === "preparing_audio" ||
    value === "countdown" ||
    value === "awaiting_audio" ||
    value === "answering" ||
    value === "reveal" ||
    value === "finished"
  ) {
    return value;
  }

  return "idle";
}

function normalizeDuelQuestions(questions: unknown): DuelQuizQuestion[] {
  if (!Array.isArray(questions)) {
    return [];
  }

  return questions
    .map((question) => {
      const rawQuestion = question as Partial<DuelQuizQuestion>;
      const correctTrack = rawQuestion.correctTrack || {
        id: "",
        name: "",
        previewUrl: null,
      };
      const options = rawQuestion.options;

      if (!Array.isArray(options)) {
        return null;
      }

      const normalizedQuestion: DuelQuizQuestion = {
        questionId: rawQuestion.questionId,
        questionSetId: rawQuestion.questionSetId,
        correctTrack: {
          id: correctTrack.id || "",
          name: "",
          previewUrl: correctTrack.previewUrl || null,
        },
        options: options.map((option) => {
          const track = option as Partial<DuelQuizTrack>;
          return {
            id: typeof track.id === "string" ? track.id : "",
            name: typeof track.name === "string" ? track.name : "",
            previewUrl: null,
          };
        }),
        clipStartSeconds:
          typeof rawQuestion.clipStartSeconds === "number"
            ? rawQuestion.clipStartSeconds
            : 8,
      };
      return normalizedQuestion;
    })
    .filter((question): question is DuelQuizQuestion => Boolean(question));
}

function mapPlayerRow(row: ArenaRoomPlayerRow): ArenaRoomPlayer {
  const guestId = getStoredArenaGuestId(row.username, row.display_name);

  return {
    id: row.id,
    roomId: row.room_id,
    userId: row.user_id,
    displayName: guestId
      ? getSafeGuestDisplayName(row.display_name)
      : row.display_name || row.username || "Arena Player",
    username: row.username,
    joinedAt: row.joined_at,
    finalScore: row.final_score,
    correctAnswers: row.correct_answers,
    totalQuestions: row.total_questions,
    averageAnswerTime: row.average_answer_time,
    currentScore: row.current_score || 0,
    currentCorrectAnswers: row.current_correct_answers || 0,
    currentQuestionIndex: row.current_question_index || 0,
    currentStreak: row.current_streak || 0,
    roundPoints: row.round_points || 0,
    roundsWon: row.rounds_won || 0,
    roundsPlayed: row.rounds_played || 0,
    averageWinningResponseTime:
      typeof row.average_winning_response_ms === "number"
        ? row.average_winning_response_ms / 1000
        : 0,
    fastestWinningResponseTime:
      typeof row.fastest_winning_response_ms === "number"
        ? row.fastest_winning_response_ms / 1000
        : null,
    competitiveAnsweredQuestionIndex:
      typeof row.competitive_answered_question_index === "number"
        ? row.competitive_answered_question_index
        : -1,
    competitiveSelectedAnswer: row.competitive_selected_answer || null,
    competitiveAnswerWasCorrect:
      typeof row.competitive_answer_was_correct === "boolean"
        ? row.competitive_answer_was_correct
        : null,
    lobbyReady: Boolean(row.lobby_ready),
    isReady: Boolean(row.is_ready),
    presenceStatus:
      row.presence_status === "reconnecting" || row.presence_status === "left"
        ? row.presence_status
        : "connected",
    presenceUpdatedAt: row.presence_updated_at || row.joined_at,
    finishedAt: row.finished_at || null,
    leftAt: row.left_at || null,
    forfeitedAt: row.forfeited_at || null,
    resultStatus: row.result_status || "active",
  };
}
