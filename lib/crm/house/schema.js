'use strict';

module.exports = `
  CREATE TABLE IF NOT EXISTS house_mail (
    gmail_id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL DEFAULT '',
    subject TEXT NOT NULL DEFAULT '',
    sender TEXT NOT NULL DEFAULT '',
    recipients TEXT NOT NULL DEFAULT '',
    occurred_at INTEGER NOT NULL,
    body TEXT,
    links TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting','reading','failed','read','unreadable','stale')),
    job_id TEXT,
    attempts INTEGER NOT NULL DEFAULT 0,
    queued_at INTEGER,
    error TEXT NOT NULL DEFAULT '',
    direction TEXT NOT NULL DEFAULT 'received',
    captured_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS house_mail_queue ON house_mail(status, occurred_at);
  CREATE INDEX IF NOT EXISTS house_mail_thread ON house_mail(thread_id);

  CREATE TABLE IF NOT EXISTS house_properties (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    address TEXT NOT NULL DEFAULT '',
    eircode TEXT NOT NULL DEFAULT '',
    url TEXT NOT NULL DEFAULT '',
    daft_id TEXT UNIQUE,
    asking_price INTEGER,
    beds INTEGER,
    baths INTEGER,
    confirmed_baths INTEGER,
    area REAL,
    lat REAL,
    lng REAL,
    commute_json TEXT,
    broadband_json TEXT,
    seller_agency TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'researching',
    notes TEXT NOT NULL DEFAULT '',
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS house_events (
    id TEXT PRIMARY KEY,
    state TEXT NOT NULL DEFAULT 'confirmed' CHECK (state IN ('suggested','confirmed','dismissed')),
    property_id TEXT REFERENCES house_properties(id),
    replaces_id TEXT REFERENCES house_events(id),
    superseded_at INTEGER,
    kind TEXT NOT NULL,
    title TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    day TEXT NOT NULL DEFAULT '',
    time TEXT NOT NULL DEFAULT '',
    amount INTEGER,
    person TEXT NOT NULL DEFAULT '',
    details TEXT NOT NULL DEFAULT '',
    gmail_id TEXT REFERENCES house_mail(gmail_id),
    quote TEXT NOT NULL DEFAULT '',
    listing TEXT,
    dedupe_key TEXT UNIQUE,
    occurred_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS house_events_state ON house_events(state, occurred_at);
  CREATE INDEX IF NOT EXISTS house_events_property ON house_events(property_id, occurred_at);
  CREATE INDEX IF NOT EXISTS house_events_gmail ON house_events(gmail_id) WHERE gmail_id IS NOT NULL;
  CREATE INDEX IF NOT EXISTS house_events_kind_time ON house_events(kind, occurred_at DESC);

  CREATE TABLE IF NOT EXISTS house_valuations (
    property_id TEXT PRIMARY KEY REFERENCES house_properties(id) ON DELETE CASCADE,
    fingerprint TEXT NOT NULL,
    county TEXT NOT NULL,
    locality TEXT NOT NULL,
    snapshot TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS house_sale_comparables (
    id TEXT PRIMARY KEY,
    property_id TEXT NOT NULL REFERENCES house_properties(id) ON DELETE CASCADE,
    address TEXT NOT NULL,
    day TEXT NOT NULL,
    sold INTEGER NOT NULL,
    asking INTEGER,
    beds INTEGER,
    area REAL,
    url TEXT NOT NULL,
    source_id TEXT NOT NULL,
    UNIQUE(property_id, source_id)
  );

  CREATE TABLE IF NOT EXISTS house_daft_sold (
    source_id TEXT PRIMARY KEY,
    county TEXT NOT NULL DEFAULT '',
    locality TEXT NOT NULL DEFAULT '',
    address TEXT NOT NULL,
    day TEXT NOT NULL,
    sold INTEGER NOT NULL,
    asking INTEGER,
    beds INTEGER,
    baths INTEGER,
    area REAL,
    property_type TEXT NOT NULL DEFAULT '',
    ber TEXT NOT NULL DEFAULT '',
    lat REAL,
    lng REAL,
    seller_agency TEXT NOT NULL DEFAULT '',
    seller_agent TEXT NOT NULL DEFAULT '',
    seller_licence TEXT NOT NULL DEFAULT '',
    seller_key TEXT NOT NULL DEFAULT '',
    url TEXT NOT NULL,
    fetched_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS house_daft_sold_area ON house_daft_sold(county, locality, day);
  CREATE INDEX IF NOT EXISTS house_daft_sold_county_day ON house_daft_sold(lower(county), day DESC);
  CREATE INDEX IF NOT EXISTS house_daft_sold_day ON house_daft_sold(day DESC);

  CREATE TABLE IF NOT EXISTS house_listing_analysis (
    property_id TEXT PRIMARY KEY REFERENCES house_properties(id) ON DELETE CASCADE,
    url TEXT NOT NULL DEFAULT '',
    fetched_at INTEGER NOT NULL DEFAULT 0,
    property_type TEXT NOT NULL DEFAULT '',
    ber TEXT NOT NULL DEFAULT '',
    baths INTEGER,
    selling_type TEXT NOT NULL DEFAULT '',
    date_of_construction TEXT NOT NULL DEFAULT '',
    description TEXT NOT NULL DEFAULT '',
    features_json TEXT NOT NULL DEFAULT '[]',
    facilities_json TEXT NOT NULL DEFAULT '[]',
    signals_json TEXT NOT NULL DEFAULT '[]',
    heating_text TEXT NOT NULL DEFAULT '',
    images_json TEXT NOT NULL DEFAULT '[]',
    eircode TEXT NOT NULL DEFAULT '',
    lat REAL,
    lng REAL,
    seller_agency TEXT NOT NULL DEFAULT '',
    seller_agent TEXT NOT NULL DEFAULT '',
    seller_licence TEXT NOT NULL DEFAULT '',
    seller_key TEXT NOT NULL DEFAULT '',
    photo_status TEXT NOT NULL DEFAULT 'idle' CHECK (photo_status IN ('idle','waiting','done','failed','no_photos')),
    photo_job_id TEXT,
    photo_queued_at INTEGER,
    photo_result_json TEXT,
    photo_error TEXT NOT NULL DEFAULT '',
    photo_model TEXT NOT NULL DEFAULT '',
    updated_at INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS house_listing_analysis_photo ON house_listing_analysis(photo_status);

  CREATE TABLE IF NOT EXISTS house_listing_tracking (
    property_id TEXT PRIMARY KEY REFERENCES house_properties(id) ON DELETE CASCADE,
    assess_status TEXT NOT NULL DEFAULT 'pending' CHECK (assess_status IN ('pending','in_progress','complete','needs_attention')),
    assess_listing_at INTEGER,
    assess_commute_at INTEGER,
    assess_broadband_at INTEGER,
    assess_valuation_at INTEGER,
    assess_attempts INTEGER NOT NULL DEFAULT 0,
    assess_retry_after INTEGER NOT NULL DEFAULT 0,
    assess_error TEXT NOT NULL DEFAULT '',
    listing_state TEXT NOT NULL DEFAULT 'active' CHECK (listing_state IN ('active','sale_agreed','removed','sold','no_url')),
    tracking_paused INTEGER NOT NULL DEFAULT 0,
    first_seen_at INTEGER NOT NULL DEFAULT 0,
    last_checked_at INTEGER NOT NULL DEFAULT 0,
    next_check_at INTEGER NOT NULL DEFAULT 0,
    check_job_id TEXT,
    check_queued_at INTEGER,
    check_failures INTEGER NOT NULL DEFAULT 0,
    check_error TEXT NOT NULL DEFAULT '',
    removed_at INTEGER,
    removed_reason TEXT NOT NULL DEFAULT '',
    last_snapshot_json TEXT,
    sold_status TEXT NOT NULL DEFAULT 'idle' CHECK (sold_status IN ('idle','watching','found','expired')),
    sold_watch_started_at INTEGER,
    sold_last_checked_at INTEGER NOT NULL DEFAULT 0,
    sold_next_check_at INTEGER NOT NULL DEFAULT 0,
    sold_check_count INTEGER NOT NULL DEFAULT 0,
    sold_check_job_id TEXT,
    sold_check_queued_at INTEGER,
    sold_check_error TEXT NOT NULL DEFAULT '',
    sold_asking_at_removal INTEGER,
    sold_price INTEGER,
    sold_date TEXT NOT NULL DEFAULT '',
    sold_source TEXT NOT NULL DEFAULT '',
    sold_url TEXT NOT NULL DEFAULT '',
    sold_match_note TEXT NOT NULL DEFAULT '',
    sold_found_at INTEGER,
    updated_at INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS house_tracking_next_check ON house_listing_tracking(listing_state, tracking_paused, next_check_at);
  CREATE INDEX IF NOT EXISTS house_tracking_sold_next ON house_listing_tracking(sold_status, sold_next_check_at);
  CREATE INDEX IF NOT EXISTS house_tracking_assess ON house_listing_tracking(assess_status, assess_retry_after);
  CREATE INDEX IF NOT EXISTS house_tracking_check_job ON house_listing_tracking(check_job_id) WHERE check_job_id IS NOT NULL;

  CREATE TABLE IF NOT EXISTS house_listing_changes (
    id TEXT PRIMARY KEY,
    property_id TEXT NOT NULL REFERENCES house_properties(id) ON DELETE CASCADE,
    detected_at INTEGER NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('price_change','status_change','details_change','removed','relisted','sold_found')),
    field TEXT NOT NULL DEFAULT '',
    old_value TEXT NOT NULL DEFAULT '',
    new_value TEXT NOT NULL DEFAULT '',
    summary TEXT NOT NULL,
    source TEXT NOT NULL DEFAULT 'daft_daily'
  );
  CREATE INDEX IF NOT EXISTS house_listing_changes_prop ON house_listing_changes(property_id, detected_at DESC);
  CREATE INDEX IF NOT EXISTS house_listing_changes_time ON house_listing_changes(detected_at DESC);
  CREATE INDEX IF NOT EXISTS house_listing_changes_kind_prop ON house_listing_changes(kind, property_id);

  CREATE TABLE IF NOT EXISTS house_property_photos (
    property_id TEXT PRIMARY KEY REFERENCES house_properties(id) ON DELETE CASCADE,
    mime TEXT NOT NULL,
    data BLOB NOT NULL,
    source_url TEXT NOT NULL DEFAULT '',
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS house_visual_profiles (
    property_id TEXT PRIMARY KEY REFERENCES house_properties(id) ON DELETE CASCADE,
    version INTEGER NOT NULL DEFAULT 1,
    gallery_hash TEXT NOT NULL DEFAULT '',
    refs_hash TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'idle' CHECK (status IN ('idle','queued','waiting','done','failed','no_photos')),
    job_id TEXT,
    queued_at INTEGER,
    profile_json TEXT,
    taste_json TEXT,
    stats_json TEXT,
    error TEXT NOT NULL DEFAULT '',
    updated_at INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS house_visual_profiles_status ON house_visual_profiles(status, updated_at);

  CREATE TABLE IF NOT EXISTS house_visual_refs (
    id TEXT PRIMARY KEY,
    category TEXT NOT NULL CHECK (category IN ('kitchen','bathroom','interior','garden')),
    stance TEXT NOT NULL CHECK (stance IN ('like','avoid')),
    label TEXT NOT NULL DEFAULT '',
    mime TEXT NOT NULL,
    data BLOB NOT NULL,
    sha256 TEXT NOT NULL DEFAULT '',
    source_property_id TEXT REFERENCES house_properties(id) ON DELETE SET NULL,
    source_photo_no INTEGER,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS house_visual_refs_cat ON house_visual_refs(category, stance, created_at);

  CREATE TABLE IF NOT EXISTS house_visual_queries (
    id TEXT PRIMARY KEY,
    label TEXT NOT NULL,
    question TEXT NOT NULL,
    scene TEXT NOT NULL CHECK (scene IN ('kitchen_utility','washroom','outside','other_inside','all_photos')),
    scope TEXT NOT NULL DEFAULT 'active' CHECK (scope IN ('active','all')),
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS house_visual_query_results (
    query_id TEXT NOT NULL REFERENCES house_visual_queries(id) ON DELETE CASCADE,
    property_id TEXT NOT NULL REFERENCES house_properties(id) ON DELETE CASCADE,
    gallery_hash TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','waiting','done','failed','skipped')),
    job_id TEXT,
    queued_at INTEGER,
    matched INTEGER NOT NULL DEFAULT 0,
    max_score REAL,
    matched_photos_json TEXT NOT NULL DEFAULT '[]',
    checked_photos INTEGER NOT NULL DEFAULT 0,
    error TEXT NOT NULL DEFAULT '',
    updated_at INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (query_id, property_id)
  );
  CREATE INDEX IF NOT EXISTS house_visual_query_results_status ON house_visual_query_results(status, query_id);
`;
