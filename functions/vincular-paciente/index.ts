import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

const SISTEMAS_VALIDOS = ['apagado', 'inteligente', 'personalizado', 'ambos'];

/** Rangos clínicos aceptables (validación dura del backend) */
const RANGOS = {
  fc:   { min: 30, max: 220 },
  spo2: { min: 70, max: 100 },
  fr:   { min:  8, max:  60 },
};

function esEnteroEnRango(n: unknown, min: number, max: number): boolean {
  return typeof n === 'number' && Number.isInteger(n) && n >= min && n <= max;
}

Deno.serve(async (req: Request) => {
  // CORS preflight
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }

  try {
    // 1. Validar autenticación
    const authHeader = req.headers.get('Authorization');
    if (!authHeader) {
      return new Response(
        JSON.stringify({ error: 'No autenticado' }),
        { status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
    const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;

    // Cliente con token del usuario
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

    // 2. Verificar que el usuario es médico
    const supabaseAdmin = createClient(supabaseUrl, serviceRoleKey);

    const { data: medico } = await supabaseAdmin
      .from('perfiles')
      .select('rol')
      .eq('id', user.id)
      .single();

    if (!medico || medico.rol !== 'medico') {
      return new Response(
        JSON.stringify({ error: 'Solo los médicos pueden vincular pacientes' }),
        { status: 403, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    // 3. Obtener datos del body
    const {
      id_paciente,
      centro_medico,
      diagnosticos,
      sistema_alertas = 'ambos',
      umbrales,
    } = await req.json();

    if (!id_paciente || !centro_medico || !diagnosticos || !Array.isArray(diagnosticos)) {
      return new Response(
        JSON.stringify({ error: 'Datos incompletos: id_paciente, centro_medico y diagnosticos son requeridos' }),
        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    if (diagnosticos.length === 0 || diagnosticos.length > 3) {
      return new Response(
        JSON.stringify({ error: 'Se requieren entre 1 y 3 diagnósticos' }),
        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    // 3.b. Validar sistema_alertas
    if (!SISTEMAS_VALIDOS.includes(sistema_alertas)) {
      return new Response(
        JSON.stringify({ error: `sistema_alertas inválido. Valores permitidos: ${SISTEMAS_VALIDOS.join(', ')}` }),
        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    // 3.c. Validar umbrales (siempre requeridos: el médico fija el plan inicial al vincular)
    if (!umbrales || typeof umbrales !== 'object') {
      return new Response(
        JSON.stringify({ error: 'Los umbrales (fc_min, fc_max, spo2_min, fr_min, fr_max) son requeridos' }),
        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    const { fc_min, fc_max, spo2_min, fr_min, fr_max } = umbrales;

    if (!esEnteroEnRango(fc_min, RANGOS.fc.min, RANGOS.fc.max)) {
      return new Response(
        JSON.stringify({ error: `fc_min debe ser un entero entre ${RANGOS.fc.min} y ${RANGOS.fc.max}` }),
        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }
    if (!esEnteroEnRango(fc_max, RANGOS.fc.min, RANGOS.fc.max)) {
      return new Response(
        JSON.stringify({ error: `fc_max debe ser un entero entre ${RANGOS.fc.min} y ${RANGOS.fc.max}` }),
        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }
    if (fc_min >= fc_max) {
      return new Response(
        JSON.stringify({ error: 'fc_min debe ser menor que fc_max' }),
        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }
    if (!esEnteroEnRango(spo2_min, RANGOS.spo2.min, RANGOS.spo2.max)) {
      return new Response(
        JSON.stringify({ error: `spo2_min debe ser un entero entre ${RANGOS.spo2.min} y ${RANGOS.spo2.max}` }),
        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }
    if (!esEnteroEnRango(fr_min, RANGOS.fr.min, RANGOS.fr.max)) {
      return new Response(
        JSON.stringify({ error: `fr_min debe ser un entero entre ${RANGOS.fr.min} y ${RANGOS.fr.max}` }),
        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }
    if (!esEnteroEnRango(fr_max, RANGOS.fr.min, RANGOS.fr.max)) {
      return new Response(
        JSON.stringify({ error: `fr_max debe ser un entero entre ${RANGOS.fr.min} y ${RANGOS.fr.max}` }),
        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }
    if (fr_min >= fr_max) {
      return new Response(
        JSON.stringify({ error: 'fr_min debe ser menor que fr_max' }),
        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    // 4. Verificar que el paciente existe
    const { data: paciente } = await supabaseAdmin
      .from('perfiles')
      .select('id')
      .eq('id', id_paciente)
      .eq('rol', 'paciente')
      .single();

    if (!paciente) {
      return new Response(
        JSON.stringify({ error: 'Paciente no encontrado' }),
        { status: 404, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    // 5. Verificar que no exista una asignación activa duplicada
    const { data: duplicado } = await supabaseAdmin
      .from('asignaciones_clinicas')
      .select('id_asignacion')
      .eq('id_medico', user.id)
      .eq('id_paciente', id_paciente)
      .eq('estado', 'activo')
      .maybeSingle();

    if (duplicado) {
      return new Response(
        JSON.stringify({ error: 'Ya tienes una vinculación activa con este paciente' }),
        { status: 409, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    // 6. Insertar asignación clínica
    const { data: asignacion, error: insertError } = await supabaseAdmin
      .from('asignaciones_clinicas')
      .insert({
        id_medico: user.id,
        id_paciente,
        centro_medico: centro_medico.trim(),
        diagnosticos,
        estado: 'activo',
        sistema_alertas,
      })
      .select('id_asignacion, fecha_vinculacion')
      .single();

    if (insertError) {
      console.error('[vincular-paciente] insertError:', {
        code: insertError.code,
        message: insertError.message,
        details: insertError.details,
        hint: insertError.hint,
      });
      return new Response(
        JSON.stringify({ error: 'Error al crear la vinculación' }),
        { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    // 7. Insertar umbrales activos asociados a la asignación
    const { error: umbralesError } = await supabaseAdmin
      .from('umbrales_alerta_paciente')
      .insert({
        id_asignacion: asignacion.id_asignacion,
        fc_min,
        fc_max,
        spo2_min,
        fr_min,
        fr_max,
        estado: 'activo',
      });

    if (umbralesError) {
      // Rollback manual: eliminar la asignación recién creada para no dejar
      // un paciente vinculado sin umbrales (estado inconsistente).
      console.error('[vincular-paciente] umbralesError:', {
        code: umbralesError.code,
        message: umbralesError.message,
        details: umbralesError.details,
        hint: umbralesError.hint,
      });

      await supabaseAdmin
        .from('asignaciones_clinicas')
        .delete()
        .eq('id_asignacion', asignacion.id_asignacion);

      return new Response(
        JSON.stringify({ error: 'Error al guardar los umbrales del paciente' }),
        { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    return new Response(
      JSON.stringify({
        mensaje: 'Paciente vinculado exitosamente',
        asignacion: {
          id_asignacion: asignacion.id_asignacion,
          fecha_vinculacion: asignacion.fecha_vinculacion,
        },
      }),
      { status: 201, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  } catch (err) {
    console.error('[vincular-paciente] uncaught:', err);
    return new Response(
      JSON.stringify({ error: 'Error interno del servidor' }),
      { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  }
});
