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

/** Calcula la edad a partir de la fecha de nacimiento.
 *  OK usar UTC aquí: la diferencia en años es idéntica en cualquier TZ. */
function calcularEdad(fechaNacimiento: string | null): number {
  if (!fechaNacimiento) return 0;
  const nac = new Date(fechaNacimiento);
  const hoy = new Date();
  let edad = hoy.getFullYear() - nac.getFullYear();
  const d = hoy.getMonth() - nac.getMonth();
  if (d < 0 || (d === 0 && hoy.getDate() < nac.getDate())) edad--;
  return edad;
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }

  try {
    /* ──────────────────────────────────────────
       1. AUTENTICACIÓN — extraer médico del JWT
    ────────────────────────────────────────── */
    const authHeader = req.headers.get('Authorization');
    if (!authHeader) return json({ error: 'No autenticado' }, 401);

    const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
    const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;

    const supabaseUser = createClient(supabaseUrl, Deno.env.get('SUPABASE_ANON_KEY')!, {
      global: { headers: { Authorization: authHeader } },
    });

    const { data: { user }, error: authError } = await supabaseUser.auth.getUser();
    if (authError || !user) return json({ error: 'Sesión inválida' }, 401);

    const idMedico = user.id;

    /* ──────────────────────────────────────────
       2. PARÁMETROS del body
          - patient_id (obligatorio)
          - start_iso, end_iso (opcionales): rango de día solicitado para
            la gráfica, computado en TZ local del médico y serializado a
            UTC. Si vienen, se valida que estén dentro de los últimos 7
            días y que el rango no sea mayor a 36h (margen para lotes que
            cruzan medianoche). Si NO vienen, se asume "últimas 24h" como
            fallback compatible con clientes antiguos.
    ────────────────────────────────────────── */
    const body = await req.json();
    const patient_id = body?.patient_id as string | undefined;
    if (!patient_id) return json({ error: 'patient_id es requerido' }, 400);

    const ahora = Date.now();
    /* Validación de antigüedad. El frontend permite seleccionar hasta 7
     * días calendario en el pasado (hoy + 7 = 8 días seleccionables).
     * Pero "7 días atrás a las 00:00 hora local" puede traducirse a
     * (7 días + offset_TZ) en UTC, donde offset_TZ puede ser hasta 24h.
     * Por eso permitimos 8 días completos como límite duro: el frontend
     * sigue siendo la fuente de verdad de la regla de UX. */
    const ANTIGUEDAD_MAX_MS = 8 * 24 * 60 * 60 * 1000;
    const RANGO_MAX_MS = 36 * 60 * 60 * 1000; // 24h + 12h de cushion para cross-midnight

    let startIso: string;
    let endIso: string;

    if (typeof body?.start_iso === 'string' && typeof body?.end_iso === 'string') {
      const start = Date.parse(body.start_iso);
      const end = Date.parse(body.end_iso);
      if (isNaN(start) || isNaN(end)) {
        return json({ error: 'start_iso/end_iso con formato inválido' }, 400);
      }
      if (end <= start) {
        return json({ error: 'end_iso debe ser posterior a start_iso' }, 400);
      }
      if (end - start > RANGO_MAX_MS) {
        return json({ error: 'El rango solicitado excede 36 horas' }, 400);
      }
      if (start < ahora - ANTIGUEDAD_MAX_MS) {
        return json({ error: 'No se permite consultar más de 7 días en el pasado' }, 400);
      }
      startIso = new Date(start).toISOString();
      endIso = new Date(end).toISOString();
    } else {
      // Fallback: últimas 24h.
      startIso = new Date(ahora - 24 * 60 * 60 * 1000).toISOString();
      endIso = new Date(ahora).toISOString();
    }

    const supabaseAdmin = createClient(supabaseUrl, serviceRoleKey);

    /* ──────────────────────────────────────────
       3. VALIDACIÓN — verificar vínculo activo
    ────────────────────────────────────────── */
    const { data: asignacion } = await supabaseAdmin
      .from('asignaciones_clinicas')
      .select('id_asignacion, diagnosticos, centro_medico')
      .eq('id_medico', idMedico)
      .eq('id_paciente', patient_id)
      .eq('estado', 'activo')
      .maybeSingle();

    if (!asignacion) {
      return json({ error: 'No tienes una vinculación activa con este paciente' }, 403);
    }

    /* ──────────────────────────────────────────
       4. DATOS BÁSICOS del paciente
    ────────────────────────────────────────── */
    const { data: perfil } = await supabaseAdmin
      .from('perfiles')
      .select('nombre_completo, fecha_nacimiento')
      .eq('id', patient_id)
      .single();

    if (!perfil) return json({ error: 'Paciente no encontrado' }, 404);

    /* ──────────────────────────────────────────
       5. SIGNOS VITALES
          - Lotes de FC: rango cerrado [startIso, endIso] solicitado por
            el cliente. INTERSECCIÓN de intervalos: incluimos cualquier
            lote cuyo [inicio_intervalo, fin_intervalo] toque el rango,
            así un lote que cruza medianoche aparece en ambos días.
            La gráfica clipea visualmente; el panel muestra el lote
            completo.
          - Lecturas puntuales SpO2/FR: la más reciente de los últimos
            30 días. Estas son "estado actual" del paciente, no se filtran
            por el día seleccionado en la gráfica.
    ────────────────────────────────────────── */
    const hace30d = new Date(ahora - 30 * 24 * 60 * 60 * 1000).toISOString();

    const { data: lotes } = await supabaseAdmin
      .from('lotes_signos_vitales')
      .select(
        'fc_promedio, fc_maxima, fc_minima, fc_lecturas, ' +
          'inicio_intervalo, fin_intervalo, ' +
          'fc_maxima_timestamp, fc_minima_timestamp',
      )
      .eq('id_paciente', patient_id)
      .gte('fin_intervalo', startIso) // termina dentro o después del día
      .lte('inicio_intervalo', endIso) // comienza dentro o antes del día
      .not('fc_promedio', 'is', null)
      .order('inicio_intervalo', { ascending: true });

    const { data: lecturasSpO2 } = await supabaseAdmin
      .from('lecturas_puntuales')
      .select('valor, fecha_lectura')
      .eq('id_paciente', patient_id)
      .eq('tipo_signo', 'spo2')
      .gte('fecha_lectura', hace30d)
      .order('fecha_lectura', { ascending: false })
      .limit(1);

    const { data: lecturasFR } = await supabaseAdmin
      .from('lecturas_puntuales')
      .select('valor, fecha_lectura')
      .eq('id_paciente', patient_id)
      .eq('tipo_signo', 'fr')
      .gte('fecha_lectura', hace30d)
      .order('fecha_lectura', { ascending: false })
      .limit(1);

    /* ──────────────────────────────────────────
       6. RESUMEN DE FC — datos del ÚLTIMO lote únicamente
          (no agregamos a lo largo de las 72 h; ese rango
          sólo alimenta el historial de la gráfica).
          Las fechas se envían como ISO crudo; el cliente
          las formatea en TZ local.
    ────────────────────────────────────────── */
    let fcResumen = {
      promedio: 0,
      maxima: 0,
      minima: 0,
      lecturas: 0,
      inicio_iso: null as string | null,
      fin_iso: null as string | null,
    };

    if (lotes && lotes.length > 0) {
      const ultimo = lotes[lotes.length - 1];
      fcResumen = {
        promedio: Math.round(Number(ultimo.fc_promedio)),
        maxima: Math.round(Number(ultimo.fc_maxima)),
        minima: Math.round(Number(ultimo.fc_minima)),
        lecturas: Number(ultimo.fc_lecturas ?? 0),
        inicio_iso: ultimo.inicio_intervalo,
        fin_iso: ultimo.fin_intervalo,
      };
    }

    const ultimaSpO2 = lecturasSpO2 && lecturasSpO2.length > 0 ? lecturasSpO2[0] : null;
    const ultimaFR = lecturasFR && lecturasFR.length > 0 ? lecturasFR[0] : null;

    /* ──────────────────────────────────────────
       7. HISTORIAL PARA GRÁFICA DE INTERVALOS FC
          Cada lote = un segmento. Adicionalmente exportamos máx/mín del
          lote y los timestamps en que se registraron, para que la gráfica
          dibuje las líneas verticales (whiskers) saliendo del segmento al
          punto exacto donde se alcanzó la lectura extrema.
          El cliente lo dibuja con react-native-svg + d3-scale.
    ────────────────────────────────────────── */
    const historial_fc = (lotes ?? []).map((l) => ({
      inicio_iso: l.inicio_intervalo as string,
      fin_iso: l.fin_intervalo as string,
      valor: Number(l.fc_promedio),
      fc_max: l.fc_maxima != null ? Number(l.fc_maxima) : null,
      fc_min: l.fc_minima != null ? Number(l.fc_minima) : null,
      fc_max_iso: (l.fc_maxima_timestamp as string | null) ?? null,
      fc_min_iso: (l.fc_minima_timestamp as string | null) ?? null,
    }));

    /* ──────────────────────────────────────────
       8. RESPUESTA — todas las fechas son ISO crudo.
       El cliente RN las formatea con new Date(iso) +
       toLocaleTimeString/toLocaleDateString (TZ local).
    ────────────────────────────────────────── */
    return json({
      paciente: {
        id: patient_id,
        name: perfil.nombre_completo,
        age: calcularEdad(perfil.fecha_nacimiento),
        diagnosticos: asignacion.diagnosticos ?? [],
        centro_medico: asignacion.centro_medico ?? '',

        // Resumen FC
        fc_promedio: fcResumen.promedio,
        fc_inicio_iso: fcResumen.inicio_iso,
        fc_fin_iso: fcResumen.fin_iso,
        fc_maxima: fcResumen.maxima,
        fc_minima: fcResumen.minima,
        fc_lecturas: fcResumen.lecturas,

        // Última SpO2
        spo2: ultimaSpO2 ? Math.round(Number(ultimaSpO2.valor)) : 0,
        spo2_fecha_iso: ultimaSpO2 ? ultimaSpO2.fecha_lectura : null,

        // Última FR
        fr: ultimaFR ? Math.round(Number(ultimaFR.valor)) : 0,
        fr_fecha_iso: ultimaFR ? ultimaFR.fecha_lectura : null,

        // Historial de intervalos FC del rango solicitado [startIso, endIso].
        // Incluye lotes que cruzan los bordes (intersección, no contención).
        historial_fc,
      },
    });
  } catch (_err) {
    return json({ error: 'Error interno del servidor' }, 500);
  }
});
