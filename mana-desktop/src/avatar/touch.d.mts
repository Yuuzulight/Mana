export function touchZone(x: number, y: number): "headpat" | "poke" | null;
export function touchOffsets(zone: ReturnType<typeof touchZone>, age: number): { pitch: number; roll: number };
