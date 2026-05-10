/**
 * registrar-token-push — Registra (o reactiva) un push token de un médico.
 *
 * Llamada por la App Médico al iniciar sesión y/o cuando Expo emite un
 * token nuevo (eventos de actualización de credenciales del dispositivo).
 *
 * Diseño:
 *   - UPSERT por la columna `token` (UNIQUE en BD). Si el mismo string ya
 *     existe, se actualiza (activo=true, actualizado_en=now()) en vez de
 *     duplicar filas.
 *   - Si el token pertenecía a OTRO médico (raro pero posible — Expo puede
 *     reciclar tokens entre instalaciones), se reasigna al médico que lo
 *     reporta ahora. El supuesto fundamental es: el dispositivo físico solo
 *     pertenece a quien tiene la sesión activa en él.
 *   - Un mismo médico puede tener múltiples tokens activos (iPhone + iPad,
 *     por ejemplo). No se desactivan los otros tokens del médico.
 *   - El cleanup de tokens muertos lo hace `notificaciones.ts` al detectar
 *     `DeviceNotRegistered` desde Expo. No es responsabilidad de esta función.
 */

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

const PLATAFORMAS_VALIDAS = ['expo', 'fcm', 'apns'] as const;
type Plataforma = typeof PLATAFORMAS_VALIDAS[number];

function json(body: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }
  if (req.method !== 'POST') return json({ error: 'Método no permitido' }, 405);

  try {
    /* ── 1. Autenticación ── */
    const authHeader = req.headers.get('Authorization');
    if (!authHeader) return json({ error: 'No autenticado' }, 401);

    const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
    const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;

    const supabaseUser = createClient(supabaseUrl, Deno.env.get('SUPABASE_ANON_KEY')!, {
      global: { headers: { Authorization: authHeader } },
    });

    const { data: { user }, error: authError } = await supabaseUser.auth.getUser();
    if (authError || !user) return json({ error: 'Sesión inválida' }, 401);

    /* ── 2. Verificar rol médico ── */
    const supabaseAdmin = createClient(supabaseUrl, serviceRoleKey);

    const { data: perfil } = await supabaseAdmin
      .from('perfiles')
      .select('rol')
      .eq('id', user.id)
      .single();

    if (!perfil || perfil.rol !== 'medico') {
      return json({ error: 'Solo los médicos pueden registrar tokens push' }, 403);
    }

    /* ── 3. Parsear y validar body ── */
    let body: { token?: string; plataforma?: string };
    try {
      body = await req.json();
    } catch {
      return json({ error: 'Body JSON inválido' }, 400);
    }

    const tokenRaw = typeof body?.token === 'string' ? body.token.trim() : '';
    const plataforma = (body?.plataforma ?? 'expo') as Plataforma;

    if (!tokenRaw) {
      return json({ error: 'El campo "token" es requerido' }, 400);
    }
    if (!PLATAFORMAS_VALIDAS.includes(plataforma)) {
      return json({
        error: `plataforma inválida. Valores permitidos: ${PLATAFORMAS_VALIDAS.join(', ')}`,
      }, 400);
    }

    // Validación suave del formato Expo (no bloqueante para 'fcm'/'apns'):
    // los Expo Push Tokens vienen siempre con prefijo `ExponentPushToken[`.
    if (plataforma === 'expo' && !tokenRaw.startsWith('ExponentPushToken[')) {
      console.warn('[registrar-token-push] Token "expo" sin prefijo esperado:', tokenRaw.slice(0, 20));
      // No abortamos — Expo podría cambiar el formato algún día. Solo lo logueamos.
    }

    /* ── 4. UPSERT por la columna `token` (UNIQUE) ──
       Si el token ya existe, actualizamos id_medico (reasignación), activo=true
       y actualizado_en. El conflict key es la columna `token`. */
    const ahora = new Date().toISOString();
    const { data: tokenRow, error: upsertError } = await supabaseAdmin
      .from('tokens_push_medico')
      .upsert(
        {
          id_medico: user.id,
          token: tokenRaw,
          plataforma,
          activo: true,
          actualizado_en: ahora,
        },
        { onConflict: 'token' },
      )
      .select('id_token, id_medico, plataforma, activo, creado_en, actualizado_en')
      .single();

    if (upsertError) {
      console.error('[registrar-token-push] upsert error:', upsertError);
      return json({ error: 'Error al registrar el token' }, 500);
    }

    return json({
      mensaje: 'Token registrado exitosamente',
      token: tokenRow,
    }, 200);
  } catch (err) {
    console.error('[registrar-token-push] Excepción no controlada:', err);
    return json({ error: 'Error interno del servidor' }, 500);
  }
});
