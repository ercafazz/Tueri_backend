import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

function json(body: Record<string, unknown>, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }

  try {
    /* ── 1. Autenticación — extraer médico del JWT ── */
    const authHeader = req.headers.get('Authorization');
    if (!authHeader) return json({ error: 'No autenticado' }, 401);

    const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
    const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;

    const supabaseUser = createClient(supabaseUrl, Deno.env.get('SUPABASE_ANON_KEY')!, {
      global: { headers: { Authorization: authHeader } },
    });

    const { data: { user }, error: authError } = await supabaseUser.auth.getUser();
    if (authError || !user) return json({ error: 'Sesión inválida' }, 401);

    /* ── 2. Parámetro — patient_id del body ── */
    const { patient_id } = await req.json();
    if (!patient_id) return json({ error: 'patient_id es requerido' }, 400);

    const supabaseAdmin = createClient(supabaseUrl, serviceRoleKey);

    /* ── 3. Verificar que existe una asignación activa ── */
    const { data: asignacion } = await supabaseAdmin
      .from('asignaciones_clinicas')
      .select('id_asignacion')
      .eq('id_medico', user.id)
      .eq('id_paciente', patient_id)
      .eq('estado', 'activo')
      .maybeSingle();

    if (!asignacion) {
      return json({ error: 'No tienes una vinculación activa con este paciente' }, 404);
    }

    /* ── 4. Marcar como inactivo (soft delete) ── */
    const { error: updateError } = await supabaseAdmin
      .from('asignaciones_clinicas')
      .update({ estado: 'inactivo' })
      .eq('id_asignacion', asignacion.id_asignacion);

    if (updateError) {
      return json({ error: 'Error al desvincular el paciente' }, 500);
    }

    return json({ mensaje: 'Paciente desvinculado exitosamente' });
  } catch (_err) {
    return json({ error: 'Error interno del servidor' }, 500);
  }
});
