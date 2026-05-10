import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

const SISTEMAS_VALIDOS = ['apagado', 'inteligente', 'personalizado', 'ambos'];

/** Rangos clínicos aceptables (deben coincidir con vincular-paciente y los CHECK de la tabla) */
const RANGOS = {
  fc:   { min: 30, max: 220 },
  spo2: { min: 70, max: 100 },
  fr:   { min:  8, max:  60 },
};

function esEnteroEnRango(n: unknown, min: number, max: number): boolean {
  return typeof n === 'number' && Number.isInteger(n) && n >= min && n <= max;
}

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

    const supabaseAdmin = createClient(supabaseUrl, serviceRoleKey);

    /* ── 2. Body — ambos campos opcionales pero al menos uno requerido ── */
    const body = await req.json().catch(() => null);
    if (!body || typeof body !== 'object') {
      return json({ error: 'Body inválido' }, 400);
    }

    const { id_asignacion, sistema_alertas, umbrales } = body as {
      id_asignacion?: string;
      sistema_alertas?: string;
      umbrales?: {
        fc_min?: number;
        fc_max?: number;
        spo2_min?: number;
        fr_min?: number;
        fr_max?: number;
      };
    };

    if (!id_asignacion) {
      return json({ error: 'id_asignacion es requerido' }, 400);
    }

    if (sistema_alertas === undefined && umbrales === undefined) {
      return json(
        { error: 'Debe enviar al menos sistema_alertas o umbrales para actualizar' },
        400,
      );
    }

    /* ── 3. Validar sistema_alertas (si vino) ── */
    if (sistema_alertas !== undefined && !SISTEMAS_VALIDOS.includes(sistema_alertas)) {
      return json(
        { error: `sistema_alertas inválido. Valores permitidos: ${SISTEMAS_VALIDOS.join(', ')}` },
        400,
      );
    }

    /* ── 4. Validar umbrales (si vinieron) ── */
    let umbralesValidados: {
      fc_min: number;
      fc_max: number;
      spo2_min: number;
      fr_min: number;
      fr_max: number;
    } | null = null;

    if (umbrales !== undefined) {
      if (typeof umbrales !== 'object' || umbrales === null) {
        return json({ error: 'umbrales debe ser un objeto' }, 400);
      }
      const { fc_min, fc_max, spo2_min, fr_min, fr_max } = umbrales;

      if (!esEnteroEnRango(fc_min, RANGOS.fc.min, RANGOS.fc.max)) {
        return json({ error: `fc_min debe ser un entero entre ${RANGOS.fc.min} y ${RANGOS.fc.max}` }, 400);
      }
      if (!esEnteroEnRango(fc_max, RANGOS.fc.min, RANGOS.fc.max)) {
        return json({ error: `fc_max debe ser un entero entre ${RANGOS.fc.min} y ${RANGOS.fc.max}` }, 400);
      }
      if ((fc_min as number) >= (fc_max as number)) {
        return json({ error: 'fc_min debe ser menor que fc_max' }, 400);
      }
      if (!esEnteroEnRango(spo2_min, RANGOS.spo2.min, RANGOS.spo2.max)) {
        return json({ error: `spo2_min debe ser un entero entre ${RANGOS.spo2.min} y ${RANGOS.spo2.max}` }, 400);
      }
      if (!esEnteroEnRango(fr_min, RANGOS.fr.min, RANGOS.fr.max)) {
        return json({ error: `fr_min debe ser un entero entre ${RANGOS.fr.min} y ${RANGOS.fr.max}` }, 400);
      }
      if (!esEnteroEnRango(fr_max, RANGOS.fr.min, RANGOS.fr.max)) {
        return json({ error: `fr_max debe ser un entero entre ${RANGOS.fr.min} y ${RANGOS.fr.max}` }, 400);
      }
      if ((fr_min as number) >= (fr_max as number)) {
        return json({ error: 'fr_min debe ser menor que fr_max' }, 400);
      }

      umbralesValidados = {
        fc_min: fc_min as number,
        fc_max: fc_max as number,
        spo2_min: spo2_min as number,
        fr_min: fr_min as number,
        fr_max: fr_max as number,
      };
    }

    /* ── 5. Verificar que la asignación pertenece a este médico y está activa ── */
    const { data: asignacion, error: asigError } = await supabaseAdmin
      .from('asignaciones_clinicas')
      .select('id_asignacion, id_medico, estado')
      .eq('id_asignacion', id_asignacion)
      .maybeSingle();

    if (asigError) {
      console.error('[actualizar-alertas-paciente] asigError:', asigError);
      return json({ error: 'Error al consultar la asignación' }, 500);
    }
    if (!asignacion) {
      return json({ error: 'Asignación no encontrada' }, 404);
    }
    if (asignacion.id_medico !== user.id) {
      return json({ error: 'No tienes permiso sobre esta asignación' }, 403);
    }
    if (asignacion.estado !== 'activo') {
      return json({ error: 'La asignación no está activa' }, 409);
    }

    /* ── 6. Aplicar cambios ── */

    // 6.a. Actualizar el modo (sistema_alertas) si se pidió
    if (sistema_alertas !== undefined) {
      const { error: updError } = await supabaseAdmin
        .from('asignaciones_clinicas')
        .update({ sistema_alertas })
        .eq('id_asignacion', id_asignacion);

      if (updError) {
        console.error('[actualizar-alertas-paciente] updError:', updError);
        return json({ error: 'Error al actualizar el sistema de alertas' }, 500);
      }
    }

    // 6.b. Reemplazar los umbrales si se pidieron.
    //      Estrategia: marcamos como 'inactivo' el umbral activo previo
    //      e insertamos uno nuevo 'activo'. Esto preserva el historial.
    if (umbralesValidados) {
      const { error: deactError } = await supabaseAdmin
        .from('umbrales_alerta_paciente')
        .update({ estado: 'inactivo' })
        .eq('id_asignacion', id_asignacion)
        .eq('estado', 'activo');

      if (deactError) {
        console.error('[actualizar-alertas-paciente] deactError:', deactError);
        return json({ error: 'Error al desactivar el umbral previo' }, 500);
      }

      const { error: insError } = await supabaseAdmin
        .from('umbrales_alerta_paciente')
        .insert({
          id_asignacion,
          fc_min: umbralesValidados.fc_min,
          fc_max: umbralesValidados.fc_max,
          spo2_min: umbralesValidados.spo2_min,
          fr_min: umbralesValidados.fr_min,
          fr_max: umbralesValidados.fr_max,
          estado: 'activo',
        });

      if (insError) {
        console.error('[actualizar-alertas-paciente] insError:', insError);
        return json({ error: 'Error al guardar los nuevos umbrales' }, 500);
      }
    }

    return json({ mensaje: 'Configuración de alertas actualizada' });
  } catch (err) {
    console.error('[actualizar-alertas-paciente] uncaught:', err);
    return json({ error: 'Error interno del servidor' }, 500);
  }
});
