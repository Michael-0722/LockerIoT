-- ============================================================================
-- LockerDoor — Full Supabase Schema, Triggers & Row Level Security (RLS)
-- Run this once in your Supabase Dashboard -> SQL Editor
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- 1. PROFILES
CREATE TABLE IF NOT EXISTS public.profiles (
  id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  email text NOT NULL,
  full_name text,
  role text NOT NULL DEFAULT 'client' CHECK (role IN ('client', 'admin')),
  pin_hash text,
  pin_updated_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Auto-create client profile when a user signs up
CREATE OR REPLACE FUNCTION public.handle_new_user()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  INSERT INTO public.profiles (id, email, full_name, role)
  VALUES (
    NEW.id,
    NEW.email,
    COALESCE(NEW.raw_user_meta_data->>'full_name', split_part(NEW.email, '@', 1)),
    'client'
  )
  ON CONFLICT (id) DO NOTHING;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS on_auth_user_created ON auth.users;
CREATE TRIGGER on_auth_user_created
  AFTER INSERT ON auth.users
  FOR EACH ROW EXECUTE FUNCTION public.handle_new_user();

-- 2. LOCKERS
CREATE TABLE IF NOT EXISTS public.lockers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  locker_code text NOT NULL UNIQUE,
  device_id text NOT NULL UNIQUE,
  api_key_hash text NOT NULL,
  location text,
  nickname text DEFAULT 'Primary',
  assigned_user_id uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  lock_state text NOT NULL DEFAULT 'locked' CHECK (lock_state IN ('locked', 'unlocked')),
  door_state text NOT NULL DEFAULT 'closed' CHECK (door_state IN ('closed', 'open')),
  remote_unlock_requested boolean NOT NULL DEFAULT false,
  scan_requested boolean NOT NULL DEFAULT false,
  provision_notice boolean NOT NULL DEFAULT false,
  wifi_rssi integer,
  last_seen timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- 3. SUBSCRIPTIONS
CREATE TABLE IF NOT EXISTS public.subscriptions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  plan_id text,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'active', 'expired', 'revoked', 'cancelled')),
  start_date timestamptz NOT NULL DEFAULT now(),
  renewal_date timestamptz NOT NULL,
  requested_days integer NOT NULL DEFAULT 30 CHECK (requested_days BETWEEN 1 AND 365),
  base_price_php numeric NOT NULL DEFAULT 0,
  daily_rate_php numeric NOT NULL DEFAULT 50,
  total_price_php numeric NOT NULL DEFAULT 1500,
  approved_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  approved_at timestamptz,
  revoked_reason text,
  revoked_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- 4. RFID CARDS
CREATE TABLE IF NOT EXISTS public.rfid_cards (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  locker_id uuid REFERENCES public.lockers(id) ON DELETE SET NULL,
  label text DEFAULT 'Issued RFID Card',
  uid text NOT NULL UNIQUE,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- 5. ACCESS LOGS (Append-only audit trail)
CREATE TABLE IF NOT EXISTS public.access_logs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  locker_id uuid REFERENCES public.lockers(id) ON DELETE SET NULL,
  actor_name text,
  method text NOT NULL,
  action text NOT NULL,
  result text NOT NULL CHECK (result IN ('success', 'failed')),
  created_at timestamptz NOT NULL DEFAULT now()
);

-- 6. SECURITY ALERTS
CREATE TABLE IF NOT EXISTS public.alerts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  locker_id uuid REFERENCES public.lockers(id) ON DELETE CASCADE,
  type text NOT NULL,
  severity text NOT NULL DEFAULT 'warning' CHECK (severity IN ('warning', 'critical')),
  message text NOT NULL,
  resolved boolean NOT NULL DEFAULT false,
  resolved_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- ================= RLS HELPER =================
CREATE OR REPLACE FUNCTION public.is_admin()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.profiles
    WHERE id = auth.uid() AND role = 'admin'
  );
$$;

-- ================= ROW LEVEL SECURITY =================
ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.lockers ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.subscriptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.rfid_cards ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.access_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.alerts ENABLE ROW LEVEL SECURITY;

-- Profiles policies
DROP POLICY IF EXISTS "profiles_select_own_or_admin" ON public.profiles;
CREATE POLICY "profiles_select_own_or_admin" ON public.profiles
  FOR SELECT USING (id = auth.uid() OR public.is_admin());

DROP POLICY IF EXISTS "profiles_insert_own_client" ON public.profiles;
CREATE POLICY "profiles_insert_own_client" ON public.profiles
  FOR INSERT WITH CHECK (id = auth.uid() AND role = 'client');

DROP POLICY IF EXISTS "profiles_update_admin_only" ON public.profiles;
CREATE POLICY "profiles_update_admin_only" ON public.profiles
  FOR UPDATE USING (public.is_admin()) WITH CHECK (public.is_admin());

-- Lockers policies
DROP POLICY IF EXISTS "lockers_select_assigned_or_admin" ON public.lockers;
CREATE POLICY "lockers_select_assigned_or_admin" ON public.lockers
  FOR SELECT USING (assigned_user_id = auth.uid() OR public.is_admin());

DROP POLICY IF EXISTS "lockers_admin_all" ON public.lockers;
CREATE POLICY "lockers_admin_all" ON public.lockers
  FOR ALL USING (public.is_admin()) WITH CHECK (public.is_admin());

DROP POLICY IF EXISTS "lockers_client_nickname_update" ON public.lockers;
CREATE POLICY "lockers_client_nickname_update" ON public.lockers
  FOR UPDATE USING (assigned_user_id = auth.uid())
  WITH CHECK (assigned_user_id = auth.uid());

-- Subscriptions policies
DROP POLICY IF EXISTS "subs_select_own_or_admin" ON public.subscriptions;
CREATE POLICY "subs_select_own_or_admin" ON public.subscriptions
  FOR SELECT USING (user_id = auth.uid() OR public.is_admin());

DROP POLICY IF EXISTS "subs_client_insert_pending" ON public.subscriptions;
CREATE POLICY "subs_client_insert_pending" ON public.subscriptions
  FOR INSERT WITH CHECK (user_id = auth.uid() AND status = 'pending');

DROP POLICY IF EXISTS "subs_client_cancel_pending" ON public.subscriptions;
CREATE POLICY "subs_client_cancel_pending" ON public.subscriptions
  FOR UPDATE USING (user_id = auth.uid() AND status = 'pending')
  WITH CHECK (user_id = auth.uid() AND status = 'cancelled');

DROP POLICY IF EXISTS "subs_admin_all" ON public.subscriptions;
CREATE POLICY "subs_admin_all" ON public.subscriptions
  FOR ALL USING (public.is_admin()) WITH CHECK (public.is_admin());

-- RFID cards policies (Read-only for client, full for admin)
DROP POLICY IF EXISTS "rfid_select_own_or_admin" ON public.rfid_cards;
CREATE POLICY "rfid_select_own_or_admin" ON public.rfid_cards
  FOR SELECT USING (user_id = auth.uid() OR public.is_admin());

DROP POLICY IF EXISTS "rfid_admin_all" ON public.rfid_cards;
CREATE POLICY "rfid_admin_all" ON public.rfid_cards
  FOR ALL USING (public.is_admin()) WITH CHECK (public.is_admin());

-- Access logs policies
DROP POLICY IF EXISTS "logs_select_own_or_admin" ON public.access_logs;
CREATE POLICY "logs_select_own_or_admin" ON public.access_logs
  FOR SELECT USING ((user_id = auth.uid() AND method <> 'admin') OR public.is_admin());

DROP POLICY IF EXISTS "logs_admin_insert" ON public.access_logs;
CREATE POLICY "logs_admin_insert" ON public.access_logs
  FOR INSERT WITH CHECK (public.is_admin());

-- Alerts policies
DROP POLICY IF EXISTS "alerts_admin_all" ON public.alerts;
CREATE POLICY "alerts_admin_all" ON public.alerts
  FOR ALL USING (public.is_admin()) WITH CHECK (public.is_admin());

-- ================= GRANTS & REALTIME =================
GRANT USAGE ON SCHEMA public TO anon, authenticated;

GRANT SELECT, INSERT, UPDATE, DELETE ON
  public.profiles,
  public.lockers,
  public.subscriptions,
  public.rfid_cards,
  public.access_logs,
  public.alerts
TO authenticated;

GRANT EXECUTE ON FUNCTION public.is_admin() TO authenticated;

DO $$
BEGIN
  ALTER PUBLICATION supabase_realtime ADD TABLE public.lockers, public.subscriptions, public.alerts, public.access_logs;
EXCEPTION WHEN duplicate_object THEN
  NULL;
END $$;
