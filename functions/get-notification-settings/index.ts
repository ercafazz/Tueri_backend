/**
 * get-notification-settings — Devuelve la configuración de alertas del médico
 * autenticado para un paciente específico. Lo consume la pantalla
 * "Configurar notificaciones" en el cliente.
 *
 * Validaciones:
 *   - El médico autenticado debe tener una asignación ACTIVA con el paciente.
 *     Si no, 403 (no puede ver/editar configs de un paciente que no le pertenece).
 *
 * Respuesta:
 *   {
 *     id_asignacion: uuid,
 *     sistema_alertas: 'apagado' | 'inteligente' | 'personalizado' | 'ambos',
 *     umbrales: { fc_min, fc_max, spo2_min, fr_min, fr_max }
 *   }
 *
 *   Si la asignación está activa pero (por alguna razón anómala) no tiene
 *   umbral activo, devolvemos `umbrales: null`. La UI debe ser robusta a
 *   ese caso y prellenar con defaults estándar.
 */

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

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

    /* ── 2. Body — patient_id requerido ── */
    const body = await req.json().catch(() => null);
    const patient_id = body?.patient_id as string | undefined;
    if (!patient_id) return json({ error: 'patient_id es requerido' }, 400);

    const supabaseAdmin = createClient(supabaseUrl, serviceRoleKey);

    /* ── 3. Lookup de asignación + umbral activo (en una sola query con nested select) ── */
    const { data: rows, error: queryError } = await supabaseAdmin
      .from('asignaciones_clinicas')
      .select(`
        id_asignacion,
        id_medico,
        sistema_alertas,
        estado,
        umbrales_alerta_paciente(fc_min, fc_max, spo2_min, fr_min, fr_max, estado)
      `)
      .eq('id_paciente', patient_id)
      .eq('id_medico', user.id)
      .eq('estado', 'activo')
      .maybeSingle();

    if (queryError) {
      console.error('[get-notification-settings] queryError:', queryError);
      return json({ error: 'Error al consultar la configuración' }, 500);
    }
    if (!rows) {
      return json({ error: 'No tienes una asignación activa con este paciente' }, 403);
    }

    const umbralActivo = (rows.umbrales_alerta_paciente as Array<{
      fc_min: number;
      fc_max: number;
      spo2_min: number;
      fr_min: number;
      fr_max: number;
      estado: string;
    }> | null)?.find((u) => u.estado === 'activo') ?? null;

    return json({
      id_asignacion: rows.id_asignacion,
      sistema_alertas: rows.sistema_alertas,
      umbrales: umbralActivo
        ? {
            fc_min: umbralActivo.fc_min,
            fc_max: umbralActivo.fc_max,
            spo2_min: umbralActivo.spo2_min,
            fr_min: umbralActivo.fr_min,
            fr_max: umbralActivo.fr_max,
          }
        : null,
    });
  } catch (err) {
    console.error('[get-notification-settings] uncaught:', err);
    return json({ error: 'Error interno del servidor' }, 500);
  }
});
