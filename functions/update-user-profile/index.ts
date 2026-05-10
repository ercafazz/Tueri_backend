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
    /* ── 1. Autenticacion — extraer usuario del JWT ── */
    const authHeader = req.headers.get('Authorization');
    if (!authHeader) return json({ error: 'No autenticado' }, 401);

    const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
    const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;

    const supabaseUser = createClient(supabaseUrl, Deno.env.get('SUPABASE_ANON_KEY')!, {
      global: { headers: { Authorization: authHeader } },
    });

    const { data: { user }, error: authError } = await supabaseUser.auth.getUser();
    if (authError || !user) return json({ error: 'Sesion invalida' }, 401);

    /* ── 2. Leer body y filtrar solo campos permitidos ── */
    const body = await req.json();

    const allowedFields = ['nombre_completo', 'telefono'];
    const updateData: Record<string, string> = {};

    for (const field of allowedFields) {
      if (body[field] !== undefined && typeof body[field] === 'string') {
        const trimmed = body[field].trim();
        if (trimmed.length > 0) {
          updateData[field] = trimmed;
        }
      }
    }

    if (Object.keys(updateData).length === 0) {
      return json({ error: 'No se enviaron campos validos para actualizar' }, 400);
    }

    /* ── 3. Actualizar perfil con service role (bypassa RLS) ── */
    const supabaseAdmin = createClient(supabaseUrl, serviceRoleKey);

    const { error: updateError } = await supabaseAdmin
      .from('perfiles')
      .update(updateData)
      .eq('id', user.id);

    if (updateError) {
      console.error('[update-user-profile] Error:', updateError);
      return json({ error: 'Error al actualizar el perfil' }, 500);
    }

    return json({ mensaje: 'Perfil actualizado exitosamente', campos: Object.keys(updateData) });
  } catch (_err) {
    return json({ error: 'Error interno del servidor' }, 500);
  }
});
