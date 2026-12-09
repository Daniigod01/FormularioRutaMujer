import { NextResponse } from "next/server";
import { probarConexion, tipoConexion } from "@/lib/db";

// Diagnóstico rápido: abre /api/salud en el navegador para ver si la base responde
// y qué tipo de conexión está usando (no muestra usuario ni contraseña).
export const dynamic = "force-dynamic";

export async function GET() {
  const conexion = tipoConexion();
  const prueba = await probarConexion();
  return NextResponse.json({ ...prueba, conexion }, { status: prueba.ok ? 200 : 503 });
}
