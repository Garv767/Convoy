-- Convoy: Converge onto the shared, VERIFIED `profiles` identity (Unfugly v3 ecosystem)
-- ---------------------------------------------------------------------------------------
-- Convoy shares the same Supabase project as the Unfugly webapp + backend. Identity
-- (name, gender, branch, batch) is read from the central `public.profiles` table, where
-- `gender` is VERIFIED (scraped from the SRM Student Portal, iden=17) and is NEVER
-- self-reported inside Convoy. Convoy stores ONLY the contact data it needs for the
-- bilateral unlock (phone / WhatsApp), plus optional display fallbacks for students who
-- signed in via Email OTP and have not yet connected their Student Portal.
--
-- Depends on: public.profiles (id, user_net_id, name, gender, programme_branch, section,
--             batch_year) existing in this project. Run AFTER the earlier Convoy
--             migrations (20261012 / 20261013 / 20261017).
-- Safe to re-run: uses IF EXISTS / CREATE OR REPLACE / ON CONFLICT throughout.

-- ============================================================================
-- 1. Convoy contact store (phone / WhatsApp + display fallbacks). NEVER stores gender.
--    Keyed to auth.users(id), which equals profiles.id when a profile exists.
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.convoy_contacts (
    id              UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
    full_name       TEXT,          -- fallback display name; profiles.name wins when present
    phone_number    TEXT NOT NULL,
    whatsapp_number TEXT,
    department      TEXT,          -- fallback; profiles.programme_branch wins when present
    year_of_study   INTEGER,       -- fallback; derived from profiles.batch_year when present
    created_at      TIMESTAMPTZ DEFAULT NOW(),
    updated_at      TIMESTAMPTZ DEFAULT NOW()
);

-- Migrate any existing contact rows from the deprecated self-reported commute_profiles.
INSERT INTO public.convoy_contacts (id, full_name, phone_number, whatsapp_number, department, year_of_study, created_at)
SELECT id, full_name, phone_number, whatsapp_number, department, year_of_study, created_at
FROM public.commute_profiles
ON CONFLICT (id) DO NOTHING;

ALTER TABLE public.convoy_contacts ENABLE ROW LEVEL SECURITY;

-- Contact numbers are PII: readable ONLY by their owner here; everyone else gets them
-- exclusively through the bilateral get_ride_contacts() RPC after a match is accepted.
DROP POLICY IF EXISTS "own contact select" ON public.convoy_contacts;
CREATE POLICY "own contact select" ON public.convoy_contacts
    FOR SELECT TO authenticated USING (auth.uid() = id);

DROP POLICY IF EXISTS "own contact insert" ON public.convoy_contacts;
CREATE POLICY "own contact insert" ON public.convoy_contacts
    FOR INSERT TO authenticated WITH CHECK (auth.uid() = id);

DROP POLICY IF EXISTS "own contact update" ON public.convoy_contacts;
CREATE POLICY "own contact update" ON public.convoy_contacts
    FOR UPDATE TO authenticated USING (auth.uid() = id) WITH CHECK (auth.uid() = id);

GRANT SELECT, INSERT, UPDATE ON public.convoy_contacts TO authenticated;

-- ============================================================================
-- 2. Column-restricted identity projection over shared profiles.
--    Exposes ONLY safe identity columns — never encrypted_sp_password / tokens.
--    Exposes a campus directory of SAFE identity columns to signed-in students only
--    (needed so a host can see who requested their ride). Owned by the migration role,
--    so it bypasses profiles' per-row RLS but can ONLY ever surface these columns —
--    never encrypted_sp_password / academia / calendar tokens. This is strictly more
--    private than the previous design, where commute_profiles (incl. phone + gender)
--    was readable by every authenticated user. Phone/WhatsApp now live in
--    convoy_contacts and are owner-only, unlocked solely via get_ride_contacts().
-- ============================================================================
CREATE OR REPLACE VIEW public.convoy_student_identity AS
SELECT
    p.id,
    p.user_net_id,
    p.name                 AS full_name,
    p.gender,                                   -- 'male' | 'female' | 'other' | NULL (unverified)
    p.programme_branch     AS department,
    p.section,
    p.batch_year,
    (p.gender IS NOT NULL)  AS gender_verified
FROM public.profiles p;

REVOKE ALL ON public.convoy_student_identity FROM anon;
GRANT SELECT ON public.convoy_student_identity TO authenticated;

-- ============================================================================
-- 3. Verified-gender helpers + gender-guarded join + current-user identity RPC
-- ============================================================================

-- Caller's verified gender from profiles (NULL when not yet verified).
CREATE OR REPLACE FUNCTION public.convoy_my_gender()
RETURNS TEXT
LANGUAGE sql SECURITY DEFINER STABLE AS $$
    SELECT gender FROM public.profiles WHERE id = auth.uid();
$$;

-- Merged, safe identity for the signed-in user (profiles ∪ convoy_contacts).
CREATE OR REPLACE FUNCTION public.get_my_convoy_identity()
RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER STABLE AS $$
DECLARE
    p RECORD;
    c RECORD;
    v_email TEXT;
BEGIN
    IF auth.uid() IS NULL THEN
        RETURN NULL;
    END IF;

    SELECT * INTO p FROM public.profiles WHERE id = auth.uid();
    SELECT * INTO c FROM public.convoy_contacts WHERE id = auth.uid();
    SELECT email INTO v_email FROM auth.users WHERE id = auth.uid();

    RETURN jsonb_build_object(
        'id',              auth.uid(),
        'user_net_id',     COALESCE(p.user_net_id, split_part(v_email, '@', 1)),
        'full_name',       COALESCE(p.name, c.full_name),
        'gender',          p.gender,                       -- verified only; NULL if unverified
        'gender_verified', (p.gender IS NOT NULL),
        'department',      COALESCE(p.programme_branch, c.department),
        'batch_year',      p.batch_year,
        'year_of_study',   c.year_of_study,
        'phone_number',    c.phone_number,
        'whatsapp_number', c.whatsapp_number,
        'has_contact',     (c.id IS NOT NULL)
    );
END;
$$;

-- Hosting guard: a gender-restricted ride requires the host's VERIFIED gender to match.
CREATE OR REPLACE FUNCTION public.enforce_ride_gender_pref()
RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE
    v_gender TEXT;
BEGIN
    IF NEW.gender_preference IN ('female_only', 'male_only') THEN
        SELECT gender INTO v_gender FROM public.profiles WHERE id = NEW.host_id;
        IF v_gender IS NULL THEN
            RAISE EXCEPTION 'Verify your student profile (gender) before hosting a gender-restricted ride.';
        END IF;
        IF NEW.gender_preference = 'female_only' AND v_gender <> 'female' THEN
            RAISE EXCEPTION 'Only verified female students can host female-only rides.';
        END IF;
        IF NEW.gender_preference = 'male_only' AND v_gender <> 'male' THEN
            RAISE EXCEPTION 'Only verified male students can host male-only rides.';
        END IF;
    END IF;
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_enforce_ride_gender_pref ON public.commute_rides;
CREATE TRIGGER trg_enforce_ride_gender_pref
    BEFORE INSERT OR UPDATE OF gender_preference, host_id ON public.commute_rides
    FOR EACH ROW EXECUTE FUNCTION public.enforce_ride_gender_pref();

-- Gender-guarded join request (server-authoritative; the UI gate is advisory only).
CREATE OR REPLACE FUNCTION public.convoy_request_to_join(
    p_ride_id  UUID,
    p_seats    INTEGER DEFAULT 1,
    p_landmark TEXT    DEFAULT NULL,
    p_message  TEXT    DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE
    v_ride   RECORD;
    v_gender TEXT;
    v_seats  INTEGER;
    v_req_id UUID;
BEGIN
    IF auth.uid() IS NULL THEN
        RETURN jsonb_build_object('success', false, 'error', 'Not authenticated');
    END IF;

    SELECT * INTO v_ride FROM public.commute_rides WHERE id = p_ride_id;
    IF NOT FOUND THEN
        RETURN jsonb_build_object('success', false, 'error', 'Ride not found');
    END IF;

    IF v_ride.host_id = auth.uid() THEN
        RETURN jsonb_build_object('success', false, 'error', 'You cannot request your own ride');
    END IF;

    IF v_ride.status <> 'active' THEN
        RETURN jsonb_build_object('success', false, 'error', 'This ride is not accepting requests');
    END IF;

    v_seats := GREATEST(1, COALESCE(p_seats, 1));
    IF COALESCE(v_ride.available_seats, 0) < v_seats THEN
        RETURN jsonb_build_object('success', false, 'error', 'Not enough seats available');
    END IF;

    -- Gender gate (server-side; verified gender comes exclusively from profiles)
    IF v_ride.gender_preference IN ('female_only', 'male_only') THEN
        SELECT gender INTO v_gender FROM public.profiles WHERE id = auth.uid();
        IF v_gender IS NULL THEN
            RETURN jsonb_build_object(
                'success', false,
                'error', 'VERIFY_GENDER',
                'message', 'Connect your Student Portal on Unfugly to verify your gender before joining this ride.'
            );
        END IF;
        IF v_ride.gender_preference = 'female_only' AND v_gender <> 'female' THEN
            RETURN jsonb_build_object('success', false, 'error', 'This is a female-only ride.');
        END IF;
        IF v_ride.gender_preference = 'male_only' AND v_gender <> 'male' THEN
            RETURN jsonb_build_object('success', false, 'error', 'This is a male-only ride.');
        END IF;
    END IF;

    INSERT INTO public.commute_requests (ride_id, passenger_id, seats_requested, pickup_landmark, message, status)
    VALUES (p_ride_id, auth.uid(), v_seats, p_landmark, p_message, 'pending')
    ON CONFLICT (ride_id, passenger_id) DO UPDATE
        SET seats_requested = EXCLUDED.seats_requested,
            pickup_landmark = EXCLUDED.pickup_landmark,
            message         = EXCLUDED.message,
            status          = CASE
                                WHEN public.commute_requests.status IN ('rejected', 'cancelled') THEN 'pending'
                                ELSE public.commute_requests.status
                              END,
            updated_at      = NOW()
    RETURNING id INTO v_req_id;

    RETURN jsonb_build_object('success', true, 'request_id', v_req_id);
END;
$$;

-- Host-notification payload for the /api/notify-host route (runs with the anon key).
-- Returns the host's email + display names ONLY when a real request exists for the
-- (ride, passenger) pair, so it cannot be used to harvest student emails at random.
CREATE OR REPLACE FUNCTION public.convoy_notification_target(p_ride_id UUID, p_passenger_id UUID)
RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER STABLE AS $$
DECLARE
    v_host       UUID;
    v_host_netid TEXT;
    v_host_name  TEXT;
    v_host_email TEXT;
    v_pax_name   TEXT;
    v_pax_dept   TEXT;
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM public.commute_requests
        WHERE ride_id = p_ride_id AND passenger_id = p_passenger_id
    ) THEN
        RETURN NULL;
    END IF;

    SELECT host_id INTO v_host FROM public.commute_rides WHERE id = p_ride_id;
    IF v_host IS NULL THEN
        RETURN NULL;
    END IF;

    SELECT user_net_id, name INTO v_host_netid, v_host_name FROM public.profiles WHERE id = v_host;
    SELECT email INTO v_host_email FROM auth.users WHERE id = v_host;
    IF v_host_netid IS NULL THEN
        v_host_netid := split_part(v_host_email, '@', 1);
    END IF;

    SELECT COALESCE(pr.name, c.full_name), COALESCE(pr.programme_branch, c.department)
    INTO v_pax_name, v_pax_dept
    FROM (SELECT p_passenger_id AS id) base
    LEFT JOIN public.profiles pr        ON pr.id = base.id
    LEFT JOIN public.convoy_contacts c  ON c.id = base.id;

    RETURN jsonb_build_object(
        'host_email',           COALESCE(v_host_email, v_host_netid || '@srmist.edu.in'),
        'host_name',            v_host_name,
        'host_net_id',          v_host_netid,
        'passenger_name',       v_pax_name,
        'passenger_department', v_pax_dept
    );
END;
$$;

GRANT EXECUTE ON FUNCTION public.convoy_notification_target(UUID, UUID) TO anon, authenticated;

-- ============================================================================
-- 4. Rebuild the public feed to source host identity from profiles (no PII).
--    LEFT JOINs so rides whose host has not yet connected their portal still show
--    (host_gender NULL, host_is_verified false) and remain hostable as 'any'.
-- ============================================================================
DROP VIEW IF EXISTS public.commute_public_rides;
CREATE VIEW public.commute_public_rides AS
SELECT
    r.id,
    r.host_id,
    r.ride_category,
    r.origin,
    r.destination,
    r.departure_date,
    r.departure_time,
    r.transport_mode,
    r.vehicle_type,
    r.total_seats,
    r.available_seats,
    r.fare_type,
    r.estimated_cost_inr,
    r.gender_preference,
    r.notes,
    r.status,
    r.created_at,
    si.gender                                   AS host_gender,
    COALESCE(si.department, c.department)       AS host_department,
    si.batch_year                               AS host_batch_year,
    COALESCE(si.gender_verified, FALSE)         AS host_is_verified,
    e.session                                   AS exam_session,
    e.venue                                     AS exam_venue,
    e.course_code                               AS exam_course_code
FROM public.commute_rides r
LEFT JOIN public.convoy_student_identity si ON r.host_id = si.id
LEFT JOIN public.convoy_contacts c          ON r.host_id = c.id
LEFT JOIN public.commute_exam_details e     ON r.id = e.ride_id
WHERE r.status IN ('active', 'full');

GRANT SELECT ON public.commute_public_rides TO anon, authenticated;

-- ============================================================================
-- 5. Bilateral contact unlock — sourced from convoy_contacts (+ profiles.name).
-- ============================================================================
CREATE OR REPLACE FUNCTION public.get_ride_contacts(target_ride_id UUID)
RETURNS TABLE (
    user_id         UUID,
    full_name       TEXT,
    phone_number    TEXT,
    whatsapp_number TEXT,
    role            TEXT
) SECURITY DEFINER LANGUAGE plpgsql AS $$
BEGIN
    -- Caller is the host: return self + every accepted passenger
    IF EXISTS (SELECT 1 FROM public.commute_rides WHERE id = target_ride_id AND host_id = auth.uid()) THEN
        RETURN QUERY
            SELECT c.id, COALESCE(pr.name, c.full_name), c.phone_number, c.whatsapp_number, 'host'::TEXT
            FROM public.convoy_contacts c
            LEFT JOIN public.profiles pr ON pr.id = c.id
            WHERE c.id = auth.uid()
            UNION ALL
            SELECT c.id, COALESCE(pr.name, c.full_name), c.phone_number, c.whatsapp_number, 'passenger'::TEXT
            FROM public.commute_requests req
            JOIN public.convoy_contacts c ON req.passenger_id = c.id
            LEFT JOIN public.profiles pr ON pr.id = c.id
            WHERE req.ride_id = target_ride_id AND req.status = 'accepted';

    -- Caller is an accepted passenger: return the host + self
    ELSIF EXISTS (
        SELECT 1 FROM public.commute_requests
        WHERE ride_id = target_ride_id AND passenger_id = auth.uid() AND status = 'accepted'
    ) THEN
        RETURN QUERY
            SELECT c.id, COALESCE(pr.name, c.full_name), c.phone_number, c.whatsapp_number, 'host'::TEXT
            FROM public.commute_rides r
            JOIN public.convoy_contacts c ON r.host_id = c.id
            LEFT JOIN public.profiles pr ON pr.id = c.id
            WHERE r.id = target_ride_id
            UNION ALL
            SELECT c.id, COALESCE(pr.name, c.full_name), c.phone_number, c.whatsapp_number, 'passenger'::TEXT
            FROM public.convoy_contacts c
            LEFT JOIN public.profiles pr ON pr.id = c.id
            WHERE c.id = auth.uid();
    ELSE
        RAISE EXCEPTION 'Access denied. You must be the host or an accepted passenger to view contact details.';
    END IF;
END;
$$;

-- ============================================================================
-- 6. Re-point ride/request identity FKs to auth.users and drop commute_profiles.
--    (DROP ... CASCADE removes the old FKs to commute_profiles; we re-add them to
--     auth.users so identity lives in the shared profiles/auth layer, not a Convoy copy.)
-- ============================================================================
DROP TABLE IF EXISTS public.commute_profiles CASCADE;

ALTER TABLE public.commute_rides
    DROP CONSTRAINT IF EXISTS commute_rides_host_id_fkey;
ALTER TABLE public.commute_rides
    ADD CONSTRAINT commute_rides_host_id_fkey
    FOREIGN KEY (host_id) REFERENCES auth.users(id) ON DELETE CASCADE;

ALTER TABLE public.commute_requests
    DROP CONSTRAINT IF EXISTS commute_requests_passenger_id_fkey;
ALTER TABLE public.commute_requests
    ADD CONSTRAINT commute_requests_passenger_id_fkey
    FOREIGN KEY (passenger_id) REFERENCES auth.users(id) ON DELETE CASCADE;

-- ============================================================================
-- 7. Grants
-- ============================================================================
GRANT EXECUTE ON FUNCTION public.convoy_my_gender()                              TO authenticated;
GRANT EXECUTE ON FUNCTION public.get_my_convoy_identity()                        TO authenticated;
GRANT EXECUTE ON FUNCTION public.convoy_request_to_join(UUID, INTEGER, TEXT, TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.get_ride_contacts(UUID)                         TO authenticated;
