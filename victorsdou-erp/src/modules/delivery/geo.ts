// Ruteo por cercanía (Observaciones Ventas 30/11/26).
//
// Antes las paradas se ordenaban con una tabla de "prioridad" por distrito cuyas
// claves ("Surco", "San Isidro"…) no coincidían con los datos reales
// ("SANTIAGO DE SURCO", "SAN ISIDRO"…), así que todo caía en 99 y el orden era
// el de la base: Miraflores → San Miguel → San Isidro.
//
// Ahora: cada distrito de Lima/Callao tiene un centroide aproximado; la ruta
// sale del obrador (Los Gorriones 250, Chorrillos), elige siempre la parada más
// cercana (vecino más próximo) y luego se mejora con 2-opt. Las direcciones no
// tienen lat/lng, así que el ruteo es a nivel distrito: las paradas de un mismo
// distrito quedan juntas. Las de distrito desconocido van al final.

export type LatLng = { lat: number; lng: number };

/** Obrador / punto de partida (Chorrillos, Urb. La Campiña). */
export const DEPOT: LatLng = { lat: -12.178, lng: -77.004 };

// Centroides aproximados (suficiente para ordenar distritos entre sí).
const COORDS: Record<string, [number, number]> = {
  'LIMA': [-12.046, -77.043], 'ANCON': [-11.773, -77.176], 'ATE': [-12.026, -76.92],
  'BARRANCO': [-12.149, -77.021], 'BRENA': [-12.059, -77.051], 'CARABAYLLO': [-11.85, -77.03],
  'CHACLACAYO': [-11.975, -76.77], 'CHORRILLOS': [-12.17, -77.015], 'CIENEGUILLA': [-12.11, -76.78],
  'COMAS': [-11.93, -77.05], 'EL AGUSTINO': [-12.043, -76.995], 'INDEPENDENCIA': [-11.99, -77.05],
  'JESUS MARIA': [-12.075, -77.045], 'LA MOLINA': [-12.085, -76.935], 'LA VICTORIA': [-12.068, -77.017],
  'LINCE': [-12.083, -77.035], 'LOS OLIVOS': [-11.97, -77.07], 'LURIGANCHO': [-11.94, -76.70],
  'LURIN': [-12.275, -76.87], 'MAGDALENA DEL MAR': [-12.093, -77.07], 'MIRAFLORES': [-12.121, -77.03],
  'PACHACAMAC': [-12.23, -76.86], 'PUCUSANA': [-12.48, -76.80], 'PUEBLO LIBRE': [-12.075, -77.065],
  'PUENTE PIEDRA': [-11.86, -77.075], 'PUNTA HERMOSA': [-12.335, -76.82], 'PUNTA NEGRA': [-12.365, -76.79],
  'RIMAC': [-12.03, -77.03], 'SAN BARTOLO': [-12.39, -76.78], 'SAN BORJA': [-12.10, -76.995],
  'SAN ISIDRO': [-12.097, -77.035], 'SAN JUAN DE LURIGANCHO': [-11.98, -77.0],
  'SAN JUAN DE MIRAFLORES': [-12.16, -76.97], 'SAN LUIS': [-12.075, -76.995],
  'SAN MARTIN DE PORRES': [-12.0, -77.08], 'SAN MIGUEL': [-12.077, -77.09], 'SANTA ANITA': [-12.045, -76.97],
  'SANTA MARIA DEL MAR': [-12.40, -76.775], 'SANTA ROSA': [-11.80, -77.17],
  'SANTIAGO DE SURCO': [-12.138, -76.995], 'SURQUILLO': [-12.112, -77.02],
  'VILLA EL SALVADOR': [-12.21, -76.94], 'VILLA MARIA DEL TRIUNFO': [-12.16, -76.93],
  'CALLAO': [-12.05, -77.13], 'BELLAVISTA': [-12.06, -77.11], 'LA PERLA': [-12.07, -77.115],
  'LA PUNTA': [-12.07, -77.165], 'CARMEN DE LA LEGUA REYNOSO': [-12.04, -77.09],
  'VENTANILLA': [-11.88, -77.13], 'MI PERU': [-11.855, -77.12],
};

const ALIASES: Record<string, string> = {
  'SURCO': 'SANTIAGO DE SURCO', 'CERCADO': 'LIMA', 'CERCADO DE LIMA': 'LIMA', 'LIMA CERCADO': 'LIMA',
  'SJL': 'SAN JUAN DE LURIGANCHO', 'SJM': 'SAN JUAN DE MIRAFLORES', 'SMP': 'SAN MARTIN DE PORRES',
  'VMT': 'VILLA MARIA DEL TRIUNFO', 'VES': 'VILLA EL SALVADOR', 'MAGDALENA': 'MAGDALENA DEL MAR',
  'ATE VITARTE': 'ATE', 'CHOSICA': 'LURIGANCHO', 'CARMEN DE LA LEGUA': 'CARMEN DE LA LEGUA REYNOSO',
};

/** "Santiago de Surco, Lima" / "SURCO" / "Jesús María" → clave canónica. */
export function normalizeDistrict(raw?: string | null): string {
  let d = (raw ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase()
    .replace(/\s+/g, ' ').trim();
  d = d.split(',')[0].trim();                       // "SURCO, LIMA" → "SURCO"
  d = d.replace(/^DISTRITO DE\s+/, '');
  return ALIASES[d] ?? d;
}

export function districtCoords(raw?: string | null): LatLng | null {
  const c = COORDS[normalizeDistrict(raw)];
  return c ? { lat: c[0], lng: c[1] } : null;
}

export function haversineKm(a: LatLng, b: LatLng): number {
  const R = 6371, toRad = (x: number) => x * Math.PI / 180;
  const dLat = toRad(b.lat - a.lat), dLng = toRad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

/**
 * Ordena paradas por cercanía saliendo del obrador (ruta abierta, sin retorno).
 * Devuelve las paradas ordenadas + km estimados (línea recta entre centroides)
 * y cuántas no tienen ubicación (van al final, en su orden original).
 */
export function optimizeStops<T>(stops: T[], districtOf: (s: T) => string | null | undefined, start: LatLng = DEPOT) {
  const located: { s: T; p: LatLng }[] = [];
  const unlocated: T[] = [];
  for (const s of stops) {
    const p = districtCoords(districtOf(s));
    if (p) located.push({ s, p }); else unlocated.push(s);
  }

  // Vecino más próximo
  const order: { s: T; p: LatLng }[] = [];
  const left = [...located];
  let cur = start;
  while (left.length) {
    let bi = 0, bd = Infinity;
    left.forEach((x, i) => { const d = haversineKm(cur, x.p); if (d < bd) { bd = d; bi = i; } });
    const [next] = left.splice(bi, 1);
    order.push(next);
    cur = next.p;
  }

  // 2-opt (ruta abierta que parte del obrador)
  const pts = () => [start, ...order.map(o => o.p)];
  const len = (arr: LatLng[]) => arr.slice(1).reduce((t, p, i) => t + haversineKm(arr[i], p), 0);
  let improved = order.length > 3;
  let guard = 0;
  while (improved && guard++ < 50) {
    improved = false;
    for (let i = 0; i < order.length - 1; i++) {
      for (let k = i + 1; k < order.length; k++) {
        const before = len(pts());
        const seg = order.slice(i, k + 1).reverse();
        const cand = [...order.slice(0, i), ...seg, ...order.slice(k + 1)];
        const after = len([start, ...cand.map(o => o.p)]);
        if (after + 1e-9 < before) { order.splice(0, order.length, ...cand); improved = true; }
      }
    }
  }

  return {
    ordered: [...order.map(o => o.s), ...unlocated],
    estimatedKm: Math.round(len(pts()) * 10) / 10,
    unlocatedCount: unlocated.length,
  };
}
