export function touchZone(x, y) {
  if (x >= 0.31 && x <= 0.69 && y >= 0.1 && y < 0.3) return "headpat";
  if (x >= 0.28 && x <= 0.72 && y >= 0.3 && y <= 0.56) return "poke";
  return null;
}

export function touchOffsets(zone, age) {
  const pulse = Math.sin(Math.PI * Math.min(1, age / 0.65)) ** 2;
  const pat = zone === "headpat" ? pulse : 0;
  const poke = zone === "poke" ? pulse : 0;
  return { pitch: -pat * 9 + poke * 5, roll: -poke * 7 };
}
