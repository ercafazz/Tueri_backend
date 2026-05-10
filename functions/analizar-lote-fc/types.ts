/**
 * Tipos compartidos del motor de análisis de lotes FC.
 * Mantener sincronizados con el schema en Docs/BD_Actualizada.txt.
 */

/** Payload que envía Supabase Database Webhook al disparar un INSERT. */
export interface WebhookPayload {
  type: 'INSERT' | 'UPDATE' | 'DELETE';
  table: string;
  schema: string;
  record: LoteSignosVitales;
  old_record: LoteSignosVitales | null;
}

/** Fila de public.lotes_signos_vitales tal como llega en el webhook. */
export interface LoteSignosVitales {
  id_lote: string;
  id_paciente: string | null;
  inicio_intervalo: string;
  fin_intervalo: string;
  fc_promedio: number | null;
  fc_maxima: number | null;
  fc_minima: number | null;
  fc_lecturas: number;
  fc_minima_timestamp: string | null;
  fc_maxima_timestamp: string | null;
  duracion: number | null;
  densidad_lecturas: number | null;
  estado_calidad: 'pendiente' | 'valido' | 'invalido';
  creado_en: string;
}

/** Variante con métricas FC garantizadas no-null (post-hard-rules). */
export interface LoteValidado extends LoteSignosVitales {
  id_paciente: string;
  fc_promedio: number;
  fc_maxima: number;
  fc_minima: number;
}

/** Fila de public.modelo_estadistico_paciente. */
export interface ModeloEstadistico {
  id_modelo: string;
  id_paciente: string;
  fc_ema: number | null;
  tau_fc_horas: number;          // default 72
  fc_varianza: number | null;
  fc_desviacion: number | null;
  tau_varianza_horas: number;    // default 72
  densidad_lambda: number | null;
  tau_densidad_horas: number;    // default 168
  alfa_evento: number;           // default 0.01
  fecha_ultimo_lote_valido: string | null;
  lotes_validos_procesados: number;
  estado_modelo: 'calibrando' | 'activo';
  creado_en: string;
  actualizado_en: string;
}

/** Fila de public.umbrales_alerta_paciente (solo el subset clínico). */
export interface UmbralAlerta {
  fc_min: number;
  fc_max: number;
  spo2_min: number;
  fr_max: number;
}

/** Asignación + umbral activo (vista combinada para evaluación de alertas). */
export interface AsignacionConUmbral {
  id_asignacion: string;
  id_medico: string;
  sistema_alertas: 'apagado' | 'inteligente' | 'personalizado' | 'ambos';
  umbral: UmbralAlerta | null;
}

/** Fila de public.tokens_push_medico. */
export interface TokenPushMedico {
  id_token: string;
  id_medico: string;
  token: string;
  plataforma: 'expo' | 'fcm' | 'apns';
  activo: boolean;
}

/** Fila lista para insertar en public.alertas (tipo_signo='fc' implícito).
 *  Nota: el campo `valor_fc_lpm` es nombre TS interno; en el INSERT SQL se
 *  mapea a la columna genérica `valor` con `unidad='lpm'` y `tipo_signo='fc'`
 *  hardcodeados. La generalización completa de esta interfaz queda para
 *  cuando agreguemos el procesador de SpO2/FR (módulo compartido). */
export interface AlertaParaInsertar {
  id_lote: string;
  id_paciente: string;
  id_medico_asignado: string;
  origen_alerta: 'inteligente' | 'personalizado' | 'critico';
  tipo_anomalia: 'alta' | 'baja';
  valor_fc_lpm: number;
  timestamp_evento: string;
  mensaje_push: string;
}

/** Snapshot del análisis completo de un lote — se persiste en analisis_lotes_fc. */
export interface ResultadoAnalisis {
  loteEvaluable: boolean;
  motivoNoEvaluable: string | null;
  duracionHoras: number;
  // Poisson
  densidadEsperadaMu: number | null;
  pValorDensidad: number | null;
  // Modelo (valores μ y σ usados para los estadísticos de orden = valores t-1)
  mediaFcUsada: number | null;
  desviacionFcUsada: number | null;
  // Límites inteligentes ajustados por n
  limiteSuperiorInteligente: number | null;
  limiteInferiorInteligente: number | null;
  // P-valores y rareza (transformación log10 para auditoría)
  pAlta: number | null;
  rarezaAlta: number | null;
  pBaja: number | null;
  rarezaBaja: number | null;
  // Decisiones del motor inteligente
  disparaInteligente: boolean;
  tipoEventoInteligente: 'alta' | 'baja' | 'alta_y_baja' | null;
  // Decisiones del motor personalizado (umbrales del médico)
  disparaPersonalizado: boolean;
  tipoEventoPersonalizado: 'alta' | 'baja' | 'alta_y_baja' | null;
}
