/**
 * Pool de conexiones Postgres directas para la Edge Function.
 *
 * Por qué un driver directo (no PostgREST):
 *   - PostgREST no permite mantener `pg_advisory_xact_lock` entre llamadas
 *     porque cada `.from(...)` agarra una conexión distinta del pool.
 *   - Necesitamos UNA conexión que sostenga BEGIN…COMMIT durante todo el
 *     drain del paciente, con el lock vivo, y commitee atómicamente todos
 *     los INSERTs/UPDATEs.
 *
 * Pool warm-cross-invocation:
 *   El pool se inicializa lazy y persiste mientras el isolate de la Edge
 *   Function esté caliente. En cold start se reabre.
 *
 * SUPABASE_DB_URL:
 *   Variable inyectada automáticamente por Supabase en Edge Functions.
 *   Apunta al direct connection (puerto 5432). Si en algún momento hay
 *   necesidad de manejar bursts grandes, basta con sustituirla por el URL
 *   del Supavisor pooler — los advisory locks `_xact_` son compatibles
 *   con transaction-mode pooling porque viven dentro de un solo BEGIN…COMMIT.
 */

import { Pool, type PoolClient } from 'https://deno.land/x/postgres@v0.17.0/mod.ts';

let _pool: Pool | null = null;

export function getPool(): Pool {
  if (_pool) return _pool;
  const url = Deno.env.get('SUPABASE_DB_URL');
  if (!url) {
    throw new Error('SUPABASE_DB_URL no configurado en el entorno de la función');
  }
  // Pool size 3: cada invocación usa 1 conexión a la vez. Margen para
  // queries paralelas si las añadiéramos en el futuro.
  _pool = new Pool(url, 3, true);
  return _pool;
}

export type PgClient = PoolClient;
