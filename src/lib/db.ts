import { Pool } from "pg";
import { attachDatabasePool } from "@vercel/functions";
import type { Respuestas } from "./preguntas";
import type { ResultadoEje } from "./puntaje";

// Cadena de conexión. Orden de preferencia:
//   1. POSTGRES_URL  -> pooler de Supabase en modo "transaction" (puerto 6543). Es la correcta en Vercel.
//   2. DATABASE_URL
//   3. POSTGRES_URL_NON_POOLING -> conexión directa (puerto 5432). Último recurso: en Vercel
//      se agotan las conexiones y el host directo de Supabase solo responde por IPv6.
// Le quitamos cualquier "sslmode" de la URL, porque si no, node-postgres ignora la
// configuración de SSL que le pasamos aparte y falla con "self-signed certificate".
function urlCruda(): string | undefined {
  return process.env.POSTGRES_URL || process.env.DATABASE_URL || process.env.POSTGRES_URL_NON_POOLING;
}

function cadenaConexion(): string | undefined {
  const cruda = urlCruda();
  if (!cruda) return undefined;
  try {
    const url = new URL(cruda);
    url.searchParams.delete("sslmode");
    url.searchParams.delete("supa");
    return url.toString();
  } catch {
    return cruda;
  }
}

function bdConfigurada() {
  return Boolean(cadenaConexion());
}

// Describe el tipo de conexión (sin exponer usuario ni contraseña) para diagnóstico.
export function tipoConexion(): { variable: string | null; modo: string; advertencia?: string } {
  const variable = process.env.POSTGRES_URL
    ? "POSTGRES_URL"
    : process.env.DATABASE_URL
      ? "DATABASE_URL"
      : process.env.POSTGRES_URL_NON_POOLING
        ? "POSTGRES_URL_NON_POOLING"
        : null;
  const cruda = urlCruda();
  if (!cruda) return { variable, modo: "sin configurar" };
  try {
    const url = new URL(cruda);
    const esPooler = url.hostname.includes("pooler.supabase.com");
    const esDirecto = /^db\..+\.supabase\.co$/.test(url.hostname);
    if (esPooler && url.port === "6543") return { variable, modo: "pooler transaction (6543) - correcto" };
    if (esPooler)
      return {
        variable,
        modo: `pooler session (${url.port || "5432"})`,
        advertencia: "El modo session admite muy pocos clientes; cambie al puerto 6543 (transaction).",
      };
    if (esDirecto)
      return {
        variable,
        modo: "conexión directa",
        advertencia: "Vercel no soporta la conexión directa de Supabase (solo IPv6). Use la URL del pooler, puerto 6543.",
      };
    return { variable, modo: `postgres ${url.hostname.split(".").slice(-2).join(".")}:${url.port || "5432"}` };
  } catch {
    return { variable, modo: "URL no válida", advertencia: "La cadena de conexión no se pudo leer." };
  }
}

// Un solo Pool reutilizado entre invocaciones de la función serverless.
const globalConTipo = globalThis as unknown as { __pgPool?: Pool };

function obtenerPool(): Pool {
  if (!globalConTipo.__pgPool) {
    const pool = new Pool({
      connectionString: cadenaConexion(),
      ssl: { rejectUnauthorized: false },
      // Pocas conexiones por instancia: con Fluid Compute hay muchas instancias a la vez
      // y Supabase tiene un tope de clientes.
      max: 2,
      // Cerrar conexiones inactivas pronto: el pooler de Supabase las corta por su lado
      // y reutilizar una conexión muerta hace fallar la consulta.
      idleTimeoutMillis: 5_000,
      connectionTimeoutMillis: 10_000,
      keepAlive: true,
      // Ninguna consulta debería tardar más; evita que la función quede colgada.
      query_timeout: 15_000,
    });
    // Sin este manejador, un corte en una conexión inactiva tumba la función.
    pool.on("error", (err) => {
      console.error("Pool de Postgres: conexión inactiva con error:", err.message);
    });
    // Clave en Vercel (Fluid Compute): cierra las conexiones inactivas ANTES de que la
    // función se suspenda. Sin esto quedan conexiones "zombis" que el servidor corta,
    // y la siguiente petición falla con "Connection terminated unexpectedly".
    try {
      attachDatabasePool(pool);
    } catch {
      // Fuera de Vercel (desarrollo local) no hace falta.
    }
    globalConTipo.__pgPool = pool;
  }
  return globalConTipo.__pgPool;
}

// Descarta el pool actual (p. ej. tras un error de conexión) para que el
// siguiente intento abra conexiones nuevas.
async function reiniciarPool() {
  const viejo = globalConTipo.__pgPool;
  globalConTipo.__pgPool = undefined;
  tablaLista = false;
  if (viejo) await viejo.end().catch(() => {});
}

let tablaLista = false;

async function asegurarTabla() {
  if (tablaLista) return;
  const pool = obtenerPool();
  await pool.query(`
    CREATE TABLE IF NOT EXISTS diagnosticos (
      id SERIAL PRIMARY KEY,
      empresa TEXT NOT NULL DEFAULT '',
      nit TEXT NOT NULL DEFAULT '',
      respuestas JSONB NOT NULL,
      resultado JSONB NOT NULL,
      creado_en TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);
  tablaLista = true;
}

// Errores que indican conexión caída/saturada (vale la pena reintentar con conexiones nuevas).
function esErrorDeConexion(err: unknown): boolean {
  const e = err as { code?: string; message?: string };
  const msg = (e?.message || "").toLowerCase();
  const codigos = ["ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EPIPE", "ENOTFOUND", "EAI_AGAIN", "57P01", "57P03", "08000", "08003", "08006", "53300", "XX000"];
  return (
    (e?.code !== undefined && codigos.includes(e.code)) ||
    msg.includes("connection terminated") ||
    msg.includes("timeout") ||
    msg.includes("client has encountered a connection error") ||
    msg.includes("max client") ||
    msg.includes("too many") ||
    msg.includes("terminating connection") ||
    msg.includes("server closed the connection")
  );
}

// Ejecuta una operación de base de datos con hasta 3 intentos. Si el error es de
// conexión, descarta el pool y reintenta con conexiones nuevas.
async function conReintentos<T>(nombre: string, operacion: (pool: Pool) => Promise<T>): Promise<T> {
  let ultimoError: unknown;
  for (let intento = 1; intento <= 3; intento++) {
    try {
      await asegurarTabla();
      return await operacion(obtenerPool());
    } catch (err) {
      ultimoError = err;
      const mensaje = err instanceof Error ? err.message : String(err);
      console.error(`${nombre} intento ${intento} falló:`, mensaje);
      if (!esErrorDeConexion(err)) break; // error de SQL/datos: reintentar no sirve
      await reiniciarPool();
      if (intento < 3) await new Promise((r) => setTimeout(r, 400 * intento));
    }
  }
  throw ultimoError;
}

function mensajeDe(err: unknown) {
  const msg = err instanceof Error ? err.message : String(err);
  // Supabase (plan gratuito) pausa el proyecto tras ~7 días sin actividad; el pooler
  // responde entonces "tenant/user ... not found".
  if (/tenant\/user .* not found/i.test(msg)) {
    return "El proyecto de Supabase está pausado por inactividad. Reanúdelo en supabase.com (Resume project). Detalle: " + msg;
  }
  return msg;
}

// Prueba rápida de conexión para /api/salud. Además, el cron diario de Vercel
// (vercel.json) la llama para que Supabase vea actividad y no pause el proyecto.
export async function probarConexion(): Promise<{ ok: true; ms: number } | { ok: false; error: string }> {
  if (!bdConfigurada()) return { ok: false, error: "La base de datos no está configurada." };
  const inicio = Date.now();
  try {
    await conReintentos("probarConexion", (pool) => pool.query("SELECT count(*) FROM diagnosticos"));
    return { ok: true, ms: Date.now() - inicio };
  } catch (err) {
    return { ok: false, error: mensajeDe(err) };
  }
}

export type ResultadoGuardar = { ok: true; id: number } | { ok: false; error: string };

export async function guardarDiagnostico(
  respuestas: Respuestas,
  resultado: { eje1: ResultadoEje; eje2: ResultadoEje }
): Promise<ResultadoGuardar> {
  if (!bdConfigurada()) {
    return { ok: false, error: "La base de datos no está configurada en el servidor todavía." };
  }
  const empresa = String(respuestas["EjeA_nombre_de_la_organizacion"] ?? "");
  const nit = String(respuestas["EjeA_nit"] ?? "");

  try {
    const resultadoQuery = await conReintentos("guardarDiagnostico", (pool) =>
      pool.query(
        `INSERT INTO diagnosticos (empresa, nit, respuestas, resultado)
         VALUES ($1, $2, $3::jsonb, $4::jsonb)
         RETURNING id`,
        [empresa, nit, JSON.stringify(respuestas), JSON.stringify(resultado)]
      )
    );
    return { ok: true, id: resultadoQuery.rows[0].id as number };
  } catch (err) {
    return { ok: false, error: mensajeDe(err) };
  }
}

export type DiagnosticoResumen = { id: number; empresa: string; nit: string; fecha: string };
export type ListaDiagnosticos = { ok: true; items: DiagnosticoResumen[] } | { ok: false; error: string };

export async function listarDiagnosticos(): Promise<ListaDiagnosticos> {
  if (!bdConfigurada()) {
    return { ok: false, error: "La base de datos no está configurada en el servidor todavía." };
  }
  try {
    const resultado = await conReintentos("listarDiagnosticos", (pool) =>
      pool.query(`SELECT id, empresa, nit, creado_en FROM diagnosticos ORDER BY creado_en DESC LIMIT 500`)
    );
    const items: DiagnosticoResumen[] = resultado.rows.map((r) => ({
      id: r.id as number,
      empresa: String(r.empresa || "(sin nombre)"),
      nit: String(r.nit || ""),
      fecha: String(r.creado_en),
    }));
    return { ok: true, items };
  } catch (err) {
    return { ok: false, error: mensajeDe(err) };
  }
}

export async function obtenerDiagnostico(id: string): Promise<Respuestas | null> {
  if (!bdConfigurada()) return null;
  try {
    const resultado = await conReintentos("obtenerDiagnostico", (pool) =>
      pool.query(`SELECT respuestas FROM diagnosticos WHERE id = $1`, [id])
    );
    if (resultado.rows.length === 0) return null;
    return resultado.rows[0].respuestas as Respuestas;
  } catch (err) {
    console.error("obtenerDiagnostico falló:", mensajeDe(err));
    return null;
  }
}

export async function borrarDiagnostico(id: string): Promise<{ ok: true } | { ok: false; error: string }> {
  if (!bdConfigurada()) {
    return { ok: false, error: "La base de datos no está configurada en el servidor todavía." };
  }
  try {
    await conReintentos("borrarDiagnostico", (pool) => pool.query(`DELETE FROM diagnosticos WHERE id = $1`, [id]));
    return { ok: true };
  } catch (err) {
    return { ok: false, error: mensajeDe(err) };
  }
}
