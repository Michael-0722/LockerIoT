import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type'
};

function toHex(buf: ArrayBuffer): string {
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function fromHex(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

async function sha256Hex(input: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  return toHex(buf);
}

async function verifyPbkdf2Pin(rawPin: string, storedHash: string): Promise<boolean> {
  const parts = String(storedHash || '').split('$');
  if (parts.length !== 3 || parts[0] !== 'pbkdf2') return false;

  const salt = fromHex(parts[1]);
  const expectedHex = parts[2];

  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(rawPin.trim()),
    'PBKDF2',
    false,
    ['deriveBits']
  );

  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt, iterations: 100000, hash: 'SHA-256' },
    keyMaterial,
    256
  );

  const actualHex = toHex(bits);
  if (actualHex.length !== expectedHex.length) return false;

  let diff = 0;
  for (let i = 0; i < actualHex.length; i++) {
    diff |= actualHex.charCodeAt(i) ^ expectedHex.charCodeAt(i);
  }
  return diff === 0;
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }

  try {
    const body = await req.json();
    const deviceId = String(body.device_id || '').trim();
    const apiKey = String(body.api_key || '').trim();

    if (!deviceId || !apiKey) {
      return new Response(JSON.stringify({ authorized: false, error: 'Missing device credentials' }), {
        status: 400,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' }
      });
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL')!,
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
    );

    // 1. Authenticate ESP32 locker
    const { data: locker, error: lockErr } = await supabase
      .from('lockers')
      .select('*')
      .eq('device_id', deviceId)
      .maybeSingle();

    if (lockErr) {
      return new Response(JSON.stringify({ authorized: false, error: `DB error: ${lockErr.message}` }), {
        status: 500,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' }
      });
    }
    if (!locker) {
      return new Response(JSON.stringify({ authorized: false, error: `Unknown device: ${deviceId}` }), {
        status: 401,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' }
      });
    }

    const incomingKeyHash = await sha256Hex(apiKey);
    if (incomingKeyHash !== locker.api_key_hash) {
      return new Response(JSON.stringify({ authorized: false, error: 'Invalid API key' }), {
        status: 401,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' }
      });
    }

    const nowIso = new Date().toISOString();

    // 2. Telemetry / Heartbeat update
    if (body.action === 'telemetry') {
      const updates: Record<string, unknown> = { last_seen: nowIso };
      if (body.lock_state === 'locked' || body.lock_state === 'unlocked') updates.lock_state = body.lock_state;
      if (body.door_state === 'open' || body.door_state === 'closed') updates.door_state = body.door_state;
      if (typeof body.wifi_rssi === 'number') updates.wifi_rssi = body.wifi_rssi;

      const shouldRemoteUnlock = Boolean(locker.remote_unlock_requested);
      const shouldProvisioned = !shouldRemoteUnlock && Boolean(locker.provision_notice);
      const shouldScan = !shouldRemoteUnlock && !shouldProvisioned && Boolean(locker.scan_requested);
      if (shouldRemoteUnlock) {
        updates.remote_unlock_requested = false;
      }
      if (shouldProvisioned) {
        updates.provision_notice = false;
      }
      if (shouldScan) {
        updates.scan_requested = false;
      }

      await supabase.from('lockers').update(updates).eq('id', locker.id);

      // Log door open/close & lock transitions to access_logs (skip initial null->state on first boot)
      const doorChanged =
        locker.door_state &&
        (body.door_state === 'open' || body.door_state === 'closed') &&
        body.door_state !== locker.door_state;
      const lockedNow =
        locker.lock_state === 'unlocked' &&
        body.lock_state === 'locked';

      if (doorChanged || lockedNow) {
        let actorName = 'System';
        if (locker.assigned_user_id) {
          const { data: owner } = await supabase
            .from('profiles')
            .select('full_name, email')
            .eq('id', locker.assigned_user_id)
            .maybeSingle();
          actorName = owner?.full_name || owner?.email || 'Client';
        }
        if (doorChanged) {
          await supabase.from('access_logs').insert({
            user_id: locker.assigned_user_id || null,
            locker_id: locker.id,
            actor_name: actorName,
            method: 'sensor',
            action: body.door_state === 'open' ? 'Door opened' : 'Door closed',
            result: 'success'
          });
        }
        if (lockedNow) {
          await supabase.from('access_logs').insert({
            user_id: locker.assigned_user_id || null,
            locker_id: locker.id,
            actor_name: actorName,
            method: 'system',
            action: 'Locker locked',
            result: 'success'
          });
        }
      }

      const command = shouldRemoteUnlock ? 'unlock' : (shouldProvisioned ? 'provisioned' : (shouldScan ? 'scan' : null));

      return new Response(
        JSON.stringify({ ok: true, command }),
        {
          status: 200,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' }
        }
      );
    }

    // Update last_seen & optional RSSI on auth requests too
    const seenUpdate: Record<string, unknown> = { last_seen: nowIso };
    if (typeof body.wifi_rssi === 'number') seenUpdate.wifi_rssi = body.wifi_rssi;
    await supabase.from('lockers').update(seenUpdate).eq('id', locker.id);

    // 2.5 Admin Scan-Only Mode (reads UID for provisioning without triggering ACCESS DENIED or alerts)
    if (body.mode === 'scan' && String(body.method || '').toLowerCase() === 'rfid' && body.uid) {
      const uid = String(body.uid).trim().toUpperCase();
      await supabase.from('access_logs').insert({
        user_id: locker.assigned_user_id || null,
        locker_id: locker.id,
        actor_name: 'Admin Scan',
        method: 'rfid',
        action: `Scanned RFID (${uid}) for provisioning`,
        result: 'success'
      });
      return new Response(
        JSON.stringify({ authorized: false, scan_only: true, uid, reason: 'UID scanned for provisioning' }),
        { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    // 3. Ensure locker is assigned to a client with an active subscription
    if (!locker.assigned_user_id) {
      if (String(body.method || '').toLowerCase() === 'rfid' && body.uid) {
        const uid = String(body.uid).trim().toUpperCase();
        await supabase.from('access_logs').insert({
          user_id: null,
          locker_id: locker.id,
          actor_name: 'Unassigned Scan',
          method: 'rfid',
          action: `Scanned RFID (${uid}) on unassigned locker`,
          result: 'success'
        });
        return new Response(
          JSON.stringify({ authorized: false, scan_only: true, uid, reason: 'UID scanned for provisioning' }),
          { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify({ authorized: false, reason: 'Locker unassigned' }), {
        status: 403,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' }
      });
    }

    const { data: activeSub } = await supabase
      .from('subscriptions')
      .select('id, renewal_date')
      .eq('user_id', locker.assigned_user_id)
      .eq('status', 'active')
      .gt('renewal_date', nowIso)
      .limit(1)
      .maybeSingle();

    const { data: owner } = await supabase
      .from('profiles')
      .select('id, full_name, email, pin_hash')
      .eq('id', locker.assigned_user_id)
      .maybeSingle();

    const actorName = owner?.full_name || owner?.email || 'Client';
    const method = String(body.method || '').toLowerCase();

    if (!activeSub) {
      await supabase.from('access_logs').insert({
        user_id: locker.assigned_user_id,
        locker_id: locker.id,
        actor_name: actorName,
        method: method || 'keypad',
        action: 'Access blocked (inactive or expired subscription)',
        result: 'failed'
      });
      return new Response(JSON.stringify({ authorized: false, reason: 'Subscription inactive' }), {
        status: 403,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' }
      });
    }

    // 4. Verify RFID or Keypad PIN
    let authorized = false;
    let actionLabel = '';

    if (method === 'rfid') {
      const uid = String(body.uid || '').trim().toUpperCase();
      const normIncoming = uid.replace(/[^A-F0-9]/g, '');
      const { data: userCards } = await supabase
        .from('rfid_cards')
        .select('id, uid, active, user_id')
        .eq('user_id', locker.assigned_user_id)
        .eq('active', true);

      const card = (userCards || []).find(
        (c) => String(c.uid || '').replace(/[^A-F0-9]/gi, '').toUpperCase() === normIncoming
      );

      authorized = Boolean(card);
      actionLabel = authorized ? `Unlocked via RFID (${uid})` : `Denied RFID (${uid})`;
    } else if (method === 'keypad') {
      const pin = String(body.pin || '').trim();
      authorized = Boolean(owner?.pin_hash && await verifyPbkdf2Pin(pin, owner.pin_hash));
      actionLabel = authorized ? 'Unlocked via Keypad PIN' : 'Denied Keypad PIN';
    } else {
      return new Response(JSON.stringify({ authorized: false, error: 'Unsupported method' }), {
        status: 400,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' }
      });
    }

    await supabase.from('access_logs').insert({
      user_id: locker.assigned_user_id,
      locker_id: locker.id,
      actor_name: actorName,
      method,
      action: actionLabel,
      result: authorized ? 'success' : 'failed'
    });

    if (!authorized) {
      // Optional: raise alert if 3+ failures in last 5 minutes
      const fiveMinAgo = new Date(Date.now() - 5 * 60 * 1000).toISOString();
      const { count } = await supabase
        .from('access_logs')
        .select('id', { count: 'exact', head: true })
        .eq('locker_id', locker.id)
        .eq('result', 'failed')
        .gte('created_at', fiveMinAgo);

      if ((count || 0) >= 3) {
        await supabase.from('alerts').insert({
          locker_id: locker.id,
          type: 'failed_attempts',
          severity: 'critical',
          message: `Multiple failed ${method.toUpperCase()} attempts on Locker ${locker.locker_code}.`,
          resolved: false
        });
      }
    }

    return new Response(
      JSON.stringify({ authorized, reason: authorized ? 'Access granted' : 'Invalid credentials' }),
      { status: authorized ? 200 : 403, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  } catch (err) {
    return new Response(JSON.stringify({ authorized: false, error: String(err) }), {
      status: 500,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' }
    });
  }
});
