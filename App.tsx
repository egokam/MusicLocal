import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Alert, Animated, Easing, Linking, NativeModules, StatusBar } from 'react-native';
import { NavigationContainer, useFocusEffect } from '@react-navigation/native';
import { createBottomTabNavigator } from '@react-navigation/bottom-tabs';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { useSharedValue, withSpring } from 'react-native-reanimated';
import { SafeAreaProvider, initialWindowMetrics } from 'react-native-safe-area-context';
import { setAudioModeAsync, useAudioPlaylist, useAudioPlaylistStatus, type AudioLockScreenOptions, type AudioMetadata, type AudioPlaylist, type AudioSource } from 'expo-audio';
import * as ScreenOrientation from 'expo-screen-orientation';
import { Directory, File, Paths } from 'expo-file-system';
import * as FileSystem from 'expo-file-system/legacy';
import * as SecureStore from 'expo-secure-store';
import * as Network from 'expo-network';
import { CustomTabBar } from './src/components/navigation/CustomTabBar';
import { PlayerOverlay } from './src/components/player/PlayerOverlay';
import { publishPlayerPlaybackStatus, type PlayerPlaybackStatus } from './src/services/PlayerStatusStore';
import { LibrarySelectionBarContext, PlaybackContext, RadioPlaybackStatusContext, type LibrarySelectionBarState } from './src/contexts/PlaybackContext';
import { AppearanceThemeProvider, useAppearanceTheme } from './src/contexts/AppearanceThemeContext';
import { NowPlayingWidgetService } from './src/services/NowPlayingWidgetService';
import { AndroidUpdatePrompt } from './src/components/updates/AndroidUpdatePrompt';
import { AUDIO_MIXES, AudiusCatalogService, type AudiusMixId } from './src/services/AudiusCatalogService';
import { HomeScreen } from './src/screens/HomeScreen';
import { LibraryScreen } from './src/screens/LibraryScreen';
import { RadioScreen } from './src/screens/RadioScreen';
import { SearchScreen } from './src/screens/SearchScreen';
import { MusicCatalogService, getMusicApiHeaders, parseLyrics, parseTtmlLyrics, type TrackEditChanges } from './src/services/MusicCatalogService';
import { LrcCheckerService } from './src/services/LrcCheckerService';
import { OfflineMusicService } from './src/services/OfflineMusicService';
import { Id3SynchronizedLyricsService } from './src/services/Id3SynchronizedLyricsService';
import { PlaylistStorageService } from './src/services/PlaylistStorageService';
import type { PlaylistCoverSelection, PlaylistSummary, Track } from './src/types';
import './styles.css';

type SystemVolumeManager = typeof import('react-native-volume-manager').VolumeManager;

const Tab = createBottomTabNavigator();
const playbackCountsFile = new File(Paths.document, 'musiqapp-play-counts.json');
const spicyLyricsPreferenceKey = 'musiqapp-spicy-lyrics-enabled';
const spicyLyricsAutoDownloadOverCellularPreferenceKey = 'musiqapp-spicy-lyrics-over-cellular';
const spicyLyricsApiKeyStorageKey = 'musiqapp-spicy-lyrics-client-key';
const lineSyncedWordWavePreferenceKey = 'musiqapp-line-synced-word-wave-enabled';
type PlaybackCounts = Record<string, number>;

function TabFocusTransition({ children }: { children: ReactNode }) {
  const opacity = useState(() => new Animated.Value(1))[0];
  const translateY = useState(() => new Animated.Value(0))[0];
  const hasFocused = useRef(false);

  useFocusEffect(useCallback(() => {
    if (!hasFocused.current) {
      hasFocused.current = true;
      return;
    }

    opacity.setValue(0);
    translateY.setValue(8);

    const entrance = Animated.parallel([
      Animated.timing(opacity, {
        toValue: 1,
        duration: 260,
        easing: Easing.out(Easing.cubic),
        isInteraction: false,
        useNativeDriver: true,
      }),
      Animated.timing(translateY, {
        toValue: 0,
        duration: 280,
        easing: Easing.out(Easing.cubic),
        isInteraction: false,
        useNativeDriver: true,
      }),
    ]);

    entrance.start();
    return () => entrance.stop();
  }, [opacity, translateY]));

  return (
    <Animated.View style={{ flex: 1, opacity, transform: [{ translateY }] }}>
      {children}
    </Animated.View>
  );
}

function HomeTabScreen() {
  return <TabFocusTransition><HomeScreen /></TabFocusTransition>;
}

function RadioTabScreen() {
  return <TabFocusTransition><RadioScreen /></TabFocusTransition>;
}

function LibraryTabScreen() {
  return <TabFocusTransition><LibraryScreen /></TabFocusTransition>;
}

const loadPlaybackCounts = async (): Promise<PlaybackCounts> => {
  if (!playbackCountsFile.exists) return {};
  try {
    const savedCounts = JSON.parse(await playbackCountsFile.text()) as Record<string, unknown>;
    return Object.fromEntries(Object.entries(savedCounts).filter((entry): entry is [string, number] =>
      typeof entry[1] === 'number' && Number.isFinite(entry[1]) && entry[1] > 0,
    ));
  } catch {
    return {};
  }
};

const savePlaybackCounts = (counts: PlaybackCounts) =>
  FileSystem.writeAsStringAsync(playbackCountsFile.uri, JSON.stringify(counts));

const mergeOfflineTrack = (remoteTrack: Track, offlineTrack?: Track): Track => {
  if (!offlineTrack) return remoteTrack;
  return {
    ...remoteTrack,
    ...offlineTrack,
    lyricsAvailable: Boolean(remoteTrack.lyricsAvailable || offlineTrack.lyricsAvailable),
    hasSyncedLyrics: Boolean(remoteTrack.hasSyncedLyrics || offlineTrack.hasSyncedLyrics || offlineTrack.syncedLyrics?.trim()),
    hasPlainLyrics: Boolean(remoteTrack.hasPlainLyrics || offlineTrack.hasPlainLyrics || offlineTrack.plainLyrics?.trim()),
  };
};

type NativePlaylistEntry = {
  trackId: string;
  sourceKey: string;
  source: AudioSource;
};

type RepeatMode = 'off' | 'all' | 'one';

const getNativePlaylistEntries = (queue: Track[], downloadedTracks: Track[]): NativePlaylistEntry[] => {
  const downloadsById = new Map(downloadedTracks.map((track) => [track.id, track]));
  return queue.flatMap((track) => {
    const playableTrack = downloadsById.get(track.id) ?? track;
    const uri = playableTrack.localUri ?? playableTrack.streamUrl;
    if (!uri) return [];

    const headers = !playableTrack.localUri && playableTrack.provider !== 'local'
      ? getMusicApiHeaders()
      : undefined;
    const headerKey = headers ? Object.entries(headers).sort(([first], [second]) => first.localeCompare(second)) : [];
    return [{
      trackId: track.id,
      sourceKey: JSON.stringify([track.id, uri, playableTrack.title, headerKey]),
      source: {
        uri,
        name: playableTrack.title,
        ...(headers ? { headers } : {}),
      },
    }];
  });
};

const getNativePlaylistLoopMode = (
  activeTrack: Track | null,
  repeatMode: RepeatMode,
  nativeTrackIds: string[],
  requestedTrackIds: string[],
) => {
  const nativeQueueMatches = nativeTrackIds.length === requestedTrackIds.length
    && nativeTrackIds.every((trackId, index) => trackId === requestedTrackIds[index]);

  if (activeTrack?.provider === 'radio' || activeTrack?.provider === 'audius') {
    return nativeQueueMatches ? 'all' : 'none';
  }
  if (repeatMode === 'one') return 'single';
  return repeatMode === 'all' && nativeQueueMatches ? 'all' : 'none';
};

const getWidgetLaunchTrackId = (url: string) => {
  const prefix = 'musiqapp://widget/play?trackId=';
  if (!url.startsWith(prefix)) return null;
  const encodedTrackId = url.slice(prefix.length).split('&')[0];
  try {
    return decodeURIComponent(encodedTrackId) || null;
  } catch {
    return null;
  }
};

const PlayerStatusBridge = ({
  playlist,
  onStatus,
  onTrackIndexChange,
}: {
  playlist: AudioPlaylist;
  onStatus: (status: PlayerPlaybackStatus) => void;
  onTrackIndexChange: (index: number) => void;
}) => {
  const status = useAudioPlaylistStatus(playlist);
  const lastReportedTrackIndexRef = useRef<number | null>(null);

  const reportTrackIndexChange = useCallback((index: number) => {
    if (lastReportedTrackIndexRef.current === index) return;
    lastReportedTrackIndexRef.current = index;
    onTrackIndexChange(index);
  }, [onTrackIndexChange]);

  useEffect(() => {
    const nextStatus = {
      currentTime: status.currentTime,
      duration: status.duration,
      playing: status.playing,
      didJustFinish: status.didJustFinish,
    };
    publishPlayerPlaybackStatus(nextStatus);
    onStatus(nextStatus);
  }, [onStatus, status]);

  // trackChanged is the immediate signal. Reconcile from playlist status too,
  // so a missed native event cannot leave the UI and lock-screen metadata stale.
  useEffect(() => {
    reportTrackIndexChange(status.currentIndex);
  }, [reportTrackIndexChange, status.currentIndex]);

  useEffect(() => {
    const subscription = playlist.addListener('trackChanged', ({ currentIndex }) => {
      reportTrackIndexChange(currentIndex);
    });
    return () => subscription.remove();
  }, [playlist, reportTrackIndexChange]);

  return null;
};

export default function App() {
  return (
    <AppearanceThemeProvider>
      <AppContent />
    </AppearanceThemeProvider>
  );
}

function AppContent() {
  const { colors, isDark } = useAppearanceTheme();
  const startupFadeOpacity = useRef(new Animated.Value(0)).current;
  const startupFadeStarted = useRef(false);
  const expoPlaylist = useAudioPlaylist({ updateInterval: 250 });
  const player = useMemo(() => ({
    play: () => expoPlaylist.play(),
    pause: () => expoPlaylist.pause(),
    seekTo: (seconds: number) => expoPlaylist.seekTo(seconds),
    setVolume: (volume: number) => {
      expoPlaylist.volume = volume;
    },
    setActiveForLockScreen: (active: boolean, metadata?: AudioMetadata, options?: AudioLockScreenOptions) => expoPlaylist.setActiveForLockScreen(active, metadata, options),
    updateLockScreenMetadata: (metadata: AudioMetadata) => expoPlaylist.updateLockScreenMetadata(metadata),
    setPlaybackRate: (rate: number, _quality?: 'low' | 'medium' | 'high') => {
      expoPlaylist.playbackRate = rate;
    },
  }), [expoPlaylist]);
  const [playerVolume, setPlayerVolumeState] = useState(1);
  const [playerIsPlaying, setPlayerIsPlaying] = useState(false);
  const [playerDuration, setPlayerDuration] = useState(0);
  const [tracks, setTracks] = useState<Track[]>([]);
  const [playCounts, setPlayCounts] = useState<PlaybackCounts>({});
  const [favoriteTracks, setFavoriteTracks] = useState<Track[]>([]);
  const [playlists, setPlaylists] = useState<PlaylistSummary[]>([]);
  const [downloadedTracks, setDownloadedTracks] = useState<Track[]>([]);
  const [librarySelectionBar, setLibrarySelectionBar] = useState<LibrarySelectionBarState | null>(null);
  const selectionTransitionProgress = useSharedValue(0);
  const selectionBarVisible = librarySelectionBar !== null;
  useEffect(() => {
    selectionTransitionProgress.value = withSpring(selectionBarVisible ? 1 : 0, {
      damping: 23,
      stiffness: 190,
      mass: 0.75,
    });
  }, [selectionBarVisible, selectionTransitionProgress]);
  // Kept in the context for existing screens, but local mode is always ready.
  const [apiConnected, setApiConnected] = useState(true);
  const [apiInitializing, setApiInitializing] = useState(true);
  const [activeTrack, setActiveTrack] = useState<Track | null>(null);
  const [spicyLyricsEnabled, setSpicyLyricsEnabledState] = useState(false);
  const [spicyLyricsConfigured, setSpicyLyricsConfiguredState] = useState(false);
  const [spicyLyricsAutoDownloadOverCellular, setSpicyLyricsAutoDownloadOverCellularState] = useState(false);
  const [lineSyncedWordWaveEnabled, setLineSyncedWordWaveEnabledState] = useState(true);
  const [lyricsLoadingTrackId, setLyricsLoadingTrackId] = useState<string | null>(null);
  const [isLoadingTracks, setIsLoadingTracks] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [downloadingTrackIds, setDownloadingTrackIds] = useState<string[]>([]);
  const [playerVisible, setPlayerVisible] = useState(false);
  const [isLrcSynchronizerActive, setIsLrcSynchronizerActive] = useState(false);
  const [isLibraryProfilePageActive, setIsLibraryProfilePageActive] = useState(false);
  const isLibraryChromeHidden = isLrcSynchronizerActive || isLibraryProfilePageActive;
  const playerChromeHideProgress = useState(
    () => new Animated.Value(isLibraryChromeHidden ? 1 : 0),
  )[0];
  const [widgetLaunchTrackId, setWidgetLaunchTrackId] = useState<string | null>(null);
  const [playbackQueue, setPlaybackQueue] = useState<Track[]>([]);
  const [shuffleEnabled, setShuffleEnabled] = useState(false);
  const [repeatMode, setRepeatMode] = useState<'off' | 'all' | 'one'>('off');
  const [autoplayEnabled, setAutoplayEnabled] = useState(false);
  const canRotatePlayer = playerVisible && Boolean(activeTrack) && !isLrcSynchronizerActive;

  useEffect(() => {
    const animation = Animated.timing(playerChromeHideProgress, {
      toValue: isLibraryChromeHidden ? 1 : 0,
      duration: 260,
      easing: Easing.out(Easing.cubic),
      useNativeDriver: true,
    });
    animation.start();
    return () => animation.stop();
  }, [isLibraryChromeHidden, playerChromeHideProgress]);

  const startStartupFade = useCallback(() => {
    if (startupFadeStarted.current) return;
    startupFadeStarted.current = true;
    Animated.timing(startupFadeOpacity, {
      toValue: 1,
      duration: 550,
      easing: Easing.out(Easing.cubic),
      useNativeDriver: true,
    }).start();
  }, [startupFadeOpacity]);

  useEffect(() => {
    const orientationRequest = canRotatePlayer
      ? ScreenOrientation.unlockAsync()
      : ScreenOrientation.lockAsync(ScreenOrientation.OrientationLock.PORTRAIT_UP);
    void orientationRequest.catch(() => undefined);
  }, [canRotatePlayer]);

  const tracksRef = useRef<Track[]>([]);
  const downloadsRef = useRef<Track[]>([]);
  const favoriteIdsRef = useRef<Set<string>>(new Set());
  const playCountsRef = useRef<PlaybackCounts>({});
  const favoriteStateLoaded = useRef(false);
  const queueRef = useRef<Track[]>([]);
  const activeTrackRef = useRef<Track | null>(null);
  const playerPlayingRef = useRef(false);
  const playerCurrentTimeRef = useRef(0);
  const playerDurationRef = useRef(0);
  const playerVolumeRef = useRef(1);
  const playerPlaybackRateRef = useRef(1);
  const playlistTrackIdsRef = useRef<string[]>([]);
  const playlistTrackSourceKeysRef = useRef<string[]>([]);
  const pendingPlaylistTrackIdRef = useRef<string | null>(null);
  const rewindSeekIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const searchGeneration = useRef(0);
  const handledFinishedTrack = useRef<string | null>(null);
  const loadingAudiusMixPages = useRef(new Set<string>());
  const systemVolumeManager = useRef<SystemVolumeManager | null>(null);
  const networkStateRef = useRef<Network.NetworkState | null>(null);
  const spicyLyricsAutoDownloadOverCellularRef = useRef(false);
  const librarySelectionBarContextValue = useMemo(
    () => ({
      bar: librarySelectionBar,
      setBar: setLibrarySelectionBar,
      transitionProgress: selectionTransitionProgress,
    }),
    [librarySelectionBar, selectionTransitionProgress],
  );

  const updatePlaybackQueue = useCallback((nextQueue: Track[]) => {
    queueRef.current = nextQueue;
    setPlaybackQueue(nextQueue);
  }, []);

  const rebuildNativeQueue = useCallback((nextQueue: Track[], startTrackId: string, preservePlayback: boolean) => {
    const wasPlaying = preservePlayback && playerPlayingRef.current;
    const previousTime = preservePlayback ? playerCurrentTimeRef.current : 0;
    const sources = getNativePlaylistEntries(nextQueue, downloadsRef.current);

    playlistTrackIdsRef.current = sources.map(({ trackId }) => trackId);
    playlistTrackSourceKeysRef.current = sources.map(({ sourceKey }) => sourceKey);
    const startIndex = Math.max(0, playlistTrackIdsRef.current.indexOf(startTrackId));
    pendingPlaylistTrackIdRef.current = playlistTrackIdsRef.current[startIndex] ?? null;

    expoPlaylist.pause();
    expoPlaylist.clear();
    sources.forEach(({ source }) => expoPlaylist.add(source));
    expoPlaylist.loop = activeTrackRef.current?.provider === 'radio' || activeTrackRef.current?.provider === 'audius'
      ? 'all'
      : repeatMode === 'all' ? 'all' : repeatMode === 'one' ? 'single' : 'none';
    expoPlaylist.volume = playerVolumeRef.current;
    expoPlaylist.playbackRate = playerPlaybackRateRef.current;

    if (sources.length === 0) {
      pendingPlaylistTrackIdRef.current = null;
      expoPlaylist.setActiveForLockScreen(false);
      return;
    }

    expoPlaylist.skipTo(startIndex);
    if (preservePlayback) {
      void expoPlaylist.seekTo(previousTime).finally(() => {
        if (wasPlaying) expoPlaylist.play();
      });
    }
  }, [expoPlaylist, repeatMode]);

  const updateQueueAndNativePlaylist = useCallback((nextQueue: Track[]) => {
    updatePlaybackQueue(nextQueue);
    const active = activeTrackRef.current;
    if (active && nextQueue.some((track) => track.id === active.id)) {
      const requestedSources = getNativePlaylistEntries(nextQueue, downloadsRef.current);
      const currentSourceIds = playlistTrackIdsRef.current;
      const currentSourceKeys = playlistTrackSourceKeysRef.current;
      const pendingTrackId = pendingPlaylistTrackIdRef.current;
      const statusIndex = expoPlaylist.currentIndex;
      const statusTrackId = currentSourceIds[statusIndex];
      const playingTrackId = pendingTrackId && requestedSources.some(({ trackId }) => trackId === pendingTrackId)
        ? pendingTrackId
        : statusTrackId && requestedSources.some(({ trackId }) => trackId === statusTrackId)
          ? statusTrackId
          : active.id;
      const playingQueueIndex = requestedSources.findIndex(({ trackId }) => trackId === playingTrackId);
      let playingNativeIndex = currentSourceIds[statusIndex] === playingTrackId
        ? statusIndex
        : currentSourceIds.indexOf(playingTrackId);

      if (playingQueueIndex < 0 || playingNativeIndex < 0) {
        // If the current native item is missing from either representation, recover
        // through the established rebuild path rather than mutating the wrong item.
        rebuildNativeQueue(nextQueue, active.id, true);
        return;
      }

      // iOS rebuilds its AVQueuePlayer when inserting an item. Keep everything up
      // to the current item fixed, then only replace the future tail using remove()
      // on items after current and append() for the new upcoming order.
      const nativeTailStartIndex = playingNativeIndex + 1;
      const requestedTail = requestedSources.slice(playingQueueIndex + 1);
      let sharedTailLength = 0;
      while (
        nativeTailStartIndex + sharedTailLength < currentSourceIds.length
        && sharedTailLength < requestedTail.length
        && currentSourceIds[nativeTailStartIndex + sharedTailLength] === requestedTail[sharedTailLength].trackId
        && currentSourceKeys[nativeTailStartIndex + sharedTailLength] === requestedTail[sharedTailLength].sourceKey
      ) {
        sharedTailLength += 1;
      }

      for (let index = currentSourceIds.length - 1; index >= nativeTailStartIndex + sharedTailLength; index -= 1) {
        expoPlaylist.remove(index);
      }
      for (let index = sharedTailLength; index < requestedTail.length; index += 1) {
        expoPlaylist.add(requestedTail[index].source);
      }

      playlistTrackIdsRef.current = [
        ...currentSourceIds.slice(0, nativeTailStartIndex),
        ...requestedTail.map(({ trackId }) => trackId),
      ];
      playlistTrackSourceKeysRef.current = [
        ...currentSourceKeys.slice(0, nativeTailStartIndex),
        ...requestedTail.map(({ sourceKey }) => sourceKey),
      ];
      expoPlaylist.loop = getNativePlaylistLoopMode(
        active,
        repeatMode,
        playlistTrackIdsRef.current,
        requestedSources.map(({ trackId }) => trackId),
      );
    } else {
      expoPlaylist.pause();
      expoPlaylist.clear();
      playlistTrackIdsRef.current = [];
      playlistTrackSourceKeysRef.current = [];
      pendingPlaylistTrackIdRef.current = null;
      expoPlaylist.setActiveForLockScreen(false);
    }
  }, [expoPlaylist, rebuildNativeQueue, repeatMode, updatePlaybackQueue]);

  const incrementPlayCount = useCallback((trackId: string) => {
    const nextCounts = {
      ...playCountsRef.current,
      [trackId]: (playCountsRef.current[trackId] ?? 0) + 1,
    };
    playCountsRef.current = nextCounts;
    setPlayCounts(nextCounts);
    void savePlaybackCounts(nextCounts).catch(() => undefined);
  }, []);

  useEffect(() => {
    tracksRef.current = tracks;
  }, [tracks]);

  useEffect(() => {
    downloadsRef.current = downloadedTracks;
  }, [downloadedTracks]);

  useEffect(() => {
    // Expo Go does not include this native module; keep its existing per-player volume behavior there.
    if (!NativeModules.VolumeManager) return;

    // Load only when the binary contains the native module, so Expo Go does not crash at import time.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const manager = require('react-native-volume-manager').VolumeManager as SystemVolumeManager;
    systemVolumeManager.current = manager;
    let isMounted = true;
    const volumeSubscription = manager.addVolumeListener(({ volume }) => {
      setPlayerVolumeState(Math.max(0, Math.min(1, volume)));
    });

    void manager.getVolume().then(({ volume }) => {
      if (isMounted) setPlayerVolumeState(Math.max(0, Math.min(1, volume)));
    }).catch(() => undefined);

    return () => {
      isMounted = false;
      volumeSubscription.remove();
      if (systemVolumeManager.current === manager) systemVolumeManager.current = null;
    };
  }, []);

  useEffect(() => {
    void setAudioModeAsync({
      playsInSilentMode: true,
      shouldPlayInBackground: true,
      interruptionMode: 'doNotMix',
    }).catch(() => undefined);
  }, []);

  useEffect(() => {
    let mounted = true;
    const handleURL = (url: string) => {
      const trackId = getWidgetLaunchTrackId(url);
      if (trackId) setWidgetLaunchTrackId(trackId);
    };
    const subscription = Linking.addEventListener('url', ({ url }) => handleURL(url));
    void Linking.getInitialURL().then((url) => {
      if (mounted && url) handleURL(url);
    }).catch(() => undefined);

    return () => {
      mounted = false;
      subscription.remove();
    };
  }, []);

  useEffect(() => {
    const manager = systemVolumeManager.current;
    if (!manager) return;

    void manager.showNativeVolumeUI({ enabled: !playerVisible }).catch(() => undefined);
    return () => {
      void manager.showNativeVolumeUI({ enabled: true }).catch(() => undefined);
    };
  }, [playerVisible]);

  const searchTracks = useCallback(async (query = '') => {
    const generation = ++searchGeneration.current;
    setIsLoadingTracks(true);
    setLoadError(null);
    try {
      const remoteTracks = query.trim()
        ? await MusicCatalogService.searchTracks(query)
        : await MusicCatalogService.searchAllTracks();
      if (generation !== searchGeneration.current) return;
      const merged = remoteTracks.map((track) => ({
        ...track,
        isFavorite: favoriteIdsRef.current.has(track.id),
      }));
      if (!query.trim()) {
        downloadsRef.current = merged;
        setDownloadedTracks(merged);
      }
      tracksRef.current = merged;
      setTracks(merged);
      if (!query.trim()) {
        void NowPlayingWidgetService.initialize(merged).catch(() => undefined);
      }
    } catch (error) {
      if (generation === searchGeneration.current) {
        void NowPlayingWidgetService.initialize(downloadsRef.current).catch(() => undefined);
        setLoadError(error instanceof Error ? error.message : 'Could not load the local music library.');
      }
    } finally {
      if (generation === searchGeneration.current) setIsLoadingTracks(false);
    }
  }, []);

  const loadAllTracks = useCallback(async () => {
    const remoteTracks = await MusicCatalogService.searchAllTracks();
    const merged = remoteTracks.map((track) => ({
      ...track,
      isFavorite: favoriteIdsRef.current.has(track.id),
    }));
    tracksRef.current = merged;
    downloadsRef.current = merged;
    setTracks(merged);
    setDownloadedTracks(merged);
    void NowPlayingWidgetService.initialize(merged).catch(() => undefined);
    return merged;
  }, []);

  const loadFavoriteTracks = useCallback(async () => {
    const localFavorites = await MusicCatalogService.getFavoriteTracks();
    const favorites = localFavorites.map((track) => ({
      ...track,
      isFavorite: true,
    }));
    const favoriteIds = new Set(favorites.map((track) => track.id));
    favoriteIdsRef.current = favoriteIds;
    favoriteStateLoaded.current = true;
    const nextTracks = tracksRef.current.map((track) => ({
      ...track,
      isFavorite: favoriteIds.has(track.id),
    }));
    tracksRef.current = nextTracks;
    setTracks(nextTracks);
    downloadsRef.current = downloadsRef.current.map((track) => ({
      ...track,
      isFavorite: favoriteIds.has(track.id),
    }));
    setDownloadedTracks(downloadsRef.current);
    updatePlaybackQueue(queueRef.current.map((track) => ({
      ...track,
      isFavorite: favoriteIds.has(track.id),
    })));
    if (activeTrackRef.current) {
      const active = { ...activeTrackRef.current, isFavorite: favoriteIds.has(activeTrackRef.current.id) };
      activeTrackRef.current = active;
      setActiveTrack(active);
    }
    setFavoriteTracks(favorites);
    return favorites;
  }, [updatePlaybackQueue]);

  const loadPlaylists = useCallback(async () => {
    const nextPlaylists = await PlaylistStorageService.reconcileWithLocalTracks(downloadsRef.current);
    setPlaylists(nextPlaylists);
    return nextPlaylists;
  }, []);

  const loadPlaylistTracks = useCallback(async (playlistId: string) => {
    await PlaylistStorageService.reconcileWithLocalTracks(downloadsRef.current);
    const cachedTracks = await PlaylistStorageService.getPlaylistTracks(playlistId);
    const offlineById = new Map(downloadsRef.current.map((track) => [track.id, track]));
    return cachedTracks.map((track) => ({
      ...mergeOfflineTrack(track, offlineById.get(track.id)),
      isFavorite: favoriteIdsRef.current.has(track.id),
    }));
  }, []);

  const setSpicyLyricsEnabled = useCallback((enabled: boolean, persistPreference = true) => {
    setSpicyLyricsEnabledState(enabled);
    MusicCatalogService.setSpicyLyricsEnabled(enabled);
    if (persistPreference) {
      void SecureStore.setItemAsync(spicyLyricsPreferenceKey, enabled ? 'true' : 'false').catch(() => undefined);
    }
    if (enabled) {
      MusicCatalogService.prefetchSpicyLyrics(downloadsRef.current);
      const currentTrack = activeTrackRef.current;
      if (currentTrack && currentTrack.provider !== 'radio' && currentTrack.provider !== 'quran') {
        const libraryTrack = downloadsRef.current.find((track) => track.id === currentTrack.id) ?? currentTrack;
        void MusicCatalogService.getLyrics(libraryTrack).then((updatedTrack) => {
          if (activeTrackRef.current?.id !== currentTrack.id) return;
          activeTrackRef.current = updatedTrack;
          setActiveTrack(updatedTrack);
        }).catch(() => undefined);
      }
    } else {
      const currentTrack = activeTrackRef.current;
      if (currentTrack?.lyricsSource === 'spicy_lyrics_api') {
        const libraryTrack = downloadsRef.current.find((track) => track.id === currentTrack.id) ?? currentTrack;
        void MusicCatalogService.getLyrics(libraryTrack).then((localTrack) => {
          if (activeTrackRef.current?.id !== currentTrack.id) return;
          activeTrackRef.current = localTrack;
          setActiveTrack(localTrack);
        }).catch(() => undefined);
      }
    }
  }, []);

  const updateSpicyLyricsAutoDownloadNetworkPolicy = useCallback((networkState: Network.NetworkState | null) => {
    networkStateRef.current = networkState;
    const isConnected = networkState?.isConnected === true && networkState.isInternetReachable !== false;
    const isAllowedNetwork = networkState?.type === Network.NetworkStateType.WIFI
      || (spicyLyricsAutoDownloadOverCellularRef.current && networkState?.type === Network.NetworkStateType.CELLULAR);
    MusicCatalogService.setSpicyLyricsAutoDownloadAllowed(isConnected && isAllowedNetwork);
  }, []);

  const setSpicyLyricsAutoDownloadOverCellular = useCallback((enabled: boolean) => {
    if (!spicyLyricsConfigured || !spicyLyricsEnabled) return;
    spicyLyricsAutoDownloadOverCellularRef.current = enabled;
    setSpicyLyricsAutoDownloadOverCellularState(enabled);
    void SecureStore.setItemAsync(spicyLyricsAutoDownloadOverCellularPreferenceKey, enabled ? 'true' : 'false').catch(() => undefined);
    updateSpicyLyricsAutoDownloadNetworkPolicy(networkStateRef.current);
  }, [spicyLyricsConfigured, spicyLyricsEnabled, updateSpicyLyricsAutoDownloadNetworkPolicy]);

  const setSpicyLyricsApiKey = useCallback(async (key: string) => {
    const normalizedKey = key.trim();
    if (normalizedKey && (!normalizedKey.startsWith('sl_pk_') || normalizedKey.length <= 'sl_pk_'.length)) {
      throw new Error('Enter a publishable client key that starts with sl_pk_. Secret keys cannot be used in the app.');
    }

    if (normalizedKey) {
      await SecureStore.setItemAsync(spicyLyricsApiKeyStorageKey, normalizedKey);
      MusicCatalogService.setSpicyLyricsClientKey(normalizedKey);
      setSpicyLyricsConfiguredState(true);
      const savedPreference = await SecureStore.getItemAsync(spicyLyricsPreferenceKey).catch(() => null);
      if (savedPreference !== 'false') setSpicyLyricsEnabled(true);
      return;
    }

    await SecureStore.deleteItemAsync(spicyLyricsApiKeyStorageKey);
    MusicCatalogService.setSpicyLyricsClientKey('');
    setSpicyLyricsConfiguredState(false);
  }, [setSpicyLyricsEnabled]);

  const setSpicyLyricsIgnored = useCallback(async (trackId: string, ignored: boolean) => {
    await OfflineMusicService.setSpicyLyricsIgnored(trackId, ignored);
    const currentTrack = activeTrackRef.current;
    if (currentTrack?.id !== trackId) return;

    const libraryTrack = downloadsRef.current.find((track) => track.id === trackId) ?? currentTrack;
    const updatedTrack = await MusicCatalogService.getLyrics(libraryTrack);
    if (activeTrackRef.current?.id !== trackId) return;
    activeTrackRef.current = updatedTrack;
    setActiveTrack(updatedTrack);
  }, []);

  const setLineSyncedWordWaveEnabled = useCallback((enabled: boolean) => {
    setLineSyncedWordWaveEnabledState(enabled);
    void SecureStore.setItemAsync(lineSyncedWordWavePreferenceKey, enabled ? 'true' : 'false').catch(() => undefined);
  }, []);

  useEffect(() => {
    // Register the widget layout as soon as the app starts. Keep this independent
    // from library/storage hydration so an unrelated startup failure cannot leave
    // WidgetKit without a layout in the shared app-group container.
    void NowPlayingWidgetService.initialize().catch((error) => {
      console.warn('[NowPlayingWidget] Initialization failed:', error);
    });
  }, []);

  useEffect(() => {
    let latestNetworkEvent = 0;
    const subscription = Network.addNetworkStateListener((networkState) => {
      latestNetworkEvent += 1;
      updateSpicyLyricsAutoDownloadNetworkPolicy(networkState);
    });
    const initialReadRevision = latestNetworkEvent;
    void Network.getNetworkStateAsync()
      .then((networkState) => {
        if (latestNetworkEvent === initialReadRevision) updateSpicyLyricsAutoDownloadNetworkPolicy(networkState);
      })
      .catch(() => updateSpicyLyricsAutoDownloadNetworkPolicy(null));
    return () => subscription.remove();
  }, [updateSpicyLyricsAutoDownloadNetworkPolicy]);

  useEffect(() => {
    let mounted = true;
    let backgroundLoadTimer: ReturnType<typeof setTimeout> | null = null;
    void Promise.all([
      OfflineMusicService.getIndexedDownloadedTracks(),
      loadPlaybackCounts(),
      SecureStore.getItemAsync(spicyLyricsPreferenceKey).catch(() => null),
      SecureStore.getItemAsync(spicyLyricsApiKeyStorageKey).catch(() => null),
      SecureStore.getItemAsync(lineSyncedWordWavePreferenceKey).catch(() => null),
      SecureStore.getItemAsync(spicyLyricsAutoDownloadOverCellularPreferenceKey).catch(() => null),
    ]).then(([savedTracks, savedPlayCounts, spicyLyricsPreference, spicyLyricsApiKey, lineSyncedWordWavePreference, spicyLyricsAutoDownloadOverCellularPreference]) => {
      if (!mounted) return;
      const hasSpicyLyricsKey = Boolean(spicyLyricsApiKey && MusicCatalogService.setSpicyLyricsClientKey(spicyLyricsApiKey));
      const shouldUseSpicyLyrics = hasSpicyLyricsKey
        ? spicyLyricsPreference !== 'false'
        : spicyLyricsPreference === 'true';
      const allowSpicyLyricsOverCellular = spicyLyricsAutoDownloadOverCellularPreference === 'true';
      setSpicyLyricsConfiguredState(hasSpicyLyricsKey);
      spicyLyricsAutoDownloadOverCellularRef.current = allowSpicyLyricsOverCellular;
      setSpicyLyricsAutoDownloadOverCellularState(allowSpicyLyricsOverCellular);
      updateSpicyLyricsAutoDownloadNetworkPolicy(networkStateRef.current);
      setLineSyncedWordWaveEnabledState(lineSyncedWordWavePreference !== 'false');
      setSpicyLyricsEnabledState(shouldUseSpicyLyrics);
      MusicCatalogService.setSpicyLyricsEnabled(shouldUseSpicyLyrics);
      playCountsRef.current = savedPlayCounts;
      setPlayCounts(savedPlayCounts);
      downloadsRef.current = savedTracks;
      tracksRef.current = savedTracks;
      setDownloadedTracks(savedTracks);
      favoriteIdsRef.current = new Set(savedTracks.filter((track) => track.isFavorite).map((track) => track.id));
      setTracks(savedTracks);
      setFavoriteTracks(savedTracks.filter((track) => track.isFavorite));
      setApiConnected(true);
      favoriteStateLoaded.current = true;
      setIsLoadingTracks(savedTracks.length === 0);
      setApiInitializing(false);

      // Show the indexed library immediately, then do discovery and reconciliation
      // after the first screen has had a chance to render and accept input.
      backgroundLoadTimer = setTimeout(() => {
        if (!mounted) return;
        void searchTracks().then(() => {
          if (!mounted) return;
          void OfflineMusicService.pruneSpicyLyricsCache()
            .catch(() => undefined)
            .then(() => {
              if (mounted && shouldUseSpicyLyrics) MusicCatalogService.prefetchSpicyLyrics(downloadsRef.current);
            });
        });
        void loadPlaylists().catch(() => undefined);
        void LrcCheckerService.hydrate().catch(() => undefined);
        void NowPlayingWidgetService.initialize(savedTracks).catch(() => undefined);
      }, 100);
    }).catch(() => {
      if (mounted) {
        setIsLoadingTracks(false);
        setApiInitializing(false);
      }
    });
    return () => {
      mounted = false;
      if (backgroundLoadTimer) clearTimeout(backgroundLoadTimer);
      MusicCatalogService.cancelSpicyLyricsPrefetch();
    };
  }, [loadPlaylists, searchTracks, updateSpicyLyricsAutoDownloadNetworkPolicy]);

  const connectToLibrary = useCallback(async (value: string) => {
    // Pairing is intentionally retired in local mode. Keep the callback so old
    // screens can still invoke it while we refresh the local catalog.
    if (value.trim()) setLoadError(null);
    setApiConnected(true);
    await searchTracks();
  }, [searchTracks]);

  const disconnectFromLibrary = useCallback(async () => {
    setApiConnected(true);
    await searchTracks();
  }, [searchTracks]);

  const activateTrack = useCallback((selectedTrack: Track) => {
    activeTrackRef.current = selectedTrack;
    setActiveTrack(selectedTrack);
    handledFinishedTrack.current = null;

    const isRadioTrack = selectedTrack.provider === 'radio';
    const isQuranTrack = selectedTrack.provider === 'quran';
    const hasLyrics = Boolean(selectedTrack.lyrics?.some((line) => line.text.trim()));
    const shouldResolveLyrics = !isRadioTrack && !isQuranTrack && (
      Boolean(selectedTrack.localUri)
      || !hasLyrics
      || spicyLyricsEnabled
    );
    setLyricsLoadingTrackId(shouldResolveLyrics && !hasLyrics ? selectedTrack.id : null);
    if (!isRadioTrack && !isQuranTrack) incrementPlayCount(selectedTrack.id);

    if (shouldResolveLyrics) {
      void MusicCatalogService.getLyrics(selectedTrack)
        .then((trackWithLyrics) => {
          if (activeTrackRef.current?.id !== selectedTrack.id) return;
          activeTrackRef.current = trackWithLyrics;
          setActiveTrack(trackWithLyrics);
          downloadsRef.current = downloadsRef.current.map((saved) =>
            saved.id === trackWithLyrics.id
              ? trackWithLyrics.lyricsSource === 'spicy_lyrics_api'
                ? saved
                : { ...saved, ...trackWithLyrics, localUri: saved.localUri }
              : saved,
          );
          setDownloadedTracks(downloadsRef.current);
        })
        .catch(() => undefined)
        .finally(() => {
          setLyricsLoadingTrackId((loadingTrackId) => (
            loadingTrackId === selectedTrack.id ? null : loadingTrackId
          ));
        });
    }
  }, [incrementPlayCount, spicyLyricsEnabled]);

  const playSelectedTrack = useCallback((track: Track, nextQueue: Track[]) => {
    const offlineTrack = downloadsRef.current.find((saved) => saved.id === track.id);
    const selectedTrack = offlineTrack ?? track;
    const audioUri = selectedTrack.localUri ?? selectedTrack.streamUrl;
    if (!audioUri) {
      Alert.alert('Track unavailable', 'This file does not have a playable audio source.');
      return;
    }

    const queueWithSelectedTrack = nextQueue.some((item) => item.id === selectedTrack.id)
      ? nextQueue
      : [selectedTrack, ...nextQueue];
    activateTrack(selectedTrack);
    updatePlaybackQueue(queueWithSelectedTrack);
    rebuildNativeQueue(queueWithSelectedTrack, selectedTrack.id, false);
    const isRadioTrack = selectedTrack.provider === 'radio';
    try {
      player.setActiveForLockScreen(true, {
        title: selectedTrack.title,
        artist: selectedTrack.artist,
        albumTitle: isRadioTrack ? 'Live Radio' : selectedTrack.album,
        ...(selectedTrack.artwork ? { artworkUrl: selectedTrack.artwork } : {}),
      }, {
        isLiveStream: isRadioTrack,
        showNextTrack: true,
        showPreviousTrack: true,
      });
    } catch {
      // Lock-screen metadata is optional; keep stream playback available if the OS rejects it.
    }
    player.play();
  }, [activateTrack, player, rebuildNativeQueue, updatePlaybackQueue]);

  // Reuse the native playlist so a skip does not discard its prepared queue items.
  const navigateNativeQueueToTrack = useCallback((
    track: Track,
    direction: 'next' | 'previous',
    wrapAtBoundary: boolean,
  ) => {
    const sourceTrackIds = playlistTrackIdsRef.current;
    const currentTrackId = pendingPlaylistTrackIdRef.current ?? activeTrackRef.current?.id;
    const currentSourceIndex = sourceTrackIds.indexOf(currentTrackId ?? '');
    const targetSourceIndex = sourceTrackIds.indexOf(track.id);
    if (currentSourceIndex < 0 || targetSourceIndex < 0 || sourceTrackIds.length === 0) return false;

    const isBoundary = direction === 'next'
      ? currentSourceIndex === sourceTrackIds.length - 1
      : currentSourceIndex === 0;
    if (isBoundary && !wrapAtBoundary) return false;

    const expectedSourceIndex = direction === 'next'
      ? (currentSourceIndex + 1) % sourceTrackIds.length
      : (currentSourceIndex - 1 + sourceTrackIds.length) % sourceTrackIds.length;
    if (targetSourceIndex !== expectedSourceIndex) return false;

    pendingPlaylistTrackIdRef.current = track.id;
    const nativeIndexIsStale = expoPlaylist.currentIndex !== currentSourceIndex;
    const needsExplicitIndex = nativeIndexIsStale
      || repeatMode === 'one'
      || (isBoundary && expoPlaylist.loop !== 'all');

    if (needsExplicitIndex) {
      expoPlaylist.skipTo(targetSourceIndex);
    } else if (direction === 'next') {
      expoPlaylist.next();
    } else {
      expoPlaylist.previous();
    }

    // Preserve the existing skip behavior: choosing another track starts playback,
    // even when the current track was paused.
    expoPlaylist.play();
    return true;
  }, [expoPlaylist, repeatMode]);

  const playTrack = useCallback((track: Track, queue = tracksRef.current) => {
    playSelectedTrack(track, queue);
  }, [playSelectedTrack]);

  useEffect(() => {
    if (!activeTrack) return;
    const publishWidgetState = () => {
      void NowPlayingWidgetService.update(
        activeTrack,
        playerPlayingRef.current,
        playerCurrentTimeRef.current,
        playerDurationRef.current,
      ).catch(() => undefined);
    };

    publishWidgetState();
    if (!playerIsPlaying) return;
    const progressTimer = setInterval(publishWidgetState, 2000);
    return () => clearInterval(progressTimer);
  }, [activeTrack, playerIsPlaying]);

  const loadMoreAudiusMixTracks = useCallback(async (mixId: string) => {
    if (!AUDIO_MIXES.some((mix) => mix.id === mixId) || loadingAudiusMixPages.current.has(mixId)) return;
    loadingAudiusMixPages.current.add(mixId);
    try {
      const currentQueue = queueRef.current;
      const mixQueue = currentQueue.filter((track) => track.mixId === mixId);
      const nextOffset = mixQueue.reduce((maximum, track) => Math.max(maximum, (track.mixOffset ?? -1) + 1), 0);
      const moreTracks = await AudiusCatalogService.getMixTracks(mixId as AudiusMixId, nextOffset);
      if (activeTrackRef.current?.mixId !== mixId) return;

      const latestQueue = queueRef.current;
      const knownIds = new Set(latestQueue.map((track) => track.id));
      const additions = moreTracks.filter((track) => !knownIds.has(track.id));
      if (additions.length > 0) updateQueueAndNativePlaylist([...latestQueue, ...additions]);
    } catch {
      // Keep the current mix playing if the catalog is temporarily unavailable.
    } finally {
      loadingAudiusMixPages.current.delete(mixId);
    }
  }, [updateQueueAndNativePlaylist]);

  const handlePlaylistTrackIndexChange = useCallback((index: number) => {
    const trackId = playlistTrackIdsRef.current[index];
    if (!trackId) return;

    // Native currentIndex is the actual item AVQueuePlayer is playing. The
    // pending id is only an expectation; rejecting a mismatch can strand the
    // title, artwork, and lock-screen metadata on the previous track.
    pendingPlaylistTrackIdRef.current = null;

    const queueTrack = queueRef.current.find((track) => track.id === trackId);
    if (!queueTrack) return;
    const selectedTrack = downloadsRef.current.find((track) => track.id === trackId) ?? queueTrack;
    if (activeTrackRef.current?.id !== trackId) activateTrack(selectedTrack);
    try {
      player.updateLockScreenMetadata({
        title: selectedTrack.title,
        artist: selectedTrack.artist,
        albumTitle: selectedTrack.provider === 'radio' ? 'Live Radio' : selectedTrack.album,
        ...(selectedTrack.artwork ? { artworkUrl: selectedTrack.artwork } : {}),
      });
    } catch {
      // Metadata can be unavailable for some remote sources; keep queue playback running.
    }

    if (selectedTrack.provider === 'audius' && selectedTrack.mixId) {
      const queueIndex = queueRef.current.findIndex((track) => track.id === selectedTrack.id);
      if (queueIndex >= queueRef.current.length - 5) void loadMoreAudiusMixTracks(selectedTrack.mixId);
    }
  }, [activateTrack, loadMoreAudiusMixTracks, player]);

  const togglePlayback = useCallback(() => {
    if (playerPlayingRef.current) player.pause();
    else player.play();
  }, [player]);

  useEffect(() => {
    if (!widgetLaunchTrackId || apiInitializing) return;
    let cancelled = false;

    const playWidgetTrack = async () => {
      const selectedTrack = tracksRef.current.find((track) => track.id === widgetLaunchTrackId)
        ?? await NowPlayingWidgetService.getSavedTrack();
      if (cancelled || !selectedTrack || selectedTrack.id !== widgetLaunchTrackId) return;

      setWidgetLaunchTrackId(null);
      if (activeTrackRef.current?.id === selectedTrack.id) {
        togglePlayback();
        return;
      }

      const nextQueue = tracksRef.current.some((track) => track.id === selectedTrack.id)
        ? tracksRef.current
        : [selectedTrack];
      playTrack(selectedTrack, nextQueue);
    };

    void playWidgetTrack().catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [apiInitializing, playTrack, togglePlayback, tracks, widgetLaunchTrackId]);

  const openPlayer = useCallback(() => {
    setPlayerVisible(true);
  }, []);

  const closePlayer = useCallback(() => {
    setPlayerVisible(false);
  }, []);

  const beginFastForward = useCallback(() => {
    playerPlaybackRateRef.current = 2;
    player.setPlaybackRate(2, 'high');
  }, [player]);

  const endFastForward = useCallback(() => {
    playerPlaybackRateRef.current = 1;
    player.setPlaybackRate(1, 'high');
  }, [player]);

  const toggleQueueAutoplay = useCallback(() => {
    setAutoplayEnabled((enabled) => !enabled);
  }, []);

  const playAllSongs = useCallback((queue = tracksRef.current) => {
    const currentQueue = queue;
    if (currentQueue.length > 0) playSelectedTrack(currentQueue[0], currentQueue);
  }, [playSelectedTrack]);

  const shuffleSongs = useCallback((queue = tracksRef.current) => {
    const shuffled = [...queue].sort(() => Math.random() - 0.5);
    if (shuffled.length > 0) {
      setShuffleEnabled(true);
      playSelectedTrack(shuffled[0], shuffled);
    }
  }, [playSelectedTrack]);

  const playNext = useCallback((track: Track) => {
    const active = activeTrackRef.current;
    if (!active || active.id === track.id) return;
    const currentQueue = queueRef.current.length > 0 ? queueRef.current : tracksRef.current;
    const nextQueue = currentQueue.filter((item) => item.id !== track.id);
    const activeIndex = nextQueue.findIndex((item) => item.id === active.id);
    nextQueue.splice(activeIndex < 0 ? 0 : activeIndex + 1, 0, track);
    updateQueueAndNativePlaylist(nextQueue);
  }, [updateQueueAndNativePlaylist]);

  const advanceQueue = useCallback((trackFinished = false) => {
    const active = activeTrackRef.current;
    if (active?.provider === 'radio') {
      const currentQueue = queueRef.current;
      const currentTrackId = pendingPlaylistTrackIdRef.current ?? active.id;
      const currentIndex = currentQueue.findIndex((track) => track.id === currentTrackId);
      if (currentQueue.length > 0) {
        const nextTrack = currentQueue[(currentIndex + 1 + currentQueue.length) % currentQueue.length];
        if (!navigateNativeQueueToTrack(nextTrack, 'next', true)) playSelectedTrack(nextTrack, currentQueue);
      }
      return;
    }

    if (active?.provider === 'audius') {
      const currentQueue = queueRef.current;
      const currentTrackId = pendingPlaylistTrackIdRef.current ?? active.id;
      const currentIndex = currentQueue.findIndex((track) => track.id === currentTrackId);
      if (active.mixId && currentIndex >= currentQueue.length - 5) {
        void loadMoreAudiusMixTracks(active.mixId);
      }
      if (currentQueue.length > 0) {
        const nextIndex = (currentIndex + 1 + currentQueue.length) % currentQueue.length;
        const nextTrack = currentQueue[nextIndex];
        if (!navigateNativeQueueToTrack(nextTrack, 'next', true)) playSelectedTrack(nextTrack, currentQueue);
      }
      return;
    }

    if (trackFinished && repeatMode === 'one' && activeTrackRef.current) {
      void player.seekTo(0);
      player.play();
      return;
    }

    const currentQueue = queueRef.current.length > 0 ? queueRef.current : tracksRef.current;
    const currentTrackId = pendingPlaylistTrackIdRef.current ?? activeTrackRef.current?.id;
    const currentIndex = currentQueue.findIndex((track) => track.id === currentTrackId);
    const nextIndex = currentIndex + 1;

    if (nextIndex >= 0 && nextIndex < currentQueue.length) {
      const nextTrack = currentQueue[nextIndex];
      if (!navigateNativeQueueToTrack(nextTrack, 'next', false)) playSelectedTrack(nextTrack, currentQueue);
      return;
    }

    if (currentQueue.length === 0) return;

    if (repeatMode === 'all') {
      const firstTrack = currentQueue[0];
      if (!navigateNativeQueueToTrack(firstTrack, 'next', true)) playSelectedTrack(firstTrack, currentQueue);
      return;
    }

    if (trackFinished && autoplayEnabled) {
      const active = activeTrackRef.current;
      const otherTracks = tracksRef.current.filter((item) => item.id !== active?.id);
      const similarTracks = otherTracks.filter((item) =>
        item.artist.toLocaleLowerCase() === active?.artist.toLocaleLowerCase() ||
        item.album.toLocaleLowerCase() === active?.album.toLocaleLowerCase(),
      );
      const candidates = similarTracks.length > 0 ? similarTracks : otherTracks;
      if (candidates.length > 0) {
        const nextTrack = candidates[Math.floor(Math.random() * candidates.length)];
        playSelectedTrack(nextTrack, [...currentQueue, nextTrack]);
      }
    }
  }, [autoplayEnabled, loadMoreAudiusMixTracks, navigateNativeQueueToTrack, player, playSelectedTrack, repeatMode]);

  const handlePlayerStatus = useCallback((status: PlayerPlaybackStatus) => {
    playerCurrentTimeRef.current = status.currentTime;

    if (playerPlayingRef.current !== status.playing) {
      playerPlayingRef.current = status.playing;
      setPlayerIsPlaying(status.playing);
    }
    if (playerDurationRef.current !== status.duration) {
      playerDurationRef.current = status.duration;
      setPlayerDuration(status.duration);
    }

    if (!status.didJustFinish || !activeTrackRef.current) {
      handledFinishedTrack.current = null;
      return;
    }
    if (handledFinishedTrack.current !== activeTrackRef.current.id) {
      handledFinishedTrack.current = activeTrackRef.current.id;
      advanceQueue(true);
    }
  }, [advanceQueue]);

  const skipNext = useCallback(() => advanceQueue(false), [advanceQueue]);

  const toggleQueueShuffle = useCallback(() => {
    const currentQueue = queueRef.current;
    if (!shuffleEnabled && currentQueue.length > 1) {
      const currentIndex = currentQueue.findIndex((item) => item.id === activeTrackRef.current?.id);
      const currentAndPast = currentQueue.slice(0, Math.max(0, currentIndex) + 1);
      const upcoming = currentQueue.slice(currentAndPast.length);
      for (let index = upcoming.length - 1; index > 0; index -= 1) {
        const swapIndex = Math.floor(Math.random() * (index + 1));
        [upcoming[index], upcoming[swapIndex]] = [upcoming[swapIndex], upcoming[index]];
      }
      updateQueueAndNativePlaylist([...currentAndPast, ...upcoming]);
    }
    setShuffleEnabled((enabled) => !enabled);
  }, [shuffleEnabled, updateQueueAndNativePlaylist]);

  const toggleRepeatMode = useCallback(() => {
    setRepeatMode((mode) => mode === 'off' ? 'all' : mode === 'all' ? 'one' : 'off');
  }, []);

  useEffect(() => {
    const requestedTrackIds = getNativePlaylistEntries(queueRef.current, downloadsRef.current)
      .map(({ trackId }) => trackId);
    expoPlaylist.loop = getNativePlaylistLoopMode(
      activeTrack,
      repeatMode,
      playlistTrackIdsRef.current,
      requestedTrackIds,
    );
  }, [activeTrack?.provider, expoPlaylist, repeatMode]);

  const clearUpcomingQueue = useCallback(() => {
    updateQueueAndNativePlaylist(activeTrackRef.current ? [activeTrackRef.current] : []);
    setShuffleEnabled(false);
  }, [updateQueueAndNativePlaylist]);

  const removeQueuedTrack = useCallback((track: Track) => {
    const activeTrackId = activeTrackRef.current?.id;
    updateQueueAndNativePlaylist(queueRef.current.filter((queuedTrack) => (
      queuedTrack.id === activeTrackId || queuedTrack.id !== track.id
    )));
  }, [updateQueueAndNativePlaylist]);

  const playQueueTrack = useCallback((track: Track) => {
    const currentQueue = queueRef.current.length > 0 ? queueRef.current : tracksRef.current;
    playSelectedTrack(track, currentQueue);
  }, [playSelectedTrack]);

  const skipPrevious = useCallback(() => {
    const activeTrack = activeTrackRef.current;
    if (activeTrack?.provider === 'radio') {
      const currentQueue = queueRef.current;
      const currentTrackId = pendingPlaylistTrackIdRef.current ?? activeTrack.id;
      const currentIndex = currentQueue.findIndex((track) => track.id === currentTrackId);
      if (currentQueue.length > 0) {
        const previousTrack = currentQueue[(currentIndex - 1 + currentQueue.length) % currentQueue.length];
        if (!navigateNativeQueueToTrack(previousTrack, 'previous', true)) playSelectedTrack(previousTrack, currentQueue);
      }
      return;
    }

    if (!pendingPlaylistTrackIdRef.current && playerCurrentTimeRef.current > 3) {
      void player.seekTo(0);
      return;
    }
    const currentQueue = queueRef.current.length > 0 ? queueRef.current : tracksRef.current;
    const currentTrackId = pendingPlaylistTrackIdRef.current ?? activeTrackRef.current?.id;
    const currentIndex = currentQueue.findIndex((track) => track.id === currentTrackId);
    if (currentQueue.length > 0) {
      const previousIndex = (currentIndex - 1 + currentQueue.length) % currentQueue.length;
      const previousTrack = currentQueue[previousIndex];
      if (!navigateNativeQueueToTrack(previousTrack, 'previous', true)) playSelectedTrack(previousTrack, currentQueue);
    }
  }, [navigateNativeQueueToTrack, playSelectedTrack, player]);

  const seekTo = useCallback((seconds: number) => {
    void player.seekTo(Math.max(0, seconds));
  }, [player]);

  const beginRewind = useCallback(() => {
    if (rewindSeekIntervalRef.current) clearInterval(rewindSeekIntervalRef.current);
    const startPosition = playerCurrentTimeRef.current;
    const startedAt = Date.now();
    rewindSeekIntervalRef.current = setInterval(() => {
      const elapsed = (Date.now() - startedAt) / 1000;
      const targetPosition = startPosition - elapsed * 2;
      seekTo(targetPosition);
      if (targetPosition <= 0 && rewindSeekIntervalRef.current) {
        clearInterval(rewindSeekIntervalRef.current);
        rewindSeekIntervalRef.current = null;
      }
    }, 100);
  }, [seekTo]);

  const endRewind = useCallback(() => {
    if (rewindSeekIntervalRef.current) {
      clearInterval(rewindSeekIntervalRef.current);
      rewindSeekIntervalRef.current = null;
    }
  }, []);

  useEffect(() => () => {
    if (rewindSeekIntervalRef.current) clearInterval(rewindSeekIntervalRef.current);
  }, []);

  // AudioPlayer.volume is its documented mutable API; Expo's hooks lint rule does not recognize it.
  // eslint-disable-next-line react-hooks/immutability
  const setPlayerVolume = useCallback((volume: number) => {
    const nextVolume = Math.max(0, Math.min(1, volume));
    playerVolumeRef.current = nextVolume;
    setPlayerVolumeState(nextVolume);

    const manager = systemVolumeManager.current;
    if (manager) {
      void manager.setVolume(nextVolume, { type: 'music', showUI: false }).catch(() => undefined);
      return;
    }

    // Keep the Expo Go preview usable when its binary lacks the native volume module.
    player.setVolume(nextVolume);
  }, [player]);

  const updateTrackWithLyrics = useCallback(async (track: Track, lyricsText: string, embeddedOnly = false, embeddedMp3 = false) => {
    const replacementText = lyricsText.trim();
    const lyricsFormat: NonNullable<Track['lyricsFormat']> = embeddedOnly
      ? 'line'
      : track.lyricsFormat ?? (parseLyrics(replacementText).some((line) => line.timeMs !== null) ? 'line' : 'plain');
    const normalizedFormat: NonNullable<Track['lyricsFormat']> = lyricsFormat;
    const isTtml = normalizedFormat === 'ttml' || normalizedFormat === 'word';
    const ttmlText = isTtml ? replacementText : undefined;
    const lyricsTrack: Track = {
      ...track,
      syncedLyrics: normalizedFormat === 'line' ? replacementText : undefined,
      plainLyrics: normalizedFormat === 'plain' ? replacementText : undefined,
      lyricsTtml: ttmlText,
      lyrics: isTtml
        ? parseTtmlLyrics(replacementText)
        : parseLyrics(normalizedFormat === 'line' ? replacementText : undefined, normalizedFormat === 'plain' ? replacementText : undefined),
      lyricsFormat: normalizedFormat,
      lyricsAvailable: true,
      hasSyncedLyrics: normalizedFormat !== 'plain',
      hasPlainLyrics: normalizedFormat === 'plain',
      lyricsSource: embeddedOnly ? 'embedded_lrc' : embeddedMp3 ? 'embedded_musiqapp' : track.lyricsSource,
    };
    const updated = embeddedOnly
      ? await OfflineMusicService.saveEmbeddedSyncedLyrics(lyricsTrack, replacementText)
      : embeddedMp3
        ? await OfflineMusicService.saveEmbeddedLyrics(lyricsTrack, replacementText)
      : (normalizedFormat === 'ttml' || normalizedFormat === 'word') && lyricsTrack.lyricsTtml
        ? await OfflineMusicService.saveTtmlLyrics(lyricsTrack, lyricsTrack.lyricsTtml)
        : normalizedFormat === 'plain'
          ? await OfflineMusicService.savePlainLyrics(lyricsTrack, replacementText)
          : await OfflineMusicService.saveSyncedLyrics(lyricsTrack, replacementText);
    const trackWithFavoriteState = {
      ...updated,
      isFavorite: favoriteIdsRef.current.has(updated.id),
    };
    const nextTracks = tracksRef.current.map((item) => item.id === updated.id ? trackWithFavoriteState : item);
    tracksRef.current = nextTracks;
    setTracks(nextTracks);
    downloadsRef.current = downloadsRef.current.map((item) => item.id === updated.id ? trackWithFavoriteState : item);
    setDownloadedTracks(downloadsRef.current);
    await PlaylistStorageService.updateTrack(trackWithFavoriteState);
    updatePlaybackQueue(queueRef.current.map((item) => item.id === updated.id ? trackWithFavoriteState : item));
    if (activeTrackRef.current?.id === updated.id) {
      activeTrackRef.current = trackWithFavoriteState;
      setActiveTrack(trackWithFavoriteState);
    }
    return trackWithFavoriteState;
  }, [updatePlaybackQueue]);

  const updateTrackEverywhere = useCallback(async (updated: Track) => {
    const matchesTrack = (item: Track) => item.id === updated.id;
    const trackWithFavoriteState = {
      ...updated,
      isFavorite: favoriteIdsRef.current.has(updated.id),
    };
    const nextTracks = tracksRef.current.map((item) => matchesTrack(item) ? { ...item, ...trackWithFavoriteState } : item);
    tracksRef.current = nextTracks;
    setTracks(nextTracks);
    updatePlaybackQueue(queueRef.current.map((item) => matchesTrack(item) ? { ...item, ...trackWithFavoriteState } : item));
    downloadsRef.current = downloadsRef.current.map((item) => matchesTrack(item)
      ? { ...item, ...trackWithFavoriteState, localUri: item.localUri }
      : item,
    );
    setDownloadedTracks(downloadsRef.current);
    setFavoriteTracks((current) => {
      if (trackWithFavoriteState.isFavorite) {
        return [trackWithFavoriteState, ...current.filter((item) => !matchesTrack(item))];
      }
      return current.filter((item) => !matchesTrack(item));
    });
    if (activeTrackRef.current && matchesTrack(activeTrackRef.current)) {
      const active = { ...activeTrackRef.current, ...trackWithFavoriteState, localUri: activeTrackRef.current.localUri };
      activeTrackRef.current = active;
      setActiveTrack(active);
      try {
        player.updateLockScreenMetadata({
          title: active.title,
          artist: active.artist,
          albumTitle: active.album,
          ...(active.artwork ? { artworkUrl: active.artwork } : {}),
        });
      } catch {
        // Keep track editing successful if lock-screen metadata is unavailable.
      }
    }
    await Promise.all([
      OfflineMusicService.updateTrack(trackWithFavoriteState),
      PlaylistStorageService.updateTrack(trackWithFavoriteState),
    ]);
    return trackWithFavoriteState;
  }, [player, updatePlaybackQueue]);

  const toggleFavorite = useCallback(async (track: Track) => {
    const currentFavorite = favoriteStateLoaded.current
      ? favoriteIdsRef.current.has(track.id)
      : Boolean(track.isFavorite ?? favoriteIdsRef.current.has(track.id));
    const isFavorite = !currentFavorite;
    if (isFavorite) favoriteIdsRef.current.add(track.id);
    else favoriteIdsRef.current.delete(track.id);
    try {
      return await updateTrackEverywhere({ ...track, isFavorite });
    } catch (error) {
      if (currentFavorite) favoriteIdsRef.current.add(track.id);
      else favoriteIdsRef.current.delete(track.id);
      await updateTrackEverywhere({ ...track, isFavorite: currentFavorite }).catch(() => undefined);
      throw error;
    }
  }, [updateTrackEverywhere]);

  const toggleActiveTrackFavorite = useCallback(() => {
    const track = activeTrackRef.current;
    if (!track) return;
    void toggleFavorite(track).catch((error) => {
      Alert.alert('Could not update favorite', error instanceof Error ? error.message : 'Try again.');
    });
  }, [toggleFavorite]);

  const deleteTrack = useCallback(async (track: Track) => {
    await MusicCatalogService.deleteTrack(track);
    const nextTracks = tracksRef.current.filter((item) => item.id !== track.id);
    tracksRef.current = nextTracks;
    setTracks(nextTracks);
    setFavoriteTracks((current) => current.filter((item) => item.id !== track.id));
    favoriteIdsRef.current.delete(track.id);
    await PlaylistStorageService.deleteTrack(track.id);
    updateQueueAndNativePlaylist(queueRef.current.filter((item) => item.id !== track.id));
    if (activeTrackRef.current?.id === track.id) {
      player.pause();
      activeTrackRef.current = null;
      setActiveTrack(null);
      setLyricsLoadingTrackId(null);
    }
  }, [player, updateQueueAndNativePlaylist]);

  const createPlaylist = useCallback(async (name: string, cover?: PlaylistCoverSelection) => {
    const remotePlaylist = await MusicCatalogService.createPlaylist(name);
    let coverUri: string | undefined;
    try {
      const coverUrl = cover
        ? await MusicCatalogService.uploadPlaylistCover(remotePlaylist.id, cover.uri, cover.mimeType)
        : undefined;
      coverUri = cover
        ? await PlaylistStorageService.cacheCover(remotePlaylist.id, cover.uri, cover.mimeType)
        : undefined;
      const playlist: PlaylistSummary = { ...remotePlaylist, coverUrl, coverUri, coverCachedUrl: coverUrl, trackCount: 0 };
      await PlaylistStorageService.savePlaylist(playlist);
      setPlaylists((current) => [playlist, ...current.filter((item) => item.id !== playlist.id)]);
      return playlist;
    } catch (error) {
      if (coverUri) await PlaylistStorageService.removeCachedCover(coverUri);
      await MusicCatalogService.deletePlaylist(remotePlaylist.id).catch(() => undefined);
      throw error;
    }
  }, []);

  const addTrackToPlaylist = useCallback(async (playlistId: string, track: Track) => {
    const added = await MusicCatalogService.addTrackToPlaylist(playlistId, track);
    if (!added) return;
    const cachedAdded = await PlaylistStorageService.addTrack(playlistId, track);
    if (!cachedAdded) return;
    setPlaylists((current) => current.map((playlist) => playlist.id === playlistId
      ? { ...playlist, trackCount: playlist.trackCount + 1 }
      : playlist,
    ));
  }, []);

  const removeTrackFromPlaylist = useCallback(async (playlistId: string, track: Track) => {
    const removed = await MusicCatalogService.removeTrackFromPlaylist(playlistId, track);
    const cachedRemoved = await PlaylistStorageService.removeTrack(playlistId, track.id);
    if (!removed && !cachedRemoved) return;
    setPlaylists((current) => current.map((playlist) => playlist.id === playlistId
      ? { ...playlist, trackCount: Math.max(0, playlist.trackCount - 1) }
      : playlist,
    ));
  }, []);

  const deletePlaylist = useCallback(async (playlistId: string) => {
    await MusicCatalogService.deletePlaylist(playlistId);
    await PlaylistStorageService.deletePlaylist(playlistId);
    setPlaylists((current) => current.filter((playlist) => playlist.id !== playlistId));
  }, []);

  const saveTrackLyrics = useCallback(async (track: Track, syncedLyrics: string) => {
    if (track.lyricsSource === 'spicy_lyrics_api') {
      // The result is already cached through the Spicy API for in-app playback.
      // Its terms do not allow exporting it into an audio file.
      return track;
    }
    if (!syncedLyrics.trim()) throw new Error('This result contains no lyric text.');
    const indexedTrack = downloadsRef.current.find((item) => item.id === track.id);
    const fileExists = (uri: string | undefined) => {
      if (!uri) return false;
      try {
        return new File(uri).exists;
      } catch {
        return false;
      }
    };
    let libraryTrack = indexedTrack && fileExists(indexedTrack.localUri) ? indexedTrack : undefined;
    if (!libraryTrack && (indexedTrack?.localUri || track.localUri)) {
      const refreshedTracks = await OfflineMusicService.refreshDownloadedTracks();
      const refreshedTrackById = refreshedTracks.find((item) => item.id === track.id && fileExists(item.localUri));
      const normalizeIdentity = (value: string | undefined) => (value ?? '')
        .normalize('NFKD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/[.,!?\u2018\u2019'"()[\]{}:;_\-]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
      const titleIdentity = normalizeIdentity(track.title);
      const artistIdentity = normalizeIdentity(track.artist);
      const identityMatches = refreshedTracks.filter((item) => (
        fileExists(item.localUri)
        && normalizeIdentity(item.title) === titleIdentity
        && normalizeIdentity(item.artist) === artistIdentity
        && (!track.durationSeconds || !item.durationSeconds || Math.abs(item.durationSeconds - track.durationSeconds) <= 3)
      ));
      libraryTrack = refreshedTrackById ?? (identityMatches.length === 1 ? identityMatches[0] : undefined);
      const refreshedWithFavoriteState = refreshedTracks.map((item) => ({
        ...item,
        isFavorite: favoriteIdsRef.current.has(item.id),
      }));
      downloadsRef.current = refreshedWithFavoriteState;
      tracksRef.current = refreshedWithFavoriteState;
      setDownloadedTracks(refreshedWithFavoriteState);
      setTracks(refreshedWithFavoriteState);
      if (!libraryTrack) {
        throw new Error('The track is still listed in your library, but its current audio file could not be located. Reopen the library and try again.');
      }
    }
    const sourceTrack = libraryTrack
      ? { ...libraryTrack, ...track, id: libraryTrack.id, localUri: libraryTrack.localUri }
      : track;
    const lyricsSource = track.lyricsSource ?? (track.lyricsFormat === 'plain' ? 'saved_text' : 'saved_lrc');
    if (sourceTrack.localUri) {
      const audioFile = new File(sourceTrack.localUri);
      if (audioFile.extension.toLowerCase() === '.mp3') {
        const replacementText = syncedLyrics.trim();
        const isTtml = sourceTrack.lyricsFormat === 'ttml' || sourceTrack.lyricsFormat === 'word';
        const format = isTtml
          ? 'ttml'
          : sourceTrack.lyricsFormat === 'plain'
            ? 'plain'
            : sourceTrack.lyricsFormat === 'line' || parseLyrics(replacementText).some((line) => line.timeMs !== null)
              ? 'line'
              : 'plain';
        const text = replacementText;
        const lyricsTrack = format === 'ttml'
          ? { ...sourceTrack, lyricsFormat: sourceTrack.lyricsFormat, lyricsTtml: text, lyrics: parseTtmlLyrics(text) }
          : format === 'plain'
            ? { ...sourceTrack, lyricsFormat: 'plain' as const, plainLyrics: text, syncedLyrics: undefined, lyricsTtml: undefined, lyrics: parseLyrics(undefined, text) }
            : { ...sourceTrack, lyricsFormat: 'line' as const, syncedLyrics: text, plainLyrics: undefined, lyricsTtml: undefined, lyrics: parseLyrics(text) };
        const preparedMp3 = await Id3SynchronizedLyricsService.createVerifiedMp3WithLyrics(
          sourceTrack.localUri,
          audioFile.name,
          {
            version: 1,
            format,
            text,
            source: sourceTrack.lyricsAttribution?.provider,
            attribution: sourceTrack.lyricsAttribution,
          },
        );
        const isActiveTrack = activeTrackRef.current?.id === sourceTrack.id || activeTrackRef.current?.id === track.id;
        const wasPlaying = playerPlayingRef.current;
        const playbackPosition = playerCurrentTimeRef.current;
        if (isActiveTrack) player.pause();

        try {
          await OfflineMusicService.replaceTrackAudio(sourceTrack, preparedMp3.uri);
          const updated = await updateTrackWithLyrics(
            { ...lyricsTrack, lyricsSource: 'embedded_musiqapp' },
            text,
            false,
            true,
          );
          await OfflineMusicService.setLocalLyricsOverride(sourceTrack.id);
          return updated;
        } finally {
          if (isActiveTrack && sourceTrack.localUri) {
            try {
              rebuildNativeQueue(queueRef.current, sourceTrack.id, false);
              await player.seekTo(playbackPosition);
              if (wasPlaying) player.play();
            } catch {
              if (wasPlaying) player.play();
            }
          }
          if (preparedMp3.exists) preparedMp3.delete();
        }
      }
    }
    const updated = await updateTrackWithLyrics({ ...sourceTrack, lyricsSource }, syncedLyrics);
    await OfflineMusicService.setLocalLyricsOverride(sourceTrack.id);
    return updated;
  }, [player, rebuildNativeQueue, updateTrackWithLyrics]);

  const updateTrack = useCallback(async (track: Track, changes: TrackEditChanges) => {
    const { lyrics, ...metadataChanges } = changes;
    const updatedMetadata = await MusicCatalogService.updateTrack(track, metadataChanges);
    if (lyrics === undefined) return updateTrackEverywhere(updatedMetadata);

    const editedLyrics = lyrics.trim();
    if (!editedLyrics) {
      const clearedTrack = await OfflineMusicService.clearEmbeddedLyrics(updatedMetadata);
      return updateTrackEverywhere(clearedTrack);
    }
    const ttml = /<(?:[\w.-]+:)?tt\b/i.test(editedLyrics);
    const ttmlLines = ttml ? parseTtmlLyrics(editedLyrics) : [];
    const timed = ttmlLines.length > 0 || parseLyrics(editedLyrics).some((line) => line.timeMs !== null && line.text.trim());
    const lyricsTrack: Track = {
      ...updatedMetadata,
      syncedLyrics: ttml ? undefined : timed ? editedLyrics : undefined,
      plainLyrics: !ttml && !timed ? editedLyrics : undefined,
      lyrics: ttml ? ttmlLines : parseLyrics(timed ? editedLyrics : undefined, timed ? undefined : editedLyrics),
      lyricsFormat: ttml ? 'ttml' : timed ? 'line' : 'plain',
      lyricsTtml: ttml ? editedLyrics : undefined,
      lyricsAvailable: Boolean(editedLyrics),
      hasSyncedLyrics: ttml || timed,
      hasPlainLyrics: Boolean(!ttml && !timed),
      lyricsSource: ttml ? 'saved_ttml' : timed ? 'saved_lrc' : undefined,
      lyricsAttribution: undefined,
    };
    return saveTrackLyrics(lyricsTrack, editedLyrics);
  }, [saveTrackLyrics, updateTrackEverywhere]);

  const savePlayerMenuTrack = useCallback(async (track: Track, changes: TrackEditChanges) => {
    await updateTrack(track, changes);
  }, [updateTrack]);

  const saveSynchronizedTrack = useCallback(async (
    track: Track,
    preparedMp3Uri: string,
    syncedLyrics: string,
    mode: 'overwrite' | 'new',
  ) => {
    const timedLines = parseLyrics(syncedLyrics).filter((line) => line.timeMs !== null && line.text.trim());
    if (timedLines.length === 0) throw new Error('This result does not contain valid synced LRC lines.');

    if (mode === 'overwrite') {
      const isActiveTrack = activeTrackRef.current?.id === track.id;
      const wasPlaying = playerPlayingRef.current;
      const playbackPosition = playerCurrentTimeRef.current;
      if (isActiveTrack) player.pause();

      try {
        await OfflineMusicService.replaceTrackAudio(track, preparedMp3Uri);
        const updated = await updateTrackWithLyrics({ ...track, lyricsSource: 'embedded_lrc' }, syncedLyrics, true);
        await OfflineMusicService.setLocalLyricsOverride(track.id);
        return updated;
      } finally {
        if (isActiveTrack && track.localUri) {
          try {
            rebuildNativeQueue(queueRef.current, track.id, false);
            await player.seekTo(playbackPosition);
            if (wasPlaying) player.play();
          } catch {
            if (wasPlaying) player.play();
          }
        }
      }
    }

    const importedTrack = await OfflineMusicService.importLocalFile(
      preparedMp3Uri,
      track.title,
      track.artist,
      track.album,
    );
    const namedTrack = { ...importedTrack, title: `${track.title} (Synced)` };
    await OfflineMusicService.updateTrack(namedTrack);
    const updated = await OfflineMusicService.saveEmbeddedSyncedLyrics(
      { ...namedTrack, lyricsSource: 'embedded_lrc' },
      syncedLyrics,
    );
    await OfflineMusicService.setLocalLyricsOverride(updated.id);
    const trackWithFavoriteState = {
      ...updated,
      isFavorite: favoriteIdsRef.current.has(updated.id),
    };
    downloadsRef.current = [trackWithFavoriteState, ...downloadsRef.current.filter((item) => item.id !== updated.id)];
    setDownloadedTracks(downloadsRef.current);
    const nextTracks = [trackWithFavoriteState, ...tracksRef.current.filter((item) => item.id !== updated.id)];
    tracksRef.current = nextTracks;
    setTracks(nextTracks);
    void NowPlayingWidgetService.initialize(nextTracks).catch(() => undefined);
    return trackWithFavoriteState;
  }, [player, rebuildNativeQueue, updateTrackWithLyrics]);

  const checkTrackLyrics = useCallback(async (track: Track, forceOnline = false, excludedCandidateSignatures: string[] = []) => {
    void forceOnline;
    return MusicCatalogService.searchLyricsForChecker(track, excludedCandidateSignatures);
  }, []);

  const downloadTrack = useCallback(async (track: Track) => {
    setDownloadingTrackIds((current) => current.includes(track.id) ? current : [...current, track.id]);
    try {
      let trackWithLyrics = track;
      try {
        trackWithLyrics = await MusicCatalogService.getLyrics(track, true, false, false);
      } catch {
        try {
          trackWithLyrics = await MusicCatalogService.getLyrics(track, false, false, false);
        } catch {
          // Lyrics are optional; the audio can still be saved for offline playback.
        }
      }
      const savedTrack = await OfflineMusicService.downloadTrack(trackWithLyrics);
      await PlaylistStorageService.updateTrack(savedTrack);
      downloadsRef.current = [...downloadsRef.current.filter((item) => item.id !== savedTrack.id), savedTrack];
      setDownloadedTracks(downloadsRef.current);
      const nextTracks = [savedTrack, ...tracksRef.current.filter((item) => item.id !== savedTrack.id)];
      tracksRef.current = nextTracks;
      setTracks(nextTracks);
      return savedTrack;
    } finally {
      setDownloadingTrackIds((current) => current.filter((id) => id !== track.id));
    }
  }, []);

  const deleteDownloadedTracks = useCallback(async (trackIds: string[]) => {
    const result = await OfflineMusicService.removeDownloadedTracks(trackIds);
    const removedIds = new Set(result.removedTrackIds);
    if (removedIds.size === 0) return result.freedBytes;

    const removedTracks = downloadsRef.current.filter((track) => removedIds.has(track.id));
    downloadsRef.current = downloadsRef.current.filter((track) => !removedIds.has(track.id));
    setDownloadedTracks(downloadsRef.current);

    const clearOfflineSource = (track: Track): Track => ({ ...track, localUri: undefined, lyricsFileUri: undefined });
    const nextTracks = tracksRef.current.flatMap((track) => {
      if (!removedIds.has(track.id)) return [track];
      if (!track.streamUrl) return [];
      return [clearOfflineSource(track)];
    });
    tracksRef.current = nextTracks;
    setTracks(nextTracks);
    setFavoriteTracks((current) => current.map((track) => removedIds.has(track.id) ? clearOfflineSource(track) : track));
    updateQueueAndNativePlaylist(queueRef.current.flatMap((track) => {
      if (!removedIds.has(track.id)) return [track];
      if (!track.streamUrl) return [];
      return [clearOfflineSource(track)];
    }));

    await Promise.all(removedTracks.map((track) =>
      PlaylistStorageService.updateTrack(clearOfflineSource(track)).catch(() => undefined),
    ));

    if (activeTrackRef.current && removedIds.has(activeTrackRef.current.id)) {
      player.pause();
      activeTrackRef.current = null;
      setActiveTrack(null);
      setLyricsLoadingTrackId(null);
    }
    return result.freedBytes;
  }, [player, updateQueueAndNativePlaylist]);

  const importAudioToLibrary = useCallback(async (
    url: string,
    title: string,
    artist: string,
    sourceUrl: string,
    onProgress: Parameters<typeof MusicCatalogService.importAudioUrl>[4],
    artworkUrl = '',
  ) => {
    const importedTrack = await MusicCatalogService.importAudioUrl(url, title, artist, sourceUrl, onProgress, artworkUrl);
    downloadsRef.current = [importedTrack, ...downloadsRef.current.filter((track) => track.id !== importedTrack.id)];
    setDownloadedTracks(downloadsRef.current);
    const nextTracks = [importedTrack, ...tracksRef.current.filter((track) => track.id !== importedTrack.id)];
    tracksRef.current = nextTracks;
    setTracks(nextTracks);
    void NowPlayingWidgetService.initialize(nextTracks).catch(() => undefined);
    return importedTrack;
  }, []);

  const importLocalAudioFile = useCallback(async (
    uri: string,
    title: string,
    artist: string,
    sourceUrl = '',
    artworkUrl = '',
  ) => {
    const importedTrack = await OfflineMusicService.importLocalFile(uri, title, artist, '', sourceUrl, artworkUrl);
    downloadsRef.current = [importedTrack, ...downloadsRef.current.filter((track) => track.id !== importedTrack.id)];
    setDownloadedTracks(downloadsRef.current);
    const nextTracks = [importedTrack, ...tracksRef.current.filter((track) => track.id !== importedTrack.id)];
    tracksRef.current = nextTracks;
    setTracks(nextTracks);
    void NowPlayingWidgetService.initialize(nextTracks).catch(() => undefined);
    return importedTrack;
  }, []);

  const importLocalFile = useCallback(async () => {
    const picked = await File.pickFileAsync({ mimeTypes: 'audio/*' });
    if (picked.canceled || !picked.result) return null;
    const title = picked.result.name.replace(/\.[^.]+$/, '').replace(/[-_]+/g, ' ').trim();
    return importLocalAudioFile(picked.result.uri, title, 'Unknown artist');
  }, [importLocalAudioFile]);

  const importMusicFolder = useCallback(async () => {
    let sourceDirectory: Directory;
    try {
      sourceDirectory = await Directory.pickDirectoryAsync();
    } catch (error) {
      if (error instanceof Error && /cancel/i.test(error.message)) return null;
      throw error;
    }
    const result = await OfflineMusicService.importLocalFolder(sourceDirectory);
    if (result.importedCount === 0) return result;
    const localTracks = await OfflineMusicService.getDownloadedTracks();
    downloadsRef.current = localTracks;
    setDownloadedTracks(localTracks);
    const favoriteIds = favoriteIdsRef.current;
    const nextTracks = localTracks.map((track) => ({ ...track, isFavorite: favoriteIds.has(track.id) }));
    tracksRef.current = nextTracks;
    setTracks(nextTracks);
    void NowPlayingWidgetService.initialize(nextTracks).catch(() => undefined);
    return result;
  }, []);

  const recentlyAddedTracks = useMemo(() => tracks
    .map((track) => {
      const dateAdded = typeof track.dateAdded === 'number'
        ? track.dateAdded
        : typeof track.dateAdded === 'string'
          ? Date.parse(track.dateAdded)
          : 0;
      return { track, dateAdded: Number.isFinite(dateAdded) ? dateAdded : 0 };
    })
    .sort((first, second) => second.dateAdded - first.dateAdded || first.track.title.localeCompare(second.track.title))
    .slice(0, 10)
    .map(({ track }) => track), [tracks]);

  const playbackActions = useMemo(() => ({
    tracks,
    activeTrack,
    recentlyAddedTracks,
    downloadedTracks,
    hasActiveTrack: Boolean(activeTrack),
    favoriteTracks,
    playlists,
    spicyLyricsEnabled,
    spicyLyricsConfigured,
    spicyLyricsAutoDownloadOverCellular,
    setSpicyLyricsEnabled,
    setSpicyLyricsAutoDownloadOverCellular,
    setSpicyLyricsApiKey,
    setSpicyLyricsIgnored,
    lineSyncedWordWaveEnabled,
    setLineSyncedWordWaveEnabled,
    apiConnected,
    apiInitializing,
    isLoadingTracks,
    loadError,
    downloadedTrackIds: downloadedTracks.map((track) => track.id),
    downloadingTrackIds,
    searchTracks,
    loadAllTracks,
    loadFavoriteTracks,
    loadPlaylists,
    loadPlaylistTracks,
    checkTrackLyrics,
    saveTrackLyrics,
    saveSynchronizedTrack,
    connectToLibrary,
    disconnectFromLibrary,
    downloadTrack,
    deleteDownloadedTracks,
    importAudioToLibrary,
    importLocalFile,
    importLocalAudioFile,
    importMusicFolder,
    updateTrack,
    deleteTrack,
    toggleFavorite,
    createPlaylist,
    addTrackToPlaylist,
    removeTrackFromPlaylist,
    deletePlaylist,
    playNext,
    playTrack,
    togglePlayback,
    playAllSongs,
    shuffleSongs,
  }), [
    downloadTrack,
    deleteDownloadedTracks,
    addTrackToPlaylist,
    removeTrackFromPlaylist,
    createPlaylist,
    deletePlaylist,
    deleteTrack,
    importAudioToLibrary,
    importLocalFile,
    importLocalAudioFile,
    importMusicFolder,
    downloadedTracks,
    spicyLyricsEnabled,
    spicyLyricsConfigured,
    spicyLyricsAutoDownloadOverCellular,
    setSpicyLyricsEnabled,
    setSpicyLyricsAutoDownloadOverCellular,
    setSpicyLyricsApiKey,
    setSpicyLyricsIgnored,
    lineSyncedWordWaveEnabled,
    setLineSyncedWordWaveEnabled,
    favoriteTracks,
    checkTrackLyrics,
    downloadingTrackIds,
    isLoadingTracks,
    apiConnected,
    apiInitializing,
    loadError,
    playAllSongs,
    playTrack,
    togglePlayback,
    searchTracks,
    loadAllTracks,
    saveTrackLyrics,
    saveSynchronizedTrack,
    shuffleSongs,
    connectToLibrary,
    disconnectFromLibrary,
    tracks,
    recentlyAddedTracks,
    activeTrack,
    playlists,
    loadFavoriteTracks,
    loadPlaylists,
    loadPlaylistTracks,
    playNext,
    toggleFavorite,
    updateTrack,
  ]);

  return (
    <SafeAreaProvider initialMetrics={initialWindowMetrics} style={{ flex: 1, backgroundColor: colors.background }}>
      <GestureHandlerRootView style={{ flex: 1, backgroundColor: colors.background }}>
        <Animated.View
          onLayout={startStartupFade}
          style={{ flex: 1, opacity: startupFadeOpacity }}
        >
          <StatusBar barStyle={isDark ? 'light-content' : 'dark-content'} animated />
          <PlayerStatusBridge
            playlist={expoPlaylist}
            onStatus={handlePlayerStatus}
            onTrackIndexChange={handlePlaylistTrackIndexChange}
          />
          <AndroidUpdatePrompt />
          <PlaybackContext.Provider value={playbackActions}>
            <LibrarySelectionBarContext.Provider value={librarySelectionBarContextValue}>
              <RadioPlaybackStatusContext.Provider value={playerIsPlaying}>
                <NavigationContainer
                  onStateChange={(navigationState) => {
                    const focusedTab = navigationState?.routes[navigationState.index ?? 0];
                    const focusedTabState = focusedTab?.name === 'Library' ? focusedTab.state : undefined;
                    const focusedLibraryScreen = focusedTabState?.routes?.[focusedTabState.index ?? 0];
                    setIsLibraryProfilePageActive(
                      focusedLibraryScreen?.name === 'ProfileSettings'
                        || focusedLibraryScreen?.name === 'Account'
                        || focusedLibraryScreen?.name === 'EditPassword'
                        || focusedLibraryScreen?.name === 'ChangeEmail',
                    );

                    const active = focusedTab?.name === 'Library'
                      && (focusedLibraryScreen?.name === 'LrcSynchronizer'
                        || focusedLibraryScreen?.name === 'LrcSyncEditor');
                    setIsLrcSynchronizerActive(active);
                  }}
                >
                  <Tab.Navigator
                    tabBar={(props) => <CustomTabBar {...props} />}
                    screenOptions={{ headerShown: false, sceneStyle: { backgroundColor: colors.background } }}
                    initialRouteName="Library"
                  >
                    <Tab.Screen name="Home" component={HomeTabScreen} />
                    <Tab.Screen name="Radio" component={RadioTabScreen} />
                    <Tab.Screen name="Library" component={LibraryTabScreen} />
                    <Tab.Screen name="Search" component={SearchScreen} />
                  </Tab.Navigator>
                </NavigationContainer>
              </RadioPlaybackStatusContext.Provider>
            </LibrarySelectionBarContext.Provider>
          </PlaybackContext.Provider>
          {activeTrack && (librarySelectionBar === null || playerVisible) ? (
            <Animated.View
              pointerEvents={isLibraryChromeHidden ? 'none' : 'box-none'}
              accessibilityElementsHidden={isLibraryChromeHidden}
              importantForAccessibility={isLibraryChromeHidden ? 'no-hide-descendants' : 'auto'}
              style={{
                position: 'absolute',
                top: 0,
                left: 0,
                right: 0,
                bottom: 0,
                zIndex: 20,
                opacity: playerChromeHideProgress.interpolate({ inputRange: [0, 1], outputRange: [1, 0] }),
                transform: [{ translateY: playerChromeHideProgress.interpolate({ inputRange: [0, 1], outputRange: [0, 36] }) }],
              }}
            >
              <PlayerOverlay
                visible={playerVisible}
                track={activeTrack}
                lyricsLoadingTrackId={lyricsLoadingTrackId}
                lineSyncedWordWaveEnabled={lineSyncedWordWaveEnabled}
                isFavorite={Boolean(activeTrack.isFavorite)}
                isPlaying={playerIsPlaying}
                durationSeconds={playerDuration || activeTrack.durationSeconds || 0}
                volume={playerVolume}
                queue={playbackQueue}
                shuffleEnabled={shuffleEnabled}
                repeatMode={repeatMode}
                autoplayEnabled={autoplayEnabled}
                onOpen={openPlayer}
                onClose={closePlayer}
                onTogglePlayback={togglePlayback}
                onSkipPrevious={skipPrevious}
                onSkipNext={skipNext}
                onHoldPreviousStart={beginRewind}
                onHoldPreviousEnd={endRewind}
                onHoldNextStart={beginFastForward}
                onHoldNextEnd={endFastForward}
                onSeek={seekTo}
                onVolumeChange={setPlayerVolume}
                onToggleFavorite={toggleActiveTrackFavorite}
                playlists={playlists}
                hasActiveTrack={Boolean(activeTrack)}
                onPlayNext={playNext}
                onToggleTrackFavorite={toggleFavorite}
                onAddToPlaylist={addTrackToPlaylist}
                onCreatePlaylist={createPlaylist}
                onSaveTrack={savePlayerMenuTrack}
                onDeleteTrack={deleteTrack}
                onPlayQueueTrack={playQueueTrack}
                onToggleShuffle={toggleQueueShuffle}
                onToggleRepeat={toggleRepeatMode}
                onToggleAutoplay={toggleQueueAutoplay}
                onClearQueue={clearUpcomingQueue}
                onRemoveQueueTrack={removeQueuedTrack}
              />
            </Animated.View>
          ) : null}
        </Animated.View>
      </GestureHandlerRootView>
    </SafeAreaProvider>
  );
}
