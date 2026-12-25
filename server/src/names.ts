// No Node imports: the browser uses this too, to name people in private rooms.
const PREFIXES = ["ghost", "ember", "nova", "drift", "atlas", "vector"];

export function randomName(): string {
  const [a = 0, b = 0] = crypto.getRandomValues(new Uint32Array(2));
  return `${PREFIXES[a % PREFIXES.length]}_${String(b % 10_000).padStart(4, "0")}`;
}
