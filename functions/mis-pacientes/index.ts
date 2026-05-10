import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

/** Calcula la edad a partir de la fecha de nacimiento */
function calcularEdad(fechaNacimiento: string | null): number {
  if (!fechaNacimiento) return 0;
  const nac = new Date(fechaNacimiento);
  const hoy = new Date();
  let edad = hoy.getFullYear() - nac.getFullYear();
  const diffMes = hoy.getMonth() - nac.getMonth();
  if (diffMes < 0 || (diffMes === 0 && hoy.getDate() < nac.getDate())) {
    edad--;
  }
  return edad;
}

/** Convierte el enum crudo de sistema_alertas en una etiqueta amigable
 *  para mostrar al médico en la UI. */
function etiquetaSistemaAlertas(valor: string | null): string {
  switch (valor) {
    case 'apagado':       return 'Apagado';
    case 'inteligente':   return 'Inteligente';
    case 'personalizado': return 'Personalizado';
    case 'ambos':         return 'Inteligente + Personalizado';
    default:              return 'Inteligente + Personalizado';
  }
}

Deno.serve(async (req: Request) => {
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

    const supabaseAdmin = createClient(supabaseUrl, serviceRoleKey);

    // 2. Obtener asignaciones activas con datos del paciente (JOIN implícito via FK)
    const { data: asignaciones, error: asigError } = await supabaseAdmin
      .from('asignaciones_clinicas')
      .select(`
        id_asignacion,
        id_paciente,
        diagnosticos,
        centro_medico,
        sistema_alertas,
        perfiles!asignaciones_clinicas_id_paciente_fkey (
          nombre_completo,
          fecha_nacimiento
        )
      `)
      .eq('id_medico', user.id)
      .eq('estado', 'activo');

    if (asigError) {
      return new Response(
        JSON.stringify({ error: 'Error al consultar asignaciones' }),
        { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    if (!asignaciones || asignaciones.length === 0) {
      return new Response(
        JSON.stringify({ pacientes: [] }),
        { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    // 3. Extraer IDs de pacientes para consultas de signos vitales
    const idsPacientes = asignaciones.map((a: any) => a.id_paciente);

    // 4. Último lote de signos vitales (FC) por paciente
    //    Ordenado por fin_intervalo DESC, tomamos el más reciente por paciente
    const { data: lotes } = await supabaseAdmin
      .from('lotes_signos_vitales')
      .select('id_paciente, fc_promedio, inicio_intervalo, fin_intervalo')
      .in('id_paciente', idsPacientes)
      .not('fc_promedio', 'is', null)
      .order('fin_intervalo', { ascending: false });

    // Indexar: solo el lote más reciente por paciente
    const ultimoLote: Record<string, any> = {};
    if (lotes) {
      for (const lote of lotes) {
        if (!ultimoLote[lote.id_paciente]) {
          ultimoLote[lote.id_paciente] = lote;
        }
      }
    }

    // 5. Últimas lecturas puntuales (SpO2 y FR) por paciente
    const { data: lecturas } = await supabaseAdmin
      .from('lecturas_puntuales')
      .select('id_paciente, tipo_signo, valor, fecha_lectura')
      .in('id_paciente', idsPacientes)
      .order('fecha_lectura', { ascending: false });

    // Indexar: última SpO2 y última FR por paciente
    const ultimaSpO2: Record<string, any> = {};
    const ultimaFR: Record<string, any> = {};
    if (lecturas) {
      for (const lectura of lecturas) {
        if (lectura.tipo_signo === 'spo2' && !ultimaSpO2[lectura.id_paciente]) {
          ultimaSpO2[lectura.id_paciente] = lectura;
        }
        if (lectura.tipo_signo === 'fr' && !ultimaFR[lectura.id_paciente]) {
          ultimaFR[lectura.id_paciente] = lectura;
        }
      }
    }

    // 6. Armar respuesta plana para cada paciente.
    //    Devolvemos los timestamps como ISO crudos (*_iso); el cliente
    //    los formatea en TZ local para evitar el desfase de UTC en Deno.
    const pacientes = asignaciones.map((a: any) => {
      const perfil = a.perfiles;
      const pid = a.id_paciente;
      const lote = ultimoLote[pid];
      const spo2 = ultimaSpO2[pid];
      const fr = ultimaFR[pid];

      return {
        id: pid,
        name: perfil?.nombre_completo ?? 'Sin nombre',
        age: calcularEdad(perfil?.fecha_nacimiento ?? null),
        diagnostico: a.diagnosticos?.[0] ?? 'Sin diagnóstico',
        centro_medico: a.centro_medico ?? 'Sin centro',
        // sistema_alertas crudo para lógica del cliente (ej: badges por estado)
        // y la versión amigable lista para mostrar.
        sistema_alertas: a.sistema_alertas ?? 'ambos',
        sistema_alertas_label: etiquetaSistemaAlertas(a.sistema_alertas ?? null),
        fc_promedio: lote ? Math.round(Number(lote.fc_promedio)) : 0,
        fc_inicio_iso: lote?.inicio_intervalo ?? null,
        fc_fin_iso: lote?.fin_intervalo ?? null,
        spo2: spo2 ? Math.round(Number(spo2.valor)) : 0,
        spo2_fecha_iso: spo2?.fecha_lectura ?? null,
        fr: fr ? Math.round(Number(fr.valor)) : 0,
        fr_fecha_iso: fr?.fecha_lectura ?? null,
      };
    });

    return new Response(
      JSON.stringify({ pacientes }),
      { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  } catch (_err) {
    return new Response(
      JSON.stringify({ error: 'Error interno del servidor' }),
      { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  }
});
