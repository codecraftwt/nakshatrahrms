import Geolocation from 'react-native-geolocation-service';
import BackgroundService from 'react-native-background-actions';
import { PermissionsAndroid, Platform, Alert, Linking, NativeModules } from 'react-native';
// Removed unused uuid import
import api from '../api/axiosInstance';
import { Q } from '@nozbe/watermelondb';
import { database, LocationPoint } from '../database';

// ─── Constants ────────────────────────────────────────────────────────────────
const MAX_QUEUE_SIZE             = 10000;  // ~27 hours offline at 10-second intervals
const ACCURACY_THRESHOLD         = 300;    // metres — standard acceptable accuracy
const ACCURACY_FALLBACK_THRESHOLD = 2500;  // metres — only used after repeated rejects to survive Doze mode
const TRACKING_DELAY_MS          = 4000;   // Android keep-alive heartbeat (ms)
const BATCH_WRITE_SIZE           = 20;     // flush processed IDs every N items
const MIN_DISTANCE_METERS        = 5;      // below this = "stationary" for jitter purposes
const MAX_SPEED_KMH              = 200;    // ignore GPS spikes implying > 200 km/h
const STATIONARY_PING_INTERVAL_MS = 5 * 60 * 1000; // force a "still here" ping every 5 min
const MAX_CONSECUTIVE_SPEED_REJECTS = 3;   // force-accept a point after this many rejects

// ─── Types ────────────────────────────────────────────────────────────────────

// Minimal shape returned by both getCurrentPosition and watchPosition
interface PositionResult {
  coords: {
    latitude: number;
    longitude: number;
    accuracy: number | null;
  };
  timestamp: number;
}

// ─── Module-level state ───────────────────────────────────────────────────────
let isProcessingQueue = false;
let iosWatchId: number | null = null;
let androidWatchId: number | null = null;
let androidNetworkWatchId: number | null = null;
let lastRecordedPoint: { lat: number; lng: number; time: number } | null = null;
let consecutiveSpeedRejects = 0;
let consecutiveAccuracyRejects = 0;
let isTrackingStopped = false; // guard against callbacks firing after stopTracking
let lastLocationCallbackTime = 0; // watchdog timer to detect watchPosition stalls
let lastSyncAttemptTime = 0;
const retryCounts = new Map<string, number>(); // track retry attempts per offline point id
let hasShownBatteryPrompt = false; // track if we already showed the battery alert this session
let startTrackingPromise: Promise<void> | null = null; // mutex to prevent concurrent foreground service starts

const { PipModule, BgLocationModule } = NativeModules;

export type LocationListener = (lat: number, lng: number) => void;
const listeners = new Set<LocationListener>();

const isBBKDevice = Platform.OS === 'android' && 
  (((Platform.constants as any)?.Brand?.toLowerCase() === 'oneplus' || 
    (Platform.constants as any)?.Manufacturer?.toLowerCase() === 'oneplus' ||
    (Platform.constants as any)?.Brand?.toLowerCase() === 'vivo' || 
    (Platform.constants as any)?.Manufacturer?.toLowerCase() === 'vivo' ||
    (Platform.constants as any)?.Brand?.toLowerCase() === 'oppo' || 
    (Platform.constants as any)?.Manufacturer?.toLowerCase() === 'oppo' ||
    (Platform.constants as any)?.Brand?.toLowerCase() === 'realme' || 
    (Platform.constants as any)?.Manufacturer?.toLowerCase() === 'realme'));

// ─── Kalman Filter State & Helpers ───────────────────────────────────────────
let kalmanLat = 0;
let kalmanLng = 0;
let kalmanVariance = -1; // -1 means uninitialized
let kalmanLastTimestamp = 0;

const resetKalmanFilter = (): void => {
  kalmanVariance = -1;
  kalmanLat = 0;
  kalmanLng = 0;
  kalmanLastTimestamp = 0;
};

/**
 * Applies a 2D Kalman Filter to smooth GPS coordinates.
 * qMetresPerSecond represents process noise (how fast coordinates can change).
 * minAccuracy represents measurement noise floor (standard deviation floor in meters).
 */
const applyKalmanFilter = (
  lat: number,
  lng: number,
  accuracy: number,
  timestampMs: number,
  qMetresPerSecond: number = 3.0,
  minAccuracy: number = 1.0
): { latitude: number; longitude: number } => {
  const r = Math.max(accuracy, minAccuracy) * Math.max(accuracy, minAccuracy);

  if (kalmanVariance < 0) {
    kalmanVariance = r;
    kalmanLat = lat;
    kalmanLng = lng;
    kalmanLastTimestamp = timestampMs;
    return { latitude: lat, longitude: lng };
  }

  if (timestampMs <= kalmanLastTimestamp) {
    // stale/out-of-order fix from the other provider — ignore for filter purposes
    return { latitude: kalmanLat, longitude: kalmanLng };
  }

  const dt = (timestampMs - kalmanLastTimestamp) / 1000.0;
  kalmanLastTimestamp = timestampMs;

  if (dt > 0) {
    // Increase estimated uncertainty based on elapsed time and process noise
    kalmanVariance += dt * qMetresPerSecond * qMetresPerSecond;
  }

  // Kalman Gain: K = uncertainty / (uncertainty + measurement_noise)
  const k = kalmanVariance / (kalmanVariance + r);

  // Update estimate
  kalmanLat += k * (lat - kalmanLat);
  kalmanLng += k * (lng - kalmanLng);

  // Update uncertainty
  kalmanVariance = (1.0 - k) * kalmanVariance;

  return { latitude: kalmanLat, longitude: kalmanLng };
};


// ─── Haversine distance (metres) ──────────────────────────────────────────────
/**
 * Returns the great-circle distance between two lat/lng points in metres.
 * Used for the minimum-distance and speed-sanity filters.
 */
const haversineDistance = (
  a: { lat: number; lng: number },
  b: { latitude: number; longitude: number },
): number => {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const R = 6_371_000; // Earth radius in metres
  const dLat = toRad(b.latitude - a.lat);
  const dLon = toRad(b.longitude - a.lng);
  const sinHalfLat = Math.sin(dLat / 2);
  const sinHalfLon = Math.sin(dLon / 2);
  const h =
    sinHalfLat * sinHalfLat +
    Math.cos(toRad(a.lat)) * Math.cos(toRad(b.latitude)) * sinHalfLon * sinHalfLon;
  return 2 * R * Math.asin(Math.sqrt(h));
};

// ─── Storage helpers ──────────────────────────────────────────────────────────
const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

// ─── Shared location handler (used by BOTH platforms) ────────────────────────
/**
 * Single source of truth for handling a location fix.
 * Called by:
 *   - Android: watchPosition callback inside foreground service
 *   - iOS:     watchPosition callback
 *
 * Applies accuracy filter → distance/stationary filter → speed sanity check →
 * builds payload → appends to queue → triggers drain.
 */
const handleLocationUpdate = async (position: PositionResult): Promise<void> => {
  // Guard: if tracking was stopped, ignore any late-arriving callbacks
  if (isTrackingStopped) return;

  // Update watchdog timestamp on any location activity from native side
  lastLocationCallbackTime = Date.now();

  if (lastRecordedPoint && position.timestamp <= lastRecordedPoint.time) {
    console.warn('[LocationService] Dropping stale/out-of-order fix');
    return;
  }

  // 1. Accuracy gate (with fallback for Doze mode cell-tower fixes)
  const accuracy = position.coords.accuracy;
  if (accuracy !== null) {
    if (accuracy > ACCURACY_FALLBACK_THRESHOLD) {
      console.log('[LocationService] Dropping severely inaccurate fix:', accuracy);
      return;
    }
    
    if (accuracy > ACCURACY_THRESHOLD) {
      consecutiveAccuracyRejects++;
      if (consecutiveAccuracyRejects < 3) {
        console.log('[LocationService] Skipping inaccurate fix, accuracy:', accuracy);
        return;
      }
      console.warn('[LocationService] Accepting point despite low accuracy — too many consecutive rejects');
    }
  }
  
  // Reset accuracy rejects since we got a good point (or force-accepted one)
  consecutiveAccuracyRejects = 0;

  // 1.5 Apply Kalman Filter to smooth out coords and reduce stationary drift
  const currentAccuracy = position.coords.accuracy ?? 30.0;
  const filtered = applyKalmanFilter(
    position.coords.latitude,
    position.coords.longitude,
    currentAccuracy,
    position.timestamp
  );

  // Overwrite coordinates with smoothed values for distance & speed checks
  position.coords.latitude = filtered.latitude;
  position.coords.longitude = filtered.longitude;


  if (lastRecordedPoint) {
    const dist = haversineDistance(lastRecordedPoint, position.coords);
    const timeSinceLastMs = position.timestamp - lastRecordedPoint.time;

    // Calculate speed
    if (timeSinceLastMs > 0) {
      const speedKmH = (dist / (timeSinceLastMs / 1000)) * 3.6;
      
      const isPingNeeded = timeSinceLastMs >= STATIONARY_PING_INTERVAL_MS;

      if (!isPingNeeded) {
        // 2. GPS Fluctuation Filter
        // If distance is <= 5 meters and speed is < 3 km/h -> Drop point (Idle)
        // If distance is <= 5 meters and speed is >= 3 km/h -> Drop point (Micro GPS Spike)
        if (dist <= 5) {
          return;
        }
        // If distance > 5 meters, we keep the point (Real movement, including slow walking)
      }

      // 3. Speed sanity check — reject massive GPS teleport spikes (> 200 km/h)
      if (speedKmH > MAX_SPEED_KMH) {
        consecutiveSpeedRejects++;
        if (consecutiveSpeedRejects < MAX_CONSECUTIVE_SPEED_REJECTS) {
          console.log(
            '[LocationService] Skipping massive GPS spike, implied speed:',
            speedKmH.toFixed(1),
            'km/h',
          );
          return;
        }
        console.warn(
          '[LocationService] Accepting point despite speed flag — too many consecutive rejects',
        );
      }
    } else {
      return; // Drop immediate duplicates
    }
  }

  // Reset reject streak on any accepted point
  consecutiveSpeedRejects = 0;

  // Update last recorded point for next comparison
  lastRecordedPoint = {
    lat: position.coords.latitude,
    lng: position.coords.longitude,
    time: position.timestamp,
  };

  // Notify listeners of the new coordinate
  listeners.forEach((callback) => {
    try {
      callback(position.coords.latitude, position.coords.longitude);
    } catch (err) {
      console.warn('[LocationService] Listener notification error:', err);
    }
  });

  try {
    const locationPointsCollection = database.collections.get<LocationPoint>('location_points');

    // Cap queue size — drop oldest when full
    const count = await locationPointsCollection.query().fetchCount();
    if (count >= MAX_QUEUE_SIZE) {
      console.warn('[LocationService] Queue full — dropping oldest point');
      const oldestPoints = await locationPointsCollection.query(
        Q.sortBy('created_at', Q.asc),
        Q.take(1)
      ).fetch();
      if (oldestPoints.length > 0) {
        await database.write(async () => {
          await oldestPoints[0].destroyPermanently();
        });
      }
    }

    // Save coordinate to SQLite via WatermelonDB
    await database.write(async () => {
      await locationPointsCollection.create((point) => {
        point.latitude = position.coords.latitude;
        point.longitude = position.coords.longitude;
        point.datetime = new Date(position.timestamp).toISOString();
      });
    });
    if (__DEV__) {
      console.log('[LocationService] Saved coordinate to WatermelonDB:', position.coords.latitude, position.coords.longitude);
    }
  } catch (dbError) {
    console.warn('[LocationService] Database write error:', dbError);
  }

  // Fire-and-forget — explicit catch so failures never kill the caller's loop
  processQueue().catch((e) =>
    console.warn('[LocationService] processQueue error:', e),
  );
};

// ─── Queue processor ──────────────────────────────────────────────────────────
/**
 * Drains the offline queue, sending each point to the server in order.
 *
 * Error handling:
 *   4xx → drop the point (bad data would block the queue forever)
 *   5xx / network error → stop and retry on next cycle
 *
 * Race condition fix: after a successful pass, re-reads the queue.
 * If new items arrived while we were draining, it loops again.
 *
 * Performance: flushes removals to AsyncStorage every BATCH_WRITE_SIZE
 * items instead of after every single item.
 */
const processQueue = async (): Promise<void> => {
  if (isProcessingQueue) return;
  isProcessingQueue = true;

  try {
    const locationPointsCollection = database.collections.get<LocationPoint>('location_points');
    let continueProcessing = true;

    while (continueProcessing) {
      const queue = await locationPointsCollection.query(Q.sortBy('created_at', Q.asc)).fetch();
      if (queue.length === 0) {
        console.log('[LocationService] Offline queue is empty. Nothing to sync.');
        break;
      }

      console.log(`[LocationService] Starting sync for ${queue.length} offline coordinates...`);
      let networkFailed = false;
      const processedIds = new Set<string>();

      for (const item of queue) {
        try {
          await api.post('/tracking/location', {
            id: item.id,
            latitude: item.latitude,
            longitude: item.longitude,
            datetime: item.datetime,
          }, { timeout: 15000 });
          console.log('[LocationService] Successfully synced location coordinate:', item.latitude, item.longitude, 'at', item.datetime);
          processedIds.add(item.id);
          retryCounts.delete(item.id);
        } catch (error: any) {
          if (
            error.response &&
            error.response.status >= 400 &&
            error.response.status < 500
          ) {
            // 4xx — bad payload, drop so it never blocks the queue
            console.warn(
              '[LocationService] 4xx — dropping point:',
              error.response.status,
              error.response.data,
            );
            processedIds.add(item.id);
            retryCounts.delete(item.id);
          } else {
            // Network down or 5xx — pause, retry next cycle
            const retries = (retryCounts.get(item.id) || 0) + 1;
            if (retries >= 20) {
              console.warn('[LocationService] Quarantining point after 20 failed attempts:', item.id);
              processedIds.add(item.id);
              retryCounts.delete(item.id);
            } else {
              retryCounts.set(item.id, retries);
              console.warn(
                '[LocationService] Network/5xx error — pausing:',
                error?.message,
              );
              networkFailed = true;
              break;
            }
          }
        }

        // Batch flush every BATCH_WRITE_SIZE to keep memory and I/O low
        if (processedIds.size >= BATCH_WRITE_SIZE) {
          const idsToFlush = new Set(processedIds);
          processedIds.clear();
          await database.write(async () => {
            const pointsToDestroy = queue.filter((p) => idsToFlush.has(p.id));
            await database.batch(
              ...pointsToDestroy.map((p) => p.prepareDestroyPermanently())
            );
          });
        }
      }

      // Final flush for the tail of this pass
      if (processedIds.size > 0) {
        const idsToFlush = new Set(processedIds);
        processedIds.clear();
        await database.write(async () => {
          const pointsToDestroy = queue.filter((p) => idsToFlush.has(p.id));
          await database.batch(
            ...pointsToDestroy.map((p) => p.prepareDestroyPermanently())
          );
        });
      }

      if (networkFailed) {
        continueProcessing = false;
      } else {
        // Race condition fix: check for items added during this pass
        const remainingCount = await locationPointsCollection.query().fetchCount();
        continueProcessing = remainingCount > 0;
      }
    }
  } catch (e) {
    console.warn('[LocationService] Unexpected processQueue error:', e);
  } finally {
    isProcessingQueue = false;
  }
};

// ─── Android background task ──────────────────────────────────────────────────
/**
 * Runs as a Foreground Service on Android via react-native-background-actions.
 *
 * HYBRID APPROACH:
 *   1. `watchPosition` (distanceFilter: 10m) — handles movement tracking.
 *      The OS fires callbacks at actual position changes, following curves
 *      and turns accurately.
 *   2. Periodic `getCurrentPosition` in the keep-alive loop — ensures the
 *      API is hit regularly even when the user is stationary. The distance
 *      and stationary-ping filters inside `handleLocationUpdate` prevent
 *      duplicate points when both sources fire close together.
 *
 * This guarantees: accurate road tracking when moving, AND regular pings
 * when sitting still (e.g. at a desk, in a meeting).
 */
const trackingTask = async (taskDataArguments: any): Promise<void> => {
  const { delay } = taskDataArguments;

  // 1. Start native watchPosition for accurate movement tracking (GPS)
  androidWatchId = Geolocation.watchPosition(
    async (position) => {
      try {
        await handleLocationUpdate(position);
      } catch (e) {
        console.warn('[LocationService] Android watchPosition handler error:', e);
      }
    },
    (error) => {
      console.warn('[LocationService] Android watchPosition error:', error);
    },
    {
      enableHighAccuracy: true,
      distanceFilter: 0,           // FIX: 0 ensures the OS doesn't throttle updates based on distance while in Doze mode
      interval: 10000,             // Relaxed from 4000ms to 10s (better for battery, still frequent enough)
      fastestInterval: 5000,
      showLocationDialog: false,   // don't prompt to enable GPS (already handled)
      forceRequestLocation: true,  // FIX: Forces FusedLocationProvider to actively fetch location in background
      forceLocationManager: false, // Let Google Play Services handle background batching
    },
  );

  // 1.5. Start second watchPosition for network-based tracking (cell/Wi-Fi fallback)
  // This continues to receive updates even when GPS goes to sleep (e.g. screen off)
  androidNetworkWatchId = Geolocation.watchPosition(
    async (position) => {
      try {
        await handleLocationUpdate(position);
      } catch (e) {
        console.warn('[LocationService] Android network watchPosition handler error:', e);
      }
    },
    (error) => {
      console.warn('[LocationService] Android network watchPosition error:', error);
    },
    {
      enableHighAccuracy: false,  // Force network provider
      distanceFilter: 0,
      interval: 15000,             // 15 seconds (battery efficient)
      fastestInterval: 10000,
      showLocationDialog: false,
      forceRequestLocation: true,
      forceLocationManager: false,
    },
  );

  console.log('[LocationService] Android: watchPosition started, id:', androidWatchId, 'networkId:', androidNetworkWatchId);

  // 2. Keep-alive loop
  // By sleeping, we keep the JS thread alive and the Foreground Service's
  // partial wakelock active. We periodically check if watchPosition has stalled.
  while (BackgroundService.isRunning()) {
    // Periodically trigger sync in background (every 60 seconds)
    const nowTime = Date.now();
    if (nowTime - lastSyncAttemptTime > 60000) {
      lastSyncAttemptTime = nowTime;
      console.log('[LocationService] Running periodic background offline queue sync...');
      processQueue().catch((e) =>
        console.warn('[LocationService] Periodic background sync error:', e)
      );
    }

    // Process native buffered points (solves "straight line" when screen is off)
    if (Platform.OS === 'android' && BgLocationModule?.getBufferedPoints) {
      try {
        const points = await BgLocationModule.getBufferedPoints();
        if (points && points.length > 0) {
          console.log(`[LocationService] Processing ${points.length} native buffered points...`);
          for (const pt of points) {
            await handleLocationUpdate({
              coords: { latitude: pt.latitude, longitude: pt.longitude, accuracy: pt.accuracy ?? 10 },
              timestamp: pt.timestamp,
            });
          }
          await BgLocationModule.clearBufferedPoints();
        }
      } catch (e) {
        console.warn('[LocationService] Failed to process native buffered points:', e);
      }
    }

    await sleep(delay);

    // Fallback: if watchPosition goes completely silent for > 60 seconds, try to kickstart it
    const now = Date.now();
    const timeSinceLastUpdate = now - lastLocationCallbackTime;

    if (timeSinceLastUpdate > 60000) {
      console.log('[LocationService] watchPosition stalled, forcing fallback ping...');
      lastLocationCallbackTime = now; // Prevent immediate re-trigger while fetching
      
      try {
        await new Promise<void>((resolve) => {
          Geolocation.getCurrentPosition(
            async (position) => {
              try {
                await handleLocationUpdate(position);
              } catch (e) {
                console.warn('[LocationService] Android fallback ping error:', e);
              }
              resolve();
            },
            async (error) => {
              console.warn('[LocationService] Android fallback getCurrentPosition (high accuracy) error:', error);
              // Fallback to network/cell-tower location when GPS is unavailable (e.g. screen off)
              Geolocation.getCurrentPosition(
                async (lowAccPosition) => {
                  try {
                    await handleLocationUpdate(lowAccPosition);
                  } catch (e) {
                    console.warn('[LocationService] Android fallback low-accuracy ping error:', e);
                  }
                  resolve();
                },
                (lowAccError) => {
                  console.warn('[LocationService] Android fallback getCurrentPosition (low accuracy) error:', lowAccError);
                  resolve();
                },
                {
                  enableHighAccuracy: false,
                  timeout: 30000,
                  maximumAge: 30000,
                  forceLocationManager: false,
                }
              );
            },
            {
              enableHighAccuracy: true,
              timeout: 30000,
              maximumAge: 0,
              forceRequestLocation: true,
              forceLocationManager: false, // Let Google Play Services handle background batching
            },
          );
        });
      } catch (e) {
        console.warn('[LocationService] Android loop error:', e);
      }
    }
  }

  // Cleanup when the service stops
  if (androidWatchId !== null) {
    Geolocation.clearWatch(androidWatchId);
    androidWatchId = null;
    console.log('[LocationService] Android: watchPosition cleaned up after service stop');
  }
  if (androidNetworkWatchId !== null) {
    Geolocation.clearWatch(androidNetworkWatchId);
    androidNetworkWatchId = null;
    console.log('[LocationService] Android: network watchPosition cleaned up after service stop');
  }
};

// ─── Android foreground-service config ───────────────────────────────────────
const serviceOptions = {
  taskName: 'LocationTracking',
  taskTitle: 'Active Tracking',
  taskDesc: 'Your location is being tracked for attendance.',
  taskIcon: { name: 'ic_launcher', type: 'mipmap' },
  color: '#ff00ff',
  parameters: { delay: TRACKING_DELAY_MS },
  foregroundServiceType: ['location'] as const,
  // NOTE: AndroidManifest.xml must also declare:
  //   <uses-permission android:name="android.permission.FOREGROUND_SERVICE_LOCATION" />
  //   <service android:name="com.asterinet.react.bgactions.RNBackgroundActionsTask"
  //            android:foregroundServiceType="location" />
  // Required on Android 14+ or the foreground service will crash at runtime.
};

// ─── Public API ───────────────────────────────────────────────────────────────
export const LocationService = {

  // ── getAccurateLocation ───────────────────────────────────────────────────
  /**
   * Attempts to get a high-accuracy GPS fix (<= 20 meters is treated as excellent).
   * Listens to the GPS sensor for up to 15 seconds, returning the best fix found
   * when time runs out, or resolving early on an excellent lock.
   *
   * FIX: accuracy can be `null` from the native module. The original code did
   * `position.coords.accuracy < bestPosition.coords.accuracy`, which silently
   * misbehaves when either side is null. Both sides now fall back to Infinity
   * so comparisons are always well-defined.
   */
  getAccurateLocation: async (): Promise<PositionResult> => {
    // Check if Location Services (GPS) are enabled globally
    const gpsEnabled = await LocationService.isLocationServicesEnabled();
    if (!gpsEnabled) {
      await LocationService.promptEnableLocationServices();
      throw new Error('Location services are disabled.');
    }

    return new Promise((resolve, reject) => {
      let bestPosition: PositionResult | null = null;
      let watchId: number;
      let timeoutId: ReturnType<typeof setTimeout>;

      const finish = (pos: PositionResult) => {
        Geolocation.clearWatch(watchId);
        clearTimeout(timeoutId);
        resolve(pos);
      };

      watchId = Geolocation.watchPosition(
        (position) => {
          const acc = position.coords.accuracy ?? Infinity;
          const bestAcc = bestPosition?.coords.accuracy ?? Infinity;

          if (!bestPosition || acc < bestAcc) {
            bestPosition = position;
          }

          // An accuracy of 20m or better is an excellent lock — resolve early
          if (acc <= 20) {
            finish(position);
          }
        },
        (error) => {
          console.warn('[LocationService] getAccurateLocation error:', error);
        },
        { 
          enableHighAccuracy: true, 
          distanceFilter: 0, 
          interval: 1000, 
          fastestInterval: 500,
          forceLocationManager: false,
        },
      );

      timeoutId = setTimeout(() => {
        Geolocation.clearWatch(watchId);

        if (bestPosition) {
          resolve(bestPosition);
        } else {
          // Fallback: if high-accuracy GPS totally fails (e.g. indoors),
          // try a low-accuracy network-based fix instead of failing outright.
          Geolocation.getCurrentPosition(
            (pos) => resolve(pos),
            (err) => {
              console.warn('[LocationService] Fallback getCurrentPosition failed:', err);
              // Second Fallback: use the last recorded tracking coordinate if available
              if (lastRecordedPoint) {
                console.log('[LocationService] getAccurateLocation: Using last recorded tracking point as fallback.');
                resolve({
                  coords: {
                    latitude: lastRecordedPoint.lat,
                    longitude: lastRecordedPoint.lng,
                    accuracy: 100.0,
                  },
                  timestamp: lastRecordedPoint.time,
                } as PositionResult);
              } else {
                reject(new Error('Location timeout: unable to get a GPS fix.'));
              }
            },
            { 
              enableHighAccuracy: false, 
              timeout: 5000, 
              maximumAge: 60000,
              forceLocationManager: false,
            },
          );
        }
      }, 15000); // 15 seconds max wait for a highly accurate fix
    });
  },

  // ── requestPermissions ────────────────────────────────────────────────────
  /**
   * iOS: calls Geolocation.requestAuthorization('always') so the OS shows the
   *   permission dialog. 'always' is required for background tracking.
   * Android: needs at least ONE of fine/coarse granted; background-location
   *   and notification results are read and logged (not silently ignored).
   */
  requestPermissions: async (): Promise<boolean> => {

    // ── iOS ────────────────────────────────────────────────────────────────
    if (Platform.OS === 'ios') {
      // Requires Info.plist keys:
      //   NSLocationAlwaysAndWhenInUseUsageDescription
      //   NSLocationWhenInUseUsageDescription
      // and UIBackgroundModes → location
      const auth = await Geolocation.requestAuthorization('always');

      if (auth === 'denied' || auth === 'restricted') {
        console.warn('[LocationService] iOS permission denied:', auth);
        return false;
      }

      return true; // 'granted' or 'whenInUse' — watchPosition will still work
    }

    // ── Android ───────────────────────────────────────────────────────────
    // Android 12+: FINE + COARSE must be requested together
    const granted = await PermissionsAndroid.requestMultiple([
      PermissionsAndroid.PERMISSIONS.ACCESS_FINE_LOCATION,
      PermissionsAndroid.PERMISSIONS.ACCESS_COARSE_LOCATION,
    ]);

    const fineGranted =
      granted[PermissionsAndroid.PERMISSIONS.ACCESS_FINE_LOCATION] ===
      PermissionsAndroid.RESULTS.GRANTED;

    const coarseGranted =
      granted[PermissionsAndroid.PERMISSIONS.ACCESS_COARSE_LOCATION] ===
      PermissionsAndroid.RESULTS.GRANTED;

    // We need at least one of fine/coarse to proceed
    if (!fineGranted && !coarseGranted) {
      console.warn('[LocationService] Android: location permissions denied');
      return false;
    }

    // Android 10+ (API 29+): background location = separate dialog
    const apiLevel = typeof Platform.Version === 'string' ? parseInt(Platform.Version, 10) : Platform.Version;
    if (apiLevel >= 29) {
      const bgResult = await PermissionsAndroid.request(
        PermissionsAndroid.PERMISSIONS.ACCESS_BACKGROUND_LOCATION,
        {
          title: 'Allow Background Location Access',
          message:
            'This app tracks your location in the background to record your route while you are punched in for attendance.\n\nPlease select "Allow all the time" in the next screen.',
          buttonPositive: 'Continue',
          buttonNegative: 'Cancel',
        },
      );

      if (bgResult !== PermissionsAndroid.RESULTS.GRANTED) {
        console.warn(
          '[LocationService] Android: background location denied — ' +
          'tracking requires "Allow all the time" permission.',
        );
        return false; // Require background location for continuous tracking
      }
    }

    // Android 13+ (API 33+): notification permission for the foreground service banner
    if (apiLevel >= 33) {
      const notifResult = await PermissionsAndroid.request(
        PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS,
      );
      if (notifResult !== PermissionsAndroid.RESULTS.GRANTED) {
        console.warn(
          '[LocationService] Android: notification permission denied — ' +
          'foreground service banner will not appear',
        );
      }
    }

    // Android: Battery Optimization check
    if (Platform.OS === 'android') {
      try {
        let isOptimized = false;
        if (typeof (BackgroundService as any).checkBatteryOptimization === 'function') {
          isOptimized = await (BackgroundService as any).checkBatteryOptimization();
        }
        const isBBK = isBBKDevice;

        // On BBK devices we always prompt the user to check settings because OxygenOS/FuntouchOS custom battery limits
        // (App Auto-launch, sleep standby optimization) bypass standard Android optimization checking!
        if (!hasShownBatteryPrompt && (isOptimized === true || isOptimized === 'true' || isBBK)) {
          hasShownBatteryPrompt = true;
          await new Promise<void>((resolve) => {
            const title = isBBK ? 'Background Location Setup' : 'Disable Battery Optimization';
            const message = isBBK
              ? 'Your device aggressively restricts background apps. To ensure reliable tracking:\n\n' +
                '1. Set App Battery usage to "Unrestricted" / "Don\'t optimize" / "Allow background power usage".\n' +
                '2. Enable "Auto-launch" or "Autostart" for this app.\n' +
                '3. Lock the app in your Recent Apps view (open Recent Apps, click the app icon/three dots, and tap "Lock").'
              : 'Battery optimization is enabled. Android may kill tracking in the background. Please select "Battery" -> "Unrestricted" in the settings page to prevent tracking issues.';

            Alert.alert(
              title,
              message,
              [
                {
                  text: 'Cancel',
                  style: 'cancel',
                  onPress: () => resolve(),
                },
                {
                  text: 'Open Settings',
                  onPress: () => {
                    if (isBBK && PipModule?.openOnePlusAutoLaunchSettings) {
                      try {
                        PipModule.openOnePlusAutoLaunchSettings();
                      } catch (e) {
                        try {
                          PipModule.requestDisableBatteryOptimization();
                        } catch (e2) {
                          Linking.openSettings();
                        }
                      }
                    } else if (PipModule?.requestDisableBatteryOptimization) {
                      try {
                        PipModule.requestDisableBatteryOptimization();
                      } catch (e) {
                        Linking.openSettings();
                      }
                    } else {
                      Linking.openSettings();
                    }
                    resolve();
                  },
                },
              ],
              { cancelable: true }
            );
          });
        }
      } catch (error) {
        console.warn('[LocationService] Failed to check battery optimization:', error);
      }
    }

    return true;
  },

  // ── startTracking ─────────────────────────────────────────────────────────
  /**
   * iOS     → watchPosition with allowsBackgroundLocationUpdates: true
   *           (react-native-background-actions only gives ~30s on iOS via
   *            beginBackgroundTask — NOT suitable for continuous tracking)
   * Android → Foreground Service running native watchPosition internally
   */
  startTracking: async (): Promise<void> => {
    if (startTrackingPromise) {
      console.log('[LocationService] startTracking already in progress, awaiting existing call');
      return startTrackingPromise;
    }

    startTrackingPromise = (async () => {
      try {
        // Check if Location Services (GPS) are enabled globally
        const gpsEnabled = await LocationService.isLocationServicesEnabled();
        if (!gpsEnabled) {
          await LocationService.promptEnableLocationServices();
          console.warn('[LocationService] startTracking aborted — GPS/Location services not enabled');
          return;
        }

        const hasPerms = await LocationService.requestPermissions();
        if (!hasPerms) {
          console.warn('[LocationService] startTracking aborted — permissions not granted');
          return;
        }

        // Reset filter state for a fresh tracking session
        lastRecordedPoint = null;
        consecutiveSpeedRejects = 0;
        isTrackingStopped = false;
        lastLocationCallbackTime = Date.now();
        lastSyncAttemptTime = Date.now();
        resetKalmanFilter();

        // Trigger sync of any existing offline points immediately when tracking starts
        console.log('[LocationService] startTracking: Triggering immediate offline queue sync...');
        processQueue().catch((e) =>
          console.warn('[LocationService] processQueue error during startTracking:', e)
        );


        // ── iOS ────────────────────────────────────────────────────────────────
        if (Platform.OS === 'ios') {
          // Clear any existing watch first to prevent subscription leaks
          if (iosWatchId !== null) {
            console.log('[LocationService] iOS: clearing stale watch before restart');
            Geolocation.clearWatch(iosWatchId);
            iosWatchId = null;
          }

          iosWatchId = Geolocation.watchPosition(
            async (position) => {
              try {
                await handleLocationUpdate(position);
              } catch (err) {
                console.warn('[LocationService] iOS: handleLocationUpdate error:', err);
              }
            },
            (error) => {
              console.warn('[LocationService] iOS: watchPosition error:', error);
            },
            {
              enableHighAccuracy: true,
              distanceFilter: 10,                     // fire every ~10m of real movement
              allowsBackgroundLocationUpdates: true,   // required for iOS background tracking
              showsBackgroundLocationIndicator: true,  // blue status-bar indicator (required by Apple)
              useSignificantChanges: false,            // false = fine-grained; true = cell-tower only
            },
          );

          console.log('[LocationService] iOS: watchPosition started, id:', iosWatchId);
          return;
        }

        // ── Android ───────────────────────────────────────────────────────────
        if (BackgroundService.isRunning()) {
          console.log('[LocationService] Android: already running');
          return;
        }

        try {
          await BackgroundService.start(trackingTask, serviceOptions);
          if (BgLocationModule?.startService) {
            await BgLocationModule.startService();
          }
          console.log('[LocationService] Android: foreground service started');
        } catch (e) {
          console.warn('[LocationService] Android: failed to start foreground service:', e);
        }
      } finally {
        startTrackingPromise = null;
      }
    })();

    return startTrackingPromise;
  },

  // ── stopTracking ──────────────────────────────────────────────────────────
  stopTracking: async (): Promise<void> => {
    // Set guard flag FIRST — prevents any pending callbacks from doing work
    isTrackingStopped = true;

    // Reset filter state so next session starts fresh
    lastRecordedPoint = null;
    consecutiveSpeedRejects = 0;
    lastLocationCallbackTime = 0;
    resetKalmanFilter();


    if (Platform.OS === 'ios') {
      if (iosWatchId !== null) {
        Geolocation.clearWatch(iosWatchId);
        iosWatchId = null;
        console.log('[LocationService] iOS: watchPosition stopped');
      }
      return;
    }

    // Clean up Android watchPosition if still active
    if (androidWatchId !== null) {
      Geolocation.clearWatch(androidWatchId);
      androidWatchId = null;
      console.log('[LocationService] Android: watchPosition cleaned up');
    }
    if (androidNetworkWatchId !== null) {
      Geolocation.clearWatch(androidNetworkWatchId);
      androidNetworkWatchId = null;
      console.log('[LocationService] Android: network watchPosition cleaned up');
    }

    try {
      // Small delay to ensure Geolocation.clearWatch completes natively 
      // before we forcefully destroy the Android Service context.
      await new Promise<void>((resolve) => setTimeout(resolve, 100));
      
      try {
        if (BackgroundService.isRunning()) {
          await BackgroundService.stop();
        }
      } catch (e) {
        console.warn('Failed to stop BackgroundService', e);
      }

      try {
        if (BgLocationModule?.stopService) {
          await BgLocationModule.stopService();
        }
      } catch (e) {
        console.warn('Failed to stop BgLocationModule', e);
      }
      
      console.log('[LocationService] Android: foreground service stopped');
    } catch (e) {
      console.warn('[LocationService] Android: failed to stop foreground service:', e);
    }
  },

  // ── isTracking ────────────────────────────────────────────────────────────
  isTracking: (): boolean => {
    if (Platform.OS === 'ios') return iosWatchId !== null;
    return BackgroundService.isRunning();
  },

  // ── getPendingQueueSize ───────────────────────────────────────────────────
  /** How many points are sitting in the offline queue awaiting upload. */
  getPendingQueueSize: async (): Promise<number> => {
    try {
      const locationPointsCollection = database.collections.get<LocationPoint>('location_points');
      return await locationPointsCollection.query().fetchCount();
    } catch (e) {
      console.warn('[LocationService] getPendingQueueSize error:', e);
      return 0;
    }
  },

  // ── clearQueue ────────────────────────────────────────────────────────────
  /** Wipe the queue — call on logout so stale data is never sent. */
  clearQueue: async (): Promise<void> => {
    try {
      const locationPointsCollection = database.collections.get<LocationPoint>('location_points');
      const allPoints = await locationPointsCollection.query().fetch();
      await database.write(async () => {
        await database.batch(
          ...allPoints.map(p => p.prepareDestroyPermanently())
        );
      });
      console.log('[LocationService] Offline queue cleared');
    } catch (e) {
      console.warn('[LocationService] clearQueue error:', e);
    }
  },

  // ── syncOfflineQueue ───────────────────────────────────────────────────────
  /** Trigger manual upload of any offline data remaining in database. */
  syncOfflineQueue: async (): Promise<void> => {
    console.log('[LocationService] Manual offline queue sync triggered.');
    await processQueue();
  },

  // ── isLocationServicesEnabled ─────────────────────────────────────────────
  isLocationServicesEnabled: async (): Promise<boolean> => {
    if (Platform.OS === 'android') {
      try {
        if (PipModule && typeof PipModule.isLocationEnabled === 'function') {
          return await PipModule.isLocationEnabled();
        }
      } catch (e) {
        console.warn('[LocationService] Failed to check isLocationEnabled:', e);
      }
      return false;
    } else if (Platform.OS === 'ios') {
      try {
        const auth = await Geolocation.requestAuthorization('always');
        return auth !== 'disabled';
      } catch (e) {
        console.warn('[LocationService] Failed to check iOS requestAuthorization:', e);
      }
      return false;
    }
    return true;
  },

  // ── promptEnableLocationServices ──────────────────────────────────────────
  promptEnableLocationServices: async (): Promise<void> => {
    return new Promise<void>((resolve) => {
      const title = Platform.OS === 'ios' ? 'Location Services Disabled' : 'GPS is Disabled';
      const message = Platform.OS === 'ios'
        ? 'Location services (GPS) are disabled globally on your device. Please turn on Location Services in settings to allow tracking.'
        : 'Location services (GPS) are required to punch in and track your location. Please turn on Location in settings.';

      Alert.alert(
        title,
        message,
        [
          {
            text: 'Cancel',
            style: 'cancel',
            onPress: () => resolve(),
          },
          {
            text: 'Open Settings',
            onPress: () => {
              if (Platform.OS === 'android') {
                if (PipModule && typeof PipModule.openLocationSettings === 'function') {
                  PipModule.openLocationSettings();
                } else {
                  Linking.openSettings();
                }
              } else {
                Linking.openSettings();
              }
              resolve();
            },
          },
        ],
        { cancelable: false }
      );
    });
  },

  // ── subscribeToLocationUpdates ────────────────────────────────────────────
  /** Subscribe to location updates in real-time. Returns an unsubscribe function. */
  subscribeToLocationUpdates: (callback: LocationListener): (() => void) => {
    listeners.add(callback);
    return () => {
      listeners.delete(callback);
    };
  },
};