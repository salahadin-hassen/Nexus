/** One CCSDS OMM element set, as CelesTrak publishes it, tagged by the API. */
export type OmmRecord = {
  OBJECT_NAME: string;
  OBJECT_ID: string;
  EPOCH: string;
  MEAN_MOTION: number;
  ECCENTRICITY: number;
  INCLINATION: number;
  RA_OF_ASC_NODE: number;
  ARG_OF_PERICENTER: number;
  MEAN_ANOMALY: number;
  EPHEMERIS_TYPE: 0; // SGP4; the server drops other types
  CLASSIFICATION_TYPE: "U" | "C";
  NORAD_CAT_ID: number;
  ELEMENT_SET_NO: number;
  REV_AT_EPOCH: number;
  BSTAR: number;
  MEAN_MOTION_DOT: number;
  MEAN_MOTION_DDOT: number;
  CATEGORY: string;
  /** On CelesTrak's list of the brightest satellites. */
  BRIGHT: boolean;
};

export interface CategoryInfo {
  key: string;
  label: string;
  count: number;
}

export interface GroupStatus {
  group: string;
  category: string;
  fetched_at: string | null;
  count: number;
  error: string | null;
}

export interface Catalog {
  generated_at: string;
  source: string;
  categories: CategoryInfo[];
  groups: GroupStatus[];
  satellites: OmmRecord[];
}

export interface Observer {
  name: string;
  latitude: number; // degrees
  longitude: number; // degrees
  height: number; // km above the ellipsoid
}
