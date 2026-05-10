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

    /* ── 2. Borrado total con service role ──
       admin.deleteUser elimina el registro en auth.users.
       Si la tabla "perfiles" tiene ON DELETE CASCADE en su FK hacia auth.users,
       los datos del perfil y tablas dependientes se eliminan automaticamente. */
    const supabaseAdmin = createClient(supabaseUrl, serviceRoleKey);

    const { error: deleteError } = await supabaseAdmin.auth.admin.deleteUser(user.id);

    if (deleteError) {
      console.error('[delete-user-account] Error:', deleteError);
      return json({ error: 'Error al eliminar la cuenta' }, 500);
    }

    return json({ mensaje: 'Cuenta eliminada exitosamente' });
  } catch (_err) {
    return json({ error: 'Error interno del servidor' }, 500);
  }
});
