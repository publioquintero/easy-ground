/** Data model v2 — see docs/PLAN.md §5. */

export interface LatLng {
  latitude: number;
  longitude: number;
}

export type StopType = 'delivery' | 'pickup';
export type StopStatus = 'pending' | 'delivered' | 'attempted' | 'skipped';
export type ApproachSide = 'right' | 'left' | 'either';
export type AddressConfidence = 'ocr_exact' | 'completed_by_geocoder' | 'manual';

/** A stop as read from GroundCloud, before geocoding/routing. */
export interface StopDraft {
  /** GroundCloud `#` column — unique key within a route (SID is NOT unique). */
  stopNumber: number;
  stopType: StopType;
  /** GroundCloud `SID` column — shelf / load zone, shared by several stops. */
  shelfId: string | null;
  packageCount: number;
  customerName: string | null;
  /** Raw address as read (may be truncated with "…"). */
  addressRaw: string;
  addressLine2: string | null;
  /** True when the stop is finished for today: delivered, or attempted (see `attempt`). */
  completed: boolean;
  /**
   * Set when the driver went but couldn't deliver (closed, no one to sign…): the stop is
   * finished for today (`completed`) but the package goes back. Absent/null = delivered.
   */
  attempt?: StopAttempt | null;
  /** Commercial stop (delivered first). Guessed on import, editable by the driver. */
  business?: boolean;
  /** Who set `business`: the address check ('verified') or the driver ('driver'). Absent = guessed. */
  businessSource?: 'verified' | 'driver';
  /** Where the stop came from. Absent means the manifest (or typed by hand before labels existed). */
  source?: StopSource;
  /** City/state/ZIP when known for this stop (a package label has them; the manifest doesn't). */
  city?: string | null;
  state?: string | null;
  zip?: string | null;
  /** Tracking numbers of packages scanned from their labels at this stop. */
  trackingNumbers?: string[];
  /** Customer instructions from GroundCloud's stop card ("CUST REQ: …"). */
  customerNotes?: string | null;
  /** Pickups only: when the pickup can be made. Absent/null = the driver's default window. */
  pickupWindow?: TimeWindow | null;
}

/** Why a stop wasn't delivered (a failed attempt). */
export type AttemptReason =
  | 'closed'
  | 'no_signature'
  | 'no_access'
  | 'address_not_found'
  | 'package_missing'
  | 'refused'
  | 'other';

export interface StopAttempt {
  reason: AttemptReason;
  /** When it was marked, ISO time. */
  at: string;
}

/** Driver-facing labels, in the order the picker shows them. */
export const ATTEMPT_REASONS: { reason: AttemptReason; label: string }[] = [
  { reason: 'closed', label: 'Business closed' },
  { reason: 'no_signature', label: 'No one to sign' },
  { reason: 'no_access', label: 'No access (gate, dog)' },
  { reason: 'address_not_found', label: "Can't find address" },
  { reason: 'package_missing', label: "Can't find package" },
  { reason: 'refused', label: 'Refused' },
  { reason: 'other', label: 'Other' },
];

export const attemptLabel = (reason: AttemptReason) => ATTEMPT_REASONS.find((r) => r.reason === reason)?.label ?? 'Not delivered';

/** A time range on the route's day, local time "HH:MM". */
export interface TimeWindow {
  from: string;
  to: string;
}

export type StopSource = 'manifest' | 'manual' | 'label' | 'recording' | 'leftover';

export interface Stop extends StopDraft {
  stopId: string;
  routeDate: string;
  sequenceOrder: number | null;
  houseNumber: string;
  streetAddress: string;
  city: string | null;
  state: string | null;
  zip: string | null;
  addressConfidence: AddressConfidence;
  houseLatLng: LatLng | null;
  entryLatLng: LatLng | null;
  isPrivateDriveway: boolean;
  drivewayDistanceM: number | null;
  approachSide: ApproachSide;
  packagesChecked: number;
  visualNote: string | null;
  entryPhotoUrl: string | null;
  status: StopStatus;
}
