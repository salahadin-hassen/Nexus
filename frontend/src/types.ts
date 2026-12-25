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
  /**
   * How fast this satellite's predictions drift as its elements age (km per
   * day), measured by the server from successive element sets. Absent until
   * it has seen enough of them.
   */
  ERROR_KM_PER_DAY?: number;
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

/** What /api/satinfo/{norad} says about a satellite (see backend/nexus/satinfo.py). */
export interface SatInfo {
  norad: number;
  fetched_at: string;
  partial: boolean;
  catalog: {
    object_type: string;
    status: string;
    owner: string | null;
    owner_code: string | null;
    launch_date: string | null;
    launch_site: string | null;
    decay_date: string | null;
    rcs_m2: number | null;
  } | null;
  about: {
    wikidata_url: string;
    name: string | null;
    description: string | null;
    article_url: string | null;
    summary: string | null;
    mass_kg: number | null;
    launched: string | null;
    operators: string[];
    manufacturers: string[];
  } | null;
  image: {
    url: string;
    width: number | null;
    height: number | null;
    author: string | null;
    license: string | null;
    license_url: string | null;
    source_url: string | null;
  } | null;
}
