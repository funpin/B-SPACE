import { useState, useCallback, useRef, useEffect } from 'react';
import {
  Room,
  RoomEvent,
  Track,
  Participant,
  RemoteParticipant,
  RemoteTrackPublication,
  RemoteAudioTrack,
  ConnectionState,
  ConnectionQuality,
  LocalAudioTrack,
  LocalTrackPublication,
  DisconnectReason,
  TrackEvent,
} from 'livekit-client';
import { getApiForOrigin, getChannelOrigin, getMyUserIdForOrigin, useSpaceStore } from '../stores/spaceStore';
import { homeIdentityOf } from '../utils/identity';
import { refreshStreamHostLimits, useStreamHostLimits } from '../utils/streamHostLimits';
import { wsSend } from './useWebSocket';
import { useVoiceStore, type CameraConfig, type VoiceConnectionQuality } from '../stores/voiceStore';
import { myRowForOrigin } from '../stores/authStore';
import { useUIStore } from '../stores/uiStore';
import type { User } from '@backspace/shared';
import { broadcastVoiceStatus, clearSpaceVoiceForDmCall } from '../utils/voice';
import {
  announceVoiceAttempt,
  classifyConnectFailure,
  startVoiceHeartbeat,
  stopVoiceHeartbeat,
  voiceAttemptCompleted,
  type ConnectStage,
} from '../utils/voiceLink';
import type { VoiceConnectFailureReason, VoiceConnectingEntry } from '@backspace/shared/src/voiceConnection';
import { isStreamParticipant, shareCarriersOf, sharerIdentityOf, streamQualityKey } from '../utils/streamParticipant';
import {
  applyNativeShareConfig, endNativeShareWithRoom, isNativeShareLive, resumeNativeShareAfterReconnect,
} from '../utils/nativeShare';
import { consumeIntentionalCameraOff, markIntentionalCameraOff, republishCameraWithConfig } from '../utils/voiceActions';
import { buildCameraOptions, forgetCallCodecs, isCameraH265Available, recordCallCodecs } from '../utils/camera';
import { dmCallChannelId, dmCallOrigin, dmCallRoomKey, voiceSessionOrigin } from '../utils/dmCall';
import { AudioManager } from '../audio/AudioManager';
import { SpeakingDetector } from '../audio/SpeakingDetector';
import {
  buildScreenShareOptions,
  applyOverdrive,
  scheduleScreenShareOverdrive,
  republishScreenShare,
  getRequestedPublishedScreenShareCodec,
  handleScreenShareUnpublished,
  handleScreenShareAudioUnpublished,
  settleScreenShareAfterReconnect,
  resolveNativeOverdrive,
  syncScreenShareAudio,
  applyCaptureLimits,
} from '../utils/screenShare';
import { parseStreamPointer, parseStreamPointerOverlay } from '../utils/streamPointerProtocol';
import { useStreamPointerStore } from '../stores/streamPointerStore';
import { encodeStreamWatch, parseShareSignal, parseStreamWatch, streamWatchFor, streamWatchKey } from '../utils/streamWatchProtocol';
import { StreamRepublishTracker } from '../utils/streamRepublish';
import { StreamResumeMemory, type RememberedStream } from '../utils/streamResume';
import { getMediaStreamTrack } from '../utils/livekitInternals';
import { deactivate as deactivateHwOverdrive } from '../utils/hwOverdrive';

let _activeRoom: Room | null = null;
/**
 * The republish state of each room's remote sharers. Keyed by the room so a
 * handler, a timer or `updateParticipants` always reaches the tracker of the
 * room it belongs to, never the one that happens to be current.
 */
const _republishTrackers = new WeakMap<Room, StreamRepublishTracker>();
/** The shares each room's viewer may watch again after a full reconnect (`StreamResumeMemory`). */
const _resumeMemories = new WeakMap<Room, StreamResumeMemory>();

/** Forget a room's per-sharer stream state: the room is being left. */
function clearRoomStreamState(room: Room): void {
  // A share the shell publishes into this call has no call to be in.
  endNativeShareWithRoom(room);
  _republishTrackers.get(room)?.clear();
  _resumeMemories.get(room)?.clear();
  useStreamPointerStore.getState().reset();
}
/**
 * Serialises screen-share / camera track updates.
 *
 * `republishScreenShare` clears the published-codec marker before it awaits the
 * swap. A second effect run landing inside that window reads no codec, decides
 * nothing changed, and skips the republish — so toggling the codec pill twice
 * quickly leaves what is actually published disagreeing with the UI until some
 * later config change happens to correct it. Chaining the runs keeps every read
 * of that marker outside the window where it is being rewritten.
 */
let _activeTrackUpdate: Promise<void> = Promise.resolve();

function toVoiceConnectionQuality(quality: ConnectionQuality): VoiceConnectionQuality {
  switch (quality) {
    case ConnectionQuality.Excellent: return 'excellent';
    case ConnectionQuality.Good: return 'good';
    case ConnectionQuality.Poor: return 'poor';
    case ConnectionQuality.Lost: return 'lost';
    case ConnectionQuality.Unknown: return 'unknown';
    default: return 'unknown';
  }
}

export function getActiveRoom(): Room | null {
  return _activeRoom;
}

export interface ParticipantInfo {
  identity: string;
  userId: string;
  username: string;
  homeUserId: string | null;
  isMuted: boolean;
  isDeafened: boolean;
  isCameraOn: boolean;
  isScreenSharing: boolean;
  /**
   * The share is published and its sharer's client says it has no picture
   * to send now: the native macOS shell pauses the track while the system
   * does not draw the shared window (minimized, in another of Stage
   * Manager's sets, on another desktop). The call's server keeps that, so
   * someone who joins later is told too. The tile says it in words: an
   * empty tile would read as a fault.
   */
  screenSharePaused?: boolean;
  isLocal: boolean;
  audioTrack: MediaStreamTrack | null;
  videoTrack: MediaStreamTrack | null;
  screenTrack: MediaStreamTrack | null;
  screenAudioTrack: MediaStreamTrack | null;
  lkVideoTrack: Track | null;   // LiveKit Track for attach/detach (adaptive stream)
  lkScreenTrack: Track | null;  // LiveKit Track for attach/detach (adaptive stream)
  cachedUser: User | null;   // Hydrated User from member lookup, carried forward across space switches
}

export interface UserTile {
  kind: 'user';
  key: string;                        // participant.identity
  participant: ParticipantInfo;
  videoTrack: MediaStreamTrack | null; // camera only
  audioTrack: MediaStreamTrack | null; // mic
  lkVideoTrack: Track | null;         // LiveKit Track for attach/detach
}

export interface StreamTile {
  kind: 'stream';
  key: string;                        // `${identity}:stream`
  participant: ParticipantInfo;
  screenTrack: MediaStreamTrack | null;
  screenAudioTrack: MediaStreamTrack | null;
  lkScreenTrack: Track | null;        // LiveKit Track for attach/detach
}

export type GridTile = UserTile | StreamTile;

export function deriveGridTiles(participants: ParticipantInfo[]): GridTile[] {
  const tiles: GridTile[] = [];
  for (const p of participants) {
    const hasLiveVideo = p.isCameraOn && p.videoTrack?.readyState === 'live';
    tiles.push({
      kind: 'user',
      key: p.identity,
      participant: p,
      videoTrack: hasLiveVideo ? p.videoTrack : null,
      audioTrack: p.audioTrack,
      lkVideoTrack: hasLiveVideo ? p.lkVideoTrack : null,
    });
    if (p.isScreenSharing) {
      tiles.push({
        kind: 'stream',
        key: `${p.identity}:stream`,
        participant: p,
        screenTrack: p.screenTrack,
        screenAudioTrack: p.screenAudioTrack,
        lkScreenTrack: p.lkScreenTrack,
      });
    }
  }
  return tiles;
}

/**
 * Subscribes to, or lets go of, the screen share of the user with
 * `targetIdentity`, wherever it is published: by the user's own participant
 * or by the user's stream participant (utils/streamParticipant).
 */
export function setStreamSubscription(room: Room | null, targetIdentity: string, subscribed: boolean) {
  if (!room) return;
  // One's own share, published by the shell: the picture for the local
  // tile, never the sound, which this machine is already playing.
  const own = targetIdentity === room.localParticipant.identity;
  for (const carrier of shareCarriersOf(room.remoteParticipants.values(), targetIdentity)) {
    carrier.trackPublications.forEach((pub) => {
      if (pub.source === Track.Source.ScreenShare || (pub.source === Track.Source.ScreenShareAudio && !(own && subscribed))) {
        (pub as RemoteTrackPublication).setSubscribed(subscribed);
      }
    });
  }
}

/** Whether the screen share of the user with `identity` is published now, by whichever participant carries it. */
function isSharePublished(room: Room, identity: string): boolean {
  return shareCarriersOf(room.remoteParticipants.values(), identity)
    .some((carrier) => [...carrier.trackPublications.values()].some((pub) => pub.source === Track.Source.ScreenShare));
}

export function setCameraSubscription(room: Room | null, targetIdentity: string, subscribed: boolean) {
  if (!room) return;
  const rp = room.remoteParticipants.get(targetIdentity);
  if (!rp) return;
  rp.trackPublications.forEach((pub) => {
    if (pub.source === Track.Source.Camera) {
      (pub as RemoteTrackPublication).setSubscribed(subscribed);
    }
  });
}

export function parseIdentity(identity: string): { userId: string; username: string } {
  const parts = identity.split(':');
  return { userId: parts[0] ?? identity, username: parts[1] ?? identity };
}

/**
 * The userId this client knows a LiveKit participant by. In a federated DM call
 * the identity carries the member's home id, which is resolved to the DM
 * member's local id; otherwise it is the identity's own id. `updateParticipants`
 * lists participants under it, and stream state (`watchingStreams`, stream
 * volume and mute) is keyed by it, since `StreamTile` watches by the listed id.
 * Reads only the DM membership, never the participant list, so it still
 * resolves while a participant who is leaving has already been dropped from it.
 */
function resolveParticipantUserId(identity: string): string {
  const rawId = parseIdentity(identity).userId;
  const activeDmCall = useVoiceStore.getState().activeDmCall;
  if (!activeDmCall) return rawId;
  const dmId = dmCallChannelId(activeDmCall);
  const dmChannel = dmId ? useSpaceStore.getState().dmChannels.find((d) => d.id === dmId) : undefined;
  // The identity names the member by their row id here or by their home id.
  const origin = dmId ? getChannelOrigin(dmId) : dmCallOrigin(activeDmCall);
  const match = dmChannel?.members.find((m) => m.id === rawId || homeIdentityOf(m, origin)?.userId === rawId);
  return match?.id ?? rawId;
}

/**
 * A remote screen share ended. When this viewer was watching it, the share is
 * remembered for a while with its volume and mute (`StreamResumeMemory`), in
 * case a full reconnect ended it.
 */
function rememberWatchedShare(memory: StreamResumeMemory, identity: string): void {
  const userId = resolveParticipantUserId(identity);
  const state = useVoiceStore.getState();
  if (!state.watchingStreams.has(userId)) return;
  memory.rememberEnded(identity, { volume: state.streamVolumes.get(userId), muted: state.streamMutes.get(userId) });
}

/**
 * Watch a remembered share again once it is published: the watch, its volume
 * and mute, the subscription, and the `stream_watch` ping that puts this
 * viewer back in the sharer's watcher set (a full reconnect on either side
 * dropped it there). No cue plays here: nobody clicked anything.
 */
function resumeRemoteStream(room: Room, identity: string, stream: RememberedStream): void {
  const userId = resolveParticipantUserId(identity);
  const state = useVoiceStore.getState();
  state.watchStream(userId);
  if (stream.volume !== undefined) state.setStreamVolume(userId, stream.volume);
  if (stream.muted !== undefined) state.setStreamMute(userId, stream.muted);
  setStreamSubscription(room, identity, true);
  room.localParticipant
    .publishData(encodeStreamWatch(streamWatchFor({ userId, identity }, true)), { reliable: true })
    .catch((err: unknown) => console.warn('[LiveKit] Could not tell the sharer the watch resumed:', err));
}

/** Resume the remembered share of `identity` when it is published now. */
function resumeIfPublished(room: Room, memory: StreamResumeMemory, identity: string): void {
  if (!isSharePublished(room, identity)) return;
  const stream = memory.takeOnPublication(identity);
  if (stream) resumeRemoteStream(room, identity, stream);
}

/** A remote screen share ended: drop the watch and the per-stream audio settings. */
export function endRemoteStream(identity: string): void {
  const userId = resolveParticipantUserId(identity);
  const state = useVoiceStore.getState();
  state.unwatchStream(userId);
  state.clearStreamVolume(userId);
  state.clearStreamMute(userId);
  // The share is over, and so is everyone's watching of it. Viewers drop their
  // own watch here without a ping, so without this the set would carry them
  // into the sharer's next share.
  state.clearStreamWatchers(identity);
  useStreamPointerStore.getState().clearSharer(identity);
}

/**
 * Tells a participant who just joined which shares this client is watching.
 * Watch pings are events, not state: a newcomer has heard none of them, and
 * would count nobody as watching until each viewer next toggles. Sent to the
 * newcomer alone, so nobody else's watcher set or sound cue is touched.
 */
export function announceWatchesTo(room: Room, newcomerIdentity: string): void {
  const state = useVoiceStore.getState();
  for (const p of state.participants) {
    if (p.isLocal || !p.isScreenSharing || !state.watchingStreams.has(p.userId)) continue;
    room.localParticipant
      .publishData(
        encodeStreamWatch(streamWatchFor({ userId: p.userId, identity: p.identity }, true)),
        { reliable: true, destinationIdentities: [newcomerIdentity] },
      )
      .catch(() => { });
  }
}

let _connectGeneration = 0;

/** Null-safe Room.disconnect() wrapper — lets the SDK tear down its own internals cleanly. */
function destroyRoom(room: Room | null): Promise<void> | void {
  if (!room) return;
  return room.disconnect();
}

/**
 * Ensures a fresh microphone track from the AudioManager pipeline is published
 * to the supplied room. If the existing publication is already current (live
 * MediaStreamTrack matching the latest AudioManager streamGeneration), this is
 * a no-op apart from un-muting. Otherwise the stale track is unpublished and a
 * cloned destination-node track is published in its place.
 *
 * Extracted from the syncMic effect so the input-track-loss recovery path can
 * call it directly — without relying on syncMic's React dep array catching a
 * change that never re-renders the hook.
 */
async function republishMicrophone(r: Room, lastMicGenRef: { current: number }): Promise<void> {
  const audioManager = AudioManager.getInstance();
  const currentGen = audioManager.getStreamGeneration();

  const micPub = r.localParticipant.getTrackPublications()
    .find(p => p.source === Track.Source.Microphone);

  if (micPub?.track) {
    // Track already published — check if it's still current
    if (micPub.track.mediaStreamTrack?.readyState === 'live' && lastMicGenRef.current === currentGen) {
      // Current and live — just unmute if needed
      if (micPub.isMuted) {
        await r.localParticipant.setMicrophoneEnabled(true);
      }
      return;
    }
    // Track is stale (device or constraint change) — replace it
    await r.localParticipant.unpublishTrack(micPub.track as LocalAudioTrack);
  }

  // Publish fresh track from AudioManager pipeline
  const audioTrack = audioManager.getFreshTrack();
  if (!audioTrack) return;

  console.log('[LiveKit] Publishing fresh microphone track (gen:', currentGen, ')');
  await r.localParticipant.publishTrack(audioTrack, {
    name: 'microphone',
    source: Track.Source.Microphone,
  });
  lastMicGenRef.current = currentGen;
}

/** The row this client shows for its own attempt to join a voice channel. */
let _ownAttempt: { channelId: string; userId: string } | null = null;

function clearOwnAttemptRow(): void {
  if (!_ownAttempt) return;
  useVoiceStore.getState().setVoiceConnecting(_ownAttempt.channelId, _ownAttempt.userId, 'idle');
  _ownAttempt = null;
}

/** End this client's attempt: its own row goes, and the instance is told. */
function endOwnAttempt(): void {
  clearOwnAttemptRow();
  announceVoiceAttempt(null, 'idle');
}

export function useLiveKit() {
  const [room, setRoom] = useState<Room | null>(null);
  const [isConnected, setIsConnected] = useState(false);
  const [isConnecting, setIsConnecting] = useState(false);
  const [connectionState, setConnectionState] = useState<ConnectionState>(ConnectionState.Disconnected);
  const [connectedChannelId, setConnectedChannelId] = useState<string | null>(null);
  const [connectionError, setConnectionError] = useState<string | null>(null);
  const roomRef = useRef<Room | null>(null);
  const connectedChannelRef = useRef<string | null>(null);
  const switchCameraGenRef = useRef(0);
  const republishCameraGenRef = useRef(0);
  const appliedCameraConfigRef = useRef<CameraConfig | null>(null);
  
  const isMuted = useVoiceStore((s) => s.isMuted);
  const isDeafened = useVoiceStore((s) => s.isDeafened);
  const isCameraOn = useVoiceStore((s) => s.isCameraOn);
  const cameraConfig = useVoiceStore((s) => s.cameraConfig);
  const isScreenSharing = useVoiceStore((s) => s.isScreenSharing);
  const screenShareConfig = useVoiceStore((s) => s.screenShareConfig);
  // The host's limits shape the effective config, so a document that arrives
  // after the share started must reach the running encoder too.
  const { limits: streamHostLimits } = useStreamHostLimits();
  const voiceUserStates = useVoiceStore((s) => s.voiceUserStates);
  const spaceMutedUserIds = useVoiceStore((s) => s.spaceMutedUserIds);
  const spaceDeafenedUserIds = useVoiceStore((s) => s.spaceDeafenedUserIds);
  const permissionMutedUserIds = useVoiceStore((s) => s.permissionMutedUserIds);
  const inputVolume = useVoiceStore((s) => s.inputVolume);
  const inputDeviceId = useVoiceStore((s) => s.inputDeviceId);
  const cameraDeviceId = useVoiceStore((s) => s.cameraDeviceId);
  const micPermissionDenied = useVoiceStore((s) => s.micPermissionDenied);
  const echoCancellation = useVoiceStore((s) => s.echoCancellation);
  const noiseSuppression = useVoiceStore((s) => s.noiseSuppression);
  const autoGainControl = useVoiceStore((s) => s.autoGainControl);
  const rnnoiseEnabled = useVoiceStore((s) => s.rnnoiseEnabled);

  const lastMicGenRef = useRef(0);

  const updateParticipants = useCallback(() => {
    const r = roomRef.current;
    if (!r) return;
    const republish = _republishTrackers.get(r);
    // The local share's lifecycle, owned by utils/screenShare: true from a
    // successful publish until the share stops, and so across a republish.
    const localShareLive = useVoiceStore.getState().isScreenSharing;

    // Carry-forward: snapshot previous participants for cachedUser preservation
    const prevParticipants = useVoiceStore.getState().participants;
    const prevCacheMap = new Map<string, User | null>();
    for (const prev of prevParticipants) {
      prevCacheMap.set(prev.identity, prev.cachedUser);
    }

    // A stream participant is never listed: its share is its owner's share
    // (utils/streamParticipant). One without its owner in the room is nobody.
    const streamParticipants = new Map<string, RemoteParticipant[]>();
    r.remoteParticipants.forEach((p) => {
      if (!isStreamParticipant(p)) return;
      const ownerIdentity = sharerIdentityOf(p);
      streamParticipants.set(ownerIdentity, [...(streamParticipants.get(ownerIdentity) ?? []), p]);
    });

    const allParticipants: ParticipantInfo[] = [];
    const processParticipant = (p: Participant, isLocal: boolean) => {
      if (!p.identity) return;
      const { username } = parseIdentity(p.identity);
      const userId = resolveParticipantUserId(p.identity);

      const memberMatch = useSpaceStore.getState().members.find(m => m.userId === userId);
      let cachedUser: User | null;
      let homeUserId: string | null;

      if (memberMatch) {
        // Fresh data available — use and update cache
        cachedUser = memberMatch.user as User;
        homeUserId = memberMatch.user.homeUserId ?? null;
      } else if (isLocal) {
        // Local user safety net: the user's row as the instance hosting the
        // call issues it, the origin `useVoiceParticipantMeta` reads it with.
        cachedUser = myRowForOrigin(voiceSessionOrigin(useVoiceStore.getState()));
        homeUserId = cachedUser?.homeUserId ?? null;
      } else {
        // Space switched — carry forward from previous cycle
        cachedUser = prevCacheMap.get(p.identity) ?? null;
        homeUserId = cachedUser?.homeUserId ?? null;
      }
      let audioTrack: MediaStreamTrack | null = null;
      let videoTrack: MediaStreamTrack | null = null;
      let screenTrack: MediaStreamTrack | null = null;
      let screenAudioTrack: MediaStreamTrack | null = null;
      let lkVideoTrack: Track | null = null;
      let lkScreenTrack: Track | null = null;
      let hasScreenSharePublication = false;
      let screenSharePaused = false;
      let hasCameraPublication = false;
      p.trackPublications.forEach((pub) => {
        // Detect screen share publication even if unsubscribed
        if (pub.source === Track.Source.ScreenShare) {
          hasScreenSharePublication = true;
          if (pub.isMuted) screenSharePaused = true;
        }
        // Detect camera publication even if unsubscribed (for unwatched cameras)
        if (pub.source === Track.Source.Camera) hasCameraPublication = true;

        const track = pub.track;
        if (!track) return;
        // Strict check: Track must be subscribed AND not muted to be considered "active"
        if (pub.isMuted) return;
        if (!isLocal && !pub.isSubscribed) return;

        const mt = track.mediaStreamTrack;
        if (!mt || mt.readyState !== 'live') return;

        if (pub.source === Track.Source.Microphone) audioTrack = mt;
        else if (pub.source === Track.Source.Camera && p.isCameraEnabled) { videoTrack = mt; lkVideoTrack = track; }
        else if (pub.source === Track.Source.ScreenShare) { screenTrack = mt; lkScreenTrack = track; }
        else if (pub.source === Track.Source.ScreenShareAudio) screenAudioTrack = mt;
      });
      // The share its stream participant publishes. It is a remote
      // participant for everyone, its owner's own client included, and a
      // share is all that is taken from it.
      for (const carrier of streamParticipants.get(p.identity) ?? []) {
        carrier.trackPublications.forEach((pub) => {
          if (pub.source === Track.Source.ScreenShare) {
            hasScreenSharePublication = true;
            if (pub.isMuted) screenSharePaused = true;
          }
          const track = pub.track;
          if (!track || pub.isMuted || !pub.isSubscribed) return;
          const mt = track.mediaStreamTrack;
          if (!mt || mt.readyState !== 'live') return;
          if (pub.source === Track.Source.ScreenShare) { screenTrack = mt; lkScreenTrack = track; }
          else if (pub.source === Track.Source.ScreenShareAudio) screenAudioTrack = mt;
        });
      }

      const userState = useVoiceStore.getState().voiceUserStates.get(userId);
      let isPartDeafened = false;
      let isPartMuted = !p.isMicrophoneEnabled;

      if (isLocal) {
        // Compute effective state: user intent || server enforcement
        const vs = useVoiceStore.getState();
        const cvId = vs.currentVoiceChannelId;
        const localOrigin = cvId ? getChannelOrigin(cvId) : '';
        const localMyId = cvId ? getMyUserIdForOrigin(localOrigin) : undefined;
        const localSpaceId = cvId ? useSpaceStore.getState().channelToSpaceMap.get(cvId) : null;
        const localKey = (localSpaceId && localMyId) ? `${localSpaceId}:${localMyId}` : '';
        isPartMuted = vs.isMuted || vs.spaceMutedUserIds.has(localKey) || vs.permissionMutedUserIds.has(localKey);
        isPartDeafened = vs.isDeafened || vs.spaceDeafenedUserIds.has(localKey);
      } else {
        isPartDeafened = userState?.isDeafened ?? useVoiceStore.getState().deafenedUserIds.has(userId);
        if (userState) isPartMuted = userState.isMuted;
      }

      allParticipants.push({
        identity: p.identity,
        userId,
        username,
        homeUserId,
        cachedUser,
        isMuted: isPartMuted,
        isDeafened: isPartDeafened,
        isCameraOn: hasCameraPublication && p.isCameraEnabled, // True even when unsubscribed
        // The share, not its current publication: a republish's gap between
        // two publications is not a share ending and starting again (no tile
        // loss, no stream_ended/started cue, no watcher reset). A remote share
        // is live while published (even unsubscribed) or bridged by its
        // sharer's announcement; our own is the lifecycle screenShare keeps.
        isScreenSharing: isLocal
          ? localShareLive || streamParticipants.has(p.identity) && hasScreenSharePublication
          : hasScreenSharePublication || (republish?.isBridging(p.identity) ?? false),
        screenSharePaused,
        isLocal,
        audioTrack,
        videoTrack,
        screenTrack,
        screenAudioTrack,
        lkVideoTrack,
        lkScreenTrack,
      });
    };
    processParticipant(r.localParticipant, true);
    r.remoteParticipants.forEach((p) => { if (!isStreamParticipant(p)) processParticipant(p, false); });
    useVoiceStore.getState().setParticipants(allParticipants);
    SpeakingDetector.getInstance().syncTracks(allParticipants);
  }, []);

  const handleDataReceived = useCallback((
    room: Room,
    payload: Uint8Array,
    participant: RemoteParticipant | undefined,
    republish: StreamRepublishTracker,
    resume: StreamResumeMemory,
  ) => {
    // A stream participant's token lets it send no data, and nothing it might
    // say is meant for a viewer: its owner's page speaks for the share.
    if (participant && isStreamParticipant(participant)) return;
    // Try the stream_watch protocol first (typed parser; returns null on non-matches).
    if (participant) {
      const sw = parseStreamWatch(payload);
      if (sw) {
        // Both sides of the watcher set are LiveKit identities: the sharer's
        // (the one string every client in the room shares, where its user id
        // is per instance) and the viewer's, so ParticipantDisconnected can
        // evict cleanly. An older viewer's ping is placed through the
        // participant it names by user id, or dropped when none matches.
        const sharerIdentity = streamWatchKey(sw, useVoiceStore.getState().participants);
        if (sharerIdentity) {
          useVoiceStore.getState().recordStreamWatch(sharerIdentity, participant.identity, sw.watching);
        }
        return;
      }
      const pointer = parseStreamPointer(payload);
      if (pointer) {
        // Keyed like the watcher set: the sharer's and the sender's LiveKit
        // identities, the two strings every client in the room agrees on.
        useStreamPointerStore.getState().record(
          pointer.target,
          participant.identity,
          pointer.x !== null && pointer.y !== null ? { x: pointer.x, y: pointer.y } : null,
          pointer.ping === true,
        );
        return;
      }
      const overlay = parseStreamPointerOverlay(payload);
      if (overlay) {
        // The sender is the sharer whose overlay this is.
        useStreamPointerStore.getState().setOverlayCaptured(participant.identity, overlay.captured);
        return;
      }
      const signal = parseShareSignal(payload);
      if (signal === 'stream_republish') {
        // The sender's next screen-share unpublish is a codec swap, not the end.
        republish.announce(participant.identity);
        return;
      }
      if (signal === 'stream_resume') {
        // The sender's full reconnect brought its share back.
        if (resume.resumeAnnounced(participant.identity)) resumeIfPublished(room, resume, participant.identity);
        return;
      }
      if (signal === 'stream_stop') {
        resume.stopAnnounced(participant.identity);
        return;
      }
    }
    try {
      const text = new TextDecoder().decode(payload);
      const msg = JSON.parse(text);
      if (msg.type === 'deafen' && participant) {
        const { userId } = parseIdentity(participant.identity);
        useVoiceStore.getState().setUserDeafened(userId, msg.deafened === true);
        updateParticipants();
      }
    } catch { }
  }, [updateParticipants]);

  // Handle Input Device & Mute Logic via AudioManager
  // Mute uses setMicrophoneEnabled(false) to keep the track published (silence frames)
  // instead of unpublishTrack() which tears down the WebRTC transport.
  // This preserves the Web Audio pipeline for future AudioWorklet nodes (e.g. RNNoise).
  useEffect(() => {
    const r = roomRef.current;
    if (!r || !isConnected) return;

    let cancelled = false;
    const isCurrentRoom = () => !cancelled && roomRef.current === r;

    // Compute effective mute/deafen: user intent || server enforcement
    const vs = useVoiceStore.getState();
    const cvId = vs.currentVoiceChannelId;
    const effOrigin = cvId ? getChannelOrigin(cvId) : '';
    const effMyId = cvId ? getMyUserIdForOrigin(effOrigin) : undefined;
    const effSpaceId = cvId ? useSpaceStore.getState().channelToSpaceMap.get(cvId) : null;
    const effKey = (effSpaceId && effMyId) ? `${effSpaceId}:${effMyId}` : '';
    const effectiveMuted = isMuted || spaceMutedUserIds.has(effKey) || permissionMutedUserIds.has(effKey);
    const effectiveDeafened = isDeafened || spaceDeafenedUserIds.has(effKey);

    const syncMic = async () => {
      try {
        if (!isCurrentRoom()) return;
        const audioManager = AudioManager.getInstance();

        // Sync voice processing settings to AudioManager
        audioManager.setVoiceProcessing({ echoCancellation, noiseSuppression, autoGainControl });
        await audioManager.setRnnoiseEnabled(rnnoiseEnabled);
        if (!isCurrentRoom()) return;

        const micPub = r.localParticipant.getTrackPublications()
          .find(p => p.source === Track.Source.Microphone);

        // Mic permission denied — user joined as a listener. Tear down any
        // stale publication (defensive: should not exist on first join, but
        // covers the edge where permission was revoked mid-call) and skip
        // the publish branch entirely. Re-attempt is gated behind the
        // `requestMicPermission` user-gesture path which clears the flag
        // and triggers this effect to re-run via its dep.
        if (micPermissionDenied) {
          if (micPub?.track) {
            await r.localParticipant.unpublishTrack(micPub.track as LocalAudioTrack).catch(() => {});
          }
          return;
        }

        // If effectively muted or deafened, mute the track in-place (keep it published)
        if (effectiveMuted || effectiveDeafened) {
          if (micPub?.track && !micPub.isMuted) {
            await r.localParticipant.setMicrophoneEnabled(false);
          }
          return;
        }

        // Not muted — ensure the AudioManager pipeline is on the right device
        // and at the right volume, then republish if the published track is
        // stale or missing.
        try {
          await audioManager.setInputDevice(inputDeviceId);
        } catch (err: any) {
          if (!isCurrentRoom()) return;
          // Late denial (e.g. iOS standalone PWA where the pre-arm in
          // `joinVoiceChannel` ran inside the gesture but the prompt is
          // delivered out-of-band; the user denies after `room.connect()`
          // has already succeeded). Promote to the listener-mode flag so
          // we don't loop forever trying to re-acquire.
          if (err?.name === 'NotAllowedError') {
            useVoiceStore.getState().setMicPermissionDenied(true);
            useUIStore.getState().addToast(
              'Microphone access denied. You joined as a listener — tap "Allow microphone" to grant access.',
              'warning',
            );
            return;
          }
          throw err;
        }
        if (!isCurrentRoom()) return;
        audioManager.setInputVolume(inputVolume);
        await republishMicrophone(r, lastMicGenRef);
      } catch (err) {
        console.error('[LiveKit] Failed to sync mic state:', err);
      }
    };

    syncMic();

    // Re-sync when AudioManager resumes
    const unsubscribeResume = AudioManager.getInstance().onResumed(() => {
      syncMic();
    });

    return () => {
      cancelled = true;
      unsubscribeResume();
    };
  }, [isMuted, isDeafened, spaceMutedUserIds, spaceDeafenedUserIds, permissionMutedUserIds, inputDeviceId, inputVolume, isConnected, echoCancellation, noiseSuppression, autoGainControl, rnnoiseEnabled, micPermissionDenied]);

  // Subscribe to upstream-input-track-end events from AudioManager whenever a
  // room is connected. The published mic track is a clone of a WebAudio
  // destination node and never ends on hardware loss; only the upstream
  // getUserMedia track does. AudioManager owns that signal — we react to it.
  useEffect(() => {
    if (!isConnected) return;
    const am = AudioManager.getInstance();
    const subscriberRoom = roomRef.current;

    const unsubscribe = am.onInputTrackEnded(async () => {
      // Room was replaced or torn down between event emission and handler run.
      if (roomRef.current !== subscriberRoom || !subscriberRoom) return;

      const deviceId = useVoiceStore.getState().inputDeviceId;
      let copy = 'Microphone could not be restored';

      try {
        // Probe is intentionally constraint-free — we want to know whether the
        // device is reachable, not whether full voice constraints succeed. Adding
        // constraints here would create probe-vs-acquire skew (probe might fail
        // for a constraint that AudioManager would have negotiated around).
        const probe = await navigator.mediaDevices.getUserMedia({
          audio: deviceId === 'default' ? true : { deviceId: { exact: deviceId } },
        });
        probe.getTracks().forEach(t => t.stop());

        // Probe succeeded — device is back. Re-acquire and force a republish.
        if (roomRef.current !== subscriberRoom) return;
        try {
          await am.setInputDevice(deviceId);
          if (roomRef.current !== subscriberRoom) return;
          await republishMicrophone(subscriberRoom, lastMicGenRef);
          return;
        } catch {
          // copy already holds 'Microphone could not be restored'
        }
      } catch (err: any) {
        if (err?.name === 'NotAllowedError') {
          copy = 'Microphone permission was revoked';
        } else if (err?.name === 'NotFoundError') {
          if (deviceId !== 'default') {
            // The configured device disappeared. Fall back to default — the
            // store update triggers syncMic via its dep array, which calls
            // republishMicrophone with the freshly acquired default stream.
            useVoiceStore.getState().setInputDevice('default');
            copy = 'Microphone disconnected — switched to system default';
          } else {
            copy = 'Microphone disconnected';
          }
        } else {
          copy = 'Microphone could not be restored';
        }
      }

      if (roomRef.current !== subscriberRoom) return;
      useUIStore.getState().addToast(copy, 'warning');
    });

    return () => { unsubscribe(); };
  }, [isConnected]);

  // Hot-swap the camera source when cameraDeviceId changes mid-call.
  // Compares against the published track's actual deviceId (getSettings().deviceId)
  // rather than a memoised previous store value, so the null → explicit-same-device
  // transition is a correct no-op.
  useEffect(() => {
    const r = roomRef.current;
    if (!r || !isConnected || !isCameraOn) return;

    const camPub = r.localParticipant.getTrackPublications()
      .find(p => p.source === Track.Source.Camera);
    if (!camPub?.track) return;

    const currentDeviceId = camPub.track.mediaStreamTrack?.getSettings().deviceId;
    const target = cameraDeviceId;

    if (target === null) return;            // "Auto" never force-switches a live publication
    if (currentDeviceId === target) return; // already on target

    const myGen = ++switchCameraGenRef.current;

    // Race semantics: if the effect re-fires while this IIFE is in flight
    // (rapid dropdown changes), the newer firing will increment the gen.
    // This IIFE's catch then no-ops its store rollback — the newer attempt
    // owns the canonical store state.
    (async () => {
      const prev = currentDeviceId ?? null;
      try {
        await r.switchActiveDevice('videoinput', target);
      } catch (err) {
        console.error('[LiveKit] Camera hot-swap failed:', err);
        // A newer device-switch attempt has superseded ours. Don't write stale
        // rollback state; let the newer attempt's outcome stand.
        if (myGen !== switchCameraGenRef.current) {
          useUIStore.getState().addToast('Could not switch camera', 'warning');
          return;
        }
        const stillLive = camPub.track?.mediaStreamTrack?.readyState === 'live';
        if (stillLive && prev) {
          useVoiceStore.getState().setCameraDeviceId(prev);
        } else if (stillLive) {
          useVoiceStore.getState().setCameraDeviceId(null);
        } else {
          // Track is dead — disable the camera entirely. Mark the flag now to
          // suppress the already-queued `ended` event on the dead track.
          markIntentionalCameraOff();
          // Re-mark immediately before the disable: LiveKit may synthesize a
          // second `ended` event during teardown, and the flag is consumed once.
          // markIntentionalCameraOff is idempotent.
          markIntentionalCameraOff();
          await r.localParticipant.setCameraEnabled(false).catch(() => {});
          useVoiceStore.setState({ isCameraOn: false });
          broadcastVoiceStatus();
        }
        useUIStore.getState().addToast('Could not switch camera', 'warning');
      }
    })();
  }, [cameraDeviceId, isCameraOn, isConnected]);

  // Republish the live camera track when max resolution, FPS, or codec changes.
  // Initial false → true enable records the config without republishing.
  useEffect(() => {
    const r = roomRef.current;
    if (!r || !isConnected || !isCameraOn) {
      appliedCameraConfigRef.current = null;
      return;
    }
    const prev = appliedCameraConfigRef.current;
    if (!prev) {
      appliedCameraConfigRef.current = { ...cameraConfig };
      return;
    }
    if (
      prev.height === cameraConfig.height
      && prev.fps === cameraConfig.fps
      && prev.codec === cameraConfig.codec
    ) {
      return;
    }
    appliedCameraConfigRef.current = { ...cameraConfig };
    const myGen = ++republishCameraGenRef.current;
    void (async () => {
      if (roomRef.current !== r || myGen !== republishCameraGenRef.current) return;
      await republishCameraWithConfig(r, prev);
      if (roomRef.current === r && myGen === republishCameraGenRef.current) {
        appliedCameraConfigRef.current = { ...useVoiceStore.getState().cameraConfig };
      }
    })();
  }, [cameraConfig, isCameraOn, isConnected]);

  const connect = useCallback(async (channelId: string, isDm?: boolean) => {
    // This client's own attempt to join a voice channel, shown in its own
    // list at once and told to the channel's instance. DM calls have their
    // own call screens and take no part in it.
    const noteAttempt = (state: VoiceConnectingEntry['state'], reason?: VoiceConnectFailureReason) => {
      if (isDm) return;
      const myId = getMyUserIdForOrigin(getChannelOrigin(channelId));
      if (myId) {
        useVoiceStore.getState().setVoiceConnecting(channelId, myId, state, reason);
        _ownAttempt = { channelId, userId: myId };
      }
      announceVoiceAttempt(channelId, state, reason);
    };
    const storedId = isDm ? `dm-${channelId}` : channelId;
    if (connectedChannelRef.current === storedId && roomRef.current?.state === ConnectionState.Connected) return;

    // Entering a DM call: drop any space voice channel we're still "in" on the
    // client. Done synchronously (before any await) so the sidebar updates
    // immediately. See clearSpaceVoiceForDmCall for why currentVoiceChannelId
    // must be cleared here — otherwise the DM call's participants render against
    // the old space channel and we appear to still be sitting in it.
    if (isDm) clearSpaceVoiceForDmCall();

    // Register voice state with the WS server after LiveKit connects (not for DM calls)
    const registerWithServer = () => {
      if (isDm) return;
      const origin = getChannelOrigin(channelId);
      wsSend({ type: 'voice_join', channelId }, origin);
      // The join ends the attempt on the instance; end it here as well.
      voiceAttemptCompleted();
      clearOwnAttemptRow();
      broadcastVoiceStatus(origin);
      startVoiceHeartbeat(origin);
    };
    const gen = ++_connectGeneration;

    // Ensure AudioContext is created and resumed before tracks arrive
    await AudioManager.getInstance().resumeContext();
    if (gen !== _connectGeneration) return;

    // 1. Reset state immediately to reflect "Loading/Switching" in UI
    SpeakingDetector.getInstance().clear();
    setRoom(null);
    useVoiceStore.getState().setParticipants([]);
    useVoiceStore.getState().setSpeakingParticipants(new Set());
    // Camera and screen share belong to the room being left: nothing of either
    // is published in the next one until the user starts it there.
    useVoiceStore.setState({ isCameraOn: false, isScreenSharing: false });
    setIsConnected(false);
    setIsConnecting(true);
    setConnectionState(ConnectionState.Connecting);
    useVoiceStore.getState().setVoiceConnectionStatus('connecting');
    // Whatever attempt came before is over; the one for this channel starts.
    stopVoiceHeartbeat();
    endOwnAttempt();
    noteAttempt('connecting');
    setConnectionError(null);
    setConnectedChannelId(null); // Clear this so AppLayout knows we are transitioning

    useVoiceStore.getState().setConnectionError(null);
    useVoiceStore.getState().setIsLiveKitConnected(false);
    useVoiceStore.getState().setConnectionQuality('unknown');

    // 2. Strictly disconnect previous room (Local Ref OR Global Ref)
    // This handles cases where AppLayout might have remounted, losing roomRef but leaving _activeRoom alive.
    const roomToDisconnect = roomRef.current || _activeRoom;
    
    if (roomToDisconnect) {
      // A channel switch retains pre-armed capture. Ignore the old room's
      // terminal events before starting asynchronous SDK teardown.
      roomRef.current = null;
      _activeRoom = null;
      clearRoomStreamState(roomToDisconnect);
      try {
        console.log('[LiveKit] Destroying previous room:', roomToDisconnect.name);
        await destroyRoom(roomToDisconnect);
      } catch (err) {
        console.warn('Error disconnecting from previous room:', err);
      }
    }
    if (gen !== _connectGeneration) return;
    
    // Where the attempt is, for naming the reason if it fails.
    let stage: ConnectStage = 'token';
    try {
      let token: string;
      let url: string;
      // The instance that issues the token hosts the LiveKit room, so its
      // streaming limits are the ones a screen share here obeys. Null when the
      // token was relayed from a host this client has no session with.
      let hostOrigin: string | null;
      // Whether that instance issues stream tokens, and for what.
      let streamTokenSource: { origin: string; channelId: string; isDm: boolean; url: string } | null = null;

      // A call hosted on another instance connects with the credentials its
      // ring brought, once, and only for the call they came with.
      const { activeDmCall } = useVoiceStore.getState();
      const credentials = isDm && activeDmCall && dmCallRoomKey(activeDmCall) === channelId
        ? activeDmCall.livekit
        : null;
      if (activeDmCall && credentials) {
        token = credentials.token;
        url = credentials.url;
        hostOrigin = null;
        useVoiceStore.setState({ activeDmCall: { ...activeDmCall, livekit: null } });
      } else {
        hostOrigin = getChannelOrigin(channelId);
        const client = getApiForOrigin(hostOrigin);
        const resp = isDm ? await client.livekit.dmToken(channelId) : await client.livekit.token(channelId);
        token = resp.token;
        url = resp.url;
        if (resp.streamTokens === true) {
          streamTokenSource = { origin: hostOrigin, channelId, isDm: isDm === true, url: resp.url };
        }
      }
      if (gen !== _connectGeneration) return;
      stage = 'room';
      forgetCallCodecs();
      useVoiceStore.setState({ livekitHostOrigin: hostOrigin, streamTokenSource });
      // Refreshed per join; home's document arrives with every home `ready`.
      if (hostOrigin) void refreshStreamHostLimits(hostOrigin);
      const newRoom = new Room({ adaptiveStream: true, dynacast: true, publishDefaults: { videoCodec: 'h264', simulcast: true, backupCodec: false } });
      roomRef.current = newRoom;
      // This room's own tracker. Its handlers use it directly, and act only
      // while the room is current: a replaced room's late events belong to
      // nothing the user still sees.
      const republish = new StreamRepublishTracker((identity) => {
        // The announced republish never produced a new track: the share ended.
        if (roomRef.current !== newRoom) return;
        endRemoteStream(identity);
        updateParticipants();
      });
      _republishTrackers.set(newRoom, republish);
      const resume = new StreamResumeMemory();
      _resumeMemories.set(newRoom, resume);
      // Set when the room goes Reconnecting, which is a full reconnect: a
      // signal resume only goes SignalReconnecting.
      let fullReconnect = false;
      let initialConnectPending = true;

      const isCurrent = () => roomRef.current === newRoom;
      const guardedUpdate = () => { if (isCurrent()) updateParticipants(); };
      newRoom.on(RoomEvent.ParticipantConnected, (participant) => {
        guardedUpdate();
        // A stream participant hears nothing: there is nobody to tell.
        if (isStreamParticipant(participant)) return;
        announceWatchesTo(newRoom, participant.identity);
        // Notify new participant of our effective deafen state
        const vsConn = useVoiceStore.getState();
        const cvIdConn = vsConn.currentVoiceChannelId;
        const connOrigin = cvIdConn ? getChannelOrigin(cvIdConn) : '';
        const connMyId = cvIdConn ? getMyUserIdForOrigin(connOrigin) : undefined;
        const connSpaceId = cvIdConn ? useSpaceStore.getState().channelToSpaceMap.get(cvIdConn) : null;
        const connKey = (connSpaceId && connMyId) ? `${connSpaceId}:${connMyId}` : '';
        const effDeaf = vsConn.isDeafened || vsConn.spaceDeafenedUserIds.has(connKey);
        if (effDeaf) {
          const encoder = new TextEncoder();
          newRoom.localParticipant.publishData(
            encoder.encode(JSON.stringify({ type: 'deafen', deafened: true })),
            { reliable: true }
          ).catch(() => { });
        }
      });
      newRoom.on(RoomEvent.ParticipantDisconnected, (participant: RemoteParticipant) => {
        // Left between a republish's two publications: its share ends with it.
        const sharerIdentity = sharerIdentityOf(participant);
        const bridgedShareEnded = republish.cancel(sharerIdentity);
        if (!isCurrent()) return;
        if (isStreamParticipant(participant)) {
          // Not a person leaving: no viewer, no pointer and no voice status
          // goes with it. Its publications ended the share as they were
          // removed; only a share bridged across a republish is left to end.
          if (bridgedShareEnded) {
            rememberWatchedShare(resume, sharerIdentity);
            endRemoteStream(sharerIdentity);
          }
          updateParticipants();
          return;
        }
        // While the room is not Connected the leave may be this room's own
        // full reconnect dropping every participant (Room.handleRestarting),
        // so a viewer stays in the watcher set. Every return to Connected
        // keeps only the viewers present then (`retainWatchers` below), which
        // also catches a viewer that really left in that window.
        if (newRoom.state === ConnectionState.Connected) {
          useVoiceStore.getState().evictWatcher(participant.identity);
        }
        useStreamPointerStore.getState().clearSender(participant.identity);
        // A sharer who left takes its overlay state with it.
        useStreamPointerStore.getState().setOverlayCaptured(participant.identity, false);
        // A share its stream participant goes on publishing has no owner on
        // the list any more: for this viewer it is over, like a share that
        // left with its sharer.
        if (bridgedShareEnded || isSharePublished(newRoom, participant.identity)) {
          rememberWatchedShare(resume, participant.identity);
          endRemoteStream(participant.identity);
        }
        updateParticipants();
        // Clean up stale WS-based voice status for the departed participant
        const { userId } = parseIdentity(participant.identity);
        useVoiceStore.getState().clearVoiceUserStatus(userId);
      });
      newRoom.on(RoomEvent.TrackSubscribed, (track, publication, participant) => {
        // LiveKit auto-attaches a hidden <audio> element for subscribed audio tracks.
        // GlobalAudioRenderer is the sole audio playback path with volume/attenuation/boost.
        // Detach LiveKit's internal element to prevent double-playback.
        if (track.kind === Track.Kind.Audio) {
          (track as RemoteAudioTrack).detach();
        }
        guardedUpdate();
      });
      newRoom.on(RoomEvent.TrackUnsubscribed, (track) => {
        if (track.kind === Track.Kind.Audio) {
          (track as RemoteAudioTrack).detach();
        }
        guardedUpdate();
      });
      newRoom.on(RoomEvent.LocalTrackPublished, (publication: LocalTrackPublication) => {
        if (publication.source === Track.Source.ScreenShare) {
          const { userId } = parseIdentity(newRoom.localParticipant.identity);
          useVoiceStore.getState().watchStream(userId);
          publication.track?.on(TrackEvent.Restarted, () => {
            scheduleScreenShareOverdrive(newRoom);
          });
        }
        if (publication.source === Track.Source.Camera) {
          const camOpts = buildCameraOptions(useVoiceStore.getState().cameraConfig, isCameraH265Available());
          void applyOverdrive(newRoom, Track.Source.Camera, camOpts.overdrive).catch(() => {});
          const mst = publication.track?.mediaStreamTrack;
          if (mst) {
            // Replace any prior listener — on a re-publish the underlying track is new.
            mst.onended = async () => {
              // User-initiated camera-off → skip the probe + toast entirely.
              if (consumeIntentionalCameraOff()) return;
              // Room is tearing down or has been replaced → skip.
              if (roomRef.current !== newRoom) return;

              // Re-probe getUserMedia to distinguish hardware unplug from
              // OS-level permission revoke. Keep the probe short and tolerant.
              const deviceId = useVoiceStore.getState().cameraDeviceId;
              let copy = 'Camera unavailable';
              try {
                const probe = await navigator.mediaDevices.getUserMedia({
                  video: deviceId ? { deviceId: { exact: deviceId } } : true,
                });
                probe.getTracks().forEach(t => t.stop());
                // Probe succeeded — reason is unknown; keep generic copy.
              } catch (err: any) {
                if (err?.name === 'NotAllowedError') copy = 'Camera permission was revoked';
                else if (err?.name === 'NotFoundError') copy = 'Camera disconnected';
                // Any other error → keep generic copy.
              }

              // The probe is async and may have taken time (especially if the
              // browser surfaced a permission prompt). If the user disconnected
              // while the probe was in flight, `roomRef.current` is no longer
              // `newRoom` — silently no-op so we don't mutate state or surface
              // a toast for a session the user has already left.
              if (roomRef.current !== newRoom) return;

              // Tear down camera state via the unified path. Mark intentional so
              // the disable's own track-end doesn't recurse into this handler.
              markIntentionalCameraOff();
              await roomRef.current.localParticipant.setCameraEnabled(false).catch(() => {});
              useVoiceStore.setState({ isCameraOn: false });
              broadcastVoiceStatus();
              useUIStore.getState().addToast(copy, 'warning');
            };
          }
        }
        // NOTE: Microphone track-loss is handled at the AudioManager layer via
        // `onInputTrackEnded`, NOT here. The published mic track is a clone of
        // a WebAudio destination node and does not end on hardware loss — only
        // the upstream getUserMedia track does. See the `useEffect` that
        // subscribes to `AudioManager.onInputTrackEnded` above.
        guardedUpdate();
      });
      newRoom.on(RoomEvent.LocalTrackUnpublished, (publication: LocalTrackPublication) => {
        if (publication.source === Track.Source.ScreenShare) {
          // screenShare decides whether the share is over: a stop (ours, the
          // OS stop bar, the source ending) or a republish of the same share
          // (a codec change, a full reconnect). Only an end drops our own
          // stream from the watched set; a republish keeps it, or the local
          // tile would flicker until LocalTrackPublished puts it back.
          if (handleScreenShareUnpublished(newRoom)) {
            const { userId } = parseIdentity(newRoom.localParticipant.identity);
            useVoiceStore.getState().unwatchStream(userId);
          }
        }
        if (publication.source === Track.Source.ScreenShareAudio) {
          handleScreenShareAudioUnpublished(newRoom);
        }
        guardedUpdate();
      });
      newRoom.on(RoomEvent.TrackMuted, guardedUpdate);
      newRoom.on(RoomEvent.TrackUnmuted, guardedUpdate);
      newRoom.on(RoomEvent.ParticipantMetadataChanged, guardedUpdate);
      newRoom.on(RoomEvent.TrackPublished, (publication: RemoteTrackPublication, participant: RemoteParticipant) => {
        if (!isCurrent()) return;
        // The share is its owner's, whoever publishes it.
        const sharerIdentity = sharerIdentityOf(participant);
        if (
          publication.source !== Track.Source.ScreenShare &&
          publication.source !== Track.Source.ScreenShareAudio
        ) {
          // A stream participant's token allows a share and nothing else;
          // anything else under its name is not a voice or a camera of anyone.
          if (!isStreamParticipant(participant)) publication.setSubscribed(true);
        } else if (sharerIdentity === newRoom.localParticipant.identity) {
          // This client's own share, published by its shell: the local tile
          // shows what viewers get, so the picture is subscribed to like
          // any share that is watched. Its sound is what this Mac already
          // plays, and is not fetched back.
          if (publication.source === Track.Source.ScreenShare) {
            useVoiceStore.getState().watchStream(resolveParticipantUserId(sharerIdentity));
            publication.setSubscribed(true);
          }
        } else if (publication.source === Track.Source.ScreenShareAudio) {
          // Stream tracks follow the watch state, and the watch click only
          // subscribed what was published then. System Audio can be turned on
          // mid-stream, so audio arriving for a stream being watched joins it.
          if (useVoiceStore.getState().watchingStreams.has(resolveParticipantUserId(sharerIdentity))) {
            publication.setSubscribed(true);
          }
        } else if (republish.completeWithPublication(sharerIdentity)) {
          // The new track of an announced republish: a viewer who was watching
          // keeps watching without clicking Watch again. Its audio, published
          // after the video, is picked up by the branch above.
          if (useVoiceStore.getState().watchingStreams.has(resolveParticipantUserId(sharerIdentity))) {
            publication.setSubscribed(true);
          }
        } else {
          // A share this viewer watched before a full reconnect, back.
          const stream = resume.takeOnPublication(sharerIdentity);
          if (stream) resumeRemoteStream(newRoom, sharerIdentity, stream);
        }
        updateParticipants();
      });
      newRoom.on(RoomEvent.TrackUnpublished, (publication: RemoteTrackPublication, participant: RemoteParticipant) => {
        if (!isCurrent()) return;
        // An announced republish keeps the watch and the stream's audio
        // settings for the next publication; anything else ends the share.
        const sharerIdentity = sharerIdentityOf(participant);
        if (
          publication.source === Track.Source.ScreenShare
          && !republish.bridgeRemoval(sharerIdentity)
        ) {
          rememberWatchedShare(resume, sharerIdentity);
          endRemoteStream(sharerIdentity);
        }
        updateParticipants();
      });
      newRoom.on(RoomEvent.DataReceived, (payload: Uint8Array, participant?: RemoteParticipant) => {
        if (isCurrent()) handleDataReceived(newRoom, payload, participant, republish, resume);
      });
      newRoom.on(RoomEvent.ConnectionQualityChanged, (quality: ConnectionQuality, participant: Participant) => {
        const normalizedQuality = toVoiceConnectionQuality(quality);
        // A stream participant's connection is the share's, kept next to its
        // owner's own, which is the voice's.
        const qualityKey = isStreamParticipant(participant)
          ? streamQualityKey(sharerIdentityOf(participant))
          : participant.identity;
        useVoiceStore.getState().setConnectionQuality(normalizedQuality, qualityKey);
        if (participant.identity === newRoom.localParticipant.identity) {
          useVoiceStore.getState().setConnectionQuality(normalizedQuality);
        }
      });
      newRoom.on(RoomEvent.SignalReconnecting, () => {
        if (roomRef.current === newRoom) {
          useVoiceStore.getState().setVoiceConnectionStatus('reconnecting');
        }
      });
      newRoom.on(RoomEvent.ConnectionStateChanged, (state) => {
        if (roomRef.current === newRoom) {
          setConnectionState(state);
          const connected = state === ConnectionState.Connected;
          const connecting = state === ConnectionState.Connecting || state === ConnectionState.Reconnecting;

          setIsConnected(connected);
          setIsConnecting(connecting);

          // One update, so no subscriber sees the room disconnected but not
          // yet reconnecting (SoundController would play a leave). Both kinds
          // of reconnect count: a signal resume and a full reconnect.
          const reconnecting = state === ConnectionState.Reconnecting || state === ConnectionState.SignalReconnecting;
          useVoiceStore.setState({
            isLiveKitConnected: connected,
            voiceConnectionStatus: connected ? 'connected' : reconnecting ? 'reconnecting' : 'connecting',
          });

          if (state === ConnectionState.Reconnecting) {
            fullReconnect = true;
            resume.hold();
          }

          if (connected) {
            // A full reconnect republished every local track: the share goes
            // on if its publication came back, and ends here if not.
            settleScreenShareAfterReconnect(newRoom);
            // A share the shell publishes never stopped, and viewers for whom
            // this participant left saw it end: they are told it is back.
            if (fullReconnect) resumeNativeShareAfterReconnect(newRoom);
            // Viewers kept while the room was not Connected stay only if they
            // are here. A signal resume counts too: its signal is live again
            // (SignalResumed) before the room is Connected (Resumed, after the
            // ICE restart), so a viewer can really leave in between.
            useVoiceStore.getState().retainWatchers(new Set(newRoom.remoteParticipants.keys()));
            if (fullReconnect) {
              fullReconnect = false;
              // The shares this viewer was watching come back as they are
              // published again (the rest through TrackPublished).
              for (const identity of resume.selfReconnected()) resumeIfPublished(newRoom, resume, identity);
            }
            // On LiveKit reconnect, re-register with WS server (server may have restarted)
            if (connectedChannelRef.current) {
              registerWithServer();
            }
            updateParticipants();
            if (useVoiceStore.getState().isScreenSharing) {
              scheduleScreenShareOverdrive(newRoom);
            }
          }
        }
      });
      newRoom.on(RoomEvent.Disconnected, (reason?: DisconnectReason) => {
        // A full reconnect that gave up: a share it had withdrawn ends here.
        settleScreenShareAfterReconnect(newRoom);
        endNativeShareWithRoom(newRoom);
        if (roomRef.current !== newRoom) return;
        republish.clear();
        resume.clear();
        // The SDK emits Disconnected before rejecting an initial connect.
        // Keep that attempt current so its catch can report the failure.
        if (!initialConnectPending) _connectGeneration++;
        stopVoiceHeartbeat();
        AudioManager.getInstance().releaseInputStream();
        SpeakingDetector.getInstance().clear();
        setConnectionState(ConnectionState.Disconnected);
        setIsConnecting(false);
        setConnectedChannelId(null);
        forgetCallCodecs();
        roomRef.current = null; _activeRoom = null; setIsConnected(false); setRoom(null);
        // Batch participants + connected into one setState to prevent SoundController
        // from seeing intermediate states (e.g., participants empty but still "connected"
        // → triggers user_leave sound before the disconnect sound).
        useVoiceStore.getState().setSpeakingParticipants(new Set());
        useVoiceStore.setState({ participants: [], isLiveKitConnected: false });
        useVoiceStore.getState().setVoiceConnectionStatus('disconnected');

        // Semantic terminal reasons must never auto-retry. An exhausted network
        // reconnect keeps voice intent so VoiceControls can offer a user retry.
        const terminal = reason === DisconnectReason.DUPLICATE_IDENTITY
          || reason === DisconnectReason.PARTICIPANT_REMOVED
          || reason === DisconnectReason.ROOM_DELETED;
        if (terminal) {
          useVoiceStore.getState().handleForceDisconnect();
        } else if (reason !== DisconnectReason.CLIENT_INITIATED) {
          setConnectionError('network_disconnect');
          useVoiceStore.getState().setConnectionError('network_disconnect');
        }
      });

      await newRoom.connect(url, token, { autoSubscribe: false });
      initialConnectPending = false;
      if (gen !== _connectGeneration) { destroyRoom(newRoom); return; }
      _activeRoom = newRoom;
      recordCallCodecs(newRoom);
      connectedChannelRef.current = storedId;
      setConnectedChannelId(storedId);
      setRoom(newRoom);
      setIsConnected(true);
      useVoiceStore.getState().setIsLiveKitConnected(true);
      useVoiceStore.getState().setVoiceConnectionStatus('connected');

      // Tell WS server we're in the voice channel now that LiveKit is connected
      registerWithServer();

      updateParticipants();

      // Subscribe to non-screen-share tracks from existing participants (safety net)
      newRoom.remoteParticipants.forEach((rp) => {
        if (isStreamParticipant(rp)) return;
        rp.trackPublications.forEach((pub) => {
          if (
            pub.source !== Track.Source.ScreenShare &&
            pub.source !== Track.Source.ScreenShareAudio
          ) {
            (pub as RemoteTrackPublication).setSubscribed(true);
          }
        });
      });

      // Initial mute state check
      const { isDeafened: wasDeafened } = useVoiceStore.getState();

      if (wasDeafened) {
        newRoom.remoteParticipants.forEach((p) => p.setVolume(0));
      }
      
      updateParticipants();
    } catch (err) {
      if (gen === _connectGeneration) {
        AudioManager.getInstance().releaseInputStream();
        if (isDm) {
          setConnectionError('connect_failed');
          useVoiceStore.getState().leaveVoice();
          useVoiceStore.getState().setConnectionError('connect_failed');
        } else {
          // The user asked to be in this channel and is not: keep that
          // intent, as an exhausted reconnect does, so the voice panel stays
          // with the reason and a Retry. Leaving here would close the panel
          // before it could say anything.
          const reason = classifyConnectFailure(err, stage);
          console.warn(`[LiveKit] Could not connect (${reason}):`, err);
          noteAttempt('failed', reason);
          setConnectionError(reason);
          useVoiceStore.getState().setVoiceConnectionStatus('disconnected');
          useVoiceStore.getState().setConnectionError(reason);
        }
      }
    }
    finally { if (gen === _connectGeneration) setIsConnecting(false); }
  }, [updateParticipants, handleDataReceived]);

  const disconnect = useCallback(async () => {
    const gen = ++_connectGeneration;
    // Release before SDK teardown, even if token fetching has not made a Room
    // yet. A late teardown must never stop a subsequent call's fresh capture.
    AudioManager.getInstance().releaseInputStream();
    SpeakingDetector.getInstance().clear();
    deactivateHwOverdrive();
    stopVoiceHeartbeat();
    endOwnAttempt();
    connectedChannelRef.current = null;
    setConnectedChannelId(null);
    if (roomRef.current) {
      // Null out roomRef BEFORE destroying so that guardedUpdate() skips
      // during teardown. Without this, ParticipantDisconnected events fire
      // before RoomEvent.Disconnected, calling updateParticipants while
      // isLiveKitConnected is still true — SoundController plays user_leave
      // for departing participants alongside the disconnect sound.
      const roomToDestroy = roomRef.current;
      roomRef.current = null;
      _activeRoom = null;
      clearRoomStreamState(roomToDestroy);
      await destroyRoom(roomToDestroy);
      if (gen !== _connectGeneration) return;
    }
    setRoom(null);
    setIsConnected(false);
    setIsConnecting(false);
    setConnectionState(ConnectionState.Disconnected);
    useVoiceStore.getState().setVoiceConnectionStatus('disconnected');
    useVoiceStore.getState().setSpeakingParticipants(new Set());
    useVoiceStore.setState({ participants: [], isLiveKitConnected: false });
  }, []);

  const toggleMic = useCallback(async () => { 
    await AudioManager.getInstance().resumeContext();
    useVoiceStore.getState().toggleMic();
  }, []);

  useEffect(() => {
    updateParticipants();
  }, [voiceUserStates, isMuted, isDeafened, isScreenSharing, spaceMutedUserIds, spaceDeafenedUserIds, permissionMutedUserIds, updateParticipants]);

  // The two connection troubles this client knows about itself travel with
  // its voice status, so the others in the channel see them. The status goes
  // out again whenever either changes; it is a no-op outside a voice session.
  const isVoiceReconnecting = useVoiceStore((s) => s.voiceConnectionStatus === 'reconnecting');
  useEffect(() => {
    broadcastVoiceStatus();
  }, [isVoiceReconnecting, micPermissionDenied]);

  useEffect(() => {
    if (!room) return;
    // Superseded by a newer run (config changed again, or the room went away)
    // while this one was still queued behind an in-flight update.
    let superseded = false;
    const updateActiveTracks = async () => {
      if (superseded) return;
      if (isScreenSharing && isNativeShareLive()) {
        // The shell publishes this share: it is told what changed, and the
        // page has no track to touch.
        await applyNativeShareConfig(screenShareConfig, buildScreenShareOptions(screenShareConfig));
      } else if (isScreenSharing) {
        // System Audio first: a toggle change publishes or withdraws only the
        // audio track, never the video.
        await syncScreenShareAudio(room);
        const opts = buildScreenShareOptions(screenShareConfig);
        // Codec changed mid-stream — the codec is baked into SDP negotiation,
        // so republish the same track under the new options (no re-capture).
        const publishedCodec = getRequestedPublishedScreenShareCodec();
        if (publishedCodec && publishedCodec !== opts.publish.videoCodec) {
          await republishScreenShare(room);
          return;
        }

        const screenPub = room.localParticipant.getTrackPublications().find(p => p.source === Track.Source.ScreenShare);
        if (screenPub?.videoTrack) {
          const mediaTrack = getMediaStreamTrack(screenPub.videoTrack);
          if (mediaTrack) {
            await applyCaptureLimits(mediaTrack, opts.capture, 15);
            mediaTrack.contentHint = opts.contentHint;
          }
          // For native mode, recompute overdrive bitrate from actual track dimensions
          resolveNativeOverdrive(mediaTrack ?? null, screenShareConfig, opts);
          await applyOverdrive(room, Track.Source.ScreenShare, opts.overdrive);
        }
      }
      if (isCameraOn) {
        const camOpts = buildCameraOptions(cameraConfig, isCameraH265Available());
        await applyOverdrive(room, Track.Source.Camera, camOpts.overdrive);
      }
    };
    _activeTrackUpdate = _activeTrackUpdate.then(updateActiveTracks).catch(() => {});
    return () => { superseded = true; };
  }, [room, screenShareConfig, cameraConfig, streamHostLimits, isScreenSharing, isCameraOn]);

  useEffect(() => {
    return () => {
      _connectGeneration++;
      SpeakingDetector.getInstance().clear();
      deactivateHwOverdrive();
      forgetCallCodecs();
      AudioManager.getInstance().releaseInputStream();
      const roomToDestroy = roomRef.current;
      roomRef.current = null;
      _activeRoom = null;
      if (roomToDestroy) {
        clearRoomStreamState(roomToDestroy);
        void destroyRoom(roomToDestroy);
      }
    };
  }, []);


  return { room, isConnected, isConnecting, connectionState, connectedChannelId, connectionError, connect, disconnect, toggleMic };
}
