import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

Deno.serve(async (req: Request) => {
  // CORS preflight
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }

  try {
    // 1. Validar autenticación del médico
    const authHeader = req.headers.get('Authorization');
    if (!authHeader) {
      return new Response(
        JSON.stringify({ error: 'No autenticado' }),
        { status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
    const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;

    // Cliente con token del usuario para verificar sesión
    const supabaseUser = createClient(supabaseUrl, Deno.env.get('SUPABASE_ANON_KEY')!, {
      global: { headers: { Authorization: authHeader } },
    });

    const { data: { user }, error: authError } = await supabaseUser.auth.getUser();
    if (authError || !user) {
      return new Response(
        JSON.stringify({ error: 'Sesión inválida' }),
        { status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    // 2. Obtener id_paciente del body
    const { id_paciente } = await req.json();
    if (!id_paciente) {
      return new Response(
        JSON.stringify({ error: 'id_paciente es requerido' }),
        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    // 3. Cliente admin para queries sin RLS
    const supabaseAdmin = createClient(supabaseUrl, serviceRoleKey);

    // 4. Buscar paciente en perfiles
    const { data: paciente, error: pacienteError } = await supabaseAdmin
      .from('perfiles')
      .select('id, nombre_completo, fecha_nacimiento, cedula, sexo_biologico')
      .eq('id', id_paciente)
      .eq('rol', 'paciente')
      .single();

    if (pacienteError || !paciente) {
      return new Response(
        JSON.stringify({ error: 'Paciente no encontrado' }),
        { status: 404, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    // 5. Calcular edad
    let edad = 0;
    if (paciente.fecha_nacimiento) {
      const nacimiento = new Date(paciente.fecha_nacimiento);
      const hoy = new Date();
      edad = hoy.getFullYear() - nacimiento.getFullYear();
      const mesActual = hoy.getMonth() - nacimiento.getMonth();
      if (mesActual < 0 || (mesActual === 0 && hoy.getDate() < nacimiento.getDate())) {
        edad--;
      }
    }

    // 6. Verificar si ya está vinculado a este médico
    const { data: asignacion } = await supabaseAdmin
      .from('asignaciones_clinicas')
      .select('id')
      .eq('id_medico', user.id)
      .eq('id_paciente', id_paciente)
      .eq('estado', 'activo')
      .maybeSingle();

    const ya_vinculado = !!asignacion;

    return new Response(
      JSON.stringify({
        paciente: {
          id: paciente.id,
          nombre_completo: paciente.nombre_completo,
          edad,
          cedula: paciente.cedula,
          sexo_biologico: paciente.sexo_biologico,
        },
        ya_vinculado,
      }),
      { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  } catch (err) {
    return new Response(
      JSON.stringify({ error: 'Error interno del servidor' }),
      { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  }
});
